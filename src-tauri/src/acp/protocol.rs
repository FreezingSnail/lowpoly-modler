//! Ordered editor events and bounded diagnostics derived from ACP messages.

use std::collections::{HashMap, VecDeque};

use agent_client_protocol::v1::schema::{
    ContentBlock, SessionUpdate, StopReason, ToolCall, ToolCallStatus, ToolCallUpdate,
};
use serde::Serialize;

pub use super::specialist::{AcpReviewFinding, AcpSpecialistStatus};

/// Coarse session status shown by the editor.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum AcpStatus {
    Starting,
    Ready,
    Prompting,
    Cancelling,
    Stopped,
    Failed,
}

/// One ordered event for the invoking webview.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum AcpEvent {
    #[serde(rename_all = "camelCase")]
    Status {
        seq: u64,
        session_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        turn_id: Option<String>,
        status: AcpStatus,
        #[serde(skip_serializing_if = "Option::is_none")]
        error: Option<ProtocolError>,
        /// Negotiated agent capabilities, recorded on the ready event.
        #[serde(skip_serializing_if = "Option::is_none")]
        capabilities: Option<serde_json::Value>,
        /// Bounded specialist status for configured sessions only.
        #[serde(skip_serializing_if = "Option::is_none")]
        specialist: Option<AcpSpecialistStatus>,
    },
    #[serde(rename_all = "camelCase")]
    Specialist {
        seq: u64,
        session_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        turn_id: Option<String>,
        specialist: AcpSpecialistStatus,
    },
    #[serde(rename_all = "camelCase")]
    ConfigOptions {
        seq: u64,
        session_id: String,
        options: serde_json::Value,
    },
    #[serde(rename_all = "camelCase")]
    Message {
        seq: u64,
        session_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        turn_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        message_id: Option<String>,
        role: MessageRole,
        text: String,
    },
    #[serde(rename_all = "camelCase")]
    TurnEnded {
        seq: u64,
        session_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        turn_id: Option<String>,
        stop_reason: String,
    },
    #[serde(rename_all = "camelCase")]
    ToolCall {
        seq: u64,
        session_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        turn_id: Option<String>,
        tool_call: AcpToolCall,
    },
    #[serde(rename_all = "camelCase")]
    Permission {
        seq: u64,
        session_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        turn_id: Option<String>,
        permission_id: String,
        tool_call_id: String,
        title: String,
        options: Vec<AcpPermissionOption>,
    },
    #[serde(rename_all = "camelCase")]
    Error {
        seq: u64,
        session_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        turn_id: Option<String>,
        error: ProtocolError,
    },
    #[serde(rename_all = "camelCase")]
    Diagnostic {
        seq: u64,
        session_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        turn_id: Option<String>,
        lines: Vec<String>,
    },
}

impl AcpEvent {
    pub fn set_seq(&mut self, value: u64) {
        match self {
            Self::Status { seq, .. }
            | Self::Specialist { seq, .. }
            | Self::ConfigOptions { seq, .. }
            | Self::Message { seq, .. }
            | Self::ToolCall { seq, .. }
            | Self::TurnEnded { seq, .. }
            | Self::Permission { seq, .. }
            | Self::Error { seq, .. }
            | Self::Diagnostic { seq, .. } => *seq = value,
        }
    }

    pub fn seq(&self) -> u64 {
        match self {
            Self::Status { seq, .. }
            | Self::Specialist { seq, .. }
            | Self::ConfigOptions { seq, .. }
            | Self::Message { seq, .. }
            | Self::ToolCall { seq, .. }
            | Self::TurnEnded { seq, .. }
            | Self::Permission { seq, .. }
            | Self::Error { seq, .. }
            | Self::Diagnostic { seq, .. } => *seq,
        }
    }

