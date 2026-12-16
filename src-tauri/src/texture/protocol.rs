//! Public Lowpoly external-texture protocol v1: codec and fault vocabulary.
//!
//! This module owns the wire contract published in
//! `docs/external-texture-protocol.md`. It is deliberately free of socket and
//! Tauri state: parsing, field validation and host-message construction are
//! pure functions so the golden fixtures in the documentation can be asserted
//! directly in unit tests. The server in `server.rs` owns connection state
//! (pairing token, seed staging, ack deadlines) and calls these helpers.
//!
//! Pixel payloads are never modelled here: frames are one JSON metadata
//! message followed by exactly one binary message on the same socket.

use serde_json::{json, Value};
use std::time::Duration;

/// WebSocket path of the public v1 endpoint.
pub const PROTOCOL_PATH: &str = "/lowpoly-texture/v1";
/// Only protocol version this host speaks.
pub const PROTOCOL_VERSION: u64 = 1;
/// Pixel format identifier announced in `welcome`.
pub const PIXEL_FORMAT: &str = "rgba8-srgb-straight";
/// Maximum size of one JSON metadata message, in bytes.
pub const MAX_JSON_BYTES: usize = 16 * 1024;
/// Time from WebSocket upgrade to a valid `hello`.
pub const HELLO_TIMEOUT: Duration = Duration::from_secs(5);
/// Time from welcome+seed bytes to the client's `ready` message.
pub const DEFAULT_READY_TIMEOUT: Duration = Duration::from_secs(10);
/// Clients must not send a new frame sooner than this after the previous.
pub const MIN_FRAME_INTERVAL_MS: u64 = 100;
/// Bound from valid frame receipt to the final `frame-ack`, in milliseconds.
pub const DEFAULT_APPLY_TIMEOUT_MS: u64 = 15_000;
/// Maximum pixel payload of one frame (1024 x 1024 RGBA fits, larger does not).
pub const MAX_PIXEL_BYTES: usize = 4 * 1024 * 1024;
/// Pairing-code lifetime.
pub const PAIRING_TTL: Duration = Duration::from_secs(120);
/// Display names longer than this are truncated, never rejected.
pub const MAX_CLIENT_NAME_CHARS: usize = 128;

// Fault codes. These strings are part of the published contract; renaming one
// is a protocol change.
pub const FAULT_BAD_MESSAGE: &str = "bad-message";
pub const FAULT_UNAUTHORIZED: &str = "unauthorized";
pub const FAULT_UNSUPPORTED_VERSION: &str = "unsupported-version";
pub const FAULT_FRAME_TOO_LARGE: &str = "frame-too-large";
pub const FAULT_WRONG_SIZE: &str = "wrong-size";
pub const FAULT_STALE_SEQUENCE: &str = "stale-sequence";
pub const FAULT_UNEXPECTED_FRAME: &str = "unexpected-frame";
pub const FAULT_EDITOR_BUSY: &str = "editor-busy";
pub const FAULT_PROTECTED_TEXTURE: &str = "protected-texture";
pub const FAULT_LOCAL_EDIT: &str = "local-edit";
pub const FAULT_LAYOUT_CHANGED: &str = "layout-changed";
pub const FAULT_PROJECT_CHANGED: &str = "project-changed";
pub const FAULT_CANVAS_SIZE_CHANGED: &str = "canvas-size-changed";
pub const FAULT_DISCONNECTED: &str = "disconnected";

/// Every fault code a v1 peer may receive in `error`/`status` messages.
pub const ALL_FAULTS: &[&str] = &[
    FAULT_BAD_MESSAGE,
    FAULT_UNAUTHORIZED,
    FAULT_UNSUPPORTED_VERSION,
    FAULT_FRAME_TOO_LARGE,
    FAULT_WRONG_SIZE,
    FAULT_STALE_SEQUENCE,
    FAULT_UNEXPECTED_FRAME,
    FAULT_EDITOR_BUSY,
    FAULT_PROTECTED_TEXTURE,
    FAULT_LOCAL_EDIT,
    FAULT_LAYOUT_CHANGED,
    FAULT_PROJECT_CHANGED,
    FAULT_CANVAS_SIZE_CHANGED,
    FAULT_DISCONNECTED,
];

