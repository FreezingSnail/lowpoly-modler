//! Versioned native frames shared by the desktop core and the MCP executable.
//!
//! A frame is a `u32` big-endian payload length followed by UTF-8 JSON. The
//! envelope around scene payloads is strict; canonical scene inspection and
//! edit batches stay opaque JSON so the TypeScript editor remains the only
//! validator for those shapes.
//!
//! Actual socket ownership and request dispatch live in the Tauri app crate
//! (`lowpoly-modler-300.2`). This crate only defines the wire contract and the
//! bounded framing helpers, so it stays testable without a running app.

pub mod endpoint;

use std::fmt;
use std::io::{self, Read, Write};

use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{Map, Value};

/// Native frame/envelope version.
pub const PROTOCOL_VERSION: u32 = 1;

/// Largest accepted request payload, in bytes.
pub const MAX_REQUEST_BYTES: usize = 512 * 1024;

/// Largest accepted response payload, in bytes.
pub const MAX_RESPONSE_BYTES: usize = 16 * 1024 * 1024;

/// Bytes in the big-endian payload length prefix.
pub const FRAME_HEADER_BYTES: usize = 4;

/// One strict native wire envelope.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum Envelope {
    /// First frame from the MCP executable.
    Hello(HelloFrame),
    /// Desktop reply describing whether the connection can use a project.
    Attachment(AttachmentFrame),
    /// A scene request forwarded to the desktop core.
    Request(RequestFrame),
    /// A successful scene result.
    Result(ResultFrame),
    /// A transport or desktop failure.
    Error(ErrorFrame),
}

/// Opening frame from the executable.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HelloFrame {
    pub version: u32,
    pub client_name: String,
    /// One-use ticket reserved for an in-app ACP session. The value is only
    /// supplied through the MCP child environment and is never logged.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attach_ticket: Option<String>,
}

/// Authorization state for one attached executable session.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AttachmentState {
    Pending,
    Approved,
    Denied,
    Ended,
}

/// Desktop reply to a [`Envelope::Hello`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AttachmentFrame {
    pub state: AttachmentState,
    pub attachment_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

/// Scene operation requested by the executable.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RequestAction {
    Inspect,
    Apply,
}

/// One scene request. `batch` is opaque canonical JSON owned by the editor.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RequestFrame {
    pub id: String,
    pub action: RequestAction,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub batch: Option<Map<String, Value>>,
}

/// One successful scene result. `data` is opaque canonical JSON.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResultFrame {
    pub id: String,
    pub data: Map<String, Value>,
}

/// One transport or desktop failure.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ErrorFrame {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub code: String,
    pub message: String,
}

/// Stable transport failure codes visible to the MCP host.
pub mod codes {
    pub const APP_UNAVAILABLE: &str = "app-unavailable";
    pub const AGENT_STARTING: &str = "agent-starting";
    pub const APPROVAL_REQUIRED: &str = "approval-required";
    pub const ACCESS_DENIED: &str = "access-denied";
    pub const SESSION_ENDED: &str = "session-ended";
    pub const BUSY: &str = "busy";
    pub const INCOMPATIBLE: &str = "incompatible";
    pub const SCENE_TOO_LARGE: &str = "scene-too-large";
    pub const TIMEOUT: &str = "timeout";
    pub const EDIT_OUTCOME_UNKNOWN: &str = "edit-outcome-unknown";
}

/// Why a frame could not be read, decoded or written.
#[derive(Debug)]
pub enum FrameError {
    /// Underlying stream failure, including truncated frames.
    Io(io::Error),
    /// The declared payload exceeds the caller's bound.
    TooLarge { declared: u32, limit: usize },
    /// A zero-length payload is not valid JSON.
    Empty,
    /// The payload was not the expected UTF-8 JSON shape.
    Json(serde_json::Error),
}

impl fmt::Display for FrameError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Io(error) => write!(formatter, "frame I/O failed: {error}"),
            Self::TooLarge { declared, limit } => write!(
                formatter,
                "frame payload of {declared} bytes exceeds the {limit}-byte limit"
            ),
            Self::Empty => formatter.write_str("frame payload is empty"),
            Self::Json(error) => write!(formatter, "frame payload is not valid JSON: {error}"),
        }
    }
}

