//! Independent scripted ACP v1 test agent.
//!
//! Speaks newline-delimited JSON-RPC 2.0 over stdin/stdout. stderr is only for
//! the fixture's own diagnostics; integration tests capture it separately.
//!
//! Mode selection: `--mode <mode>` on the command line, else `ACP_FIXTURE_MODE`,
//! else `normal`.
//!
//! Optional `ACP_FIXTURE_LOG=<absolute path>` appends one JSON line per event.

use std::env;
use std::fs::OpenOptions;
use std::io::{self, BufRead, Write};
use std::os::unix::net::UnixStream;
use std::process;
use std::sync::mpsc::{self, RecvTimeoutError};
use std::thread;
use std::time::Duration;

use modler_scene_ipc::{
    read_envelope, write_envelope, AttachmentState, Envelope, HelloFrame, RequestAction,
    RequestFrame, RequestPayload, MAX_REQUEST_BYTES, MAX_RESPONSE_BYTES, PROTOCOL_VERSION,
};
use serde_json::{json, Value};

const SPECIALIST_ANIMATION_BATCH: &str =
    include_str!("../../crates/modler-mcp/fixtures/specialist-kiosk-animation-batch.json");

const SESSION_ID: &str = "fixture-session";
const PERMISSION_ID: u64 = 900;

fn config_options(model: &str) -> Value {
    json!([
        {
            "id": "model",
            "name": "Model",
            "category": "model",
            "type": "select",
            "currentValue": model,
            "options": [
                { "value": "fixture-a", "name": "Fixture A" },
                { "value": "fixture-b", "name": "Fixture B" }
            ]
        }
    ])
}

struct State {
    mode: String,
    log_path: Option<String>,
    /// Prompt request id awaiting completion.
    pending_prompt: Option<Value>,
    /// Cancel mode: waiting for session/cancel or $/cancel_request.
    awaiting_cancel: bool,
    /// Normal mode: prompt is waiting for the permission response (id 900).
    awaiting_permission: bool,
    /// Normal mode: the permission flow has already run once.
    permission_used: bool,
    /// Malformed mode: stdout is poisoned; stop responding to anything.
    muted: bool,
    /// Advertised model selection so the desktop panel can exercise it.
    model: String,
    scene_scenario: Option<String>,
    scene_endpoint: Option<String>,
    scene_ticket: Option<String>,
    scene_command: Option<String>,
    scene_done: bool,
    specialist_turn: u32,
    specialist_revision: u64,
    specialist_stream: Option<UnixStream>,
}

impl State {
    fn new(
        mode: String,
        log_path: Option<String>,
        scene: Option<String>,
        scene_endpoint: Option<String>,
    ) -> Self {
        Self {
            mode,
            log_path,
            pending_prompt: None,
            awaiting_cancel: false,
            awaiting_permission: false,
            permission_used: false,
            muted: false,
            model: "fixture-a".to_owned(),
            scene_scenario: scene
                .or_else(|| env::var("ACP_FIXTURE_SCENE").ok())
                .filter(|value| !value.is_empty()),
            scene_endpoint,
            scene_ticket: None,
            scene_command: None,
            scene_done: false,
            specialist_turn: 0,
            specialist_revision: 0,
            specialist_stream: None,
        }
    }
}