    pub fn session_id(&self) -> &str {
        match self {
            Self::Status { session_id, .. }
            | Self::Specialist { session_id, .. }
            | Self::ConfigOptions { session_id, .. }
            | Self::Message { session_id, .. }
            | Self::ToolCall { session_id, .. }
            | Self::TurnEnded { session_id, .. }
            | Self::Permission { session_id, .. }
            | Self::Error { session_id, .. }
            | Self::Diagnostic { session_id, .. } => session_id,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum MessageRole {
    Agent,
    Thought,
    User,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpToolCall {
    pub tool_call_id: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpPermissionOption {
    pub option_id: String,
    pub name: String,
    pub kind: String,
}

/// Structured failure the editor can act on.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProtocolError {
    pub code: String,
    pub message: String,
}

/// Merge tool call state by id so updates never duplicate a row.
#[derive(Default)]
pub struct ToolCalls {
    calls: HashMap<String, AcpToolCall>,
}

impl ToolCalls {
    pub fn apply_call(&mut self, call: &ToolCall) -> AcpToolCall {
        let entry = AcpToolCall {
            tool_call_id: call.tool_call_id.0.to_string(),
            title: call.title.clone(),
            kind: Some(tool_kind(call.kind)),
            status: Some(tool_status(call.status)),
        };
        self.calls.insert(entry.tool_call_id.clone(), entry.clone());
        entry
    }

    pub fn apply_update(&mut self, update: &ToolCallUpdate) -> AcpToolCall {
        let id = update.tool_call_id.0.to_string();
        let entry = self.calls.entry(id.clone()).or_insert_with(|| AcpToolCall {
            tool_call_id: id,
            title: String::new(),
            kind: None,
            status: None,
        });
        if let Some(title) = &update.fields.title {
            entry.title = title.clone();
        }
        if let Some(kind) = update.fields.kind {
            entry.kind = Some(tool_kind(kind));
        }
        if let Some(status) = update.fields.status {
            entry.status = Some(tool_status(status));
        }
        entry.clone()
    }
}

/// Map a standard session update, retaining only implemented event kinds.
pub fn message_from_update(
    update: &SessionUpdate,
) -> Option<(MessageRole, Option<String>, String)> {
    match update {
        SessionUpdate::AgentMessageChunk(chunk) => Some((
            MessageRole::Agent,
            message_id(chunk.message_id.as_ref()),
            text_of(&chunk.content),
        )),
        SessionUpdate::UserMessageChunk(chunk) => Some((
            MessageRole::User,
            message_id(chunk.message_id.as_ref()),
            text_of(&chunk.content),
        )),
        SessionUpdate::AgentThoughtChunk(chunk) => Some((
            MessageRole::Thought,
            message_id(chunk.message_id.as_ref()),
            text_of(&chunk.content),
        )),
        _ => None,
    }
}

pub fn tool_update(update: &SessionUpdate) -> Option<ToolUpdate> {
    match update {
        SessionUpdate::ToolCall(call) => Some(ToolUpdate::Call(call.clone())),
        SessionUpdate::ToolCallUpdate(update) => Some(ToolUpdate::Update(update.clone())),
        _ => None,
    }
}

pub enum ToolUpdate {
    Call(ToolCall),
    Update(ToolCallUpdate),
}

fn message_id(id: Option<&agent_client_protocol::v1::schema::MessageId>) -> Option<String> {
    id.map(|id| id.0.to_string())
}

fn text_of(content: &ContentBlock) -> String {
    match content {
        ContentBlock::Text(text) => text.text.clone(),
        ContentBlock::ResourceLink(link) => format!("[{}]({})", link.name, link.uri),
        ContentBlock::Resource(resource) => match &resource.resource {
            agent_client_protocol::v1::schema::EmbeddedResourceResource::TextResourceContents(
                text,
            ) => text.text.clone(),
            agent_client_protocol::v1::schema::EmbeddedResourceResource::BlobResourceContents(
                blob,
            ) => format!("[resource {}]", blob.uri),
            _ => "[resource]".to_owned(),
        },
        ContentBlock::Image(_) => "[image]".to_owned(),
        ContentBlock::Audio(_) => "[audio]".to_owned(),
        _ => "[unsupported content]".to_owned(),
    }
}

pub fn tool_kind(kind: agent_client_protocol::v1::schema::ToolKind) -> String {
    use agent_client_protocol::v1::schema::ToolKind;
    match kind {
        ToolKind::Read => "read",
        ToolKind::Edit => "edit",
        ToolKind::Delete => "delete",
        ToolKind::Move => "move",
        ToolKind::Search => "search",
        ToolKind::Execute => "execute",
        ToolKind::Think => "think",
        ToolKind::Fetch => "fetch",
        ToolKind::SwitchMode => "switchMode",
        ToolKind::Other => "other",
        _ => "other",
    }
    .to_owned()
}

pub fn tool_status(status: ToolCallStatus) -> String {
    match status {
        ToolCallStatus::Pending => "pending",
        ToolCallStatus::InProgress => "inProgress",
        ToolCallStatus::Completed => "completed",
        ToolCallStatus::Failed => "failed",
        _ => "pending",
    }
    .to_owned()
}

pub fn stop_reason(reason: StopReason) -> String {
    match reason {
        StopReason::EndTurn => "endTurn",
        StopReason::MaxTokens => "maxTokens",
        StopReason::MaxTurnRequests => "maxTurnRequests",
        StopReason::Refusal => "refusal",
        StopReason::Cancelled => "cancelled",
        _ => "endTurn",
    }
    .to_owned()
}

/// Fixed-size, sanitized stderr ring. Credentials and tickets never survive.
pub struct Diagnostics {
    lines: VecDeque<String>,
    bytes: usize,
    limit: usize,
}

impl Default for Diagnostics {
    fn default() -> Self {
        Self::new(8 * 1024)
    }
}

impl Diagnostics {
    pub fn new(limit: usize) -> Self {
        Self {
            lines: VecDeque::new(),
            bytes: 0,
            limit,
        }
    }

    pub fn push(&mut self, line: &str) {
        let line = sanitize_diagnostic(line);
        if line.is_empty() {
            return;
        }
        self.bytes += line.len();
        self.lines.push_back(line);
        while self.bytes > self.limit {
            match self.lines.pop_front() {
                Some(old) => self.bytes = self.bytes.saturating_sub(old.len()),
                None => break,
            }
        }
    }

    pub fn tail(&self) -> Vec<String> {
        self.lines.iter().cloned().collect()
    }
}

/// Redact likely secrets, then bound a single diagnostic line.
pub fn sanitize_diagnostic(line: &str) -> String {
    const SENSITIVE: &[&str] = &[
        "authorization",
        "api_key",
        "api-key",
        "apikey",
        "access_token",
        "refresh_token",
        "bearer",
        "password",
        "secret",
        "ticket",
        "credential",
    ];
    let trimmed = line.trim_end();
    if trimmed.is_empty() {
        return String::new();
    }
    let lower = trimmed.to_ascii_lowercase();
    let sanitized = if SENSITIVE.iter().any(|marker| lower.contains(marker)) {
        "[redacted diagnostic line containing credentials]".to_owned()
    } else {
        trimmed.to_owned()
    };
    truncate_chars(&sanitized, 512)
}

fn truncate_chars(value: &str, limit: usize) -> String {
    if value.chars().count() <= limit {
        return value.to_owned();
    }
    let mut out: String = value.chars().take(limit).collect();
    out.push_str("... [truncated]");
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn diagnostics_redact_and_bound() {
        let mut diagnostics = Diagnostics::new(64);
        diagnostics.push("Authorization: Bearer abc123");
        diagnostics.push("ticket=secret");
        diagnostics.push("plain diagnostic");
        let tail = diagnostics.tail();
        assert!(tail.iter().all(|line| !line.contains("abc123")));
        assert!(tail.iter().all(|line| !line.contains("secret")));
        assert!(tail.iter().any(|line| line == "plain diagnostic"));
        assert!(tail.join("").len() <= 64);
    }

    #[test]
    fn diagnostic_line_is_truncated() {
        let value = "x".repeat(900);
        let sanitized = sanitize_diagnostic(&value);
        assert!(sanitized.len() < 600);
        assert!(sanitized.ends_with("[truncated]"));
    }

    #[test]
    fn tool_updates_merge_by_id() {
        use agent_client_protocol::v1::schema::{
            ToolCallId, ToolCallUpdate, ToolCallUpdateFields, ToolKind,
        };
        let mut calls = ToolCalls::default();
        let call = ToolCall::new(ToolCallId::new("tool-1"), "Echo");
        let first = calls.apply_call(&call);
        assert_eq!(first.tool_call_id, "tool-1");
        assert_eq!(first.title, "Echo");

        let update = ToolCallUpdate::new(
            ToolCallId::new("tool-1"),
            ToolCallUpdateFields::new().status(ToolCallStatus::Completed),
        );
        let merged = calls.apply_update(&update);
        assert_eq!(merged.title, "Echo");
        assert_eq!(merged.status.as_deref(), Some("completed"));
        assert!(matches!(call.kind, ToolKind::Other));
    }
}
