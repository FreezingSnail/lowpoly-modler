//! Unix-domain socket transport for the desktop app.
//!
//! The MCP executable talks to the running Modler core over the shared
//! user-private endpoint. Tool discovery never requires the app. Scene calls
//! use the local attachment or report a structured transport failure. An edit
//! with a lost result becomes
//! `edit-outcome-unknown` until a later inspection succeeds.

use std::io;
use std::io::{Read, Write};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::time::Duration;

use modler_scene_ipc::endpoint::{require_same_user, resolve_socket_path};
use modler_scene_ipc::{
    codes, encode_frame, is_recovery_inspection, read_envelope, AttachmentState, DelegationFrame,
    Envelope, ErrorFrame, FrameError, HelloFrame, RequestAction, RequestFrame, RequestPayload,
    ResultFrame, INSPECTION_TOO_LARGE_MESSAGE, MAX_INSPECTION_RESPONSE_BYTES, MAX_REQUEST_BYTES,
    MAX_RESPONSE_BYTES, PROTOCOL_VERSION,
};
use serde_json::{Map, Value};
use tokio::sync::Mutex;

use crate::{SceneTransport, SceneTransportError, TransportFuture};

const CLIENT_NAME: &str = "modler-mcp";
const HELLO_TIMEOUT: Duration = Duration::from_secs(5);
const CALL_TIMEOUT: Duration = Duration::from_secs(10);

/// Environment variable supplied only to an ACP-hosted MCP child.
pub const ATTACH_TICKET_ENV: &str = "MODLER_MCP_ATTACH_TICKET";

struct Connection {
    stream: UnixStream,
    pending: bool,
}

struct ClientState {
    connection: Option<Connection>,
    terminal: Option<SceneTransportError>,
    unknown_outcome: bool,
    /// A confirmed lifecycle change requires an inspection before more work.
    recovery: Option<SceneChange>,
    next_request: u64,
}

const PROJECT_REPLACED_GUIDANCE: &str = "The project was replaced. Run a fresh inspect_scene summary (no cursor) or a query-free full inspection. Verify the new identity and revision before editing. Never replay the previous write or reuse prior ids.";

const SCENE_RESET_GUIDANCE: &str = "The Modler editor session changed. Inspect the active project to reconnect and verify its current revision before editing.";

#[derive(Clone, Copy)]
enum SceneChange {
    ProjectReplaced,
    SceneReset,
}

impl SceneChange {
    fn from_code(code: &str) -> Option<Self> {
        match code {
            codes::PROJECT_REPLACED => Some(Self::ProjectReplaced),
            codes::SCENE_RESET => Some(Self::SceneReset),
            _ => None,
        }
    }

    fn error(self) -> SceneTransportError {
        match self {
            Self::ProjectReplaced => {
                SceneTransportError::new(codes::PROJECT_REPLACED, PROJECT_REPLACED_GUIDANCE)
            }
            Self::SceneReset => SceneTransportError::new(codes::SCENE_RESET, SCENE_RESET_GUIDANCE),
        }
    }
}

/// What an idle connection check found before a request is written.
enum ExistingConnection {
    /// The socket is still open and holds no pending frame.
    Usable,
    /// A lifecycle end signal was consumed; the connection is gone.
    Changed(SceneChange),
}

/// Socket-backed transport used by the production stdio command.
pub struct SocketTransport {
    endpoint: PathBuf,
    attach_ticket: Option<String>,
    delegation: Option<DelegationFrame>,
    hello_timeout: Duration,
    call_timeout: Duration,
    state: Mutex<ClientState>,
}

impl SocketTransport {
    pub fn new(endpoint: impl Into<PathBuf>) -> Self {
        Self::with_timeouts(endpoint, HELLO_TIMEOUT, CALL_TIMEOUT)
    }

    pub fn with_timeouts(
        endpoint: impl Into<PathBuf>,
        hello_timeout: Duration,
        call_timeout: Duration,
    ) -> Self {
        Self {
            endpoint: endpoint.into(),
            attach_ticket: None,
            delegation: None,
            hello_timeout,
            call_timeout,
            state: Mutex::new(ClientState {
                connection: None,
                terminal: None,
                unknown_outcome: false,
                recovery: None,
                next_request: 0,
            }),
        }
    }

    pub fn from_env() -> Self {
        let ticket = std::env::var(ATTACH_TICKET_ENV)
            .ok()
            .filter(|value| !value.is_empty());
        let mut transport = Self::new(resolve_socket_path());
        transport.attach_ticket = ticket;
        transport
    }

    /// Ticket used only in the native hello frame.
    pub fn with_attach_ticket(mut self, ticket: Option<String>) -> Self {
        self.attach_ticket = ticket;
        self
    }

    /// Opt-in delegated identity used only in the native hello frame. Only an
    /// explicitly role-configured specialist host supplies this.
    pub fn with_delegation(mut self, delegation: Option<DelegationFrame>) -> Self {
        self.delegation = delegation;
        self
    }

    pub fn endpoint(&self) -> &Path {
        &self.endpoint
    }

    fn connect(
        &self,
        state: &mut ClientState,
        recovery_inspect: bool,
    ) -> Result<(), SceneTransportError> {
        if let Some(error) = &state.terminal {
            return Err(error.clone());
        }

        if state.connection.is_some() {
            self.check_existing(state)?;
        }

        if let Some(change) = state.recovery {
            if !recovery_inspect {
                return Err(change.error());
            }
        }

        if state.connection.is_some() {
            return Ok(());
        }

        let stream = match UnixStream::connect(&self.endpoint) {
            Ok(stream) => stream,
            Err(error) => return Err(connect_error(&error)),
        };
        if let Err(error) = require_same_user(&stream) {
            return Err(SceneTransportError::new(
                codes::APP_UNAVAILABLE,
                format!("The scene endpoint did not come from the current user: {error}"),
            ));
        }
        stream
            .set_read_timeout(Some(self.hello_timeout))
            .map_err(io_error)?;
        stream
            .set_write_timeout(Some(self.call_timeout))
            .map_err(io_error)?;

        let hello = Envelope::Hello(HelloFrame {
            version: PROTOCOL_VERSION,
            client_name: CLIENT_NAME.to_owned(),
            // A consumed ACP ticket is presented again unchanged. It must never
            // silently fall back to a standalone grant after replacement.
            attach_ticket: self.attach_ticket.clone(),
            delegation: self.delegation.clone(),
        });
        write_envelope(&stream, &hello).map_err(io_error)?;

        let reply = read_envelope(&mut &stream, MAX_RESPONSE_BYTES).map_err(frame_error)?;
        match reply {
            Envelope::Attachment(attachment) => match attachment.state {
                AttachmentState::Pending | AttachmentState::Approved => {
                    state.connection = Some(Connection {
                        stream,
                        pending: attachment.state == AttachmentState::Pending,
                    });
                    Ok(())
                }
                AttachmentState::Denied => Err(self.terminal(
                    state,
                    SceneTransportError::new(
                        codes::ACCESS_DENIED,
                        attachment
                            .message
                            .unwrap_or_else(|| "The user denied this scene connection.".to_owned()),
                    ),
                )),
                AttachmentState::Ended => Err(self.end_request(
                    state,
                    RequestAction::Inspect,
                    Envelope::Attachment(attachment),
                )),
            },
            Envelope::Error(error) => {
                if SceneChange::from_code(&error.code).is_some() {
                    Err(self.end_request(state, RequestAction::Inspect, Envelope::Error(error)))
                } else {
                    Err(self.from_error(state, error))
                }
            }
            _ => Err(self.terminal(
                state,
                SceneTransportError::new(
                    codes::INCOMPATIBLE,
                    "Modler returned an unexpected scene handshake.",
                ),
            )),
        }
    }

    /// Inspect an already-open connection without sending anything.
    ///
    /// A lifecycle change leaves an `Ended` attachment frame buffered on the
    /// socket before the shutdown. Reading it here keeps the machine-readable
    /// reason available across the idle path. A bare EOF after approval
    /// requires a new handshake and a fresh inspection. A pending grant
    /// never reopens its prompt on EOF.
    fn check_existing(&self, state: &mut ClientState) -> Result<(), SceneTransportError> {
        let mut connection = state.connection.take().expect("checked above");

        match self.probe_stream(&mut connection.stream) {
            Ok(ExistingConnection::Usable) => {
                state.connection = Some(connection);
                Ok(())
            }
            Ok(ExistingConnection::Changed(change)) => {
                state.recovery = Some(change);
                Ok(())
            }
            Err(error) if !connection.pending && error.code == codes::SCENE_RESET => {
                state.recovery = Some(SceneChange::SceneReset);
                Ok(())
            }
            Err(error) if error.code == codes::SCENE_RESET => Err(self.terminal(
                state,
                SceneTransportError::new(
                    codes::SESSION_ENDED,
                    "The pending attachment was closed.",
                ),
            )),
            Err(error) => Err(self.terminal(state, error)),
        }
    }

    fn probe_stream(
        &self,
        stream: &mut UnixStream,
    ) -> Result<ExistingConnection, SceneTransportError> {
        stream.set_nonblocking(true).map_err(io_error)?;
        let mut first = [0u8; 1];
        let read = stream.read(&mut first);
        stream.set_nonblocking(false).map_err(io_error)?;

        match read {
            Err(error) if is_timeout(&error) => return Ok(ExistingConnection::Usable),
            Err(error) if is_eof(&error) => return Err(probe_closed()),
            Err(error) => return Err(io_error(error)),
            Ok(0) => return Err(probe_closed()),
            Ok(_) => {}
        }
        let mut header = [0u8; 4];
        header[0] = first[0];
        if let Err(error) = stream.read_exact(&mut header[1..]) {
            return Err(if is_timeout(&error) {
                probe_closed()
            } else {
                io_error(error)
            });
        }
        let declared = u32::from_be_bytes(header) as usize;
        if declared == 0 || declared > MAX_RESPONSE_BYTES {
            return Err(SceneTransportError::new(
                codes::INCOMPATIBLE,
                "Modler sent an invalid frame on an idle scene connection.",
            ));
        }
        let mut payload = vec![0u8; declared];
        if let Err(error) = stream.read_exact(&mut payload) {
            return Err(if is_timeout(&error) {
                probe_closed()
            } else {
                io_error(error)
            });
        }
        match modler_scene_ipc::decode_envelope(&payload, MAX_RESPONSE_BYTES) {
            Ok(envelope) => self.classify_end(envelope),
            Err(error) => Err(frame_error(error)),
        }
    }

    fn classify_end(&self, envelope: Envelope) -> Result<ExistingConnection, SceneTransportError> {
        match envelope {
            Envelope::Attachment(attachment) if attachment.state == AttachmentState::Ended => {
                if let Some(change) = attachment.code.as_deref().and_then(SceneChange::from_code) {
                    return Ok(ExistingConnection::Changed(change));
                }
                match attachment.code.as_deref() {
                    Some(codes::ACCESS_DENIED) => Err(SceneTransportError::new(
                        codes::ACCESS_DENIED,
                        attachment.message.unwrap_or_else(|| {
                            "The user disconnected this scene connection.".to_owned()
                        }),
                    )),
                    _ => Err(SceneTransportError::new(
                        codes::SESSION_ENDED,
                        "The scene attachment ended.".to_owned(),
                    )),
                }
            }
            Envelope::Error(error) => match SceneChange::from_code(&error.code) {
                Some(change) => Ok(ExistingConnection::Changed(change)),
                None => Err(self.convert_error(error)),
            },
            _ => Err(SceneTransportError::new(
                codes::INCOMPATIBLE,
                "Modler sent an unexpected frame on an idle scene connection.",
            )),
        }
    }

    fn convert_error(&self, error: ErrorFrame) -> SceneTransportError {
        let mut transport = SceneTransportError::new(error.code, error.message);
        transport.details = error.details;
        transport
    }

    fn terminal(&self, state: &mut ClientState, error: SceneTransportError) -> SceneTransportError {
        state.terminal = Some(error.clone());
        state.connection = None;
        error
    }

    fn end_request(
        &self,
        state: &mut ClientState,
        action: RequestAction,
        envelope: Envelope,
    ) -> SceneTransportError {
        match self.classify_end(envelope) {
            Ok(ExistingConnection::Changed(change)) => self.handle_change(state, action, change),
            Ok(ExistingConnection::Usable) => unreachable!("an end frame cannot keep the socket"),
            Err(error) => self.terminal(state, error),
        }
    }