fn main() {
    let mode = parse_mode();
    let log_arg = parse_log_arg();

    // Startup-only failure modes: no protocol output at all.
    match mode.as_str() {
        "failed-startup" => process::exit(7),
        "early-eof" => process::exit(0),
        _ => {}
    }

    let log_path = log_arg.or_else(|| env::var("ACP_FIXTURE_LOG").ok().filter(|p| !p.is_empty()));
    let mut state = State::new(
        mode.clone(),
        log_path,
        parse_arg("--scene"),
        parse_arg("--scene-endpoint"),
    );
    log_event(
        &state,
        "startup",
        None,
        None,
        Some(&json!({ "pid": process::id() })),
    );

    let (tx, rx) = mpsc::channel::<String>();
    thread::spawn(move || {
        let stdin = io::stdin();
        let mut lock = stdin.lock();
        let mut line = String::new();
        loop {
            line.clear();
            match lock.read_line(&mut line) {
                Ok(0) => break,
                Ok(_) => {
                    if tx.send(line.clone()).is_err() {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
    });

    let stdout = io::stdout();
    let mut out = stdout.lock();

    // Silent mode consumes input but never writes, so the parent times out.
    if mode == "silent" {
        while rx.recv().is_ok() {}
        return;
    }

    loop {
        let line = if state.awaiting_cancel {
            match rx.recv_timeout(Duration::from_secs(5)) {
                Ok(line) => line,
                Err(RecvTimeoutError::Timeout) => {
                    respond_cancelled(&mut state, &mut out);
                    continue;
                }
                Err(RecvTimeoutError::Disconnected) => {
                    respond_cancelled(&mut state, &mut out);
                    break;
                }
            }
        } else {
            match rx.recv() {
                Ok(line) => line,
                Err(_) => break,
            }
        };

        handle_line(&mut state, &mut out, &line);
    }
}

fn parse_log_arg() -> Option<String> {
    parse_arg("--log")
}

fn parse_arg(name: &str) -> Option<String> {
    let args: Vec<String> = env::args().collect();
    let mut i = 1;
    while i < args.len() {
        if args[i] == name {
            if let Some(value) = args.get(i + 1) {
                return Some(value.clone());
            }
        }
        i += 1;
    }
    None
}

fn parse_mode() -> String {
    let args: Vec<String> = env::args().collect();
    let mut i = 1;
    while i < args.len() {
        if args[i] == "--mode" {
            if let Some(mode) = args.get(i + 1) {
                return mode.clone();
            }
        }
        i += 1;
    }
    if let Ok(mode) = env::var("ACP_FIXTURE_MODE") {
        if !mode.is_empty() {
            return mode;
        }
    }
    "normal".to_string()
}

fn handle_line(state: &mut State, out: &mut impl Write, line: &str) {
    let trimmed = line.trim();
    if trimmed.is_empty() || state.muted {
        return;
    }

    let value: Value = match serde_json::from_str(trimmed) {
        Ok(value) => value,
        Err(_) => return,
    };

    let method = value
        .get("method")
        .and_then(|m| m.as_str())
        .map(str::to_string);
    let id = value.get("id").cloned();
    let params = value.get("params");

    match (method, id) {
        (Some(method), Some(id)) => {
            let loggable = redact_params_for_log(&method, params);
            log_event(
                state,
                "request",
                Some(&method),
                Some(&id),
                loggable.as_ref(),
            );
            handle_request(state, out, &method, &id, params);
        }
        (Some(method), None) => {
            log_event(state, "notification", Some(&method), None, params);
            handle_notification(state, out, &method);
        }
        (None, Some(id)) => {
            // Response from the client (needed for permission id 900).
            let payload = value
                .get("result")
                .or_else(|| value.get("error"))
                .cloned()
                .unwrap_or(Value::Null);
            log_event(state, "request", None, Some(&id), Some(&payload));
            handle_client_response(state, out, &id, &payload);
        }
        (None, None) => {}
    }
}

fn handle_request(
    state: &mut State,
    out: &mut impl Write,
    method: &str,
    id: &Value,
    params: Option<&Value>,
) {
    match method {
        "initialize" => {
            if state.mode == "malformed-stdout" {
                let _ = out.write_all(b"this is not json\n");
                let _ = out.flush();
                state.muted = true;
                return;
            }
            let mut result = if state.mode == "unsupported-version" {
                json!({
                    "protocolVersion": 2,
                    "agentCapabilities": {},
                    "authMethods": [],
                })
            } else {
                json!({
                    "protocolVersion": 1,
                    "agentCapabilities": {},
                    "authMethods": [],
                    "agentInfo": { "name": "acp-fixture", "version": "0.1.0" },
                })
            };
            if state.mode == "system-prompt" {
                result["agentCapabilities"]["sessionCapabilities"] = json!({ "systemPrompt": {} });
            }
            respond(state, out, id, Some(method), result);
        }
        "session/new" => {
            capture_scene_registration(state, params);
            if state.mode == "auth-required" {
                respond_error(
                    state,
                    out,
                    id,
                    Some(method),
                    -32000,
                    "Authentication required",
                );
            } else if state.mode == "session-fail" {
                respond_error(state, out, id, Some(method), -32001, "session/new failed");
            } else {
                if state.scene_scenario.as_deref() == Some("early") {
                    early_scene_attempt(state);
                }
                respond(
                    state,
                    out,
                    id,
                    Some(method),
                    json!({
                        "sessionId": SESSION_ID,
                        "configOptions": config_options(&state.model),
                    }),
                );
            }
        }
        "session/set_config_option" => {
            let value = params
                .and_then(|params| params.get("value"))
                .and_then(|value| {
                    value
                        .as_str()
                        .or_else(|| value.get("value").and_then(Value::as_str))
                });
            let config_id = params
                .and_then(|params| params.get("configId"))
                .and_then(Value::as_str);
            if config_id != Some("model") || value.is_none() {
                respond_error(
                    state,
                    out,
                    id,
                    Some(method),
                    -32602,
                    "Unknown config option",
                );
            } else {
                state.model = value.unwrap_or("fixture-a").to_owned();
                respond(
                    state,
                    out,
                    id,
                    Some(method),
                    json!({ "configOptions": config_options(&state.model) }),
                );
            }
        }
        "session/prompt" => handle_prompt(state, out, id),
        _ => respond_error(state, out, id, Some(method), -32601, "Method not found"),
    }
}

fn handle_prompt(state: &mut State, out: &mut impl Write, id: &Value) {
    if state.mode == "specialist" {
        handle_specialist_prompt(state, out, id);
        return;
    }
    if state.scene_scenario.is_some() && !state.scene_done {
        state.scene_done = true;
        let summary = run_scene_flow(state);
        log_event(state, "scene", Some("fixture"), None, Some(&summary));
        respond(
            state,
            out,
            id,
            Some("session/prompt"),
            json!({ "stopReason": "end_turn" }),
        );
        return;
    }
    if state.mode == "cancel" {
        state.pending_prompt = Some(id.clone());
        state.awaiting_cancel = true;
        update(
            state,
            out,
            json!({
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": "Working" },
            }),
        );
        return;
    }

    if state.mode == "dropped-permission" {
        update(
            state,
            out,
            json!({
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": "Checking" },
            }),
        );
        send_permission_request(state, out);
        let _ = out.flush();
        process::exit(0);
    }

    // normal / unsupported-version / auth-required prompt handling.
    if state.permission_used {
        // A second prompt is answered immediately with a normal stop reason.
        respond(
            state,
            out,
            id,
            Some("session/prompt"),
            json!({ "stopReason": "end_turn" }),
        );
        return;
    }

    update(
        state,
        out,
        json!({
            "sessionUpdate": "agent_message_chunk",
            "content": { "type": "text", "text": "Hel" },
        }),
    );
    update(
        state,
        out,
        json!({
            "sessionUpdate": "agent_message_chunk",
            "content": { "type": "text", "text": "lo" },
        }),
    );
    update(
        state,
        out,
        json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "tool-1",
            "title": "Echo input",
            "kind": "read",
            "status": "pending",
        }),
    );
    update(
        state,
        out,
        json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "tool-1",
            "status": "in_progress",
        }),
    );

    state.pending_prompt = Some(id.clone());
    state.awaiting_permission = true;
    send_permission_request(state, out);
}

