//! Unix-domain socket transport for the desktop app.
//!
//! The MCP executable talks to the running Modler core over the shared
//! user-private endpoint. Tool discovery never requires the app. Scene calls
//! use the local attachment or report a structured transport failure. An edit
//! with a lost result becomes
//! `edit-outcome-unknown` until a later inspection succeeds.

use std::io;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::time::Duration;

use modler_scene_ipc::endpoint::{require_same_user, resolve_socket_path};
use modler_scene_ipc::{
    codes, encode_frame, read_envelope, AttachmentState, Envelope, ErrorFrame, HelloFrame,
    RequestAction, RequestFrame, RequestPayload, ResultFrame, MAX_REQUEST_BYTES,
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
    next_request: u64,
}

/// Socket-backed transport used by the production stdio command.
pub struct SocketTransport {
    endpoint: PathBuf,
    attach_ticket: Option<String>,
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
            hello_timeout,
            call_timeout,
            state: Mutex::new(ClientState {
                connection: None,
                terminal: None,
                unknown_outcome: false,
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

    pub fn endpoint(&self) -> &Path {
        &self.endpoint
    }

    fn connect(&self, state: &mut ClientState) -> Result<(), SceneTransportError> {
        if let Some(error) = &state.terminal {
            return Err(error.clone());
        }
        if state.connection.is_some() {
            return Ok(());
        }

        let stream = match UnixStream::connect(&self.endpoint) {
            Ok(stream) => stream,
            Err(error) if is_absent(&error) => {
                return Err(SceneTransportError::new(
                    codes::APP_UNAVAILABLE,
                    "Modler is not running. Open a project to use scene tools.",
                ))
            }
            Err(error) => {
                return Err(SceneTransportError::new(
                    codes::APP_UNAVAILABLE,
                    format!("Could not connect to Modler: {error}"),
                ))
            }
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
            attach_ticket: self.attach_ticket.clone(),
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
                AttachmentState::Ended => Err(self.terminal(
                    state,
                    SceneTransportError::new(
                        codes::SESSION_ENDED,
                        "The scene attachment ended.".to_owned(),
                    ),
                )),
            },
            Envelope::Error(error) => Err(self.from_error(state, error)),
            _ => Err(self.terminal(
                state,
                SceneTransportError::new(
                    codes::INCOMPATIBLE,
                    "Modler returned an unexpected scene handshake.",
                ),
            )),
        }
    }

    fn terminal(&self, state: &mut ClientState, error: SceneTransportError) -> SceneTransportError {
        state.terminal = Some(error.clone());
        state.connection = None;
        error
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
    ) -> Result<Value, SceneTransportError> {
        if action == RequestAction::Apply && state.unknown_outcome {
            return Err(SceneTransportError::new(
                codes::EDIT_OUTCOME_UNKNOWN,
                "A previous edit result was lost. Inspect the scene successfully before another edit.",
            ));
        }
        self.connect(state)?;

        let full_inspect = action == RequestAction::Inspect && query.is_none();

        state.next_request += 1;
        let request_id = format!("modler-mcp-{}", state.next_request);
        let request = Envelope::Request(RequestFrame {
            id: request_id.clone(),
            action,
            batch: batch.map(RequestPayload::Object),
            query: query.map(RequestPayload::Object),
            render: render.map(RequestPayload::Object),
            export: export.map(RequestPayload::Object),
        });

        let mut connection = state.connection.take().expect("connected above");
        if let Err(error) = write_envelope(&connection.stream, &request) {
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
                    state.connection = Some(connection);
                    if action == RequestAction::Apply {
                        state.unknown_outcome = true;
                        return Err(SceneTransportError::new(
                            codes::EDIT_OUTCOME_UNKNOWN,
                            "The edit may have committed, but Modler did not return a result. Inspect the scene before editing again.",
                        ));
                    }
                    return Err(SceneTransportError::new(
                        codes::TIMEOUT,
                        "Modler did not return a scene result before the deadline.",
                    ));
                }
                Err(modler_scene_ipc::FrameError::Io(error)) if is_eof(&error) => {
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
                    state.connection = Some(connection);
                    if full_inspect {
                        state.unknown_outcome = false;
                    }
                    return Ok(Value::Object(data));
                }
                Envelope::Error(error) => {
                    if error.id.as_deref().is_some_and(|id| id != request_id) {
                        continue;
                    }
                    let converted = SceneTransportError::new(error.code, error.message);
                    if action == RequestAction::Apply
                        && converted.code == codes::EDIT_OUTCOME_UNKNOWN
                    {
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
                    AttachmentState::Denied | AttachmentState::Ended => {
                        let code = if attachment.state == AttachmentState::Denied {
                            codes::ACCESS_DENIED
                        } else {
                            codes::SESSION_ENDED
                        };
                        let error = self.terminal(
                            state,
                            SceneTransportError::new(
                                code,
                                attachment
                                    .message
                                    .unwrap_or_else(|| "The scene attachment ended.".to_owned()),
                            ),
                        );
                        return Err(error);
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
    fn inspect(
        &self,
        query: Option<Map<String, Value>>,
    ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
        Box::pin(async move {
            let mut state = self.state.lock().await;
            self.call(&mut state, RequestAction::Inspect, None, query, None, None)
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

fn is_absent(error: &io::Error) -> bool {
    matches!(
        error.kind(),
        io::ErrorKind::NotFound
            | io::ErrorKind::ConnectionRefused
            | io::ErrorKind::PermissionDenied
    )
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
    use std::io::Write;
    let mut writer = stream;
    writer.write_all(&frame)?;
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
}
