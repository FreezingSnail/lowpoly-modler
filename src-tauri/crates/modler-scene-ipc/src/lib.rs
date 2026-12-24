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

/// Keep inspections small enough to forward over MCP as both structured JSON
/// and escaped text. Binary asset tools keep the separate native response limit.
pub const MAX_INSPECTION_RESPONSE_BYTES: usize = 128 * 1024;

pub const INSPECTION_TOO_LARGE_MESSAGE: &str =
    "The inspection exceeds the response limit. Use a summary or paged detail query.";

/// Only an explicit full inspection or first-page summary can establish a
/// fresh scene identity. A cursor or other detail can refer to an old scene.
pub fn is_recovery_inspection(query: Option<&Map<String, Value>>) -> bool {
    match query {
        None => true,
        Some(query) => {
            query.len() == 1 && query.get("kind").and_then(Value::as_str) == Some("summary")
        }
    }
}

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

/// Version of the opt-in delegated-session identity carried on hello.
pub const DELEGATION_VERSION: u32 = 1;
/// Maximum UTF-8 bytes in a delegated run or specialist identifier.
pub const MAX_DELEGATION_ID_BYTES: usize = 128;

/// Closed role set understood at the shared project boundary for delegated
/// ownership. Unknown strings fail closed; the helper's role enforcement
/// remains authoritative for which tools/commands each role may invoke.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum DelegationRole {
    Director,
    Blockout,
    Geometry,
    Surface,
    Animation,
    Cinematographer,
    SequenceDirector,
    Reviewer,
}

impl DelegationRole {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Director => "director",
            Self::Blockout => "blockout",
            Self::Geometry => "geometry",
            Self::Surface => "surface",
            Self::Animation => "animation",
            Self::Cinematographer => "cinematographer",
            Self::SequenceDirector => "sequence-director",
            Self::Reviewer => "reviewer",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "director" => Some(Self::Director),
            "blockout" => Some(Self::Blockout),
            "geometry" => Some(Self::Geometry),
            "surface" => Some(Self::Surface),
            "animation" => Some(Self::Animation),
            "cinematographer" => Some(Self::Cinematographer),
            "sequence-director" => Some(Self::SequenceDirector),
            "reviewer" => Some(Self::Reviewer),
            _ => None,
        }
    }

    /// Only designated authoring artists participate as delegated writers.
    /// Director, planning-only sequence-director and read-only reviewer
    /// remain pinned readers.
    pub const fn is_authoring(self) -> bool {
        matches!(
            self,
            Self::Blockout
                | Self::Geometry
                | Self::Surface
                | Self::Animation
                | Self::Cinematographer
        )
    }
}

/// Whether a delegated identifier is a bounded, safe, non-secret token.
pub fn valid_delegation_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_DELEGATION_ID_BYTES
        && value.chars().all(|character| {
            character.is_ascii_alphanumeric() || matches!(character, '-' | '_' | '.')
        })
}

/// Opt-in delegated-session identity sent only by explicitly role-configured
/// specialist helpers. Ownership is bound to this identity plus the project
/// generation and active grant. Unconfigured helpers omit it completely.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DelegationFrame {
    pub version: u32,
    pub run_id: String,
    pub specialist_id: String,
    pub role: DelegationRole,
}

impl DelegationFrame {
    pub fn validate(&self) -> Result<(), &'static str> {
        if self.version != DELEGATION_VERSION {
            return Err("delegation version is not supported");
        }
        if !valid_delegation_id(&self.run_id) || !valid_delegation_id(&self.specialist_id) {
            return Err("delegation identifiers must be bounded safe tokens");
        }
        if DelegationRole::parse(self.role.as_str()).is_none() {
            return Err("delegation role is not recognized");
        }
        Ok(())
    }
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
    /// Opt-in delegated-session identity. Present only for explicitly
    /// role-configured specialist helpers; unconfigured helpers omit it so
    /// ordinary single-grant behavior is unchanged.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delegation: Option<DelegationFrame>,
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
    #[serde(rename = "camera-view")]
    CameraView,
    Inspect,
    Apply,
    Render,
    Export,
    #[serde(rename = "saveProject")]
    SaveProject,
    #[serde(rename = "snapshotProject")]
    SnapshotProject,
    #[serde(rename = "newProject")]
    NewProject,
    #[serde(rename = "openProject")]
    OpenProject,
    #[serde(rename = "importModel")]
    ImportModel,
    #[serde(rename = "insertComponent")]
    InsertComponent,
    #[serde(rename = "generatedComponent")]
    GeneratedComponent,
    #[serde(rename = "assignNormalMap")]
    AssignNormalMap,
    /// Normal-bake job action (8ya.2); the request rides the opaque
    /// `query` slot and the action names the job operation.
    #[serde(rename = "bakeNormals")]
    BakeNormals,
}