    /// The interrupted request is never replayed.
    fn handle_change(
        &self,
        state: &mut ClientState,
        action: RequestAction,
        change: SceneChange,
    ) -> SceneTransportError {
        state.recovery = Some(change);
        state.connection = None;
        if action == RequestAction::Apply {
            state.unknown_outcome = true;
            SceneTransportError::new(
                codes::EDIT_OUTCOME_UNKNOWN,
                "The edit may have committed before the scene changed. Inspect a fresh summary or full snapshot, verify the project and the edit outcome, then edit again. Never replay the lost edit.",
            )
        } else {
            change.error()
        }
    }

    fn from_error(&self, state: &mut ClientState, error: ErrorFrame) -> SceneTransportError {
        let converted = SceneTransportError::new(error.code, error.message);
        match converted.code.as_str() {
            codes::INCOMPATIBLE | codes::ACCESS_DENIED | codes::SESSION_ENDED => {
                self.terminal(state, converted)
            }
            _ => converted,
        }
    }

    fn call(
        &self,
        state: &mut ClientState,
        action: RequestAction,
        batch: Option<Map<String, Value>>,
        query: Option<Map<String, Value>>,
        render: Option<Map<String, Value>>,
        export: Option<Map<String, Value>>,
        save: Option<Map<String, Value>>,
        snapshot: Option<Map<String, Value>>,
        new_project: Option<Map<String, Value>>,
        open_project: Option<Map<String, Value>>,
        import_model: Option<Map<String, Value>>,
        insert_component: Option<Map<String, Value>>,
        assign_normal_map: Option<Map<String, Value>>,
    ) -> Result<Value, SceneTransportError> {
        // A bake commit (8ya.2) is a write like Apply: a lost result
        // leaves the outcome unknown until a recovery inspection.
        let bake_commit = action == RequestAction::BakeNormals
            && query
                .as_ref()
                .and_then(|payload| payload.get("action"))
                .and_then(Value::as_str)
                == Some("commit");
        let generated_apply = action == RequestAction::GeneratedComponent
            && query
                .as_ref()
                .and_then(|payload| payload.get("mode"))
                .and_then(Value::as_str)
                == Some("apply");
        let mutation = bake_commit
            || generated_apply
            || matches!(
                action,
                RequestAction::Apply
                    | RequestAction::SaveProject
                    | RequestAction::NewProject
                    | RequestAction::OpenProject
                    | RequestAction::ImportModel
                    | RequestAction::InsertComponent
                    | RequestAction::AssignNormalMap
            );
        let outcome_action = if mutation {
            RequestAction::Apply
        } else {
            action
        };
        if mutation && state.unknown_outcome {
            return Err(SceneTransportError::new(
                codes::EDIT_OUTCOME_UNKNOWN,
                "A previous edit result was lost. Inspect the scene successfully before another edit.",
            ));
        }

        let recovery_inspect =
            action == RequestAction::Inspect && is_recovery_inspection(query.as_ref());
        self.connect(state, recovery_inspect)?;

        state.next_request += 1;
        let request_id = format!("modler-mcp-{}", state.next_request);
        let request = Envelope::Request(RequestFrame {
            id: request_id.clone(),
            action,
            batch: batch.map(RequestPayload::Object),
            query: query.map(RequestPayload::Object),
            render: render.map(RequestPayload::Object),
            export: export.map(RequestPayload::Object),
            save: save.map(RequestPayload::Object),
            snapshot: snapshot.map(RequestPayload::Object),
            new_project: new_project.map(RequestPayload::Object),
            open_project: open_project.map(RequestPayload::Object),
            import_model: import_model.map(RequestPayload::Object),
            insert_component: insert_component.map(RequestPayload::Object),
            assign_normal_map: assign_normal_map.map(RequestPayload::Object),
        });

        // Encoding cannot touch the socket. In particular, an oversized edit
        // was never dispatched and must leave the attachment and revision usable.
        let frame = encode_frame(&request, MAX_REQUEST_BYTES).map_err(|error| match error {
            FrameError::TooLarge { .. } => SceneTransportError::new(
                codes::SCENE_TOO_LARGE,
                "The scene request exceeds the request limit. Split the edit or narrow the query.",
            ),
            _ => SceneTransportError::new(
                codes::INCOMPATIBLE,
                "The scene request could not be encoded.",
            ),
        })?;
        let mut connection = state.connection.take().expect("connected above");
        if let Err(error) = write_frame(&connection.stream, &frame) {
            // The editor may have signaled a lifecycle change after the idle
            // probe and before this write. Preserve the buffered reason.
            match self.probe_stream(&mut connection.stream) {
                Ok(ExistingConnection::Changed(change)) => {
                    return Err(self.handle_change(state, outcome_action, change));
                }
                Err(error) if error.code == codes::ACCESS_DENIED => {
                    return Err(self.terminal(state, error));
                }
                _ => {}
            }
            if !connection.pending {
                return Err(self.handle_change(state, outcome_action, SceneChange::SceneReset));
            }
            let error = self.terminal(
                state,
                SceneTransportError::new(
                    codes::SESSION_ENDED,
                    format!("The Modler connection closed before the request: {error}"),
                ),
            );
            return Err(error);
        }
        if let Err(error) = connection.stream.set_read_timeout(Some(self.call_timeout)) {
            state.connection = Some(connection);
            return Err(io_error(error));
        }

        loop {
            let envelope = match read_envelope(&mut &connection.stream, MAX_RESPONSE_BYTES) {
                Ok(envelope) => envelope,
                Err(modler_scene_ipc::FrameError::Io(error)) if is_timeout(&error) => {
                    // Any action can leave a partial frame or a late app timeout.
                    // The idle probe would treat that error as terminal for the
                    // entire helper. Retire the stream and require a fresh read.
                    if !connection.pending {
                        state.recovery = Some(SceneChange::SceneReset);
                    } else {
                        state.connection = Some(connection);
                    }
                    if mutation {
                        state.unknown_outcome = true;
                        return Err(SceneTransportError::new(
                            codes::EDIT_OUTCOME_UNKNOWN,
                            "The edit may have committed, but Modler did not return a result. Inspect the scene before editing again.",
                        ));
                    }
                    return Err(SceneTransportError::new(
                        codes::TIMEOUT,
                        "Modler did not return a scene result before the deadline. Inspect a fresh summary to check the current project and revision.",
                    ));
                }
                Err(modler_scene_ipc::FrameError::Io(error)) if is_eof(&error) => {
                    if !connection.pending {
                        return Err(self.handle_change(
                            state,
                            outcome_action,
                            SceneChange::SceneReset,
                        ));
                    }
                    let error = self.terminal(
                        state,
                        SceneTransportError::new(
                            codes::SESSION_ENDED,
                            "The Modler scene connection closed. Restart the MCP server to reconnect.",
                        ),
                    );
                    return Err(error);
                }
                Err(error) => {
                    state.connection = Some(connection);
                    return Err(frame_error(error));
                }
            };

            match envelope {
                Envelope::Result(ResultFrame { id, data }) => {
                    if id != request_id {
                        continue;
                    }
                    connection.pending = false;
                    state.connection = Some(connection);
                    // An older desktop may send inspection results up to the
                    // generic native limit. Reject them before publishing a
                    // recovery success or forwarding them to MCP stdio.
                    if action == RequestAction::Inspect
                        && serde_json::to_vec(&data)
                            .is_ok_and(|bytes| bytes.len() > MAX_INSPECTION_RESPONSE_BYTES)
                    {
                        return Err(SceneTransportError::new(
                            codes::SCENE_TOO_LARGE,
                            INSPECTION_TOO_LARGE_MESSAGE,
                        ));
                    }
                    if recovery_inspect {
                        state.unknown_outcome = false;
                        state.recovery = None;
                    }
                    return Ok(Value::Object(data));
                }
                Envelope::Error(error) => {
                    if error.id.as_deref().is_some_and(|id| id != request_id) {
                        continue;
                    }
                    let converted = SceneTransportError::new(error.code, error.message);
                    if let Some(change) = SceneChange::from_code(&converted.code) {
                        return Err(self.handle_change(state, outcome_action, change));
                    }
                    if mutation && converted.code == codes::EDIT_OUTCOME_UNKNOWN {
                        state.unknown_outcome = true;
                    }
                    match converted.code.as_str() {
                        codes::ACCESS_DENIED | codes::SESSION_ENDED => {
                            return Err(self.terminal(state, converted))
                        }
                        _ => {
                            state.connection = Some(connection);
                            return Err(converted);
                        }
                    }
                }
                Envelope::Attachment(attachment) => match attachment.state {
                    AttachmentState::Approved => {
                        connection.pending = false;
                    }
                    AttachmentState::Denied => {
                        let error = self.terminal(
                            state,
                            SceneTransportError::new(
                                codes::ACCESS_DENIED,
                                attachment
                                    .message
                                    .unwrap_or_else(|| "The scene attachment ended.".to_owned()),
                            ),
                        );
                        return Err(error);
                    }
                    AttachmentState::Ended => {
                        return Err(self.end_request(
                            state,
                            outcome_action,
                            Envelope::Attachment(attachment),
                        ));
                    }
                    AttachmentState::Pending => {}
                },
                Envelope::Request(_) | Envelope::Hello(_) => {
                    return Err(self.terminal(
                        state,
                        SceneTransportError::new(
                            codes::INCOMPATIBLE,
                            "Modler sent an unexpected scene frame.",
                        ),
                    ))
                }
            }
        }
    }
}

impl SceneTransport for SocketTransport {
    fn camera_view(
        &self,
        query: Map<String, Value>,
    ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
        Box::pin(async move {
            let mut state = self.state.lock().await;
            self.call(
                &mut state,
                RequestAction::CameraView,
                None,
                Some(query),
                None,
                None,
                None,
                None,
                None,
                None,
                None,
                None,
                None,
            )
        })
    }

    fn inspect(
        &self,
        query: Option<Map<String, Value>>,
    ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
        Box::pin(async move {
            let mut state = self.state.lock().await;
            self.call(
                &mut state,
                RequestAction::Inspect,
                None,
                query,
                None,
                None,
                None,
                None,
                None,
                None,
                None,
                None,
                None,
            )
        })
    }