fn handle_notification(state: &mut State, out: &mut impl Write, method: &str) {
    if state.awaiting_cancel && (method == "session/cancel" || method == "$/cancel_request") {
        respond_cancelled(state, out);
    }
}

fn handle_client_response(
    state: &mut State,
    out: &mut impl Write,
    id: &Value,
    payload: &Value,
) {
    if state.mode == "specialist"
        && state.awaiting_permission
        && id.as_u64() == Some(PERMISSION_ID)
    {
        state.awaiting_permission = false;
        let outcome = payload
            .get("params")
            .and_then(|params| params.get("outcome"));
        let option_id = outcome
            .and_then(|outcome| outcome.get("optionId"))
            .and_then(Value::as_str);
        let denied = !matches!(option_id, Some(option) if option.contains("allow"));
        log_event(
            state,
            "specialist-permission",
            Some("session/request_permission"),
            Some(&json!(PERMISSION_ID)),
            Some(&json!({
                "denied": denied,
                "optionKind": if denied { "reject-or-cancel" } else { "allow" },
                "sceneMutated": false,
            })),
        );
        let revision = state.specialist_revision;
        send_specialist_status(
            state,
            out,
            json!({
                "activeRole": "geometry",
                "stage": "reviewer",
                "revision": revision,
                "findings": [{
                    "code": "sampled-pose",
                    "severity": "warning",
                    "ownerRole": "geometry",
                    "affectedIds": ["part-window"],
                    "summary": "fixture summary /private/path must stay out of ACP status"
                }],
                "cancelled": false,
                "resumeAvailable": false,
            }),
        );
        emit_message(
            state,
            out,
            if denied {
                "Permission denied; routed correction is pending geometry review."
            } else {
                "Permission allowed; routed correction is pending geometry review."
            },
        );
        if let Some(prompt_id) = state.pending_prompt.take() {
            respond(
                state,
                out,
                &prompt_id,
                Some("session/prompt"),
                json!({ "stopReason": "end_turn" }),
            );
        }
        return;
    }
    if state.awaiting_permission && id.as_u64() == Some(PERMISSION_ID) {
        state.awaiting_permission = false;
        state.permission_used = true;

        update(
            state,
            out,
            json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "tool-1",
                "status": "completed",
            }),
        );
        update(
            state,
            out,
            json!({
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": "Done" },
            }),
        );

        if let Some(prompt_id) = state.pending_prompt.take() {
            respond(
                state,
                out,
                &prompt_id,
                Some("session/prompt"),
                json!({ "stopReason": "end_turn" }),
            );
        }
    }
}