impl std::error::Error for FrameError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Io(error) => Some(error),
            Self::Json(error) => Some(error),
            Self::TooLarge { .. } | Self::Empty => None,
        }
    }
}

impl From<io::Error> for FrameError {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}

impl From<serde_json::Error> for FrameError {
    fn from(error: serde_json::Error) -> Self {
        Self::Json(error)
    }
}

/// Serialize `value` and wrap it in one length-prefixed frame.
///
/// The limit is checked before the frame buffer is grown.
pub fn encode_frame<T: Serialize>(value: &T, limit: usize) -> Result<Vec<u8>, FrameError> {
    let payload = serde_json::to_vec(value)?;
    encode_payload(&payload, limit)
}

/// Wrap already-serialized JSON bytes in one length-prefixed frame.
pub fn encode_payload(payload: &[u8], limit: usize) -> Result<Vec<u8>, FrameError> {
    if payload.is_empty() {
        return Err(FrameError::Empty);
    }
    if payload.len() > limit || payload.len() > u32::MAX as usize {
        return Err(FrameError::TooLarge {
            declared: payload.len().min(u32::MAX as usize) as u32,
            limit,
        });
    }

    let mut frame = Vec::with_capacity(FRAME_HEADER_BYTES + payload.len());
    frame.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    frame.extend_from_slice(payload);
    Ok(frame)
}

/// Read one frame and return its JSON payload bytes.
///
/// The declared length is checked against `limit` before the payload buffer is
/// allocated, so an invalid header cannot request unbounded memory.
pub fn read_frame<R: Read>(reader: &mut R, limit: usize) -> Result<Vec<u8>, FrameError> {
    let mut header = [0u8; FRAME_HEADER_BYTES];
    reader.read_exact(&mut header)?;
    let declared = u32::from_be_bytes(header);

    if declared == 0 {
        return Err(FrameError::Empty);
    }
    if declared as usize > limit {
        return Err(FrameError::TooLarge { declared, limit });
    }

    let mut payload = vec![0u8; declared as usize];
    reader.read_exact(&mut payload)?;
    Ok(payload)
}

/// Decode one raw payload as an envelope, enforcing the same size bound.
pub fn decode_envelope(payload: &[u8], limit: usize) -> Result<Envelope, FrameError> {
    if payload.is_empty() {
        return Err(FrameError::Empty);
    }
    if payload.len() > limit {
        return Err(FrameError::TooLarge {
            declared: payload.len().min(u32::MAX as usize) as u32,
            limit,
        });
    }
    Ok(serde_json::from_slice(payload)?)
}

/// Read and decode one envelope.
pub fn read_envelope<R: Read>(reader: &mut R, limit: usize) -> Result<Envelope, FrameError> {
    let payload = read_frame(reader, limit)?;
    decode_envelope(&payload, limit)
}

/// Encode and write one envelope.
pub fn write_envelope<W: Write>(
    writer: &mut W,
    envelope: &Envelope,
    limit: usize,
) -> Result<(), FrameError> {
    let frame = encode_frame(envelope, limit)?;
    writer.write_all(&frame)?;
    writer.flush()?;
    Ok(())
}