    fn apply(&self, batch: Value) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
        Box::pin(async move {
            let batch = match batch {
                Value::Object(map) => map,
                other => {
                    return Err(SceneTransportError::new(
                        codes::INCOMPATIBLE,
                        format!(
                            "The MCP edit batch must be an object, got {}",
                            json_kind(&other)
                        ),
                    ))
                }
            };
            let mut state = self.state.lock().await;
            self.call(
                &mut state,
                RequestAction::Apply,
                Some(batch),
                None,
                None,
                None,
                None,
                None,
                None,
                None,
                None,
                None,
                None,
            )
        })
    }

    fn render(&self, request: Value) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
        Box::pin(async move {
            let render = match request {
                Value::Object(map) => map,
                other => {
                    return Err(SceneTransportError::new(
                        codes::INCOMPATIBLE,
                        format!(
                            "The MCP render request must be an object, got {}",
                            json_kind(&other)
                        ),
                    ))
                }
            };
            let mut state = self.state.lock().await;
            self.call(
                &mut state,
                RequestAction::Render,
                None,
                None,
                Some(render),
                None,
                None,
                None,
                None,
                None,
                None,
                None,
                None,
            )
        })
    }

    fn export(&self, request: Value) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
        Box::pin(async move {
            let export = match request {
                Value::Object(map) => map,
                other => {
                    return Err(SceneTransportError::new(
                        codes::INCOMPATIBLE,
                        format!(
                            "The MCP export request must be an object, got {}",
                            json_kind(&other)
                        ),
                    ))
                }
            };
            let mut state = self.state.lock().await;
            self.call(
                &mut state,
                RequestAction::Export,
                None,
                None,
                None,
                Some(export),
                None,
                None,
                None,
                None,
                None,
                None,
                None,
            )
        })
    }

    fn save_project(
        &self,
        request: Value,
    ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
        Box::pin(async move {
            let save = match request {
                Value::Object(map) => map,
                other => {
                    return Err(SceneTransportError::new(
                        codes::INCOMPATIBLE,
                        format!(
                            "The MCP save request must be an object, got {}",
                            json_kind(&other)
                        ),
                    ))
                }
            };
            let mut state = self.state.lock().await;
            self.call(
                &mut state,
                RequestAction::SaveProject,
                None,
                None,
                None,
                None,
                Some(save),
                None,
                None,
                None,
                None,
                None,
                None,
            )
        })
    }

    fn snapshot_project(
        &self,
        request: Value,
    ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
        Box::pin(async move {
            let snapshot = match request {
                Value::Object(map) => map,
                other => {
                    return Err(SceneTransportError::new(
                        codes::INCOMPATIBLE,
                        format!(
                            "The MCP snapshot request must be an object, got {}",
                            json_kind(&other)
                        ),
                    ))
                }
            };
            let mut state = self.state.lock().await;
            self.call(
                &mut state,
                RequestAction::SnapshotProject,
                None,
                None,
                None,
                None,
                None,
                Some(snapshot),
                None,
                None,
                None,
                None,
                None,
            )
        })
    }

    fn new_project(
        &self,
        request: Value,
    ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
        Box::pin(async move {
            let new_project = match request {
                Value::Object(map) => map,
                other => {
                    return Err(SceneTransportError::new(
                        codes::INCOMPATIBLE,
                        format!(
                            "The MCP new project request must be an object, got {}",
                            json_kind(&other)
                        ),
                    ))
                }
            };
            let mut state = self.state.lock().await;
            self.call(
                &mut state,
                RequestAction::NewProject,
                None,
                None,
                None,
                None,
                None,
                None,
                Some(new_project),
                None,
                None,
                None,
                None,
            )
        })
    }

    fn open_project(
        &self,
        request: Value,
    ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
        Box::pin(async move {
            let open_project = match request {
                Value::Object(map) => map,
                other => {
                    return Err(SceneTransportError::new(
                        codes::INCOMPATIBLE,
                        format!(
                            "The MCP open project request must be an object, got {}",
                            json_kind(&other)
                        ),
                    ))
                }
            };
            let mut state = self.state.lock().await;
            self.call(
                &mut state,
                RequestAction::OpenProject,
                None,
                None,
                None,
                None,
                None,
                None,
                None,
                Some(open_project),
                None,
                None,
                None,
            )
        })
    }

    fn import_model(
        &self,
        request: Value,
    ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
        Box::pin(async move {
            let import_model = match request {
                Value::Object(map) => map,
                other => {
                    return Err(SceneTransportError::new(
                        codes::INCOMPATIBLE,
                        format!(
                            "The MCP import model request must be an object, got {}",
                            json_kind(&other)
                        ),
                    ))
                }
            };
            let mut state = self.state.lock().await;
            self.call(
                &mut state,
                RequestAction::ImportModel,
                None,
                None,
                None,
                None,
                None,
                None,
                None,
                None,
                Some(import_model),
                None,
                None,
            )
        })
    }

    fn insert_component(
        &self,
        request: Value,
    ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
        Box::pin(async move {
            let insert_component = match request {
                Value::Object(map) => map,
                other => {
                    return Err(SceneTransportError::new(
                        codes::INCOMPATIBLE,
                        format!(
                            "The MCP insert component request must be an object, got {}",
                            json_kind(&other)
                        ),
                    ))
                }
            };
            let mut state = self.state.lock().await;
            self.call(
                &mut state,
                RequestAction::InsertComponent,
                None,
                None,
                None,
                None,
                None,
                None,
                None,
                None,
                None,
                Some(insert_component),
                None,
            )
        })
    }

    fn generated_component(
        &self,
        request: Value,
    ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
        Box::pin(async move {
            let Value::Object(payload) = request else {
                return Err(SceneTransportError::new(
                    codes::INCOMPATIBLE,
                    "The generated component request must be an object.",
                ));
            };
            let payload = crate::generated_artifact::resolve(payload)
                .map_err(|message| SceneTransportError::new(codes::INCOMPATIBLE, message))?;
            let mut state = self.state.lock().await;
            self.call(
                &mut state,
                RequestAction::GeneratedComponent,
                None,
                Some(payload),
                None,
                None,
                None,
                None,
                None,
                None,
                None,
                None,
                None,
            )
        })
    }

    fn assign_normal_map(
        &self,
        request: Value,
    ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
        Box::pin(async move {
            let assign_normal_map = match request {
                Value::Object(map) => map,
                other => {
                    return Err(SceneTransportError::new(
                        codes::INCOMPATIBLE,
                        format!(
                            "The MCP assign normal map request must be an object, got {}",
                            json_kind(&other)
                        ),
                    ))
                }
            };
            let mut state = self.state.lock().await;
            self.call(
                &mut state,
                RequestAction::AssignNormalMap,
                None,
                None,
                None,
                None,
                None,
                None,
                None,
                None,
                None,
                None,
                Some(assign_normal_map),
            )
        })
    }

    fn bake_surface_normals(
        &self,
        request: Value,
    ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
        Box::pin(async move {
            let bake = match request {
                Value::Object(map) => map,
                other => {
                    return Err(SceneTransportError::new(
                        codes::INCOMPATIBLE,
                        format!(
                            "The MCP bake request must be an object, got {}",
                            json_kind(&other)
                        ),
                    ))
                }
            };
            let mut state = self.state.lock().await;
            // A bake commit is a write: it must wait for the same
            // recovery inspection as a lost apply outcome (8ya.2).
            let is_commit = bake.get("action").and_then(Value::as_str) == Some("commit");
            if is_commit && state.unknown_outcome {
                return Err(SceneTransportError::new(
                    codes::EDIT_OUTCOME_UNKNOWN,
                    "A previous edit result was lost. Inspect the scene successfully before another edit.",
                ));
            }
            self.call(
                &mut state,
                RequestAction::BakeNormals,
                None,
                Some(bake),
                None,
                None,
                None,
                None,
                None,
                None,
                None,
                None,
                None,
            )
        })
    }
}

fn json_kind(value: &Value) -> &'static str {
    match value {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

const ABSENT_MESSAGE: &str = "Modler is not running. Open a project to use scene tools.";
const ACCESS_DENIED_MESSAGE: &str = "Local Modler socket access was denied. The host may be blocking local IPC; check the host's local IPC/sandbox permissions and retry.";

/// Classify a failed `UnixStream::connect` without leaking the endpoint
/// path or the raw OS error. Absent/refused endpoints keep the existing
/// retryable `app-unavailable` no-listener report. An OS-denied connect
/// (`PermissionDenied`, e.g. EPERM from a host sandbox) is not absence:
/// it stays retryable `app-unavailable` (never the terminal
/// `access-denied` reserved for an explicit editor Disconnect) but says
/// access was denied and points at host local IPC/sandbox permissions.
fn connect_error(error: &io::Error) -> SceneTransportError {
    if is_access_denied(error) {
        return SceneTransportError::new(codes::APP_UNAVAILABLE, ACCESS_DENIED_MESSAGE);
    }
    if is_absent(error) {
        return SceneTransportError::new(codes::APP_UNAVAILABLE, ABSENT_MESSAGE);
    }
    SceneTransportError::new(
        codes::APP_UNAVAILABLE,
        format!("Could not connect to Modler: {error}"),
    )
}

fn is_absent(error: &io::Error) -> bool {
    matches!(
        error.kind(),
        io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused
    )
}

fn is_access_denied(error: &io::Error) -> bool {
    error.kind() == io::ErrorKind::PermissionDenied
}

fn is_timeout(error: &io::Error) -> bool {
    matches!(
        error.kind(),
        io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
    )
}

fn is_eof(error: &io::Error) -> bool {
    matches!(
        error.kind(),
        io::ErrorKind::UnexpectedEof
            | io::ErrorKind::ConnectionReset
            | io::ErrorKind::BrokenPipe
            | io::ErrorKind::NotConnected
    )
}

fn probe_closed() -> SceneTransportError {
    SceneChange::SceneReset.error()
}

fn io_error(error: io::Error) -> SceneTransportError {
    SceneTransportError::new(codes::SESSION_ENDED, format!("Scene I/O failed: {error}"))
}

fn frame_error(error: modler_scene_ipc::FrameError) -> SceneTransportError {
    match error {
        modler_scene_ipc::FrameError::TooLarge { .. } => SceneTransportError::new(
            codes::SCENE_TOO_LARGE,
            "The scene response exceeds the response bound.",
        ),
        other => SceneTransportError::new(
            codes::INCOMPATIBLE,
            format!("The scene response was invalid: {other}"),
        ),
    }
}

fn write_envelope(stream: &UnixStream, envelope: &Envelope) -> io::Result<()> {
    let frame = encode_frame(envelope, MAX_REQUEST_BYTES)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error.to_string()))?;
    write_frame(stream, &frame)
}

fn write_frame(stream: &UnixStream, frame: &[u8]) -> io::Result<()> {
    let mut writer = stream;
    writer.write_all(frame)?;
    writer.flush()
}

#[cfg(test)]
mod tests {
    use super::*;
    use modler_scene_ipc::endpoint::{ensure_private_dir, set_socket_owner_only};
    use modler_scene_ipc::AttachmentFrame;
    use std::os::unix::net::UnixListener;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::{Arc, Mutex};

    static COUNTER: AtomicU64 = AtomicU64::new(0);

    struct EndpointFixture {
        dir: PathBuf,
        path: PathBuf,
    }

    impl EndpointFixture {
        fn new() -> Self {
            // sockaddr_un is short on macOS; use a deliberately short runtime
            // directory. The test source itself stays in the repository.
            let base = PathBuf::from("/tmp/modler-mcp-tests");
            std::fs::create_dir_all(&base).unwrap();
            let dir = base.join(format!(
                "{}-{}",
                std::process::id(),
                COUNTER.fetch_add(1, Ordering::SeqCst)
            ));
            ensure_private_dir(&dir).unwrap();
            let path = dir.join("scene-v1.sock");
            Self { dir, path }
        }
    }

    impl Drop for EndpointFixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    fn listener(path: &Path) -> UnixListener {
        let listener = UnixListener::bind(path).unwrap();
        set_socket_owner_only(path).unwrap();
        listener
    }