pub fn is_fault(value: &str) -> bool {
    ALL_FAULTS.contains(&value)
}

/// Identity a client announces in `hello`. Display text only; the host never
/// makes authorization decisions from it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClientInfo {
    pub id: String,
    pub name: String,
    pub version: String,
}

/// One validated client-to-host message.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ClientMessage {
    Hello {
        token: String,
        versions: Vec<u64>,
        client: ClientInfo,
    },
    Ready {
        session_id: String,
    },
    Frame {
        session_id: String,
        seq: u32,
        width: u32,
        height: u32,
        byte_length: usize,
    },
    Pause {
        session_id: String,
        reason: String,
    },
    Disconnect {
        session_id: String,
    },
}

/// Parse one JSON text message. Unknown message types and missing or wrongly
/// typed required fields are [`FAULT_BAD_MESSAGE`]; unrecognized optional
/// fields on known messages are ignored so later versions can add fields
/// without breaking v1 peers.
pub fn parse_client_message(text: &str) -> Result<ClientMessage, &'static str> {
    if text.len() > MAX_JSON_BYTES {
        return Err(FAULT_FRAME_TOO_LARGE);
    }
    let value: Value = serde_json::from_str(text).map_err(|_| FAULT_BAD_MESSAGE)?;
    let object = value.as_object().ok_or(FAULT_BAD_MESSAGE)?;
    let message_type = object
        .get("type")
        .and_then(Value::as_str)
        .ok_or(FAULT_BAD_MESSAGE)?;
    match message_type {
        "hello" => {
            let token = required_string(object, "token")?;
            let versions_value = object.get("versions").ok_or(FAULT_BAD_MESSAGE)?;
            let versions_array = versions_value.as_array().ok_or(FAULT_BAD_MESSAGE)?;
            let mut versions = Vec::with_capacity(versions_array.len());
            for entry in versions_array {
                versions.push(entry.as_u64().ok_or(FAULT_BAD_MESSAGE)?);
            }
            let client_value = object.get("client").ok_or(FAULT_BAD_MESSAGE)?;
            let client_object = client_value.as_object().ok_or(FAULT_BAD_MESSAGE)?;
            let mut name = required_string(client_object, "name")?;
            name = name.chars().take(MAX_CLIENT_NAME_CHARS).collect();
            Ok(ClientMessage::Hello {
                token,
                versions,
                client: ClientInfo {
                    id: required_string(client_object, "id")?,
                    name,
                    version: required_string(client_object, "version")?,
                },
            })
        }
        "ready" => Ok(ClientMessage::Ready {
            session_id: required_string(object, "sessionId")?,
        }),
        "frame" => {
            let seq = required_u64(object, "seq")?;
            if seq == 0 || seq > u32::MAX as u64 {
                return Err(FAULT_BAD_MESSAGE);
            }
            let width = required_u64(object, "width")?;
            let height = required_u64(object, "height")?;
            let byte_length = required_u64(object, "byteLength")?;
            if width > u32::MAX as u64 || height > u32::MAX as u64 {
                return Err(FAULT_BAD_MESSAGE);
            }
            Ok(ClientMessage::Frame {
                session_id: required_string(object, "sessionId")?,
                seq: seq as u32,
                width: width as u32,
                height: height as u32,
                byte_length: byte_length as usize,
            })
        }
        "pause" => {
            let reason = required_string(object, "reason")?;
            if reason != FAULT_CANVAS_SIZE_CHANGED {
                return Err(FAULT_BAD_MESSAGE);
            }
            Ok(ClientMessage::Pause {
                session_id: required_string(object, "sessionId")?,
                reason,
            })
        }
        "disconnect" => Ok(ClientMessage::Disconnect {
            session_id: required_string(object, "sessionId")?,
        }),
        _ => Err(FAULT_BAD_MESSAGE),
    }
}