/// One optional request payload.
///
/// An absent field is represented by `None` on [`RequestFrame`]; this type only
/// distinguishes an explicit JSON `null` (`Some(RequestPayload::Null)`) from a
/// JSON object. Keeping that distinction lets the router reject an explicit
/// payload for the wrong action instead of treating it as omitted.
#[derive(Debug, Clone, PartialEq)]
pub enum RequestPayload {
    /// An opaque JSON object forwarded unchanged.
    Object(Map<String, Value>),
    /// An explicit JSON `null`, which is never a valid object payload.
    Null,
}

impl RequestPayload {
    pub fn object(payload: Map<String, Value>) -> Self {
        Self::Object(payload)
    }

    pub fn as_object(&self) -> Option<&Map<String, Value>> {
        match self {
            Self::Object(payload) => Some(payload),
            Self::Null => None,
        }
    }

    pub fn into_object(self) -> Option<Map<String, Value>> {
        match self {
            Self::Object(payload) => Some(payload),
            Self::Null => None,
        }
    }
}

impl From<Map<String, Value>> for RequestPayload {
    fn from(payload: Map<String, Value>) -> Self {
        Self::Object(payload)
    }
}

impl Serialize for RequestPayload {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        match self {
            Self::Object(payload) => payload.serialize(serializer),
            Self::Null => serializer.serialize_none(),
        }
    }
}

impl<'de> Deserialize<'de> for RequestPayload {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        match Value::deserialize(deserializer)? {
            Value::Object(payload) => Ok(Self::Object(payload)),
            Value::Null => Ok(Self::Null),
            other => Err(serde::de::Error::custom(format!(
                "request payload must be an object or null, got {}",
                json_kind(&other)
            ))),
        }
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

/// Deserialize a present request payload. `serde` maps a bare `Option<T>` null
/// to `None`, which would lose the explicit-null distinction, so the field
/// uses this hook and only an absent key reaches the `default`.
fn deserialize_request_payload<'de, D>(deserializer: D) -> Result<Option<RequestPayload>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Some(RequestPayload::deserialize(deserializer)?))
}

/// One scene request. `batch` is opaque canonical JSON owned by the editor,
/// `query` is the optional opaque inspection selector, `render` carries the
/// pinned PNG render request, `export` carries the pinned GLB export request,
/// `save`/`snapshot` carry the pinned native project save/snapshot requests,
/// `new_project` carries the guarded template replacement request, and
/// `open_project` carries the async native-open request, and
/// `import_model` carries the async model-import request, and
/// `insert_component` carries the async component-insert request, and
/// `assign_normal_map` carries the async normal-map pick request.
/// Each omits from serialization when absent; an explicit `null` is preserved so
/// the router can reject it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RequestFrame {
    pub id: String,
    pub action: RequestAction,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_request_payload"
    )]
    pub batch: Option<RequestPayload>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_request_payload"
    )]
    pub query: Option<RequestPayload>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_request_payload"
    )]
    pub render: Option<RequestPayload>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_request_payload"
    )]
    pub export: Option<RequestPayload>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_request_payload"
    )]
    pub save: Option<RequestPayload>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_request_payload"
    )]
    pub snapshot: Option<RequestPayload>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_request_payload"
    )]
    pub new_project: Option<RequestPayload>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_request_payload"
    )]
    pub open_project: Option<RequestPayload>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_request_payload"
    )]
    pub import_model: Option<RequestPayload>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_request_payload"
    )]
    pub insert_component: Option<RequestPayload>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_request_payload"
    )]
    pub assign_normal_map: Option<RequestPayload>,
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
    /// Optional sanitized validation details (D08). Additive: frames
    /// from older senders omit it and decode with `None`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub details: Option<ErrorDetails>,
}

/// Sanitized structured validation details carried on typed inspection
/// failures (D08): allowlisted path, reason, allowed fields and safe
/// next-action guidance. Never carries raw input text.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ErrorDetails {
    pub path: String,
    pub reason: String,
    pub allowed_fields: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub guidance: Option<String>,
}