fn respond_cancelled(state: &mut State, out: &mut impl Write) {
    state.awaiting_cancel = false;
    if state.mode == "specialist" {
        let revision = state.specialist_revision;
        send_specialist_status(
            state,
            out,
            json!({
                "activeRole": "geometry",
                "stage": "geometry",
                "revision": revision,
                "cancelled": true,
                "resumeAvailable": true,
            }),
        );
        log_event(
            state,
            "specialist-cancelled",
            Some("session/cancel"),
            None,
            Some(&json!({ "resumeAvailable": true, "revision": revision })),
        );
    }
    if let Some(prompt_id) = state.pending_prompt.take() {
        respond(
            state,
            out,
            &prompt_id,
            Some("session/prompt"),
            json!({ "stopReason": "cancelled" }),
        );
    }
}

fn update(state: &mut State, out: &mut impl Write, update: Value) {
    let params = json!({
        "sessionId": SESSION_ID,
        "update": update,
    });
    notify(state, out, "session/update", params);
}

fn send_permission_request(state: &mut State, out: &mut impl Write) {
    send_permission_request_titled(state, out, "Echo input");
}

fn send_permission_request_titled(state: &mut State, out: &mut impl Write, title: &str) {
    let params = json!({
        "sessionId": SESSION_ID,
        "toolCall": {
            "toolCallId": "tool-1",
            "title": title,
            "kind": "read",
            "status": "in_progress",
        },
        "options": [
            { "optionId": "allow-once", "name": "Allow once", "kind": "allow_once" },
            { "optionId": "reject-once", "name": "Reject once", "kind": "reject_once" },
        ],
    });
    let message = json!({
        "jsonrpc": "2.0",
        "id": PERMISSION_ID,
        "method": "session/request_permission",
        "params": params,
    });
    log_event(
        state,
        "request",
        Some("session/request_permission"),
        Some(&json!(PERMISSION_ID)),
        message.get("params"),
    );
    send(out, &message);
}