/// Decode a value that is not itself framed but shares the payload bound.
pub fn decode_bounded<T: DeserializeOwned>(payload: &[u8], limit: usize) -> Result<T, FrameError> {
    if payload.is_empty() {
        return Err(FrameError::Empty);
    }
    if payload.len() > limit {
        return Err(FrameError::TooLarge {
            declared: payload.len().min(u32::MAX as usize) as u32,
            limit,
        });
    }
    Ok(serde_json::from_slice(payload)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn hello() -> Envelope {
        Envelope::Hello(HelloFrame {
            version: PROTOCOL_VERSION,
            client_name: "modler-mcp-test".to_owned(),
            attach_ticket: None,
        })
    }

    fn request_with_batch() -> Envelope {
        let mut batch = Map::new();
        batch.insert("dslVersion".to_owned(), Value::from(1));
        batch.insert("baseRevision".to_owned(), Value::from(7));
        batch.insert(
            "unknownForwardedField".to_owned(),
            Value::String("must survive".to_owned()),
        );
        Envelope::Request(RequestFrame {
            id: "request-1".to_owned(),
            action: RequestAction::Apply,
            batch: Some(batch),
        })
    }

    #[test]
    fn envelope_round_trips_every_shape() {
        let envelopes = [
            hello(),
            Envelope::Attachment(AttachmentFrame {
                state: AttachmentState::Pending,
                attachment_id: "attachment-1".to_owned(),
                code: Some("approval-required".to_owned()),
                message: Some("Approve this connection in Modler".to_owned()),
            }),
            request_with_batch(),
            Envelope::Result(ResultFrame {
                id: "request-1".to_owned(),
                data: Map::from_iter([("ok".to_owned(), Value::Bool(true))]),
            }),
            Envelope::Error(ErrorFrame {
                id: Some("request-1".to_owned()),
                code: codes::BUSY.to_owned(),
                message: "The editor is busy".to_owned(),
            }),
            Envelope::Error(ErrorFrame {
                id: None,
                code: codes::APP_UNAVAILABLE.to_owned(),
                message: "Modler is not running".to_owned(),
            }),
        ];

        for envelope in envelopes {
            let frame = encode_frame(&envelope, MAX_REQUEST_BYTES).unwrap();
            let decoded = read_envelope(&mut Cursor::new(frame), MAX_REQUEST_BYTES).unwrap();
            assert_eq!(decoded, envelope);
        }
    }

    #[test]
    fn frame_uses_big_endian_length_prefix() {
        let frame = encode_frame(&hello(), MAX_REQUEST_BYTES).unwrap();
        let declared = u32::from_be_bytes(frame[..FRAME_HEADER_BYTES].try_into().unwrap());
        assert_eq!(declared as usize, frame.len() - FRAME_HEADER_BYTES);
        assert_eq!(&frame[..4], &(declared).to_be_bytes());
    }

    #[test]
    fn strict_envelopes_reject_unknown_fields() {
        let payload = br#"{"type":"hello","version":1,"clientName":"test","extra":true}"#;
        let error = decode_envelope(payload, MAX_REQUEST_BYTES).unwrap_err();
        assert!(matches!(error, FrameError::Json(_)));

        let payload = br#"{"type":"result","id":"request-1","data":{},"extra":true}"#;
        let error = decode_envelope(payload, MAX_REQUEST_BYTES).unwrap_err();
        assert!(matches!(error, FrameError::Json(_)));
    }

    #[test]
    fn opaque_batch_preserves_unknown_fields() {
        let frame = encode_frame(&request_with_batch(), MAX_REQUEST_BYTES).unwrap();
        let decoded = read_envelope(&mut Cursor::new(frame), MAX_REQUEST_BYTES).unwrap();
        let Envelope::Request(request) = decoded else {
            panic!("expected request envelope");
        };
        let batch = request.batch.unwrap();
        assert_eq!(
            batch.get("unknownForwardedField"),
            Some(&Value::String("must survive".to_owned()))
        );
    }

    #[test]
    fn oversized_frame_is_rejected_before_reading_payload() {
        // Header declares 5 bytes, but no payload follows. A reader must reject
        // the size from the header alone instead of allocating and reading.
        let mut reader = Cursor::new(vec![0, 0, 0, 5]);
        let error = read_frame(&mut reader, 4).unwrap_err();
        match error {
            FrameError::TooLarge { declared, limit } => {
                assert_eq!(declared, 5);
                assert_eq!(limit, 4);
            }
            other => panic!("expected TooLarge, got {other:?}"),
        }
    }

    #[test]
    fn upper_bound_frame_is_accepted() {
        let payload = b"abcd";
        let frame = encode_payload(payload, 4).unwrap();
        let decoded = read_frame(&mut Cursor::new(frame), 4).unwrap();
        assert_eq!(decoded, payload);
    }

    #[test]
    fn request_and_response_bounds_are_fixed() {
        assert_eq!(MAX_REQUEST_BYTES, 512 * 1024);
        assert_eq!(MAX_RESPONSE_BYTES, 16 * 1024 * 1024);

        let at_bound = vec![b' '; MAX_REQUEST_BYTES];
        assert!(encode_payload(&at_bound, MAX_REQUEST_BYTES).is_ok());

        let over_bound = vec![b' '; MAX_REQUEST_BYTES + 1];
        assert!(matches!(
            encode_payload(&over_bound, MAX_REQUEST_BYTES).unwrap_err(),
            FrameError::TooLarge { .. }
        ));
    }

    #[test]
    fn empty_payload_is_rejected() {
        let mut reader = Cursor::new(vec![0, 0, 0, 0]);
        assert!(matches!(
            read_frame(&mut reader, MAX_REQUEST_BYTES).unwrap_err(),
            FrameError::Empty
        ));
        assert!(matches!(
            encode_payload(b"", 10).unwrap_err(),
            FrameError::Empty
        ));
        assert!(matches!(
            decode_envelope(b"", MAX_REQUEST_BYTES).unwrap_err(),
            FrameError::Empty
        ));
    }

    #[test]
    fn truncated_header_reports_io_error() {
        let mut reader = Cursor::new(vec![0, 0]);
        let error = read_frame(&mut reader, MAX_REQUEST_BYTES).unwrap_err();
        let FrameError::Io(error) = error else {
            panic!("expected I/O error");
        };
        assert_eq!(error.kind(), io::ErrorKind::UnexpectedEof);
    }

    #[test]
    fn truncated_payload_reports_io_error() {
        let mut reader = Cursor::new(vec![0, 0, 0, 8, b'{', b'}']);
        let error = read_frame(&mut reader, MAX_REQUEST_BYTES).unwrap_err();
        let FrameError::Io(error) = error else {
            panic!("expected I/O error");
        };
        assert_eq!(error.kind(), io::ErrorKind::UnexpectedEof);
    }

    /// Reads one byte per call, exercising the partial-read loop.
    struct OneByteAtATime {
        bytes: Vec<u8>,
        index: usize,
    }

    impl Read for OneByteAtATime {
        fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
            if self.index >= self.bytes.len() {
                return Ok(0);
            }
            let value = self.bytes[self.index];
            self.index += 1;
            if buffer.is_empty() {
                return Ok(0);
            }
            buffer[0] = value;
            Ok(1)
        }
    }

    #[test]
    fn partial_reads_assemble_one_frame() {
        let frame = encode_frame(&hello(), MAX_REQUEST_BYTES).unwrap();
        let mut reader = OneByteAtATime {
            bytes: frame,
            index: 0,
        };
        let decoded = read_envelope(&mut reader, MAX_REQUEST_BYTES).unwrap();
        assert_eq!(decoded, hello());
    }

    #[test]
    fn malformed_json_is_rejected() {
        let payload = br#"{"type":"hello","version":}"#;
        assert!(matches!(
            decode_envelope(payload, MAX_REQUEST_BYTES).unwrap_err(),
            FrameError::Json(_)
        ));
    }

    #[test]
    fn known_transport_codes_are_stable() {
        assert_eq!(codes::APP_UNAVAILABLE, "app-unavailable");
        assert_eq!(codes::AGENT_STARTING, "agent-starting");
        assert_eq!(codes::APPROVAL_REQUIRED, "approval-required");
        assert_eq!(codes::ACCESS_DENIED, "access-denied");
        assert_eq!(codes::SESSION_ENDED, "session-ended");
        assert_eq!(codes::BUSY, "busy");
        assert_eq!(codes::INCOMPATIBLE, "incompatible");
        assert_eq!(codes::SCENE_TOO_LARGE, "scene-too-large");
        assert_eq!(codes::TIMEOUT, "timeout");
        assert_eq!(codes::EDIT_OUTCOME_UNKNOWN, "edit-outcome-unknown");
    }
}