    fn spawn_server<F>(listener: UnixListener, mut handler: F) -> std::thread::JoinHandle<()>
    where
        F: FnMut(&mut UnixStream, RequestFrame) -> bool + Send + 'static,
    {
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let hello = read_envelope(&mut stream, MAX_REQUEST_BYTES).unwrap();
            let Envelope::Hello(hello) = hello else {
                panic!("expected hello");
            };
            assert_eq!(hello.version, PROTOCOL_VERSION);
            write_envelope(
                &mut stream,
                &Envelope::Attachment(AttachmentFrame {
                    state: AttachmentState::Pending,
                    attachment_id: "attachment-1".to_owned(),
                    code: Some(codes::APPROVAL_REQUIRED.to_owned()),
                    message: None,
                }),
            )
            .unwrap();
            while let Ok(envelope) = read_envelope(&mut stream, MAX_REQUEST_BYTES) {
                let Envelope::Request(request) = envelope else {
                    break;
                };
                if !handler(&mut stream, request) {
                    break;
                }
            }
        })
    }

    fn transport(path: &Path) -> SocketTransport {
        SocketTransport::with_timeouts(path, Duration::from_millis(100), Duration::from_millis(200))
    }

    #[tokio::test]
    async fn ticket_is_sent_only_in_the_hello_and_retries_after_starting() {
        let fixture = EndpointFixture::new();
        let listener = listener(&fixture.path);
        let server = std::thread::spawn(move || {
            let (mut first, _) = listener.accept().unwrap();
            let Envelope::Hello(hello) = read_envelope(&mut first, MAX_REQUEST_BYTES).unwrap()
            else {
                panic!("expected hello");
            };
            assert_eq!(hello.attach_ticket.as_deref(), Some("ticket-1"));
            write_envelope(
                &mut first,
                &Envelope::Error(ErrorFrame {
                    id: None,
                    code: codes::AGENT_STARTING.to_owned(),
                    message: "The in-app agent session is still starting.".to_owned(),
                    details: None,
                }),
            )
            .unwrap();
            drop(first);

            let (mut second, _) = listener.accept().unwrap();
            let Envelope::Hello(hello) = read_envelope(&mut second, MAX_REQUEST_BYTES).unwrap()
            else {
                panic!("expected hello");
            };
            assert_eq!(hello.attach_ticket.as_deref(), Some("ticket-1"));
            write_envelope(
                &mut second,
                &Envelope::Attachment(AttachmentFrame {
                    state: AttachmentState::Approved,
                    attachment_id: "attachment-ticket".to_owned(),
                    code: None,
                    message: None,
                }),
            )
            .unwrap();
            let Envelope::Request(request) = read_envelope(&mut second, MAX_REQUEST_BYTES).unwrap()
            else {
                panic!("expected request");
            };
            write_envelope(
                &mut second,
                &Envelope::Result(ResultFrame {
                    id: request.id,
                    data: Map::from_iter([("revision".to_owned(), Value::from(4))]),
                }),
            )
            .unwrap();
        });

        let transport = transport(&fixture.path).with_attach_ticket(Some("ticket-1".to_owned()));
        let error = transport.inspect(None).await.unwrap_err();
        assert_eq!(error.code, codes::AGENT_STARTING);
        let inspected = transport.inspect(None).await.unwrap();
        assert_eq!(inspected["revision"], 4);
        server.join().unwrap();
    }

    #[tokio::test]
    async fn delegated_hello_and_typed_ownership_errors_preserve_the_connection() {
        let fixture = EndpointFixture::new();
        let listener = listener(&fixture.path);
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let Envelope::Hello(hello) = read_envelope(&mut stream, MAX_REQUEST_BYTES).unwrap()
            else {
                panic!("expected hello");
            };
            let delegation = hello.delegation.expect("delegated hello");
            assert_eq!(delegation.run_id, "run-1");
            assert_eq!(delegation.specialist_id, "blockout-a");
            assert_eq!(delegation.role, modler_scene_ipc::DelegationRole::Blockout);
            write_envelope(
                &mut stream,
                &Envelope::Attachment(AttachmentFrame {
                    state: AttachmentState::Approved,
                    attachment_id: "attachment-delegated".to_owned(),
                    code: None,
                    message: None,
                }),
            )
            .unwrap();
            let Envelope::Request(first) = read_envelope(&mut stream, MAX_REQUEST_BYTES).unwrap()
            else {
                panic!("expected first apply");
            };
            assert_eq!(first.action, RequestAction::Apply);
            write_envelope(
                &mut stream,
                &Envelope::Error(ErrorFrame {
                    id: Some(first.id),
                    code: codes::WRITE_OWNERSHIP_CONFLICT.to_owned(),
                    message: "Another delegated specialist owns writes.".to_owned(),
                    details: None,
                }),
            )
            .unwrap();
            let Envelope::Request(second) = read_envelope(&mut stream, MAX_REQUEST_BYTES).unwrap()
            else {
                panic!("expected second apply");
            };
            write_envelope(
                &mut stream,
                &Envelope::Result(ResultFrame {
                    id: second.id,
                    data: Map::from_iter([
                        ("ok".to_owned(), Value::Bool(true)),
                        ("revision".to_owned(), Value::from(8)),
                    ]),
                }),
            )
            .unwrap();
        });

        let transport = transport(&fixture.path).with_delegation(Some(DelegationFrame {
            version: modler_scene_ipc::DELEGATION_VERSION,
            run_id: "run-1".to_owned(),
            specialist_id: "blockout-a".to_owned(),
            role: modler_scene_ipc::DelegationRole::Blockout,
        }));
        let batch = Value::Object(Map::from_iter([
            ("dslVersion".to_owned(), Value::from(1)),
            ("baseRevision".to_owned(), Value::from(7)),
        ]));
        let conflict = transport.apply(batch.clone()).await.unwrap_err();
        assert_eq!(conflict.code, codes::WRITE_OWNERSHIP_CONFLICT);
        let applied = transport.apply(batch).await.unwrap();
        assert_eq!(applied["revision"], 8);
        server.join().unwrap();
    }

    #[tokio::test]
    async fn absent_app_reports_app_unavailable_and_can_retry_later() {
        let fixture = EndpointFixture::new();
        let transport = transport(&fixture.path);
        let error = transport.inspect(None).await.unwrap_err();
        assert_eq!(error.code, codes::APP_UNAVAILABLE);

        let listener = listener(&fixture.path);
        let server = spawn_server(listener, |stream, _request| {
            write_envelope(
                stream,
                &Envelope::Result(ResultFrame {
                    id: "modler-mcp-1".to_owned(),
                    data: Map::from_iter([("revision".to_owned(), Value::from(3))]),
                }),
            )
            .unwrap();
            false
        });
        let inspected = transport.inspect(None).await.unwrap();
        assert_eq!(inspected["revision"], 3);
        server.join().unwrap();
    }

    #[test]
    fn connect_error_classifies_denied_separately_from_absent_and_refused() {
        // Raw OS text may carry a path; classification must never echo it.
        let denied = io::Error::new(
            io::ErrorKind::PermissionDenied,
            "Operation not permitted at /secret/user/scene.sock",
        );
        assert!(is_access_denied(&denied));
        assert!(!is_absent(&denied));
        let error = connect_error(&denied);
        assert_eq!(error.code, codes::APP_UNAVAILABLE);
        assert_ne!(error.code, codes::ACCESS_DENIED);
        assert!(error.message.contains("access was denied"), "{error:?}");
        assert!(error.message.contains("local IPC"), "{error:?}");
        assert!(error.message.contains("sandbox permissions"), "{error:?}");
        assert!(!error.message.contains("not running"), "{error:?}");
        assert!(!error.message.contains("/secret"), "{error:?}");
        assert!(!error.message.contains("scene.sock"), "{error:?}");

        for kind in [io::ErrorKind::NotFound, io::ErrorKind::ConnectionRefused] {
            let absent = io::Error::new(kind, "missing at /secret/user/scene.sock");
            assert!(is_absent(&absent), "{kind:?}");
            assert!(!is_access_denied(&absent), "{kind:?}");
            let error = connect_error(&absent);
            assert_eq!(error.code, codes::APP_UNAVAILABLE, "{kind:?}");
            assert_eq!(error.message, ABSENT_MESSAGE, "{kind:?}");
            assert!(!error.message.contains("/secret"), "{kind:?}");
        }
    }

    #[tokio::test]
    async fn refused_endpoint_reports_not_running_and_can_retry() {
        let fixture = EndpointFixture::new();
        // Bind then drop the listener: the socket file stays but refuses.
        drop(listener(&fixture.path));
        let transport = transport(&fixture.path);
        for _ in 0..2 {
            let error = transport.inspect(None).await.unwrap_err();
            assert_eq!(error.code, codes::APP_UNAVAILABLE);
            assert_eq!(error.message, ABSENT_MESSAGE);
        }
    }

    #[tokio::test]
    async fn os_denied_endpoint_reports_denied_access_not_absence() {
        use std::os::unix::fs::PermissionsExt;
        let fixture = EndpointFixture::new();
        drop(listener(&fixture.path));
        // A directory without execute permission makes connect fail with
        // EACCES (Rust PermissionDenied) for the same user. Where the
        // platform/user ignores directory permissions (e.g. root), the
        // raw probe cannot produce PermissionDenied and this integration
        // case is not applicable; the pure classifier test above covers it.
        std::fs::set_permissions(&fixture.dir, std::fs::Permissions::from_mode(0o000)).unwrap();
        let probe = UnixStream::connect(&fixture.path);
        let applicable = matches!(&probe, Err(error) if is_access_denied(error));
        let result = if applicable {
            Some(transport(&fixture.path).inspect(None).await)
        } else {
            None
        };
        std::fs::set_permissions(&fixture.dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        drop(probe);
        let Some(result) = result else {
            return;
        };
        let error = result.unwrap_err();
        assert_eq!(error.code, codes::APP_UNAVAILABLE);
        assert_ne!(error.code, codes::ACCESS_DENIED);
        assert_eq!(error.message, ACCESS_DENIED_MESSAGE);
        assert!(!error.message.contains("not running"));
    }

    #[tokio::test]
    async fn pending_call_returns_approval_required_without_queueing() {
        let fixture = EndpointFixture::new();
        let listener = listener(&fixture.path);
        let seen = Arc::new(Mutex::new(Vec::new()));
        let seen_by_server = seen.clone();
        let server = spawn_server(listener, move |stream, request| {
            seen_by_server.lock().unwrap().push(request.id.clone());
            if seen_by_server.lock().unwrap().len() == 1 {
                write_envelope(
                    stream,
                    &Envelope::Error(ErrorFrame {
                        id: Some(request.id),
                        code: codes::APPROVAL_REQUIRED.to_owned(),
                        message: "Approve this connection in Modler".to_owned(),
                        details: None,
                    }),
                )
                .unwrap();
                return true;
            }
            write_envelope(
                stream,
                &Envelope::Result(ResultFrame {
                    id: request.id,
                    data: Map::from_iter([("revision".to_owned(), Value::from(7))]),
                }),
            )
            .unwrap();
            false
        });

        let transport = transport(&fixture.path);
        let error = transport.inspect(None).await.unwrap_err();
        assert_eq!(error.code, codes::APPROVAL_REQUIRED);
        assert_eq!(seen.lock().unwrap().len(), 1);
        let inspected = transport.inspect(None).await.unwrap();
        assert_eq!(inspected["revision"], 7);
        assert_eq!(seen.lock().unwrap().len(), 2);
        server.join().unwrap();
    }

    #[tokio::test]
    async fn version_mismatch_is_terminal_and_does_not_retry() {
        let fixture = EndpointFixture::new();
        let listener = listener(&fixture.path);
        let accepts = Arc::new(AtomicU64::new(0));
        let accepts_by_server = accepts.clone();
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            accepts_by_server.fetch_add(1, Ordering::SeqCst);
            let _ = read_envelope(&mut stream, MAX_REQUEST_BYTES).unwrap();
            write_envelope(
                &mut stream,
                &Envelope::Error(ErrorFrame {
                    id: None,
                    code: codes::INCOMPATIBLE.to_owned(),
                    message: "unsupported scene protocol".to_owned(),
                    details: None,
                }),
            )
            .unwrap();
        });

        let transport = transport(&fixture.path);
        assert_eq!(
            transport.inspect(None).await.unwrap_err().code,
            codes::INCOMPATIBLE
        );
        assert_eq!(
            transport.inspect(None).await.unwrap_err().code,
            codes::INCOMPATIBLE
        );
        std::thread::sleep(Duration::from_millis(30));
        assert_eq!(accepts.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn timed_out_apply_is_unknown_until_inspection_succeeds() {
        let fixture = EndpointFixture::new();
        let listener = listener(&fixture.path);
        let applies = Arc::new(AtomicU64::new(0));
        let applies_by_server = applies.clone();
        let server = spawn_server(listener, move |stream, request| match request.action {
            RequestAction::Apply => {
                applies_by_server.fetch_add(1, Ordering::SeqCst);
                std::thread::sleep(Duration::from_millis(80));
                true
            }
            RequestAction::Inspect => {
                write_envelope(
                    stream,
                    &Envelope::Result(ResultFrame {
                        id: request.id,
                        data: Map::from_iter([("revision".to_owned(), Value::from(8))]),
                    }),
                )
                .unwrap();
                false
            }
            RequestAction::Render => panic!("unexpected render request"),
            RequestAction::Export => panic!("unexpected export request"),
            RequestAction::SaveProject => panic!("unexpected save request"),
            RequestAction::SnapshotProject => panic!("unexpected snapshot request"),
            RequestAction::NewProject => panic!("unexpected new project request"),
            RequestAction::OpenProject => panic!("unexpected open project request"),
            RequestAction::ImportModel => panic!("unexpected import model request"),
            RequestAction::InsertComponent => panic!("unexpected insert component request"),
            RequestAction::GeneratedComponent => panic!("unexpected generated component request"),
            RequestAction::AssignNormalMap => panic!("unexpected assign normal map request"),
            RequestAction::CameraView => panic!("unexpected camera view request"),
            RequestAction::BakeNormals => panic!("unexpected bake request"),
        });

        let transport = SocketTransport::with_timeouts(
            &fixture.path,
            Duration::from_millis(100),
            Duration::from_millis(30),
        );
        let mut batch = Map::new();
        batch.insert("dslVersion".to_owned(), Value::from(1));
        let error = transport
            .apply(Value::Object(batch.clone()))
            .await
            .unwrap_err();
        assert_eq!(error.code, codes::EDIT_OUTCOME_UNKNOWN);

        // The client refuses another edit locally; the server never sees it.
        assert_eq!(
            transport
                .apply(Value::Object(batch.clone()))
                .await
                .unwrap_err()
                .code,
            codes::EDIT_OUTCOME_UNKNOWN
        );
        assert_eq!(applies.load(Ordering::SeqCst), 1);

        std::thread::sleep(Duration::from_millis(100));
        let inspected = transport.inspect(None).await.unwrap();
        assert_eq!(inspected["revision"], 8);
        server.join().unwrap();
    }

    #[tokio::test]
    async fn weld_apply_lost_response_is_unknown_and_never_blindly_retried() {
        let fixture = EndpointFixture::new();
        let listener = listener(&fixture.path);
        let applies = Arc::new(AtomicU64::new(0));
        let applies_by_server = applies.clone();
        let server = spawn_server(listener, move |stream, request| match request.action {
            RequestAction::Apply => {
                applies_by_server.fetch_add(1, Ordering::SeqCst);
                // The weld-parts batch is forwarded unchanged.
                let batch = match &request.batch {
                    Some(RequestPayload::Object(batch)) => batch,
                    other => panic!("expected object batch, got {other:?}"),
                };
                assert_eq!(batch["commands"][0]["type"], "weld-parts");
                assert_eq!(batch["commands"][0]["destinationId"], "part-camper-saddle");
                // Simulate a lost reply: the worker outlives the call deadline.
                std::thread::sleep(Duration::from_millis(80));
                true
            }
            RequestAction::Inspect => {
                write_envelope(
                    stream,
                    &Envelope::Result(ResultFrame {
                        id: request.id,
                        data: Map::from_iter([("revision".to_owned(), Value::from(8))]),
                    }),
                )
                .unwrap();
                false
            }
            RequestAction::Render => panic!("unexpected render request"),
            RequestAction::Export => panic!("unexpected export request"),
            RequestAction::SaveProject => panic!("unexpected save request"),
            RequestAction::SnapshotProject => panic!("unexpected snapshot request"),
            RequestAction::NewProject => panic!("unexpected new project request"),
            RequestAction::OpenProject => panic!("unexpected open project request"),
            RequestAction::ImportModel => panic!("unexpected import model request"),
            RequestAction::InsertComponent => panic!("unexpected insert component request"),
            RequestAction::GeneratedComponent => panic!("unexpected generated component request"),
            RequestAction::AssignNormalMap => panic!("unexpected assign normal map request"),
            RequestAction::CameraView => panic!("unexpected camera view request"),
            RequestAction::BakeNormals => panic!("unexpected bake request"),
        });

        let transport = SocketTransport::with_timeouts(
            &fixture.path,
            Duration::from_millis(100),
            Duration::from_millis(30),
        );
        let batch = serde_json::json!({
            "dslVersion": 1,
            "baseRevision": 7,
            "commands": [{
                "type": "weld-parts",
                "partIds": ["part-camper-saddle", "part-camper-seat-back"],
                "destinationId": "part-camper-saddle"
            }]
        });
        let batch = match batch {
            Value::Object(map) => map,
            other => panic!("expected object batch, got {other:?}"),
        };
        assert_eq!(
            transport
                .apply(Value::Object(batch.clone()))
                .await
                .unwrap_err()
                .code,
            codes::EDIT_OUTCOME_UNKNOWN
        );

        // No blind retry: the second edit is refused locally and the
        // server never sees it.
        assert_eq!(
            transport
                .apply(Value::Object(batch))
                .await
                .unwrap_err()
                .code,
            codes::EDIT_OUTCOME_UNKNOWN
        );
        assert_eq!(applies.load(Ordering::SeqCst), 1);

        std::thread::sleep(Duration::from_millis(100));
        let inspected = transport.inspect(None).await.unwrap();
        assert_eq!(inspected["revision"], 8);
        server.join().unwrap();
    }

    #[tokio::test]
    async fn detail_inspection_is_forwarded_but_cannot_clear_an_unknown_edit() {
        let fixture = EndpointFixture::new();
        let listener = listener(&fixture.path);
        let applies = Arc::new(AtomicU64::new(0));
        let applies_by_server = applies.clone();
        let server = spawn_server(listener, move |stream, request| match request.action {
            RequestAction::Apply => {
                assert!(request.query.is_none(), "apply must omit the query");
                assert!(matches!(request.batch, Some(RequestPayload::Object(_))));
                let count = applies_by_server.fetch_add(1, Ordering::SeqCst);
                if count == 0 {
                    std::thread::sleep(Duration::from_millis(300));
                    return true;
                }
                write_envelope(
                    stream,
                    &Envelope::Result(ResultFrame {
                        id: request.id,
                        data: Map::from_iter([("ok".to_owned(), Value::Bool(true))]),
                    }),
                )
                .unwrap();
                false
            }
            RequestAction::Inspect => {
                if let Some(RequestPayload::Object(query)) = request.query {
                    assert_eq!(query["kind"], "keys");
                    assert_eq!(query["clipId"], "clip-a");
                }
                write_envelope(
                    stream,
                    &Envelope::Result(ResultFrame {
                        id: request.id,
                        data: Map::from_iter([("revision".to_owned(), Value::from(8))]),
                    }),
                )
                .unwrap();
                true
            }
            RequestAction::Render => panic!("unexpected render request"),
            RequestAction::Export => panic!("unexpected export request"),
            RequestAction::SaveProject => panic!("unexpected save request"),
            RequestAction::SnapshotProject => panic!("unexpected snapshot request"),
            RequestAction::NewProject => panic!("unexpected new project request"),
            RequestAction::OpenProject => panic!("unexpected open project request"),
            RequestAction::ImportModel => panic!("unexpected import model request"),
            RequestAction::InsertComponent => panic!("unexpected insert component request"),
            RequestAction::GeneratedComponent => panic!("unexpected generated component request"),
            RequestAction::AssignNormalMap => panic!("unexpected assign normal map request"),
            RequestAction::CameraView => panic!("unexpected camera view request"),
            RequestAction::BakeNormals => panic!("unexpected bake request"),
        });

        let transport = SocketTransport::with_timeouts(
            &fixture.path,
            Duration::from_millis(100),
            Duration::from_millis(200),
        );
        let mut batch = Map::new();
        batch.insert("dslVersion".to_owned(), Value::from(1));

        assert_eq!(
            transport
                .apply(Value::Object(batch.clone()))
                .await
                .unwrap_err()
                .code,
            codes::EDIT_OUTCOME_UNKNOWN
        );

        let query = Map::from_iter([
            ("kind".to_owned(), Value::String("keys".to_owned())),
            ("clipId".to_owned(), Value::String("clip-a".to_owned())),
        ]);
        let detail = transport.inspect(Some(query)).await.unwrap();
        assert_eq!(detail["revision"], 8);

        // A successful detail read is read-only and does not release the barrier.
        assert_eq!(
            transport
                .apply(Value::Object(batch.clone()))
                .await
                .unwrap_err()
                .code,
            codes::EDIT_OUTCOME_UNKNOWN
        );
        assert_eq!(applies.load(Ordering::SeqCst), 1);

        transport.inspect(None).await.unwrap();
        let applied = transport.apply(Value::Object(batch)).await.unwrap();
        assert_eq!(applied["ok"], true);
        assert_eq!(applies.load(Ordering::SeqCst), 2);
        server.join().unwrap();
    }

    #[tokio::test]
    async fn recovery_pair_disconnect_stays_terminal() {
        let transport = transport(Path::new("/unused"));
        let (stream, mut peer) = UnixStream::pair().unwrap();
        transport.state.lock().await.connection = Some(Connection {
            stream,
            pending: false,
        });
        write_envelope(
            &mut peer,
            &Envelope::Attachment(AttachmentFrame {
                state: AttachmentState::Ended,
                attachment_id: "previous".to_owned(),
                code: Some(codes::ACCESS_DENIED.to_owned()),
                message: None,
            }),
        )
        .unwrap();
        for _ in 0..2 {
            assert_eq!(
                transport.inspect(None).await.unwrap_err().code,
                codes::ACCESS_DENIED
            );
        }
    }

    #[tokio::test]
    async fn recovery_pair_idle_eof_blocks_writes_until_fresh_inspection() {
        let transport = transport(Path::new("/unused"));
        let (stream, peer) = UnixStream::pair().unwrap();
        transport.state.lock().await.connection = Some(Connection {
            stream,
            pending: false,
        });
        drop(peer);
        let failure = transport
            .apply(Value::Object(Map::new()))
            .await
            .unwrap_err();
        assert_eq!(failure.code, codes::SCENE_RESET);
        assert!(transport.state.lock().await.terminal.is_none());
        assert!(transport.state.lock().await.connection.is_none());
    }

    #[tokio::test]
    async fn recovery_pair_timeout_drops_late_reply_and_requires_summary() {
        let transport = SocketTransport::with_timeouts(
            "/unused",
            Duration::from_millis(100),
            Duration::from_millis(20),
        );
        let (stream, mut peer) = UnixStream::pair().unwrap();
        transport.state.lock().await.connection = Some(Connection {
            stream,
            pending: false,
        });
        assert_eq!(
            transport.inspect(None).await.unwrap_err().code,
            codes::TIMEOUT
        );
        let Envelope::Request(request) = read_envelope(&mut peer, MAX_REQUEST_BYTES).unwrap()
        else {
            panic!()
        };
        assert!(write_envelope(
            &mut peer,
            &Envelope::Result(ResultFrame {
                id: request.id,
                data: Map::new(),
            })
        )
        .is_err());
        let details = Map::from_iter([("kind".to_owned(), Value::from("parts"))]);
        assert_eq!(
            transport.inspect(Some(details)).await.unwrap_err().code,
            codes::SCENE_RESET
        );

        assert_summary_recovers(&transport).await;
    }

    async fn assert_summary_recovers(transport: &SocketTransport) {
        // Simulate the new, approved attachment without binding a filesystem socket.
        let (stream, mut peer) = UnixStream::pair().unwrap();
        transport.state.lock().await.connection = Some(Connection {
            stream,
            pending: false,
        });
        let server = std::thread::spawn(move || {
            let Envelope::Request(request) = read_envelope(&mut peer, MAX_REQUEST_BYTES).unwrap()
            else {
                panic!()
            };
            assert_eq!(request.action, RequestAction::Inspect);
            let data = Map::from_iter([("revision".to_owned(), Value::from(42))]);
            write_envelope(
                &mut peer,
                &Envelope::Result(ResultFrame {
                    id: request.id,
                    data,
                }),
            )
            .unwrap();
        });
        let summary = Map::from_iter([("kind".to_owned(), Value::from("summary"))]);
        assert_eq!(
            transport.inspect(Some(summary)).await.unwrap()["revision"],
            42
        );
        assert!(transport.state.lock().await.recovery.is_none());
        server.join().unwrap();
    }

    #[tokio::test]
    async fn recovery_pair_late_render_timeout_cannot_poison_subsequent_inspections() {
        let transport = SocketTransport::with_timeouts(
            "/unused",
            Duration::from_millis(100),
            Duration::from_millis(20),
        );
        let (stream, mut peer) = UnixStream::pair().unwrap();
        transport.state.lock().await.connection = Some(Connection {
            stream,
            pending: false,
        });
        let error = transport
            .render(Value::Object(Map::new()))
            .await
            .unwrap_err();
        assert_eq!(error.code, codes::TIMEOUT);
        let Envelope::Request(request) = read_envelope(&mut peer, MAX_REQUEST_BYTES).unwrap()
        else {
            panic!("expected render request");
        };
        assert_eq!(request.action, RequestAction::Render);
        // The app and helper both have ten-second deadlines. Simulate the app
        // sending its timeout just after the helper stopped waiting.
        let late = write_envelope(
            &peer,
            &Envelope::Error(ErrorFrame {
                id: Some(request.id),
                code: codes::TIMEOUT.to_owned(),
                message: "The app did not return a scene result before the deadline.".to_owned(),
                details: None,
            }),
        );
        drop(peer);
        let blocked = transport
            .apply(Value::Object(Map::new()))
            .await
            .unwrap_err();
        assert_eq!(blocked.code, codes::SCENE_RESET);
        assert!(late.is_err());
        assert!(transport.state.lock().await.terminal.is_none());

        assert_summary_recovers(&transport).await;
    }

    #[tokio::test]
    async fn recovery_pair_lost_write_never_replays() {
        let transport = transport(Path::new("/unused"));
        let (stream, mut peer) = UnixStream::pair().unwrap();
        transport.state.lock().await.connection = Some(Connection {
            stream,
            pending: false,
        });
        let server = std::thread::spawn(move || {
            assert!(matches!(
                read_envelope(&mut peer, MAX_REQUEST_BYTES),
                Ok(Envelope::Request(_))
            ));
        });
        for _ in 0..2 {
            assert_eq!(
                transport
                    .apply(Value::Object(Map::new()))
                    .await
                    .unwrap_err()
                    .code,
                codes::EDIT_OUTCOME_UNKNOWN
            );
        }
        server.join().unwrap();
    }

    #[tokio::test]
    async fn generated_preflight_is_read_only_and_lost_apply_is_never_replayed() {
        let transport = transport(Path::new("/unused"));
        let (stream, mut peer) = UnixStream::pair().unwrap();
        transport.state.lock().await.connection = Some(Connection {
            stream,
            pending: false,
        });
        let server = std::thread::spawn(move || {
            let Envelope::Request(preflight) = read_envelope(&mut peer, MAX_REQUEST_BYTES).unwrap()
            else {
                panic!("preflight frame")
            };
            assert_eq!(preflight.action, RequestAction::GeneratedComponent);
            assert_eq!(
                preflight
                    .query
                    .as_ref()
                    .and_then(RequestPayload::as_object)
                    .unwrap()
                    .get("mode")
                    .and_then(Value::as_str),
                Some("preflight")
            );
            write_envelope(
                &mut peer,
                &Envelope::Result(ResultFrame {
                    id: preflight.id,
                    data: Map::from_iter([("ok".into(), Value::Bool(true))]),
                }),
            )
            .unwrap();
            let Envelope::Request(apply) = read_envelope(&mut peer, MAX_REQUEST_BYTES).unwrap()
            else {
                panic!("apply frame")
            };
            assert_eq!(apply.action, RequestAction::GeneratedComponent);
            assert_eq!(
                apply
                    .query
                    .as_ref()
                    .and_then(RequestPayload::as_object)
                    .unwrap()
                    .get("mode")
                    .and_then(Value::as_str),
                Some("apply")
            );
            // Drop the acknowledgement after the editor may have committed.
        });
        let call = |mode: &'static str| {
            let transport = &transport;
            async move {
                let query = Map::from_iter([("mode".into(), Value::String(mode.into()))]);
                let mut state = transport.state.lock().await;
                transport.call(
                    &mut state,
                    RequestAction::GeneratedComponent,
                    None,
                    Some(query),
                    None,
                    None,
                    None,
                    None,
                    None,
                    None,
                    None,
                    None,
                    None,
                )
            }
        };
        assert_eq!(call("preflight").await.unwrap()["ok"], true);
        let lost = call("apply").await.unwrap_err();
        assert_eq!(lost.code, codes::EDIT_OUTCOME_UNKNOWN);
        let blocked = call("apply").await.unwrap_err();
        assert_eq!(blocked.code, codes::EDIT_OUTCOME_UNKNOWN);
        server.join().unwrap();
    }

    #[tokio::test]
    async fn connection_eof_is_terminal_and_never_reopens_the_prompt() {
        let fixture = EndpointFixture::new();
        let listener = listener(&fixture.path);
        let accepts = Arc::new(AtomicU64::new(0));
        let accepts_by_server = accepts.clone();
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            accepts_by_server.fetch_add(1, Ordering::SeqCst);
            let _ = read_envelope(&mut stream, MAX_REQUEST_BYTES).unwrap();
            write_envelope(
                &mut stream,
                &Envelope::Attachment(AttachmentFrame {
                    state: AttachmentState::Pending,
                    attachment_id: "attachment-1".to_owned(),
                    code: None,
                    message: None,
                }),
            )
            .unwrap();
            // Drop without answering the first request, simulating revoke.
        });

        let transport = transport(&fixture.path);
        let error = transport.inspect(None).await.unwrap_err();
        assert_eq!(error.code, codes::SESSION_ENDED);
        let second = transport.inspect(None).await.unwrap_err();
        assert_eq!(second.code, error.code);
        std::thread::sleep(Duration::from_millis(30));
        assert_eq!(accepts.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn render_is_forwarded_on_the_pinned_action() {
        let fixture = EndpointFixture::new();
        let listener = listener(&fixture.path);
        let seen = Arc::new(Mutex::new(None));
        let seen_by_server = seen.clone();
        let server = spawn_server(listener, move |stream, request| {
            assert_eq!(request.action, RequestAction::Render);
            assert!(request.batch.is_none());
            assert!(request.query.is_none());
            if let Some(RequestPayload::Object(render)) = request.render {
                *seen_by_server.lock().unwrap() = Some(render);
            }
            write_envelope(
                stream,
                &Envelope::Result(ResultFrame {
                    id: request.id,
                    data: Map::from_iter([
                        ("ok".to_owned(), Value::Bool(true)),
                        ("revision".to_owned(), Value::from(7)),
                        ("width".to_owned(), Value::from(16)),
                        ("height".to_owned(), Value::from(16)),
                        ("png".to_owned(), Value::String("iVBORw0KGgo=".to_owned())),
                    ]),
                }),
            )
            .unwrap();
            false
        });

        let transport = transport(&fixture.path);
        let result = transport
            .render(serde_json::json!({
                "baseRevision": 7,
                "width": 16,
                "height": 16,
                "yawDegrees": 45,
                "tiltDegrees": -20,
            }))
            .await
            .unwrap();
        assert_eq!(result["revision"], 7);
        assert_eq!(result["png"], "iVBORw0KGgo=");
        assert_eq!(seen.lock().unwrap().as_ref().unwrap()["yawDegrees"], 45);
        server.join().unwrap();
    }

    #[tokio::test]
    async fn export_is_forwarded_on_the_pinned_action() {
        let fixture = EndpointFixture::new();
        let listener = listener(&fixture.path);
        let seen = Arc::new(Mutex::new(None));
        let seen_by_server = seen.clone();
        let server = spawn_server(listener, move |stream, request| {
            assert_eq!(request.action, RequestAction::Export);
            assert!(request.batch.is_none());
            assert!(request.query.is_none());
            assert!(request.render.is_none());
            if let Some(RequestPayload::Object(export)) = request.export {
                *seen_by_server.lock().unwrap() = Some(export);
            }
            write_envelope(
                stream,
                &Envelope::Result(ResultFrame {
                    id: request.id,
                    data: Map::from_iter([
                        ("ok".to_owned(), Value::Bool(true)),
                        ("revision".to_owned(), Value::from(7)),
                        (
                            "filename".to_owned(),
                            Value::String("Export fixture.glb".to_owned()),
                        ),
                        (
                            "mediaType".to_owned(),
                            Value::String("model/gltf-binary".to_owned()),
                        ),
                        ("byteLength".to_owned(), Value::from(4)),
                        ("glb".to_owned(), Value::String("Z2xURg==".to_owned())),
                    ]),
                }),
            )
            .unwrap();
            false
        });

        let transport = transport(&fixture.path);
        let result = transport
            .export(serde_json::json!({ "baseRevision": 7 }))
            .await
            .unwrap();
        assert_eq!(result["revision"], 7);
        assert_eq!(result["filename"], "Export fixture.glb");
        assert_eq!(result["glb"], "Z2xURg==");
        assert_eq!(seen.lock().unwrap().as_ref().unwrap()["baseRevision"], 7);
        server.join().unwrap();
    }

    #[tokio::test]
    async fn save_is_forwarded_on_the_pinned_action() {
        let fixture = EndpointFixture::new();
        let listener = listener(&fixture.path);
        let seen = Arc::new(Mutex::new(None));
        let seen_by_server = seen.clone();
        let server = spawn_server(listener, move |stream, request| {
            assert_eq!(request.action, RequestAction::SaveProject);
            assert!(request.batch.is_none());
            assert!(request.query.is_none());
            assert!(request.render.is_none());
            assert!(request.export.is_none());
            assert!(request.snapshot.is_none());
            if let Some(RequestPayload::Object(save)) = request.save {
                *seen_by_server.lock().unwrap() = Some(save);
            }
            write_envelope(
                stream,
                &Envelope::Result(ResultFrame {
                    id: request.id,
                    data: Map::from_iter([
                        ("ok".to_owned(), Value::Bool(true)),
                        ("outcome".to_owned(), Value::String("saved".to_owned())),
                        ("revision".to_owned(), Value::from(7)),
                        (
                            "generation".to_owned(),
                            Value::String("project#1.1.session.0".to_owned()),
                        ),
                        ("dirty".to_owned(), Value::Bool(false)),
                        ("savedRevision".to_owned(), Value::from(7)),
                    ]),
                }),
            )
            .unwrap();
            false
        });

        let transport = transport(&fixture.path);
        let result = transport
            .save_project(serde_json::json!({ "baseRevision": 7 }))
            .await
            .unwrap();
        assert_eq!(result["outcome"], "saved");
        assert_eq!(result["savedRevision"], 7);
        assert_eq!(seen.lock().unwrap().as_ref().unwrap()["baseRevision"], 7);
        server.join().unwrap();
    }

    #[tokio::test]
    async fn snapshot_is_forwarded_on_the_pinned_action() {
        let fixture = EndpointFixture::new();
        let listener = listener(&fixture.path);
        let seen = Arc::new(Mutex::new(None));
        let seen_by_server = seen.clone();
        let server = spawn_server(listener, move |stream, request| {
            assert_eq!(request.action, RequestAction::SnapshotProject);
            assert!(request.batch.is_none());
            assert!(request.query.is_none());
            assert!(request.render.is_none());
            assert!(request.export.is_none());
            assert!(request.save.is_none());
            if let Some(RequestPayload::Object(snapshot)) = request.snapshot {
                *seen_by_server.lock().unwrap() = Some(snapshot);
            }
            write_envelope(
                stream,
                &Envelope::Result(ResultFrame {
                    id: request.id,
                    data: Map::from_iter([
                        ("ok".to_owned(), Value::Bool(true)),
                        ("revision".to_owned(), Value::from(7)),
                        (
                            "generation".to_owned(),
                            Value::String("project#1.1.session.0".to_owned()),
                        ),
                        (
                            "filename".to_owned(),
                            Value::String("Snapshot fixture.lowpoly".to_owned()),
                        ),
                        (
                            "mediaType".to_owned(),
                            Value::String("application/zip".to_owned()),
                        ),
                        ("byteLength".to_owned(), Value::from(4)),
                        ("bytes".to_owned(), Value::String("UEsDBA==".to_owned())),
                    ]),
                }),
            )
            .unwrap();
            false
        });

        let transport = transport(&fixture.path);
        let result = transport
            .snapshot_project(serde_json::json!({ "baseRevision": 7 }))
            .await
            .unwrap();
        assert_eq!(result["filename"], "Snapshot fixture.lowpoly");
        assert_eq!(result["bytes"], "UEsDBA==");
        assert_eq!(seen.lock().unwrap().as_ref().unwrap()["baseRevision"], 7);
        server.join().unwrap();
    }

    #[tokio::test]
    async fn new_project_is_forwarded_on_the_pinned_action() {
        let fixture = EndpointFixture::new();
        let listener = listener(&fixture.path);
        let seen = Arc::new(Mutex::new(None));
        let seen_by_server = seen.clone();
        let server = spawn_server(listener, move |stream, request| {
            assert_eq!(request.action, RequestAction::NewProject);
            assert!(request.batch.is_none());
            assert!(request.query.is_none());
            assert!(request.render.is_none());
            assert!(request.export.is_none());
            assert!(request.save.is_none());
            assert!(request.snapshot.is_none());
            if let Some(RequestPayload::Object(new_project)) = request.new_project {
                *seen_by_server.lock().unwrap() = Some(new_project);
            }
            write_envelope(
                stream,
                &Envelope::Result(ResultFrame {
                    id: request.id,
                    data: Map::from_iter([
                        ("ok".to_owned(), Value::Bool(true)),
                        ("outcome".to_owned(), Value::String("created".to_owned())),
                        ("revision".to_owned(), Value::from(8)),
                        (
                            "generation".to_owned(),
                            Value::String("project#1.2.session.1".to_owned()),
                        ),
                        (
                            "template".to_owned(),
                            Value::String("prop-starter".to_owned()),
                        ),
                        ("dirty".to_owned(), Value::Bool(false)),
                        ("savedRevision".to_owned(), Value::from(8)),
                    ]),
                }),
            )
            .unwrap();
            false
        });

        let transport = transport(&fixture.path);
        let result = transport
            .new_project(serde_json::json!({ "baseRevision": 7, "template": "prop-starter" }))
            .await
            .unwrap();
        assert_eq!(result["outcome"], "created");
        assert_eq!(result["template"], "prop-starter");
        let seen = seen.lock().unwrap();
        let seen = seen.as_ref().unwrap();
        assert_eq!(seen["baseRevision"], 7);
        assert_eq!(seen["template"], "prop-starter");
        server.join().unwrap();
    }

    #[tokio::test]
    async fn open_project_is_forwarded_on_the_pinned_action() {
        let fixture = EndpointFixture::new();
        let listener = listener(&fixture.path);
        let seen = Arc::new(Mutex::new(None));
        let seen_by_server = seen.clone();
        let server = spawn_server(listener, move |stream, request| {
            assert_eq!(request.action, RequestAction::OpenProject);
            assert!(request.batch.is_none());
            assert!(request.query.is_none());
            assert!(request.render.is_none());
            assert!(request.export.is_none());
            assert!(request.save.is_none());
            assert!(request.snapshot.is_none());
            assert!(request.new_project.is_none());
            if let Some(RequestPayload::Object(open_project)) = request.open_project {
                *seen_by_server.lock().unwrap() = Some(open_project);
            }
            write_envelope(
                stream,
                &Envelope::Result(ResultFrame {
                    id: request.id,
                    data: Map::from_iter([
                        ("ok".to_owned(), Value::Bool(true)),
                        ("outcome".to_owned(), Value::String("pending".to_owned())),
                        ("revision".to_owned(), Value::from(7)),
                        (
                            "generation".to_owned(),
                            Value::String("project#1.1.session.0".to_owned()),
                        ),
                        ("dirty".to_owned(), Value::Bool(false)),
                        ("requestId".to_owned(), Value::String("open-1".to_owned())),
                    ]),
                }),
            )
            .unwrap();
            false
        });

        let transport = transport(&fixture.path);
        let result = transport
            .open_project(serde_json::json!({ "baseRevision": 7 }))
            .await
            .unwrap();
        assert_eq!(result["outcome"], "pending");
        assert_eq!(result["requestId"], "open-1");
        let seen = seen.lock().unwrap();
        assert_eq!(seen.as_ref().unwrap()["baseRevision"], 7);
        server.join().unwrap();
    }

    #[tokio::test]
    async fn import_model_is_forwarded_on_the_pinned_action() {
        let fixture = EndpointFixture::new();
        let listener = listener(&fixture.path);
        let seen = Arc::new(Mutex::new(None));
        let seen_by_server = seen.clone();
        let server = spawn_server(listener, move |stream, request| {
            assert_eq!(request.action, RequestAction::ImportModel);
            assert!(request.batch.is_none());
            assert!(request.query.is_none());
            assert!(request.render.is_none());
            assert!(request.export.is_none());
            assert!(request.save.is_none());
            assert!(request.snapshot.is_none());
            assert!(request.new_project.is_none());
            assert!(request.open_project.is_none());
            if let Some(RequestPayload::Object(import_model)) = request.import_model {
                *seen_by_server.lock().unwrap() = Some(import_model);
            }
            write_envelope(
                stream,
                &Envelope::Result(ResultFrame {
                    id: request.id,
                    data: Map::from_iter([
                        ("ok".to_owned(), Value::Bool(true)),
                        ("outcome".to_owned(), Value::String("pending".to_owned())),
                        ("kind".to_owned(), Value::String("import".to_owned())),
                        ("revision".to_owned(), Value::from(7)),
                        (
                            "generation".to_owned(),
                            Value::String("project#1.1.session.0".to_owned()),
                        ),
                        ("dirty".to_owned(), Value::Bool(false)),
                        ("requestId".to_owned(), Value::String("import-1".to_owned())),
                    ]),
                }),
            )
            .unwrap();
            false
        });

        let transport = transport(&fixture.path);
        let result = transport
            .import_model(serde_json::json!({ "baseRevision": 7 }))
            .await
            .unwrap();
        assert_eq!(result["outcome"], "pending");
        assert_eq!(result["requestId"], "import-1");
        let seen = seen.lock().unwrap();
        assert_eq!(seen.as_ref().unwrap()["baseRevision"], 7);
        server.join().unwrap();
    }

    #[tokio::test]
    async fn insert_component_is_forwarded_on_the_pinned_action() {
        let fixture = EndpointFixture::new();
        let listener = listener(&fixture.path);
        let seen = Arc::new(Mutex::new(None));
        let seen_by_server = seen.clone();
        let server = spawn_server(listener, move |stream, request| {
            assert_eq!(request.action, RequestAction::InsertComponent);
            assert!(request.batch.is_none());
            assert!(request.query.is_none());
            assert!(request.render.is_none());
            assert!(request.export.is_none());
            assert!(request.save.is_none());
            assert!(request.snapshot.is_none());
            assert!(request.new_project.is_none());
            assert!(request.open_project.is_none());
            assert!(request.import_model.is_none());
            if let Some(RequestPayload::Object(insert_component)) = request.insert_component {
                *seen_by_server.lock().unwrap() = Some(insert_component);
            }
            write_envelope(
                stream,
                &Envelope::Result(ResultFrame {
                    id: request.id,
                    data: Map::from_iter([
                        ("ok".to_owned(), Value::Bool(true)),
                        ("outcome".to_owned(), Value::String("pending".to_owned())),
                        ("kind".to_owned(), Value::String("component".to_owned())),
                        ("revision".to_owned(), Value::from(7)),
                        (
                            "generation".to_owned(),
                            Value::String("project#1.1.session.0".to_owned()),
                        ),
                        ("dirty".to_owned(), Value::Bool(false)),
                        (
                            "requestId".to_owned(),
                            Value::String("component-1".to_owned()),
                        ),
                    ]),
                }),
            )
            .unwrap();
            false
        });

        let transport = transport(&fixture.path);
        let result = transport
            .insert_component(serde_json::json!({ "baseRevision": 7 }))
            .await
            .unwrap();
        assert_eq!(result["outcome"], "pending");
        assert_eq!(result["requestId"], "component-1");
        let seen = seen.lock().unwrap();
        assert_eq!(seen.as_ref().unwrap()["baseRevision"], 7);
        server.join().unwrap();
    }

    #[tokio::test]
    async fn assign_normal_map_is_forwarded_on_the_pinned_action() {
        let fixture = EndpointFixture::new();
        let listener = listener(&fixture.path);
        let seen = Arc::new(Mutex::new(None));
        let seen_by_server = seen.clone();
        let server = spawn_server(listener, move |stream, request| {
            assert_eq!(request.action, RequestAction::AssignNormalMap);
            assert!(request.batch.is_none());
            assert!(request.query.is_none());
            assert!(request.render.is_none());
            assert!(request.export.is_none());
            assert!(request.save.is_none());
            assert!(request.snapshot.is_none());
            assert!(request.new_project.is_none());
            assert!(request.open_project.is_none());
            assert!(request.import_model.is_none());
            assert!(request.insert_component.is_none());
            if let Some(RequestPayload::Object(assign_normal_map)) = request.assign_normal_map {
                *seen_by_server.lock().unwrap() = Some(assign_normal_map);
            }
            write_envelope(
                stream,
                &Envelope::Result(ResultFrame {
                    id: request.id,
                    data: Map::from_iter([
                        ("ok".to_owned(), Value::Bool(true)),
                        ("outcome".to_owned(), Value::String("pending".to_owned())),
                        ("kind".to_owned(), Value::String("normal-map".to_owned())),
                        ("revision".to_owned(), Value::from(7)),
                        (
                            "generation".to_owned(),
                            Value::String("project#1.1.session.0".to_owned()),
                        ),
                        ("dirty".to_owned(), Value::Bool(false)),
                        (
                            "requestId".to_owned(),
                            Value::String("normal-map-1".to_owned()),
                        ),
                    ]),
                }),
            )
            .unwrap();
            false
        });

        let transport = transport(&fixture.path);
        let result = transport
            .assign_normal_map(serde_json::json!({ "baseRevision": 7, "textureId": "page" }))
            .await
            .unwrap();
        assert_eq!(result["outcome"], "pending");
        assert_eq!(result["requestId"], "normal-map-1");
        let seen = seen.lock().unwrap();
        assert_eq!(seen.as_ref().unwrap()["baseRevision"], 7);
        assert_eq!(seen.as_ref().unwrap()["textureId"], "page");
        assert!(seen.as_ref().unwrap().get("path").is_none());
        assert!(seen.as_ref().unwrap().get("bytes").is_none());
        server.join().unwrap();
    }

    #[tokio::test]
    async fn bake_is_forwarded_on_the_bake_action_with_query_payload() {
        let fixture = EndpointFixture::new();
        let listener = listener(&fixture.path);
        let seen = Arc::new(Mutex::new(None));
        let seen_by_server = seen.clone();
        let server = spawn_server(listener, move |stream, request| {
            assert_eq!(request.action, RequestAction::BakeNormals);
            assert!(request.batch.is_none());
            assert!(request.render.is_none());
            assert!(request.export.is_none());
            assert!(request.insert_component.is_none());
            if let Some(RequestPayload::Object(bake)) = request.query {
                *seen_by_server.lock().unwrap() = Some(bake);
            }
            write_envelope(
                stream,
                &Envelope::Result(ResultFrame {
                    id: request.id,
                    data: Map::from_iter([
                        ("ok".to_owned(), Value::Bool(true)),
                        ("action".to_owned(), Value::String("start".to_owned())),
                        ("jobId".to_owned(), Value::String("bake-job-1".to_owned())),
                        ("status".to_owned(), Value::String("running".to_owned())),
                        ("revision".to_owned(), Value::from(7)),
                    ]),
                }),
            )
            .unwrap();
            false
        });

        let transport = transport(&fixture.path);
        let result = transport
            .bake_surface_normals(serde_json::json!({
                "action": "start",
                "baseRevision": 7,
                "sourcePartIds": ["source"],
                "receiverPartIds": ["receiver"],
                "projectionDistance": 0.6
            }))
            .await
            .unwrap();
        assert_eq!(result["jobId"], "bake-job-1");
        let seen = seen.lock().unwrap();
        assert_eq!(seen.as_ref().unwrap()["action"], "start");
        assert_eq!(seen.as_ref().unwrap()["sourcePartIds"][0], "source");
        server.join().unwrap();
    }

    #[tokio::test]
    async fn app_error_codes_keep_their_identity() {
        let fixture = EndpointFixture::new();
        let listener = listener(&fixture.path);
        let server = spawn_server(listener, |stream, request| {
            write_envelope(
                stream,
                &Envelope::Error(ErrorFrame {
                    id: Some(request.id),
                    code: codes::SCENE_TOO_LARGE.to_owned(),
                    message: "The scene exceeds the response bound.".to_owned(),
                    details: None,
                }),
            )
            .unwrap();
            false
        });
        let transport = transport(&fixture.path);
        let error = transport.inspect(None).await.unwrap_err();
        assert_eq!(error.code, codes::SCENE_TOO_LARGE);
        server.join().unwrap();
    }

    fn write_attachment(stream: &mut UnixStream, state: AttachmentState, code: Option<&str>) {
        write_envelope(
            stream,
            &Envelope::Attachment(AttachmentFrame {
                state,
                attachment_id: "attachment-1".to_owned(),
                code: code.map(str::to_owned),
                message: None,
            }),
        )
        .unwrap();
    }

    fn write_result(stream: &mut UnixStream, id: String, revision: u64) {
        write_envelope(
            stream,
            &Envelope::Result(ResultFrame {
                id,
                data: Map::from_iter([("revision".to_owned(), Value::from(revision))]),
            }),
        )
        .unwrap();
    }

    #[tokio::test]
    async fn oversized_edit_is_rejected_locally_and_keeps_the_attachment() {
        let fixture = EndpointFixture::new();
        let mut requests = 0;
        let server = spawn_server(listener(&fixture.path), move |stream, request| {
            requests += 1;
            assert_eq!(request.action, RequestAction::Inspect);
            write_result(stream, request.id, 6);
            requests == 1
        });

        let transport = transport(&fixture.path);
        assert_eq!(transport.inspect(None).await.unwrap()["revision"], 6);
        let error = transport
            .apply(serde_json::json!({
                "dslVersion": 1,
                "baseRevision": 6,
                "commands": [],
                "padding": "x".repeat(MAX_REQUEST_BYTES)
            }))
            .await
            .unwrap_err();
        assert_eq!(error.code, codes::SCENE_TOO_LARGE);
        assert_eq!(transport.inspect(None).await.unwrap()["revision"], 6);
        server.join().unwrap();
    }

    #[tokio::test]
    async fn idle_project_replacement_allows_a_full_inspection_but_blocks_details_and_edits() {
        let fixture = EndpointFixture::new();
        let listener = listener(&fixture.path);
        let accepts = Arc::new(AtomicU64::new(0));
        let accepts_by_server = accepts.clone();
        let server = std::thread::spawn(move || {
            let (mut first, _) = listener.accept().unwrap();
            accepts_by_server.fetch_add(1, Ordering::SeqCst);
            let Envelope::Hello(_) = read_envelope(&mut first, MAX_REQUEST_BYTES).unwrap() else {
                panic!("expected hello");
            };
            write_attachment(&mut first, AttachmentState::Pending, None);
            let Envelope::Request(request) = read_envelope(&mut first, MAX_REQUEST_BYTES).unwrap()
            else {
                panic!("expected first inspect");
            };
            write_result(&mut first, request.id, 1);
            // The project is replaced while the helper is idle. The reason is
            // left buffered before the socket is torn down.
            write_attachment(
                &mut first,
                AttachmentState::Ended,
                Some(codes::PROJECT_REPLACED),
            );
            drop(first);

            let (mut second, _) = listener.accept().unwrap();
            accepts_by_server.fetch_add(1, Ordering::SeqCst);
            let Envelope::Hello(_) = read_envelope(&mut second, MAX_REQUEST_BYTES).unwrap() else {
                panic!("expected replacement hello");
            };
            write_attachment(&mut second, AttachmentState::Approved, None);
            let Envelope::Request(request) = read_envelope(&mut second, MAX_REQUEST_BYTES).unwrap()
            else {
                panic!("expected replacement inspect");
            };
            write_result(&mut second, request.id, 2);
        });

        let transport = transport(&fixture.path);
        assert_eq!(transport.inspect(None).await.unwrap()["revision"], 1);
        // Let the idle replacement frame land before the next tool call, as it
        // does when the user finishes opening the replacement project.
        std::thread::sleep(Duration::from_millis(40));

        // Detail reads and edits must not open a replacement grant.
        let detail = Map::from_iter([("kind".to_owned(), Value::String("clips".to_owned()))]);
        assert_eq!(
            transport.inspect(Some(detail)).await.unwrap_err().code,
            codes::PROJECT_REPLACED
        );
        let mut batch = Map::new();
        batch.insert("dslVersion".to_owned(), Value::from(1));
        assert_eq!(
            transport
                .apply(Value::Object(batch))
                .await
                .unwrap_err()
                .code,
            codes::PROJECT_REPLACED
        );
        std::thread::sleep(Duration::from_millis(30));
        assert_eq!(accepts.load(Ordering::SeqCst), 1);

        // The next explicit full inspection establishes a fresh grant.
        let replacement = transport.inspect(None).await.unwrap();
        assert_eq!(replacement["revision"], 2);
        server.join().unwrap();
        assert_eq!(accepts.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn a_summary_recovers_after_an_oversized_replacement_inspection() {
        let fixture = EndpointFixture::new();
        let listener = listener(&fixture.path);
        let accepts = Arc::new(AtomicU64::new(0));
        let accepts_by_server = accepts.clone();
        let server = std::thread::spawn(move || {
            let write_data = |stream: &mut UnixStream, id: String, data: Map<String, Value>| {
                write_envelope(stream, &Envelope::Result(ResultFrame { id, data })).unwrap();
            };
            let (mut first, _) = listener.accept().unwrap();
            accepts_by_server.fetch_add(1, Ordering::SeqCst);
            let _ = read_envelope(&mut first, MAX_REQUEST_BYTES).unwrap();
            write_attachment(&mut first, AttachmentState::Pending, None);
            let Envelope::Request(request) = read_envelope(&mut first, MAX_REQUEST_BYTES).unwrap()
            else {
                panic!("expected first inspect");
            };
            write_data(
                &mut first,
                request.id,
                Map::from_iter([
                    ("revision".to_owned(), Value::from(1)),
                    (
                        "parts".to_owned(),
                        Value::Array(vec![serde_json::json!({ "id": "old-part" })]),
                    ),
                ]),
            );
            write_attachment(
                &mut first,
                AttachmentState::Ended,
                Some(codes::PROJECT_REPLACED),
            );
            drop(first);

            let (mut second, _) = listener.accept().unwrap();
            accepts_by_server.fetch_add(1, Ordering::SeqCst);
            let _ = read_envelope(&mut second, MAX_REQUEST_BYTES).unwrap();
            write_attachment(&mut second, AttachmentState::Approved, None);
            let Envelope::Request(full) = read_envelope(&mut second, MAX_REQUEST_BYTES).unwrap()
            else {
                panic!("expected recovery full inspect");
            };
            assert!(full.query.is_none(), "recovery inspect must be query-free");
            // An older desktop sends a result within the general native
            // limit but too large to safely forward over MCP.
            modler_scene_ipc::write_envelope(
                &mut second,
                &Envelope::Result(ResultFrame {
                    id: full.id,
                    data: Map::from_iter([(
                        "faces".to_owned(),
                        Value::String("x".repeat(MAX_INSPECTION_RESPONSE_BYTES + 1)),
                    )]),
                }),
                MAX_RESPONSE_BYTES,
            )
            .unwrap();
            let Envelope::Request(summary) = read_envelope(&mut second, MAX_REQUEST_BYTES).unwrap()
            else {
                panic!("expected summary inspect after recovery");
            };
            let Some(RequestPayload::Object(query)) = summary.query else {
                panic!("expected a summary query");
            };
            assert_eq!(query["kind"], "summary");
            write_data(
                &mut second,
                summary.id,
                Map::from_iter([
                    ("revision".to_owned(), Value::from(2)),
                    ("projectName".to_owned(), Value::from("Replacement project")),
                    ("generation".to_owned(), Value::from("replacement")),
                ]),
            );
        });

        let transport = transport(&fixture.path);
        let first = transport.inspect(None).await.unwrap();
        assert_eq!(first["parts"][0]["id"], "old-part");
        std::thread::sleep(Duration::from_millis(40));

        let summary_query =
            Map::from_iter([("kind".to_owned(), Value::String("summary".to_owned()))]);
        let mut paged_summary = summary_query.clone();
        paged_summary.insert(
            "cursor".to_owned(),
            serde_json::json!({"revision": 1, "offset": 1}),
        );
        let rejected = transport.inspect(Some(paged_summary)).await.unwrap_err();
        assert_eq!(rejected.code, codes::PROJECT_REPLACED);
        for marker in [
            "query-free",
            "no cursor",
            "summary",
            "identity",
            "Never replay",
        ] {
            assert!(
                rejected.message.contains(marker),
                "recovery guidance must mention {marker}: {}",
                rejected.message
            );
        }

        assert_eq!(
            transport.inspect(None).await.unwrap_err().code,
            codes::SCENE_TOO_LARGE
        );
        assert_eq!(
            transport
                .apply(serde_json::json!({"dslVersion": 1}))
                .await
                .unwrap_err()
                .code,
            codes::PROJECT_REPLACED
        );
        let summary = transport.inspect(Some(summary_query)).await.unwrap();
        assert_eq!(summary["revision"], 2);
        assert_eq!(summary["generation"], "replacement");
        assert_eq!(summary["projectName"], "Replacement project");
        server.join().unwrap();
        assert_eq!(accepts.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn in_flight_replacement_makes_an_apply_unknown_and_never_replays_it() {
        let fixture = EndpointFixture::new();
        let listener = listener(&fixture.path);
        let accepts = Arc::new(AtomicU64::new(0));
        let accepts_by_server = accepts.clone();
        let server = std::thread::spawn(move || {
            let (mut first, _) = listener.accept().unwrap();
            accepts_by_server.fetch_add(1, Ordering::SeqCst);
            let _ = read_envelope(&mut first, MAX_REQUEST_BYTES).unwrap();
            write_attachment(&mut first, AttachmentState::Pending, None);
            let Envelope::Request(_apply) = read_envelope(&mut first, MAX_REQUEST_BYTES).unwrap()
            else {
                panic!("expected apply");
            };
            // Replace the project without answering the in-flight apply.
            write_attachment(
                &mut first,
                AttachmentState::Ended,
                Some(codes::PROJECT_REPLACED),
            );
            drop(first);

            let (mut second, _) = listener.accept().unwrap();
            accepts_by_server.fetch_add(1, Ordering::SeqCst);
            let _ = read_envelope(&mut second, MAX_REQUEST_BYTES).unwrap();
            write_attachment(&mut second, AttachmentState::Approved, None);
            let Envelope::Request(inspect) = read_envelope(&mut second, MAX_REQUEST_BYTES).unwrap()
            else {
                panic!("expected recovery inspect");
            };
            let Some(RequestPayload::Object(query)) = inspect.query else {
                panic!("expected a bounded recovery summary");
            };
            assert_eq!(query["kind"], "summary");
            write_result(&mut second, inspect.id, 5);
            let Envelope::Request(apply) = read_envelope(&mut second, MAX_REQUEST_BYTES).unwrap()
            else {
                panic!("expected recovered apply");
            };
            write_envelope(
                &mut second,
                &Envelope::Result(ResultFrame {
                    id: apply.id,
                    data: Map::from_iter([("ok".to_owned(), Value::Bool(true))]),
                }),
            )
            .unwrap();
        });

        let transport = transport(&fixture.path);
        let mut batch = Map::new();
        batch.insert("dslVersion".to_owned(), Value::from(1));

        assert_eq!(
            transport
                .apply(Value::Object(batch.clone()))
                .await
                .unwrap_err()
                .code,
            codes::EDIT_OUTCOME_UNKNOWN
        );
        // The lost edit is not replayed; the local barrier holds.
        assert_eq!(
            transport
                .apply(Value::Object(batch.clone()))
                .await
                .unwrap_err()
                .code,
            codes::EDIT_OUTCOME_UNKNOWN
        );
        std::thread::sleep(Duration::from_millis(30));
        assert_eq!(accepts.load(Ordering::SeqCst), 1);

        let summary = Map::from_iter([("kind".to_owned(), Value::from("summary"))]);
        assert_eq!(
            transport.inspect(Some(summary)).await.unwrap()["revision"],
            5
        );
        assert_eq!(
            transport.apply(Value::Object(batch)).await.unwrap()["ok"],
            true
        );
        server.join().unwrap();
        assert_eq!(accepts.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn explicit_disconnect_is_terminal_and_never_reattaches() {
        let fixture = EndpointFixture::new();
        let listener = listener(&fixture.path);
        let accepts = Arc::new(AtomicU64::new(0));
        let accepts_by_server = accepts.clone();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            accepts_by_server.fetch_add(1, Ordering::SeqCst);
            let _ = read_envelope(&mut stream, MAX_REQUEST_BYTES).unwrap();
            write_attachment(&mut stream, AttachmentState::Pending, None);
            let Envelope::Request(request) = read_envelope(&mut stream, MAX_REQUEST_BYTES).unwrap()
            else {
                panic!("expected inspect");
            };
            write_result(&mut stream, request.id, 1);
            write_attachment(
                &mut stream,
                AttachmentState::Ended,
                Some(codes::ACCESS_DENIED),
            );
        });

        let transport = transport(&fixture.path);
        assert_eq!(transport.inspect(None).await.unwrap()["revision"], 1);
        std::thread::sleep(Duration::from_millis(40));
        assert_eq!(
            transport.inspect(None).await.unwrap_err().code,
            codes::ACCESS_DENIED
        );
        assert_eq!(
            transport.inspect(None).await.unwrap_err().code,
            codes::ACCESS_DENIED
        );
        std::thread::sleep(Duration::from_millis(30));
        assert_eq!(accepts.load(Ordering::SeqCst), 1);
        server.join().unwrap();
    }

    #[tokio::test]
    async fn a_consumed_ticket_cannot_rebind_or_fall_back_to_standalone() {
        let fixture = EndpointFixture::new();
        let listener = listener(&fixture.path);
        let accepts = Arc::new(AtomicU64::new(0));
        let accepts_by_server = accepts.clone();
        let server = std::thread::spawn(move || {
            let (mut first, _) = listener.accept().unwrap();
            accepts_by_server.fetch_add(1, Ordering::SeqCst);
            let Envelope::Hello(hello) = read_envelope(&mut first, MAX_REQUEST_BYTES).unwrap()
            else {
                panic!("expected hello");
            };
            assert_eq!(hello.attach_ticket.as_deref(), Some("ticket-1"));
            write_attachment(&mut first, AttachmentState::Approved, None);
            let Envelope::Request(request) = read_envelope(&mut first, MAX_REQUEST_BYTES).unwrap()
            else {
                panic!("expected inspect");
            };
            write_result(&mut first, request.id, 1);
            write_attachment(
                &mut first,
                AttachmentState::Ended,
                Some(codes::PROJECT_REPLACED),
            );
            drop(first);

            let (mut second, _) = listener.accept().unwrap();
            accepts_by_server.fetch_add(1, Ordering::SeqCst);
            let Envelope::Hello(hello) = read_envelope(&mut second, MAX_REQUEST_BYTES).unwrap()
            else {
                panic!("expected replacement hello");
            };
            // The same consumed ticket is presented; it must not become a
            // standalone hello without a ticket.
            assert_eq!(hello.attach_ticket.as_deref(), Some("ticket-1"));
            write_envelope(
                &mut second,
                &Envelope::Error(ErrorFrame {
                    id: None,
                    code: codes::ACCESS_DENIED.to_owned(),
                    message: "That in-app agent ticket is invalid, stale or already used."
                        .to_owned(),
                    details: None,
                }),
            )
            .unwrap();
        });

        let transport = transport(&fixture.path).with_attach_ticket(Some("ticket-1".to_owned()));
        assert_eq!(transport.inspect(None).await.unwrap()["revision"], 1);
        std::thread::sleep(Duration::from_millis(40));
        assert_eq!(
            transport.inspect(None).await.unwrap_err().code,
            codes::ACCESS_DENIED
        );
        assert_eq!(
            transport.inspect(None).await.unwrap_err().code,
            codes::ACCESS_DENIED
        );
        std::thread::sleep(Duration::from_millis(30));
        assert_eq!(accepts.load(Ordering::SeqCst), 2);
        server.join().unwrap();
    }
}