fn emit_message(state: &mut State, out: &mut impl Write, text: &str) {
    update(
        state,
        out,
        json!({
            "sessionUpdate": "agent_message_chunk",
            "content": { "type": "text", "text": text },
        }),
    );
}

fn send_specialist_status(state: &mut State, out: &mut impl Write, status: Value) {
    let params = json!({
        "sessionId": SESSION_ID,
        "update": {
            "sessionUpdate": "agent_message_chunk",
            "content": { "type": "text", "text": "" },
        },
        "_meta": { "modler/specialist": status },
    });
    notify(state, out, "session/update", params);
}

fn handle_specialist_prompt(state: &mut State, out: &mut impl Write, id: &Value) {
    state.specialist_turn += 1;
    let motion = state.scene_scenario.as_deref() == Some("specialist-motion");
    match state.specialist_turn {
        1 => {
            if !specialist_connect(state) {
                emit_message(state, out, "Scene attachment unavailable for specialist fixture.");
                respond(
                    state,
                    out,
                    id,
                    Some("session/prompt"),
                    json!({ "stopReason": "end_turn" }),
                );
                return;
            }
            let summary = specialist_request(
                state,
                RequestAction::Inspect,
                Some(json!({ "kind": "summary" })),
                None,
                "specialist-inspect-1",
            );
            let revision = summary
                .get("revision")
                .and_then(Value::as_u64)
                .unwrap_or(if motion { 10 } else { 7 });
            state.specialist_revision = revision;
            log_event(
                state,
                "specialist-scene",
                Some("inspect"),
                None,
                Some(&json!({
                    "step": "inspect",
                    "revision": revision,
                    "scenario": state.scene_scenario,
                })),
            );
            send_specialist_status(
                state,
                out,
                json!({
                    "role": "animation",
                    "roleConfigured": true,
                    "mode": "role-filtered",
                    "activeRole": "animation",
                    "stage": "animation",
                    "revision": revision,
                    "findings": [],
                    "cancelled": false,
                    "resumeAvailable": false,
                }),
            );
            if motion {
                let batch: Value =
                    serde_json::from_str(SPECIALIST_ANIMATION_BATCH).unwrap_or(Value::Null);
                let apply = specialist_request(
                    state,
                    RequestAction::Apply,
                    None,
                    Some(batch.clone()),
                    "specialist-apply-1",
                );
                let revision = apply
                    .get("revision")
                    .and_then(Value::as_u64)
                    .unwrap_or(11);
                state.specialist_revision = revision;
                log_event(
                    state,
                    "specialist-scene",
                    Some("apply"),
                    None,
                    Some(&json!({
                        "step": "apply",
                        "revision": revision,
                        "batch": batch,
                        "result": apply,
                    })),
                );
                send_specialist_status(
                    state,
                    out,
                    json!({
                        "activeRole": "animation",
                        "stage": "animation",
                        "revision": revision,
                        "findings": [],
                    }),
                );
            }
            emit_message(
                state,
                out,
                "Motion fixture applied; requesting restricted action.",
            );
            state.pending_prompt = Some(id.clone());
            state.awaiting_permission = true;
            send_permission_request_titled(
                state,
                out,
                "Run restricted export outside trusted host configuration",
            );
        }
        2 => {
            let revision = state.specialist_revision;
            send_specialist_status(
                state,
                out,
                json!({
                    "activeRole": "geometry",
                    "stage": "geometry",
                    "revision": revision,
                    "findings": [{
                        "code": "sampled-pose",
                        "severity": "warning",
                        "ownerRole": "geometry",
                        "affectedIds": ["part-window"],
                    }],
                    "cancelled": false,
                    "resumeAvailable": false,
                }),
            );
            emit_message(state, out, "Applying routed geometry correction");
            state.pending_prompt = Some(id.clone());
            state.awaiting_cancel = true;
        }
        _ => {
            let revision = state.specialist_revision;
            send_specialist_status(
                state,
                out,
                json!({
                    "activeRole": "geometry",
                    "stage": "geometry",
                    "revision": revision,
                    "findings": [{
                        "code": "sampled-pose",
                        "severity": "warning",
                        "ownerRole": "geometry",
                        "affectedIds": ["part-window"],
                    }],
                    "cancelled": false,
                    "resumeAvailable": false,
                }),
            );
            let fresh = if state.specialist_stream.is_some() {
                specialist_request(
                    state,
                    RequestAction::Inspect,
                    Some(json!({ "kind": "summary" })),
                    None,
                    "specialist-inspect-resume",
                )
            } else {
                Value::Null
            };
            let fresh_revision = fresh
                .get("revision")
                .and_then(Value::as_u64)
                .unwrap_or(revision);
            state.specialist_revision = fresh_revision;
            log_event(
                state,
                "specialist-scene",
                Some("resume"),
                None,
                Some(&json!({
                    "step": "resume",
                    "freshSummary": true,
                    "revision": fresh_revision,
                })),
            );
            emit_message(
                state,
                out,
                "Resumed from a fresh summary after cancellation.",
            );
            respond(
                state,
                out,
                id,
                Some("session/prompt"),
                json!({ "stopReason": "end_turn" }),
            );
        }
    }
}