fn required_string(
    object: &serde_json::Map<String, Value>,
    key: &str,
) -> Result<String, &'static str> {
    let value = object
        .get(key)
        .and_then(Value::as_str)
        .ok_or(FAULT_BAD_MESSAGE)?;
    if value.is_empty() {
        return Err(FAULT_BAD_MESSAGE);
    }
    Ok(value.to_owned())
}

fn required_u64(object: &serde_json::Map<String, Value>, key: &str) -> Result<u64, &'static str> {
    object
        .get(key)
        .and_then(Value::as_u64)
        .ok_or(FAULT_BAD_MESSAGE)
}

/// Checked `width * height * 4` for positive dimensions.
pub fn expected_byte_length(width: u32, height: u32) -> Option<usize> {
    (width as usize)
        .checked_mul(height as usize)
        .and_then(|pixels| pixels.checked_mul(4))
}

/// Texture metadata announced in `welcome`. Host-internal ids are never sent.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WelcomeTexture {
    pub name: String,
    pub width: u32,
    pub height: u32,
    pub byte_length: usize,
    pub shared: bool,
}

/// Limits announced in `welcome`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ProtocolLimits {
    pub max_pixel_bytes: usize,
    pub min_frame_interval_ms: u64,
    pub apply_timeout_ms: u64,
}

/// `{"type":"welcome",...}` sent once after a valid `hello`, immediately
/// before the binary seed bytes.
pub fn welcome_message(
    session_id: &str,
    texture: &WelcomeTexture,
    limits: ProtocolLimits,
) -> String {
    json!({
        "type": "welcome",
        "version": PROTOCOL_VERSION,
        "sessionId": session_id,
        "texture": {
            "name": texture.name,
            "width": texture.width,
            "height": texture.height,
            "byteLength": texture.byte_length,
            "format": PIXEL_FORMAT,
            "shared": texture.shared,
        },
        "limits": {
            "maxPixelBytes": limits.max_pixel_bytes,
            "minFrameIntervalMs": limits.min_frame_interval_ms,
            "applyTimeoutMs": limits.apply_timeout_ms,
        },
    })
    .to_string()
}

/// `{"type":"frame-ack",...}` sent once per accepted sequence, after the
/// webview applied the frame or proved it unchanged.
pub fn frame_ack_message(session_id: &str, seq: u32, outcome: &str) -> String {
    json!({
        "type": "frame-ack",
        "sessionId": session_id,
        "seq": seq,
        "outcome": outcome,
    })
    .to_string()
}

/// `{"type":"status",...}` sent when a link pauses or disconnects. The host
/// closes the socket immediately after sending one of these.
pub fn status_message(session_id: &str, state: &str, reason: &str) -> String {
    json!({
        "type": "status",
        "sessionId": session_id,
        "state": state,
        "reason": reason,
    })
    .to_string()
}

