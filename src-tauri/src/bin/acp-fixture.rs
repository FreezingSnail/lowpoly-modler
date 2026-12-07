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
use std::process;
use std::sync::mpsc::{self, RecvTimeoutError};
use std::thread;
use std::time::Duration;

use serde_json::{json, Value};

const SESSION_ID: &str = "fixture-session";
const PERMISSION_ID: u64 = 900;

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
}

impl State {
    fn new(mode: String, log_path: Option<String>) -> Self {
        Self {
            mode,
            log_path,
            pending_prompt: None,
            awaiting_cancel: false,
            awaiting_permission: false,
            permission_used: false,
            muted: false,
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
    let mut state = State::new(mode.clone(), log_path);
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
    let args: Vec<String> = env::args().collect();
    let mut i = 1;
    while i < args.len() {
        if args[i] == "--log" {
            if let Some(path) = args.get(i + 1) {
                return Some(path.clone());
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
            log_event(state, "request", Some(&method), Some(&id), params);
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
            handle_client_response(state, out, &id);
        }
        (None, None) => {}
    }
}

fn handle_request(
    state: &mut State,
    out: &mut impl Write,
    method: &str,
    id: &Value,
    _params: Option<&Value>,
) {
    match method {
        "initialize" => {
            if state.mode == "malformed-stdout" {
                let _ = out.write_all(b"this is not json\n");
                let _ = out.flush();
                state.muted = true;
                return;
            }
            let result = if state.mode == "unsupported-version" {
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
            respond(state, out, id, Some(method), result);
        }
        "session/new" => {
            if state.mode == "auth-required" {
                respond_error(
                    state,
                    out,
                    id,
                    Some(method),
                    -32000,
                    "Authentication required",
                );
            } else {
                respond(
                    state,
                    out,
                    id,
                    Some(method),
                    json!({ "sessionId": SESSION_ID }),
                );
            }
        }
        "session/prompt" => handle_prompt(state, out, id),
        _ => respond_error(state, out, id, Some(method), -32601, "Method not found"),
    }
}

fn handle_prompt(state: &mut State, out: &mut impl Write, id: &Value) {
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

fn handle_client_response(state: &mut State, out: &mut impl Write, id: &Value) {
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
    let params = json!({
        "sessionId": SESSION_ID,
        "toolCall": {
            "toolCallId": "tool-1",
            "title": "Echo input",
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