fn specialist_connect(state: &mut State) -> bool {
    if state.specialist_stream.is_some() {
        return true;
    }
    let Some(ticket) = state.scene_ticket.clone() else {
        return false;
    };
    let Some(endpoint) = state.scene_endpoint.clone() else {
        return false;
    };
    let Ok(mut stream) = UnixStream::connect(&endpoint) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let hello = Envelope::Hello(HelloFrame {
        version: PROTOCOL_VERSION,
        client_name: "acp-fixture-mcp".to_owned(),
        attach_ticket: Some(ticket),
        delegation: None,
    });
    if write_envelope(&mut stream, &hello, MAX_REQUEST_BYTES).is_err() {
        return false;
    }
    match read_envelope(&mut stream, MAX_RESPONSE_BYTES) {
        Ok(Envelope::Attachment(attachment))
            if attachment.state == AttachmentState::Approved =>
        {
            log_event(
                state,
                "specialist-scene",
                Some("hello"),
                None,
                Some(&json!({ "step": "hello", "state": "approved" })),
            );
            state.specialist_stream = Some(stream);
            true
        }
        Ok(Envelope::Attachment(attachment)) => {
            log_event(
                state,
                "specialist-scene",
                Some("hello"),
                None,
                Some(&json!({ "step": "hello", "state": format!("{:?}", attachment.state) })),
            );
            false
        }
        _ => false,
    }
}

fn specialist_request(
    state: &mut State,
    action: RequestAction,
    query: Option<Value>,
    batch: Option<Value>,
    request_id: &str,
) -> Value {
    let Some(stream) = state.specialist_stream.as_mut() else {
        return json!({ "errorCode": "scene-stream-missing" });
    };
    let frame = RequestFrame {
        id: request_id.to_owned(),
        action,
        batch: batch
            .as_ref()
            .and_then(Value::as_object)
            .cloned()
            .map(RequestPayload::object),
        query: query
            .as_ref()
            .and_then(Value::as_object)
            .cloned()
            .map(RequestPayload::object),
        render: None,
        export: None,
        save: None,
        snapshot: None,
        new_project: None,
        open_project: None,
        import_model: None,
        insert_component: None,
        assign_normal_map: None,
    };
    if write_envelope(stream, &Envelope::Request(frame), MAX_REQUEST_BYTES).is_err() {
        return json!({ "errorCode": "request-write-failed" });
    }
    match read_envelope(stream, MAX_RESPONSE_BYTES) {
        Ok(Envelope::Result(result)) => Value::Object(result.data),
        Ok(Envelope::Error(error)) => {
            json!({ "errorCode": error.code, "message": error.message })
        }
        Ok(_) => json!({ "errorCode": "unexpected-scene-reply" }),
        Err(error) => json!({ "errorCode": "scene-reply-failed", "message": error.to_string() }),
    }
}