/// `{"type":"error",...}` sent before closing a peer that violated the
/// protocol. `sessionId`/`seq` are included when the failing message carried
/// them (or the session is already established).
pub fn error_message(code: &str, session_id: Option<&str>, seq: Option<u32>) -> String {
    let mut payload = json!({ "type": "error", "code": code });
    if let Some(session_id) = session_id {
        payload["sessionId"] = json!(session_id);
    }
    if let Some(seq) = seq {
        payload["seq"] = json!(seq);
    }
    payload.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn golden_hello_parses() {
        let parsed = parse_client_message(
            r#"{"type":"hello","token":"ab12","versions":[2,1],"client":{"id":"reference-client","name":"Reference Client","version":"1.0.0"},"futureField":true}"#,
        )
        .unwrap();
        assert_eq!(
            parsed,
            ClientMessage::Hello {
                token: "ab12".to_owned(),
                versions: vec![2, 1],
                client: ClientInfo {
                    id: "reference-client".to_owned(),
                    name: "Reference Client".to_owned(),
                    version: "1.0.0".to_owned(),
                },
            }
        );
    }

    #[test]
    fn golden_frame_ack_matches_published_example() {
        // The exact example from docs/external-texture-protocol.md.
        let text = frame_ack_message("example-session", 3, "applied");
        let parsed: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(
            parsed,
            json!({"type":"frame-ack","sessionId":"example-session","seq":3,"outcome":"applied"})
        );
    }

    #[test]
    fn welcome_announces_texture_limits_and_format() {
        let text = welcome_message(
            "s-1",
            &WelcomeTexture {
                name: "Shared texture page".to_owned(),
                width: 4,
                height: 3,
                byte_length: 48,
                shared: true,
            },
            ProtocolLimits {
                max_pixel_bytes: MAX_PIXEL_BYTES,
                min_frame_interval_ms: MIN_FRAME_INTERVAL_MS,
                apply_timeout_ms: DEFAULT_APPLY_TIMEOUT_MS,
            },
        );
        let parsed: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(parsed["type"], "welcome");
        assert_eq!(parsed["version"], 1);
        assert_eq!(parsed["texture"]["format"], "rgba8-srgb-straight");
        assert_eq!(parsed["texture"]["byteLength"], 48);
        assert_eq!(parsed["texture"]["shared"], true);
        assert_eq!(parsed["limits"]["maxPixelBytes"], MAX_PIXEL_BYTES);
        assert_eq!(parsed["limits"]["minFrameIntervalMs"], 100);
        assert_eq!(parsed["limits"]["applyTimeoutMs"], 15_000);
    }

    #[test]
    fn malformed_and_mistyped_messages_are_bad_message() {
        for text in [
            "not json",
            "[1,2]",
            r#"{"type":"nope"}"#,
            r#"{"type":"hello","token":"t"}"#,
            r#"{"type":"hello","token":"t","versions":[1],"client":{"id":"i","name":"n"}}"#,
            r#"{"type":"hello","token":"t","versions":"1","client":{"id":"i","name":"n","version":"v"}}"#,
            r#"{"type":"frame","sessionId":"s","seq":0,"width":1,"height":1,"byteLength":4}"#,
            r#"{"type":"frame","sessionId":"s","seq":1.5,"width":1,"height":1,"byteLength":4}"#,
            r#"{"type":"frame","sessionId":"s","seq":4294967296,"width":1,"height":1,"byteLength":4}"#,
            r#"{"type":"pause","sessionId":"s","reason":"local-edit"}"#,
            r#"{"type":"ready"}"#,
            r#"{"type":"disconnect","sessionId":""}"#,
        ] {
            assert_eq!(
                parse_client_message(text),
                Err(FAULT_BAD_MESSAGE),
                "message: {text}"
            );
        }
    }

    #[test]
    fn oversized_json_is_frame_too_large_at_the_codec_boundary() {
        let oversized = format!(
            r#"{{"type":"ready","sessionId":"{}"}}"#,
            "x".repeat(MAX_JSON_BYTES)
        );
        assert_eq!(parse_client_message(&oversized), Err(FAULT_FRAME_TOO_LARGE));
    }

    #[test]
    fn frame_and_pause_parse_with_session_binding() {
        assert_eq!(
            parse_client_message(
                r#"{"type":"frame","sessionId":"s","seq":7,"width":4,"height":3,"byteLength":48}"#
            )
            .unwrap(),
            ClientMessage::Frame {
                session_id: "s".to_owned(),
                seq: 7,
                width: 4,
                height: 3,
                byte_length: 48,
            }
        );
        assert_eq!(
            parse_client_message(
                r#"{"type":"pause","sessionId":"s","reason":"canvas-size-changed"}"#
            )
            .unwrap(),
            ClientMessage::Pause {
                session_id: "s".to_owned(),
                reason: "canvas-size-changed".to_owned(),
            }
        );
    }

    #[test]
    fn byte_length_is_checked() {
        assert_eq!(expected_byte_length(4, 3), Some(48));
        assert_eq!(expected_byte_length(u32::MAX, u32::MAX), None);
    }

    #[test]
    fn fault_vocabulary_is_the_published_set() {
        assert_eq!(ALL_FAULTS.len(), 14);
        assert!(is_fault("wrong-size"));
        assert!(!is_fault("invalid-token"));
    }
}