impl ErrorDetails {
    /// Return the details only when every field stays inside the
    /// sanitized vocabulary; otherwise `None` (details drop, the
    /// surrounding code/message still flow through their own gates).
    pub fn sanitized(self) -> Option<Self> {
        fn token_ok(value: &str, max_len: usize) -> bool {
            !value.is_empty()
                && value.len() <= max_len
                && value
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '[' | ']' | '-'))
        }
        if !token_ok(&self.path, 128) {
            return None;
        }
        if !matches!(
            self.reason.as_str(),
            "unknown-field" | "missing-field" | "invalid-field" | "invalid-query"
        ) {
            return None;
        }
        if self.allowed_fields.len() > 32
            || !self.allowed_fields.iter().all(|field| token_ok(field, 64))
        {
            return None;
        }
        if let Some(guidance) = &self.guidance {
            if guidance.len() > 512 || !error_message_is_safe(guidance) {
                return None;
            }
        }
        Some(self)
    }
}

/// Generic replacement for error messages that fail the safety check.
pub const GENERIC_ERROR_MESSAGE: &str = "The editor rejected the request.";

/// Whether an editor-supplied error message is safe to surface to the
/// MCP caller verbatim: bounded, no control characters, no URLs, no
/// backslashes, and no filesystem-path prefixes.
pub fn error_message_is_safe(message: &str) -> bool {
    message.len() <= 1024
        && !message.chars().any(char::is_control)
        && !message.contains("://")
        && !message.contains('\\')
        && !message.contains("/Users/")
        && !message.contains("/home/")
        && !message.contains("/private/")
        && !message.contains("/var/")
        && !message.contains("/tmp/")
}

/// Return `message` verbatim when safe, otherwise the generic fallback.
/// Untrusted text (paths, control characters, private values) never
/// reaches callers through this path.
pub fn sanitize_error_message(message: &str) -> String {
    if error_message_is_safe(message) {
        message.to_owned()
    } else {
        GENERIC_ERROR_MESSAGE.to_owned()
    }
}