fn notify(state: &mut State, out: &mut impl Write, method: &str, params: Value) {
    let message = json!({
        "jsonrpc": "2.0",
        "method": method,
        "params": params,
    });
    log_event(state, "notification", Some(method), None, Some(&params));
    send(out, &message);
}

fn respond(
    state: &mut State,
    out: &mut impl Write,
    id: &Value,
    method: Option<&str>,
    result: Value,
) {
    let message = json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": result,
    });
    log_event(state, "response-sent", method, Some(id), Some(&result));
    send(out, &message);
}

fn respond_error(
    state: &mut State,
    out: &mut impl Write,
    id: &Value,
    method: Option<&str>,
    code: i64,
    message: &str,
) {
    let error = json!({ "code": code, "message": message });
    let payload = json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": error,
    });
    log_event(state, "response-sent", method, Some(id), Some(&error));
    send(out, &payload);
}

fn send(out: &mut impl Write, message: &Value) {
    if let Ok(serialized) = serde_json::to_string(message) {
        if out.write_all(serialized.as_bytes()).is_ok() {
            let _ = out.write_all(b"\n");
        }
        let _ = out.flush();
    }
}

fn capture_scene_registration(state: &mut State, params: Option<&Value>) {
    let Some(servers) = params
        .and_then(|params| params.get("mcpServers"))
        .and_then(Value::as_array)
    else {
        return;
    };
    let Some(server) = servers
        .iter()
        .find(|server| server.get("name").and_then(Value::as_str) == Some("lowpoly-modler"))
    else {
        return;
    };
    state.scene_command = server
        .get("command")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let ticket = server
        .get("env")
        .and_then(Value::as_array)
        .and_then(|env| {
            env.iter().find(|entry| {
                entry.get("name").and_then(Value::as_str) == Some("MODLER_MCP_ATTACH_TICKET")
            })
        })
        .and_then(|entry| entry.get("value"))
        .and_then(Value::as_str)
        .map(str::to_owned);
    let args = server
        .get("args")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    state.scene_ticket = ticket.clone();
    log_event(
        state,
        "scene-registration",
        Some("session/new"),
        None,
        Some(&json!({
            "name": "lowpoly-modler",
            "command": state.scene_command.clone(),
            "args": args,
            "ticketPresent": ticket.is_some(),
        })),
    );
}

fn redact_params_for_log(method: &str, params: Option<&Value>) -> Option<Value> {
    let mut value = params?.clone();
    if method == "session/new" {
        if let Some(servers) = value.get_mut("mcpServers").and_then(Value::as_array_mut) {
            for server in servers {
                if let Some(env) = server.get_mut("env").and_then(Value::as_array_mut) {
                    for entry in env {
                        if entry
                            .get("name")
                            .and_then(Value::as_str)
                            .is_some_and(|name| name.to_ascii_lowercase().contains("ticket"))
                        {
                            entry["value"] = Value::String("[redacted]".to_owned());
                        }
                    }
                }
            }
        }
    }
    redact_ticket_keys(&mut value);
    Some(value)
}

fn redact_ticket_keys(value: &mut Value) {
    match value {
        Value::Object(map) => {
            for (key, entry) in map.iter_mut() {
                if key.to_ascii_lowercase().contains("ticket") {
                    *entry = Value::String("[redacted]".to_owned());
                } else {
                    redact_ticket_keys(entry);
                }
            }
        }
        Value::Array(items) => {
            for item in items {
                redact_ticket_keys(item);
            }
        }
        _ => {}
    }
}

fn early_scene_attempt(state: &mut State) {
    let Some(ticket) = state.scene_ticket.clone() else {
        return;
    };
    let summary = scene_hello(state, &ticket, false);
    log_event(state, "scene-early", Some("hello"), None, Some(&summary));
}

