//! One ACP child, its ordered event stream and lifecycle commands.
//!
//! The worker owns a dedicated Tokio runtime and the SDK connection. It never
//! accepts a launch command from the wire: the executable and argv come from
//! the validated host profile before the child starts.

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use agent_client_protocol::schema::ProtocolVersion as NeutralProtocolVersion;
use agent_client_protocol::v1::schema::{
    Annotations, CancelNotification, ContentBlock, InitializeRequest, McpServer, NewSessionRequest,
    PermissionOption, PermissionOptionKind, PromptRequest, RequestPermissionOutcome,
    RequestPermissionRequest, RequestPermissionResponse, Role, SelectedPermissionOutcome,
    SessionConfigOptionValue, SessionNotification, SessionUpdate, SetSessionConfigOptionRequest,
    SystemPrompt, TextContent,
};
use agent_client_protocol::{AcpAgent, AcpAgentConfig, Client, ErrorCode, LineDirection};
use tokio::sync::{mpsc, oneshot};

use super::profile::AgentProfile;
use super::protocol::{
    message_from_update, sanitize_diagnostic, stop_reason, tool_update, AcpEvent,
    AcpPermissionOption, AcpSpecialistStatus, AcpStatus, Diagnostics, ProtocolError, ToolCalls,
};
use super::specialist::SPECIALIST_META_KEY;
use super::{AcpConfig, AcpError};

const SCENE_INSTRUCTIONS: &str = include_str!("scene-instructions.md");

/// Commands accepted from the host for one child.
pub(crate) enum Command {
    Prompt {
        turn_id: String,
        text: String,
        ack: std::sync::mpsc::Sender<Result<(), AcpError>>,
    },
    Cancel {
        turn_id: String,
    },
    Permission {
        permission_id: String,
        turn_id: Option<String>,
        option_id: Option<String>,
        ack: std::sync::mpsc::Sender<Result<(), AcpError>>,
    },
    SetConfig {
        config_id: String,
        value: String,
        ack: std::sync::mpsc::Sender<Result<(), AcpError>>,
    },
    Stop,
}

enum PermissionResolution {
    Selected(String),
    Cancelled,
}

struct PendingPermission {
    id: String,
    turn_id: Option<String>,
    option_ids: Vec<String>,
    sender: oneshot::Sender<PermissionResolution>,
}

#[derive(Default)]
struct RuntimeInner {
    seq: AtomicU64,
    turn: Mutex<Option<String>>,
    agent_session_id: Mutex<Option<String>>,
    pending_permission: Mutex<Option<PendingPermission>>,
    next_permission: AtomicU64,
    tool_calls: Mutex<ToolCalls>,
    diagnostics: Mutex<Diagnostics>,
    specialist: Mutex<Option<AcpSpecialistStatus>>,
    emit_lock: Mutex<()>,
    terminal: AtomicBool,
    invalid_stdout: AtomicBool,
}

/// Per-child state shared by the connection handlers and the command loop.
pub(crate) struct RuntimeState {
    pub(crate) session_id: String,
    pub(crate) profile: AgentProfile,
    sink: Arc<dyn super::AcpEventSink>,
    inner: RuntimeInner,
}

impl RuntimeState {
    pub(crate) fn new(
        session_id: String,
        profile: AgentProfile,
        sink: Arc<dyn super::AcpEventSink>,
        stderr_limit: usize,
        specialist: Option<AcpSpecialistStatus>,
    ) -> Self {
        Self {
            session_id,
            profile,
            sink,
            inner: RuntimeInner {
                diagnostics: Mutex::new(Diagnostics::new(stderr_limit)),
                specialist: Mutex::new(specialist),
                ..RuntimeInner::default()
            },
        }
    }