/// Stable transport failure codes visible to the MCP host.
pub mod codes {
    pub const APP_UNAVAILABLE: &str = "app-unavailable";
    pub const AGENT_STARTING: &str = "agent-starting";
    pub const APPROVAL_REQUIRED: &str = "approval-required";
    pub const ACCESS_DENIED: &str = "access-denied";
    pub const SESSION_ENDED: &str = "session-ended";
    /// The standalone grant ended with its editor window or registration.
    /// A new read can establish a grant for the next active project.
    pub const SCENE_RESET: &str = "scene-reset";
    /// The project was replaced. Unlike a deliberate disconnect or an opaque
    /// transport failure, a later explicitly requested recovery inspection may
    /// establish a fresh grant for the replacement.
    pub const PROJECT_REPLACED: &str = "project-replaced";
    pub const BUSY: &str = "busy";
    pub const INCOMPATIBLE: &str = "incompatible";
    pub const SCENE_TOO_LARGE: &str = "scene-too-large";
    pub const TIMEOUT: &str = "timeout";
    pub const EDIT_OUTCOME_UNKNOWN: &str = "edit-outcome-unknown";
    /// Another delegated specialist session owns writes for this project
    /// generation. Nothing was forwarded or applied.
    pub const WRITE_OWNERSHIP_CONFLICT: &str = "write-ownership-conflict";
    /// This delegated session lost its write lease through release, timeout,
    /// failure, cancellation or replacement and must reinspect/reacquire.
    pub const WRITE_OWNERSHIP_LOST: &str = "write-ownership-lost";
    /// The project revision advanced after a delegated plan was pinned.
    /// Reinspect and recompute; never replay the old batch.
    pub const STALE_REVISION: &str = "stale-revision";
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
/// Error-frame details are sanitized on decode: details outside the
/// allowlisted vocabulary drop to `None` (code/message unaffected).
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
    let envelope: Envelope = serde_json::from_slice(payload)?;
    Ok(match envelope {
        Envelope::Error(mut frame) => {
            frame.details = frame.details.and_then(ErrorDetails::sanitized);
            Envelope::Error(frame)
        }
        other => other,
    })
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
            delegation: None,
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
            batch: Some(RequestPayload::Object(batch)),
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
        })
    }

    fn request_with_render() -> Envelope {
        let render = Map::from_iter([
            ("baseRevision".to_owned(), Value::from(7)),
            ("width".to_owned(), Value::from(128)),
            ("yawDegrees".to_owned(), Value::from(45)),
        ]);
        Envelope::Request(RequestFrame {
            id: "request-render".to_owned(),
            action: RequestAction::Render,
            batch: None,
            query: None,
            render: Some(RequestPayload::Object(render)),
            export: None,
            save: None,
            snapshot: None,
            new_project: None,
            open_project: None,
            import_model: None,
            insert_component: None,
            assign_normal_map: None,
        })
    }

    fn request_with_save() -> Envelope {
        let save = Map::from_iter([("baseRevision".to_owned(), Value::from(7))]);
        Envelope::Request(RequestFrame {
            id: "request-save".to_owned(),
            action: RequestAction::SaveProject,
            batch: None,
            query: None,
            render: None,
            export: None,
            save: Some(RequestPayload::Object(save)),
            snapshot: None,
            new_project: None,
            open_project: None,
            import_model: None,
            insert_component: None,
            assign_normal_map: None,
        })
    }

    fn request_with_snapshot() -> Envelope {
        let snapshot = Map::from_iter([("baseRevision".to_owned(), Value::from(7))]);
        Envelope::Request(RequestFrame {
            id: "request-snapshot".to_owned(),
            action: RequestAction::SnapshotProject,
            batch: None,
            query: None,
            render: None,
            export: None,
            save: None,
            snapshot: Some(RequestPayload::Object(snapshot)),
            new_project: None,
            open_project: None,
            import_model: None,
            insert_component: None,
            assign_normal_map: None,
        })
    }

    fn request_with_new_project() -> Envelope {
        let new_project = Map::from_iter([
            ("baseRevision".to_owned(), Value::from(7)),
            ("template".to_owned(), Value::from("prop-starter")),
        ]);
        Envelope::Request(RequestFrame {
            id: "request-new-project".to_owned(),
            action: RequestAction::NewProject,
            batch: None,
            query: None,
            render: None,
            export: None,
            save: None,
            snapshot: None,
            new_project: Some(RequestPayload::Object(new_project)),
            open_project: None,
            import_model: None,
            insert_component: None,
            assign_normal_map: None,
        })
    }

    fn request_with_open_project() -> Envelope {
        let open_project = Map::from_iter([
            ("baseRevision".to_owned(), Value::from(7)),
            ("requestId".to_owned(), Value::from("open-1")),
        ]);
        Envelope::Request(RequestFrame {
            id: "request-open-project".to_owned(),
            action: RequestAction::OpenProject,
            batch: None,
            query: None,
            render: None,
            export: None,
            save: None,
            snapshot: None,
            new_project: None,
            open_project: Some(RequestPayload::Object(open_project)),
            import_model: None,
            insert_component: None,
            assign_normal_map: None,
        })
    }

    fn request_with_import_model() -> Envelope {
        let import_model = Map::from_iter([
            ("baseRevision".to_owned(), Value::from(7)),
            ("requestId".to_owned(), Value::from("import-1")),
        ]);
        Envelope::Request(RequestFrame {
            id: "request-import-model".to_owned(),
            action: RequestAction::ImportModel,
            batch: None,
            query: None,
            render: None,
            export: None,
            save: None,
            snapshot: None,
            new_project: None,
            open_project: None,
            import_model: Some(RequestPayload::Object(import_model)),
            insert_component: None,
            assign_normal_map: None,
        })
    }

    fn request_with_insert_component() -> Envelope {
        let insert_component = Map::from_iter([
            ("baseRevision".to_owned(), Value::from(7)),
            ("requestId".to_owned(), Value::from("component-1")),
        ]);
        Envelope::Request(RequestFrame {
            id: "request-insert-component".to_owned(),
            action: RequestAction::InsertComponent,
            batch: None,
            query: None,
            render: None,
            export: None,
            save: None,
            snapshot: None,
            new_project: None,
            open_project: None,
            import_model: None,
            insert_component: Some(RequestPayload::Object(insert_component)),
            assign_normal_map: None,
        })
    }

    fn request_with_generated_component() -> Envelope {
        let generated = Map::from_iter([
            ("mode".to_owned(), Value::from("preflight")),
            ("operation".to_owned(), Value::from("create")),
            ("generation".to_owned(), Value::from("project#1.0.session.0")),
            ("baseRevision".to_owned(), Value::from(7)),
            (
                "artifactId".to_owned(),
                Value::from("0123456789abcdef0123456789abcdef"),
            ),
            ("digest".to_owned(), Value::from("a".repeat(64))),
            ("compressedBytes".to_owned(), Value::from("eJw=")),
            ("expiresAt".to_owned(), Value::from(4_000_000_000_000u64)),
        ]);
        Envelope::Request(RequestFrame {
            id: "generated-component-1".to_owned(),
            action: RequestAction::GeneratedComponent,
            batch: None,
            query: Some(RequestPayload::Object(generated)),
            render: None,
            export: None,
            save: None,
            snapshot: None,
            new_project: None,
            open_project: None,
            import_model: None,
            insert_component: None,
            assign_normal_map: None,
        })
    }

    fn request_with_assign_normal_map() -> Envelope {
        let assign_normal_map = Map::from_iter([
            ("baseRevision".to_owned(), Value::from(7)),
            ("textureId".to_owned(), Value::from("page")),
            ("directXInput".to_owned(), Value::from(true)),
        ]);
        Envelope::Request(RequestFrame {
            id: "request-assign-normal-map".to_owned(),
            action: RequestAction::AssignNormalMap,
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
            assign_normal_map: Some(RequestPayload::Object(assign_normal_map)),
        })
    }

    fn request_with_export() -> Envelope {
        let export = Map::from_iter([
            ("baseRevision".to_owned(), Value::from(7)),
            ("mode".to_owned(), Value::from("model-only")),
            ("rootGroupId".to_owned(), Value::from("g-splitter")),
        ]);
        Envelope::Request(RequestFrame {
            id: "request-export".to_owned(),
            action: RequestAction::Export,
            batch: None,
            query: None,
            render: None,
            export: Some(RequestPayload::Object(export)),
            save: None,
            snapshot: None,
            new_project: None,
            open_project: None,
            import_model: None,
            insert_component: None,
            assign_normal_map: None,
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
            request_with_render(),
            request_with_export(),
            request_with_save(),
            request_with_snapshot(),
            request_with_new_project(),
            request_with_open_project(),
            request_with_import_model(),
            request_with_insert_component(),
            request_with_generated_component(),
            request_with_assign_normal_map(),
            Envelope::Result(ResultFrame {
                id: "request-1".to_owned(),
                data: Map::from_iter([("ok".to_owned(), Value::Bool(true))]),
            }),
            Envelope::Error(ErrorFrame {
                id: Some("request-1".to_owned()),
                code: codes::BUSY.to_owned(),
                message: "The editor is busy".to_owned(),
                details: None,
            }),
            Envelope::Error(ErrorFrame {
                id: None,
                code: codes::APP_UNAVAILABLE.to_owned(),
                message: "Modler is not running".to_owned(),
                details: None,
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
        let batch = request.batch.unwrap().into_object().unwrap();
        assert_eq!(
            batch.get("unknownForwardedField"),
            Some(&Value::String("must survive".to_owned()))
        );
    }

    #[test]
    fn request_frame_distinguishes_omitted_null_and_query_payloads() {
        let omitted: RequestFrame =
            serde_json::from_str(r#"{"id":"r","action":"inspect"}"#).unwrap();
        assert!(omitted.batch.is_none());
        assert!(omitted.query.is_none());
        assert!(omitted.render.is_none());
        assert!(omitted.export.is_none());

        let explicit_null: RequestFrame =
            serde_json::from_str(r#"{"id":"r","action":"inspect","batch":null}"#).unwrap();
        assert_eq!(explicit_null.batch, Some(RequestPayload::Null));
        assert!(explicit_null.query.is_none());

        let queried: RequestFrame =
            serde_json::from_str(r#"{"id":"r","action":"inspect","query":{"kind":"clips"}}"#)
                .unwrap();
        assert!(queried.batch.is_none());
        assert_eq!(
            queried.query,
            Some(RequestPayload::Object(Map::from_iter([(
                "kind".to_owned(),
                Value::String("clips".to_owned())
            )])))
        );

        let omitted_json = serde_json::to_value(&omitted).unwrap();
        assert!(omitted_json.get("batch").is_none());
        assert!(omitted_json.get("query").is_none());
        assert!(omitted_json.get("render").is_none());
        assert!(omitted_json.get("export").is_none());
        assert!(omitted_json.get("save").is_none());
        assert!(omitted_json.get("snapshot").is_none());

        // The save/snapshot actions use the camelCase wire names the
        // TypeScript dispatcher matches on.
        let save_json = serde_json::to_value(&request_with_save()).unwrap();
        assert_eq!(save_json["action"], "saveProject");
        assert_eq!(save_json["save"]["baseRevision"], 7);
        let snapshot_json = serde_json::to_value(&request_with_snapshot()).unwrap();
        assert_eq!(snapshot_json["action"], "snapshotProject");
        assert_eq!(snapshot_json["snapshot"]["baseRevision"], 7);

        let null_json = serde_json::to_value(&explicit_null).unwrap();
        assert_eq!(null_json["batch"], Value::Null);

        let queried_json = serde_json::to_value(&queried).unwrap();
        assert_eq!(queried_json["query"]["kind"], "clips");
    }

    #[test]
    fn encoded_response_cap_uses_packed_utf8_bytes() {
        // Five characters, ten UTF-8 bytes. The cap is the packed encoded
        // payload, not the decoded character count.
        let value = Value::String("é".repeat(5));
        let packed = serde_json::to_vec(&value).unwrap();
        assert!(packed.len() > 10);

        assert!(matches!(
            encode_frame(&value, packed.len() - 1).unwrap_err(),
            FrameError::TooLarge { .. }
        ));
        assert!(encode_frame(&value, packed.len()).is_ok());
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
        assert_eq!(codes::SCENE_RESET, "scene-reset");
        assert_eq!(codes::PROJECT_REPLACED, "project-replaced");
        assert_eq!(codes::BUSY, "busy");
        assert_eq!(codes::INCOMPATIBLE, "incompatible");
        assert_eq!(codes::SCENE_TOO_LARGE, "scene-too-large");
        assert_eq!(codes::TIMEOUT, "timeout");
        assert_eq!(codes::EDIT_OUTCOME_UNKNOWN, "edit-outcome-unknown");
    }

    #[test]
    fn error_message_sanitizer_drops_paths_controls_and_urls() {
        assert_eq!(
            sanitize_error_message("The inspection query was rejected."),
            "The inspection query was rejected."
        );
        for unsafe_message in [
            "failure at /Users/example-user/secret-token-xyz",
            "boom\u{1}control",
            "see https://example.invalid/secret",
            "path C:\\Users\\example-user\\secret",
            "line\nbreak",
        ] {
            assert_eq!(
                sanitize_error_message(unsafe_message),
                GENERIC_ERROR_MESSAGE,
                "unsafe message must be replaced: {unsafe_message:?}"
            );
        }
        assert_eq!(
            sanitize_error_message(&"x".repeat(2048)),
            GENERIC_ERROR_MESSAGE
        );
    }

    #[test]
    fn error_details_round_trip_and_invalid_details_drop_on_decode() {
        let envelope = Envelope::Error(ErrorFrame {
            id: Some("r1".to_owned()),
            code: "invalid-arguments".to_owned(),
            message: "rejected".to_owned(),
            details: Some(ErrorDetails {
                path: "query.limit".to_owned(),
                reason: "unknown-field".to_owned(),
                allowed_fields: vec!["kind".to_owned(), "cursor".to_owned()],
                guidance: Some("Reuse nextCursor as cursor.".to_owned()),
            }),
        });
        let encoded = encode_frame(&envelope, MAX_REQUEST_BYTES).unwrap();
        let decoded = read_envelope(&mut Cursor::new(encoded), MAX_REQUEST_BYTES).unwrap();
        assert_eq!(decoded, envelope);

        for bad_details in [
            ErrorDetails {
                path: "/Users/example-user/secret".to_owned(),
                reason: "unknown-field".to_owned(),
                allowed_fields: vec!["kind".to_owned()],
                guidance: None,
            },
            ErrorDetails {
                path: "query.limit".to_owned(),
                reason: "made-up-reason".to_owned(),
                allowed_fields: vec!["kind".to_owned()],
                guidance: None,
            },
            ErrorDetails {
                path: "query.limit".to_owned(),
                reason: "unknown-field".to_owned(),
                allowed_fields: vec!["x".repeat(80)],
                guidance: None,
            },
        ] {
            let envelope = Envelope::Error(ErrorFrame {
                id: None,
                code: "invalid-arguments".to_owned(),
                message: "rejected".to_owned(),
                details: Some(bad_details),
            });
            let encoded = encode_frame(&envelope, MAX_REQUEST_BYTES).unwrap();
            let decoded = read_envelope(&mut Cursor::new(encoded), MAX_REQUEST_BYTES).unwrap();
            match decoded {
                Envelope::Error(decoded) => {
                    assert_eq!(decoded.details, None, "invalid details must drop")
                }
                other => panic!("expected error envelope, got {other:?}"),
            }
        }

        // Old frames without details still decode (backward compatible).
        let envelope = Envelope::Error(ErrorFrame {
            id: None,
            code: "busy".to_owned(),
            message: "busy".to_owned(),
            details: None,
        });
        let encoded = encode_frame(&envelope, MAX_REQUEST_BYTES).unwrap();
        assert_eq!(
            read_envelope(&mut Cursor::new(encoded), MAX_REQUEST_BYTES).unwrap(),
            envelope
        );
    }

    #[test]
    fn delegated_hello_identity_is_strict_and_role_classified() {
        let valid = DelegationFrame {
            version: DELEGATION_VERSION,
            run_id: "run-1".to_owned(),
            specialist_id: "blockout-a".to_owned(),
            role: DelegationRole::Blockout,
        };
        assert!(valid.validate().is_ok());
        assert!(DelegationRole::Blockout.is_authoring());
        assert!(DelegationRole::Geometry.is_authoring());
        assert!(DelegationRole::Surface.is_authoring());
        assert!(DelegationRole::Animation.is_authoring());
        assert!(DelegationRole::Cinematographer.is_authoring());
        assert!(!DelegationRole::Director.is_authoring());
        assert!(!DelegationRole::SequenceDirector.is_authoring());
        assert!(!DelegationRole::Reviewer.is_authoring());
        assert_eq!(
            DelegationRole::parse("sequence-director"),
            Some(DelegationRole::SequenceDirector)
        );
        assert_eq!(
            DelegationRole::SequenceDirector.as_str(),
            "sequence-director"
        );
        // The planning-only role round-trips through the kebab-case wire name.
        let frame = DelegationFrame {
            version: DELEGATION_VERSION,
            run_id: "run-seq".to_owned(),
            specialist_id: "sequence-director-a".to_owned(),
            role: DelegationRole::SequenceDirector,
        };
        assert!(frame.validate().is_ok());
        let encoded = serde_json::to_value(&frame).unwrap();
        assert_eq!(encoded["role"], "sequence-director");
        let decoded: DelegationFrame = serde_json::from_value(encoded).unwrap();
        assert_eq!(decoded, frame);
        assert_eq!(
            DelegationRole::parse("reviewer"),
            Some(DelegationRole::Reviewer)
        );
        assert_eq!(
            DelegationRole::parse("cinematographer"),
            Some(DelegationRole::Cinematographer)
        );
        assert_eq!(DelegationRole::Cinematographer.as_str(), "cinematographer");
        assert_eq!(DelegationRole::parse("wizard"), None);

        for invalid in [
            DelegationFrame {
                version: 2,
                ..valid.clone()
            },
            DelegationFrame {
                run_id: String::new(),
                ..valid.clone()
            },
            DelegationFrame {
                run_id: "run with space".to_owned(),
                ..valid.clone()
            },
            DelegationFrame {
                specialist_id: "x".repeat(MAX_DELEGATION_ID_BYTES + 1),
                ..valid.clone()
            },
        ] {
            assert!(invalid.validate().is_err(), "must reject {invalid:?}");
        }

        // Unconfigured hello omits delegation and round-trips byte-compatibly.
        let Envelope::Hello(mut hello) = hello() else {
            panic!("hello helper");
        };
        assert!(hello.delegation.is_none());
        let encoded = encode_frame(&Envelope::Hello(hello.clone()), MAX_REQUEST_BYTES).unwrap();
        assert_eq!(
            read_envelope(&mut Cursor::new(encoded), MAX_REQUEST_BYTES).unwrap(),
            Envelope::Hello(hello.clone())
        );
        hello.delegation = Some(valid);
        let encoded = encode_frame(&Envelope::Hello(hello), MAX_REQUEST_BYTES).unwrap();
        let Envelope::Hello(decoded) =
            read_envelope(&mut Cursor::new(encoded), MAX_REQUEST_BYTES).unwrap()
        else {
            panic!("delegated hello");
        };
        assert_eq!(decoded.delegation.unwrap().run_id, "run-1");
    }
}