fn run_scene_flow(state: &mut State) -> Value {
    let Some(ticket) = state.scene_ticket.clone() else {
        return json!({ "errorCode": "missing-ticket" });
    };
    let mut summary = scene_hello(state, &ticket, true);
    if state.scene_scenario.as_deref() == Some("replay") {
        let replay = scene_hello(state, &ticket, false);
        summary["replayCode"] = replay
            .get("errorCode")
            .cloned()
            .unwrap_or(Value::String("missing".to_owned()));
    }
    summary
}

fn scene_hello(state: &State, ticket: &str, inspect: bool) -> Value {
    let Some(endpoint) = state.scene_endpoint.clone() else {
        return json!({ "errorCode": "missing-endpoint" });
    };
    let mut stream = match UnixStream::connect(&endpoint) {
        Ok(stream) => stream,
        Err(error) => return json!({ "errorCode": "connect-failed", "message": error.to_string() }),
    };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let hello = Envelope::Hello(HelloFrame {
        version: PROTOCOL_VERSION,
        client_name: "acp-fixture-mcp".to_owned(),
        attach_ticket: Some(ticket.to_owned()),
        delegation: None,
    });
    if let Err(error) = write_envelope(&mut stream, &hello, MAX_REQUEST_BYTES) {
        return json!({ "errorCode": "hello-write-failed", "message": error.to_string() });
    }
    let reply = match read_envelope(&mut stream, MAX_RESPONSE_BYTES) {
        Ok(reply) => reply,
        Err(error) => {
            return json!({ "errorCode": "hello-read-failed", "message": error.to_string() })
        }
    };
    match reply {
        Envelope::Attachment(attachment) => {
            let approved = attachment.state == AttachmentState::Approved;
            if !approved || !inspect {
                if approved {
                    // Keep the native attachment alive for the rest of the
                    // fixture child, like a real MCP tool process would.
                    std::mem::forget(stream);
                }
                return json!({ "state": format!("{:?}", attachment.state) });
            }
            let request = Envelope::Request(RequestFrame {
                id: "acp-fixture-inspect-1".to_owned(),
                action: RequestAction::Inspect,
                batch: None,
                query: None,
                render: None,
                export: None,
                save: None,
                snapshot: None,
                new_project: None,
                open_project: None,
                import_model: None,
                insert_component: None,
                assign_normal_map: None,
            });
            if let Err(error) = write_envelope(&mut stream, &request, MAX_REQUEST_BYTES) {
                return json!({ "state": "approved", "errorCode": "request-write-failed", "message": error.to_string() });
            }
            let summary = match read_envelope(&mut stream, MAX_RESPONSE_BYTES) {
                Ok(Envelope::Result(result)) => {
                    json!({ "state": "approved", "revision": result.data.get("revision").cloned() })
                }
                Ok(Envelope::Error(error)) => {
                    json!({ "state": "approved", "errorCode": error.code, "message": error.message })
                }
                Ok(_) => json!({ "state": "approved", "errorCode": "unexpected-frame" }),
                Err(error) => {
                    json!({ "state": "approved", "errorCode": "result-read-failed", "message": error.to_string() })
                }
            };
            std::mem::forget(stream);
            summary
        }
        Envelope::Error(error) => json!({ "errorCode": error.code, "message": error.message }),
        _ => json!({ "errorCode": "unexpected-hello-reply" }),
    }
}

fn log_event(
    state: &State,
    event: &str,
    method: Option<&str>,
    id: Option<&Value>,
    params: Option<&Value>,
) {
    let Some(path) = state.log_path.as_deref() else {
        return;
    };

    let record = json!({
        "event": event,
        "method": method,
        "id": id,
        "params": params,
    });
    let Ok(serialized) = serde_json::to_string(&record) else {
        return;
    };

    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(path) {
        let _ = file.write_all(serialized.as_bytes());
        let _ = file.write_all(b"\n");
        let _ = file.flush();
    }
}