    fn specialist_status(&self) -> Option<AcpSpecialistStatus> {
        self.inner
            .specialist
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    fn emit_specialist(&self, specialist: AcpSpecialistStatus) {
        self.emit(AcpEvent::Specialist {
            seq: 0,
            session_id: self.session_id.clone(),
            turn_id: self.current_turn(),
            specialist,
        });
    }

    fn apply_specialist_meta(&self, meta: &agent_client_protocol::v1::schema::Meta) {
        let Some(value) = meta.get(SPECIALIST_META_KEY) else {
            return;
        };
        let updated = {
            let mut slot = self
                .inner
                .specialist
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            match slot.as_mut() {
                Some(status) => {
                    if status.merge_update(value) {
                        Some(status.clone())
                    } else {
                        None
                    }
                }
                None => None,
            }
        };
        if let Some(specialist) = updated {
            self.emit_specialist(specialist);
        }
    }

    fn note_specialist_cancelled(&self) {
        let updated = {
            let mut slot = self
                .inner
                .specialist
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            match slot.as_mut() {
                Some(status) => {
                    if status.mark_cancelled() {
                        Some(status.clone())
                    } else {
                        None
                    }
                }
                None => None,
            }
        };
        if let Some(specialist) = updated {
            self.emit_specialist(specialist);
        }
    }

    fn note_specialist_resumed(&self) {
        let updated = {
            let mut slot = self
                .inner
                .specialist
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            match slot.as_mut() {
                Some(status) => {
                    if status.mark_resumed() {
                        Some(status.clone())
                    } else {
                        None
                    }
                }
                None => None,
            }
        };
        if let Some(specialist) = updated {
            self.emit_specialist(specialist);
        }
    }

    fn emit(&self, mut event: AcpEvent) {
        // Serialize sequencing and delivery so the channel order always matches
        // the sequence numbers, even when handlers and the command loop race.
        let _guard = self
            .inner
            .emit_lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let seq = self.inner.seq.fetch_add(1, Ordering::SeqCst) + 1;
        event.set_seq(seq);
        let _ = self.sink.send(&event);
    }

    fn status(&self, status: AcpStatus, turn_id: Option<String>, error: Option<ProtocolError>) {
        self.emit(AcpEvent::Status {
            seq: 0,
            session_id: self.session_id.clone(),
            turn_id,
            status,
            error,
            capabilities: None,
            specialist: self.specialist_status(),
        });
    }

    fn ready(&self, capabilities: &agent_client_protocol::v1::schema::AgentCapabilities) {
        self.emit(AcpEvent::Status {
            seq: 0,
            session_id: self.session_id.clone(),
            turn_id: None,
            status: AcpStatus::Ready,
            error: None,
            capabilities: serde_json::to_value(capabilities).ok(),
            specialist: self.specialist_status(),
        });
    }

    fn fail(&self, error: AcpError) -> AcpError {
        if self
            .inner
            .terminal
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return error;
        }
        let protocol = ProtocolError {
            code: error.code.clone(),
            message: error.message.clone(),
        };
        let lines = self
            .inner
            .diagnostics
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .tail();
        if !lines.is_empty() {
            self.emit(AcpEvent::Diagnostic {
                seq: 0,
                session_id: self.session_id.clone(),
                turn_id: self.current_turn(),
                lines,
            });
        }
        self.emit(AcpEvent::Error {
            seq: 0,
            session_id: self.session_id.clone(),
            turn_id: self.current_turn(),
            error: protocol.clone(),
        });
        self.status(AcpStatus::Failed, self.current_turn(), Some(protocol));
        error
    }

    fn stopped(&self) {
        if self
            .inner
            .terminal
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_ok()
        {
            self.status(AcpStatus::Stopped, self.current_turn(), None);
        }
    }

    fn mark_invalid_stdout(&self) {
        self.inner.invalid_stdout.store(true, Ordering::SeqCst);
    }

    fn saw_invalid_stdout(&self) -> bool {
        self.inner.invalid_stdout.load(Ordering::SeqCst)
    }

    fn push_stderr(&self, line: &str) {
        self.inner
            .diagnostics
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .push(line);
    }

    fn stderr_tail(&self) -> Vec<String> {
        self.inner
            .diagnostics
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .tail()
    }

    fn set_agent_session(&self, session_id: String) {
        *self
            .inner
            .agent_session_id
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(session_id);
    }

    fn agent_session(&self) -> Option<String> {
        self.inner
            .agent_session_id
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    fn current_turn(&self) -> Option<String> {
        self.inner
            .turn
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    fn set_turn(&self, turn: Option<String>) {
        *self
            .inner
            .turn
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = turn;
    }

    fn next_permission_id(&self) -> String {
        format!(
            "permission-{}",
            self.inner.next_permission.fetch_add(1, Ordering::SeqCst) + 1
        )
    }

    fn set_pending(&self, pending: PendingPermission) -> Result<(), PendingPermission> {
        let mut slot = self
            .inner
            .pending_permission
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if slot.is_some() {
            return Err(pending);
        }
        *slot = Some(pending);
        Ok(())
    }

    fn resolve_permission(
        &self,
        permission_id: &str,
        turn_id: Option<&str>,
        option_id: Option<&str>,
    ) -> Result<(), AcpError> {
        let mut slot = self
            .inner
            .pending_permission
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let Some(pending) = slot.as_ref() else {
            return Err(AcpError::new(
                "permission_not_pending",
                "The permission request is no longer pending.",
            ));
        };
        if pending.id != permission_id {
            return Err(AcpError::new(
                "permission_mismatch",
                "The permission response does not match this session's pending request.",
            ));
        }
        if let Some(expected) = pending.turn_id.as_deref() {
            if turn_id != Some(expected) {
                return Err(AcpError::new(
                    "stale_permission",
                    "The permission response belongs to a different turn.",
                ));
            }
        }
        let resolution = match option_id {
            Some(option) if !pending.option_ids.iter().any(|id| id == option) => {
                return Err(AcpError::new(
                    "invalid_permission_option",
                    "That option was not offered by the agent.",
                ));
            }
            Some(option) => PermissionResolution::Selected(option.to_owned()),
            None => PermissionResolution::Cancelled,
        };
        let pending = slot.take().expect("checked above");
        let _ = pending.sender.send(resolution);
        Ok(())
    }

    fn clear_pending(&self, permission_id: &str) {
        let mut slot = self
            .inner
            .pending_permission
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if slot.as_ref().map(|pending| pending.id.as_str()) == Some(permission_id) {
            *slot = None;
        }
    }

    fn cancel_permissions(&self) {
        let pending = {
            let mut slot = self
                .inner
                .pending_permission
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            slot.take()
        };
        if let Some(pending) = pending {
            let _ = pending.sender.send(PermissionResolution::Cancelled);
        }
    }

    fn apply_tool(&self, update: super::protocol::ToolUpdate, turn_id: Option<String>) {
        let merged = {
            let mut calls = self
                .inner
                .tool_calls
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            match update {
                super::protocol::ToolUpdate::Call(call) => calls.apply_call(&call),
                super::protocol::ToolUpdate::Update(update) => calls.apply_update(&update),
            }
        };
        self.emit(AcpEvent::ToolCall {
            seq: 0,
            session_id: self.session_id.clone(),
            turn_id,
            tool_call: merged,
        });
    }
}

/// Spawn and drive one child to completion. Called on a dedicated OS thread.
pub(crate) fn run(
    state: Arc<RuntimeState>,
    workspace: PathBuf,
    config: AcpConfig,
    mut commands: mpsc::UnboundedReceiver<Command>,
    mcp_servers: Vec<McpServer>,
) {
    state.status(AcpStatus::Starting, None, None);

    let runtime = match tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(error) => {
            state.fail(AcpError::new(
                "runtime_unavailable",
                format!("Could not start the agent runtime: {error}"),
            ));
            return;
        }
    };

    let scene = config.scene.clone();
    let result = runtime.block_on(run_connection(
        state.clone(),
        workspace,
        config,
        &mut commands,
        mcp_servers,
    ));

    // The child is gone; no ticket or grant may outlive it.
    if let Some(scene) = &scene {
        scene.release_agent_session(&state.session_id);
    }

    if let Err(error) = result {
        state.fail(error);
    } else if state.inner.terminal.load(Ordering::SeqCst) {
        // A terminal event was already emitted (stop or failure).
    } else {
        state.fail(AcpError::new(
            "agent_exited",
            format!(
                "{} exited before the session stopped.",
                state.profile.display_name
            ),
        ));
    }
}

async fn run_connection(
    state: Arc<RuntimeState>,
    workspace: PathBuf,
    config: AcpConfig,
    commands: &mut mpsc::UnboundedReceiver<Command>,
    mcp_servers: Vec<McpServer>,
) -> Result<(), AcpError> {
    let agent_config =
        AcpAgentConfig::new(state.profile.executable.clone()).args(state.profile.args.clone());
    let debug_state = state.clone();
    let agent = AcpAgent::new(agent_config).with_debug(move |line, direction| match direction {
        LineDirection::Stderr => debug_state.push_stderr(line),
        LineDirection::Stdout => {
            if serde_json::from_str::<serde_json::Value>(line).is_err() {
                debug_state.mark_invalid_stdout();
            }
        }
        LineDirection::Stdin => {}
    });

    let notification_state = state.clone();
    let permission_state = state.clone();
    let config_for_handlers = config.clone();

    let connection_state = state.clone();
    let connection = Client
        .v1()
        .on_receive_notification(
            async move |notification: SessionNotification, _cx| {
                handle_notification(notification_state.clone(), notification);
                Ok(())
            },
            agent_client_protocol::on_receive_notification!(),
        )
        .on_receive_request(
            async move |request: RequestPermissionRequest, responder, _cx| {
                handle_permission(
                    permission_state.clone(),
                    config_for_handlers.permission_timeout,
                    request,
                    responder,
                )
                .await
            },
            agent_client_protocol::on_receive_request!(),
        )
        .connect_with(agent, async move |cx| {
            match run_protocol(state.clone(), workspace, config, commands, mcp_servers, cx).await {
                Ok(()) => Ok(()),
                Err(error) => {
                    state.fail(error);
                    Ok(())
                }
            }
        });

    connection
        .await
        .map_err(|error| map_sdk_error(&connection_state, error, "connection"))
}

async fn run_protocol(
    state: Arc<RuntimeState>,
    workspace: PathBuf,
    config: AcpConfig,
    commands: &mut mpsc::UnboundedReceiver<Command>,
    mcp_servers: Vec<McpServer>,
    cx: agent_client_protocol::v1::ConnectionTo<agent_client_protocol::Agent>,
) -> Result<(), AcpError> {
    let initialize = InitializeRequest::new(NeutralProtocolVersion::V1);
    let init_response = match tokio::time::timeout(
        config.startup_timeout,
        cx.send_request(initialize).block_task(),
    )
    .await
    {
        Ok(Ok(response)) => response,
        Ok(Err(error)) => return Err(map_sdk_error(&state, error, "initialize")),
        Err(_) => {
            return Err(if state.saw_invalid_stdout() {
                AcpError::new(
                    "invalid_output",
                    format!(
                        "{} wrote stdout that is not valid ACP JSON.",
                        state.profile.display_name
                    ),
                )
            } else {
                AcpError::new(
                    "startup_timeout",
                    format!(
                        "{} did not answer initialize in time.",
                        state.profile.display_name
                    ),
                )
            })
        }
    };

    if init_response.protocol_version.as_u16() != NeutralProtocolVersion::V1.as_u16() {
        return Err(AcpError::new(
            "unsupported_version",
            format!(
                "{} negotiated ACP version {}, but this editor speaks version 1.",
                state.profile.display_name,
                init_response.protocol_version.as_u16()
            ),
        ));
    }

    let mut session_request = NewSessionRequest::new(workspace.clone());
    let scene_context = if mcp_servers.is_empty() {
        None
    } else if init_response
        .agent_capabilities
        .session_capabilities
        .system_prompt
        .is_some()
    {
        session_request.system_prompt = Some(SystemPrompt::new(vec![SCENE_INSTRUCTIONS.into()]));
        None
    } else {
        // OpenCode accepts assistant-only ACP text as context for the model.
        Some(ContentBlock::Text(
            TextContent::new(SCENE_INSTRUCTIONS)
                .annotations(Annotations::new().audience(vec![Role::Assistant])),
        ))
    };
    session_request.mcp_servers = mcp_servers;
    let session_response = match tokio::time::timeout(
        config.startup_timeout,
        cx.send_request(session_request).block_task(),
    )
    .await
    {
        Ok(Ok(response)) => response,
        Ok(Err(error)) => return Err(map_sdk_error(&state, error, "session/new")),
        Err(_) => {
            return Err(AcpError::new(
                "session_timeout",
                format!(
                    "{} did not create a session in time.",
                    state.profile.display_name
                ),
            ))
        }
    };
    let agent_session_id = session_response.session_id.0.to_string();
    state.set_agent_session(agent_session_id.clone());
    if let Some(scene) = &config.scene {
        scene
            .activate_agent_ticket(&state.session_id)
            .map_err(|message| {
                AcpError::new(
                    "ticket_activation_failed",
                    format!(
                        "{} was created, but its scene ticket is no longer valid: {message}",
                        state.profile.display_name
                    ),
                )
            })?;
    }
    state.emit(AcpEvent::ConfigOptions {
        seq: 0,
        session_id: state.session_id.clone(),
        options: serde_json::to_value(session_response.config_options.unwrap_or_default())
            .unwrap_or_default(),
    });
    state.ready(&init_response.agent_capabilities);

    let mut active: Option<PromptRun> = None;

    loop {
        if active.is_none() {
            tokio::select! {
                command = commands.recv() => {
                    match command {
                        Some(Command::Prompt { turn_id, text, ack }) => {
                            if text.trim().is_empty() {
                                let _ = ack.send(Err(AcpError::new("empty_prompt", "Enter a prompt before sending.")));
                                continue;
                            }
                            state.set_turn(Some(turn_id.clone()));
                            state.note_specialist_resumed();
                            let mut prompt = vec![text.into()];
                            prompt.extend(scene_context.clone());
                            let sent = cx.send_request(PromptRequest::new(
                                agent_session_id.clone(),
                                prompt,
                            ));
                            let future = Box::pin(sent.block_task());
                            let _ = ack.send(Ok(()));
                            state.status(AcpStatus::Prompting, Some(turn_id.clone()), None);
                            active = Some(PromptRun { turn_id, future });
                        }
                        Some(Command::SetConfig { config_id, value, ack }) => {
                            let request = SetSessionConfigOptionRequest::new(agent_session_id.clone(), config_id, SessionConfigOptionValue::ValueId { value: value.into() });
                            let result = match tokio::time::timeout(Duration::from_secs(4), cx.send_request(request).block_task()).await {
                                Ok(Ok(response)) => {
                                    state.emit(AcpEvent::ConfigOptions { seq: 0, session_id: state.session_id.clone(), options: serde_json::to_value(response.config_options).unwrap_or_default() });
                                    Ok(())
                                },
                                Ok(Err(error)) => Err(map_sdk_error(&state, error, "session/set_config_option")),
                                Err(_) => Err(AcpError::new("command_timeout", "The agent did not change the model in time.")),
                            };
                            let _ = ack.send(result);
                        }
                        Some(Command::Cancel { .. }) => {
                            // No prompt is running: cancellation is idempotent.
                        }
                        Some(Command::Permission { ack, .. }) => {
                            let _ = ack.send(Err(AcpError::new(
                                "permission_not_pending",
                                "The permission request is no longer pending.",
                            )));
                        }
                        Some(Command::Stop) => {
                            state.stopped();
                            return Ok(());
                        }
                        None => {
                            state.stop_without_event();
                            return Ok(());
                        }
                    }
                }
                _ = cx.incoming_closed() => {
                    return Err(AcpError::new(
                        "agent_exited",
                        format!("{} exited before the session stopped.", state.profile.display_name),
                    ));
                }
            }
            continue;
        }

        let prompt = active.as_mut().expect("checked above");
        tokio::select! {
            result = &mut prompt.future => {
                let turn_id = prompt.turn_id.clone();
                active = None;
                state.set_turn(None);
                match result {
                    Ok(response) => {
                        let reason = stop_reason(response.stop_reason);
                        state.emit(AcpEvent::TurnEnded {
                            seq: 0,
                            session_id: state.session_id.clone(),
                            turn_id: Some(turn_id),
                            stop_reason: reason,
                        });
                        state.status(AcpStatus::Ready, None, None);
                    }
                    Err(error) => {
                        let mapped = map_sdk_error(&state, error, "session/prompt");
                        return Err(mapped);
                    }
                }
            }
            command = commands.recv() => {
                match command {
                    Some(Command::Cancel { turn_id }) if turn_id == prompt.turn_id => {
                        state.status(AcpStatus::Cancelling, Some(turn_id.clone()), None);
                        state.note_specialist_cancelled();
                        state.cancel_permissions();
                        let _ = cx.send_notification(CancelNotification::new(agent_session_id.clone()));
                        let deadline = tokio::time::sleep(config.cancel_timeout);
                        tokio::pin!(deadline);
                        tokio::select! {
                            result = &mut prompt.future => {
                                active = None;
                                state.set_turn(None);
                                match result {
                                    Ok(response) => {
                                        state.emit(AcpEvent::TurnEnded {
                                            seq: 0,
                                            session_id: state.session_id.clone(),
                                            turn_id: Some(turn_id),
                                            stop_reason: stop_reason(response.stop_reason),
                                        });
                                        state.status(AcpStatus::Ready, None, None);
                                    }
                                    Err(error) => {
                                        let mapped = map_sdk_error(&state, error, "session/prompt");
                                        return Err(mapped);
                                    }
                                }
                            }
                            _ = &mut deadline => {
                                return Err(AcpError::new(
                                    "cancel_timeout",
                                    format!("{} did not answer the cancel in time; the session was stopped.", state.profile.display_name),
                                ));
                            }
                            command = commands.recv() => {
                                if matches!(command, Some(Command::Stop) | None) {
                                    state.cancel_permissions();
                                    let _ = cx.send_notification(CancelNotification::new(agent_session_id.clone()));
                                    state.stopped();
                                    return Ok(());
                                }
                                if let Some(Command::Prompt { ack, .. }) = command {
                                    let _ = ack.send(Err(AcpError::new("prompt_in_progress", "Wait for the active prompt to finish or cancel it.")));
                                }
                            }
                        }
                    }
                    Some(Command::Cancel { .. }) => {
                        // Stale turn id: ignore, never cancel the replacement turn.
                    }
                    Some(Command::Permission { turn_id, permission_id, option_id, ack }) => {
                        let result = state.resolve_permission(&permission_id, turn_id.as_deref(), option_id.as_deref());
                        let _ = ack.send(result);
                    }
                    Some(Command::Prompt { ack, .. }) | Some(Command::SetConfig { ack, .. }) => {
                        let _ = ack.send(Err(AcpError::new("prompt_in_progress", "Wait for the active prompt to finish or cancel it.")));
                    }
                    Some(Command::Stop) | None => {
                        state.cancel_permissions();
                        let _ = cx.send_notification(CancelNotification::new(agent_session_id.clone()));
                        state.stopped();
                        return Ok(());
                    }
                }
            }
            _ = cx.incoming_closed() => {
                state.cancel_permissions();
                return Err(AcpError::new(
                    "agent_exited",
                    format!("{} exited during the prompt.", state.profile.display_name),
                ));
            }
        }
    }
}

struct PromptRun {
    turn_id: String,
    future: std::pin::Pin<
        Box<
            dyn std::future::Future<
                    Output = Result<
                        agent_client_protocol::v1::schema::PromptResponse,
                        agent_client_protocol::Error,
                    >,
                > + Send,
        >,
    >,
}

fn handle_notification(state: Arc<RuntimeState>, notification: SessionNotification) {
    if state.agent_session().as_deref() != Some(notification.session_id.0.as_ref()) {
        return;
    }
    if let Some(meta) = &notification.meta {
        state.apply_specialist_meta(meta);
    }
    if let SessionUpdate::ConfigOptionUpdate(update) = &notification.update {
        state.emit(AcpEvent::ConfigOptions {
            seq: 0,
            session_id: state.session_id.clone(),
            options: serde_json::to_value(&update.config_options).unwrap_or_default(),
        });
    }
    let turn_id = state.current_turn();
    if let Some((role, message_id, text)) = message_from_update(&notification.update) {
        if !text.is_empty() {
            state.emit(AcpEvent::Message {
                seq: 0,
                session_id: state.session_id.clone(),
                turn_id: turn_id.clone(),
                message_id,
                role,
                text,
            });
        }
    }
    if let Some(tool) = tool_update(&notification.update) {
        state.apply_tool(tool, turn_id);
    }
}

async fn handle_permission(
    state: Arc<RuntimeState>,
    timeout: Duration,
    request: RequestPermissionRequest,
    responder: agent_client_protocol::v1::Responder<RequestPermissionResponse>,
) -> Result<(), agent_client_protocol::Error> {
    if state.agent_session().as_deref() != Some(request.session_id.0.as_ref()) {
        return responder.respond(RequestPermissionResponse::new(
            RequestPermissionOutcome::Cancelled,
        ));
    }
    let permission_id = state.next_permission_id();
    let turn_id = state.current_turn();
    let options: Vec<AcpPermissionOption> = request
        .options
        .iter()
        .map(|option| AcpPermissionOption {
            option_id: option.option_id.0.to_string(),
            name: option.name.clone(),
            kind: option_kind(option),
        })
        .collect();
    let option_ids = request
        .options
        .iter()
        .map(|option| option.option_id.0.to_string())
        .collect();
    let (sender, receiver) = oneshot::channel();
    let pending = PendingPermission {
        id: permission_id.clone(),
        turn_id: turn_id.clone(),
        option_ids,
        sender,
    };
    if state.set_pending(pending).is_err() {
        return responder.respond(RequestPermissionResponse::new(
            RequestPermissionOutcome::Cancelled,
        ));
    }
    state.emit(AcpEvent::Permission {
        seq: 0,
        session_id: state.session_id.clone(),
        turn_id,
        permission_id: permission_id.clone(),
        tool_call_id: request.tool_call.tool_call_id.0.to_string(),
        title: request
            .tool_call
            .fields
            .title
            .clone()
            .unwrap_or_else(|| "Tool permission".to_owned()),
        options,
    });

    let resolution = match tokio::time::timeout(timeout, receiver).await {
        Ok(Ok(resolution)) => resolution,
        _ => {
            state.clear_pending(&permission_id);
            PermissionResolution::Cancelled
        }
    };
    let response = match resolution {
        PermissionResolution::Selected(option_id) => RequestPermissionResponse::new(
            RequestPermissionOutcome::Selected(SelectedPermissionOutcome::new(option_id)),
        ),
        PermissionResolution::Cancelled => {
            RequestPermissionResponse::new(RequestPermissionOutcome::Cancelled)
        }
    };
    responder.respond(response)
}

fn option_kind(option: &PermissionOption) -> String {
    match option.kind {
        PermissionOptionKind::AllowOnce => "allowOnce",
        PermissionOptionKind::AllowAlways => "allowAlways",
        PermissionOptionKind::RejectOnce => "rejectOnce",
        PermissionOptionKind::RejectAlways => "rejectAlways",
        _ => "unknown",
    }
    .to_owned()
}

fn map_sdk_error(
    state: &RuntimeState,
    error: agent_client_protocol::Error,
    phase: &str,
) -> AcpError {
    let text = error.to_string();
    if text.contains("peer negotiated") && text.contains("protocol version") {
        return AcpError::new(
            "unsupported_version",
            format!(
                "{} negotiated an unsupported ACP version. This editor speaks version 1.",
                state.profile.display_name
            ),
        );
    }
    if text.contains("receiver is gone")
        || text.contains("Process exited")
        || text.contains("connection closed")
        || (text.contains("stdout") && text.contains("closed"))
    {
        let mut message = format!(
            "{} exited before completing {phase}.",
            state.profile.display_name
        );
        let tail = state.stderr_tail();
        if !tail.is_empty() {
            message.push_str(" Recent diagnostics: ");
            message.push_str(&tail.join(" | "));
        }
        return AcpError::new("agent_exited", message);
    }
    if text.contains("expected value")
        || text.contains("expected ident")
        || text.contains("EOF while parsing")
        || text.contains("Invalid JSON")
        || text.contains("invalid json")
    {
        return AcpError::new(
            "invalid_output",
            format!(
                "{} wrote an invalid ACP message while handling {phase}.",
                state.profile.display_name
            ),
        );
    }
    if text.contains("No such file") || text.contains("not found") {
        return AcpError::new(
            "missing_executable",
            format!(
                "{} could not be launched. Select its executable in agent settings.",
                state.profile.display_name
            ),
        );
    }
    if error.code == ErrorCode::AUTH_REQUIRED {
        return AcpError::new(
            "auth_required",
            format!(
                "{} needs local authentication. Sign in with that harness, then retry.",
                state.profile.display_name
            ),
        );
    }
    if agent_client_protocol::is_connection_terminated(&error)
        || agent_client_protocol::is_incoming_transport_closed(&error)
    {
        let mut message = format!(
            "{} exited before completing {phase}.",
            state.profile.display_name
        );
        let tail = state.stderr_tail();
        if !tail.is_empty() {
            message.push_str(" Recent diagnostics: ");
            message.push_str(&tail.join(" | "));
        }
        return AcpError::new("agent_exited", message);
    }
    if error.code == ErrorCode::PARSE_ERROR {
        return AcpError::new(
            "invalid_output",
            format!(
                "{} wrote an invalid ACP message while handling {phase}.",
                state.profile.display_name
            ),
        );
    }
    AcpError::new(
        "agent_error",
        format!(
            "{} failed during {phase}: {}",
            state.profile.display_name,
            sanitize_diagnostic(&text)
        ),
    )
}

impl RuntimeState {
    fn stop_without_event(&self) {
        self.inner.terminal.store(true, Ordering::SeqCst);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::acp::protocol::AcpEvent;
    use crate::acp::{AcpEventSink, AcpStatus};

    struct RecordingSink(Mutex<Vec<AcpEvent>>);

    impl AcpEventSink for RecordingSink {
        fn send(&self, event: &AcpEvent) -> Result<(), String> {
            self.0.lock().unwrap().push(event.clone());
            Ok(())
        }
    }

    fn state() -> (Arc<RuntimeState>, Arc<RecordingSink>) {
        let sink = Arc::new(RecordingSink(Mutex::new(Vec::new())));
        let state = Arc::new(RuntimeState::new(
            "session-1".to_owned(),
            AgentProfile::opencode(PathBuf::from("/bin/sh")),
            sink.clone(),
            128,
            None,
        ));
        (state, sink)
    }

    #[test]
    fn permission_resolution_validates_id_turn_and_option() {
        let (state, _) = state();
        let (sender, _receiver) = oneshot::channel();
        state
            .set_pending(PendingPermission {
                id: "permission-1".to_owned(),
                turn_id: Some("turn-1".to_owned()),
                option_ids: vec!["allow".to_owned()],
                sender,
            })
            .ok()
            .unwrap();

        assert_eq!(
            state
                .resolve_permission("permission-2", Some("turn-1"), Some("allow"))
                .unwrap_err()
                .code,
            "permission_mismatch"
        );
        assert_eq!(
            state
                .resolve_permission("permission-1", Some("turn-2"), Some("allow"))
                .unwrap_err()
                .code,
            "stale_permission"
        );
        assert_eq!(
            state
                .resolve_permission("permission-1", Some("turn-1"), Some("other"))
                .unwrap_err()
                .code,
            "invalid_permission_option"
        );
        state
            .resolve_permission("permission-1", Some("turn-1"), Some("allow"))
            .unwrap();
        assert_eq!(
            state
                .resolve_permission("permission-1", Some("turn-1"), Some("allow"))
                .unwrap_err()
                .code,
            "permission_not_pending"
        );
    }

    #[test]
    fn failure_is_terminal_and_reports_status_once() {
        let (state, sink) = state();
        state.fail(AcpError::new("agent_exited", "gone"));
        state.fail(AcpError::new("agent_exited", "gone again"));
        let events = sink.0.lock().unwrap();
        let failures = events
            .iter()
            .filter(|event| {
                matches!(
                    event,
                    AcpEvent::Status {
                        status: AcpStatus::Failed,
                        ..
                    }
                )
            })
            .count();
        assert_eq!(failures, 1);
    }
}
