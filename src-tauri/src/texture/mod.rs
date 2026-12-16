//! Pairing and transport state for the public external-texture link.
//!
//! The desktop core owns the loopback listener, the short-lived single-use
//! pairing token, the one attached connection and the newest accepted RGBA
//! snapshot. Pixel acceptance, undo and project identity stay in the webview;
//! this module never mutates a project. The wire contract lives in
//! `protocol.rs` and `docs/external-texture-protocol.md`; Aseprite is one
//! client of that contract, not a special case in this module.

mod protocol;
mod server;
mod wire;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::Sender;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;

pub use protocol::{
    ClientInfo, ClientMessage, ProtocolLimits, WelcomeTexture, PROTOCOL_PATH, PROTOCOL_VERSION,
};
/// Bounded first-release payload. The standard 256 x 265 atlas is 271,360
/// bytes; this admits 1024 x 1024 RGBA while a large-texture benchmark is
/// still pending.
pub const DEFAULT_MAX_TEXTURE_BYTES: usize = protocol::MAX_PIXEL_BYTES;
pub const DEFAULT_PAIRING_TTL: Duration = protocol::PAIRING_TTL;

#[derive(Debug, Clone)]
pub struct TextureConfig {
    pub max_texture_bytes: usize,
    pub pairing_ttl: Duration,
    /// Ready deadline after welcome+seed; tests shorten it.
    pub ready_timeout: Duration,
    /// Frame-ack deadline; tests shorten it.
    pub apply_timeout: Duration,
}

impl Default for TextureConfig {
    fn default() -> Self {
        Self {
            max_texture_bytes: DEFAULT_MAX_TEXTURE_BYTES,
            pairing_ttl: DEFAULT_PAIRING_TTL,
            ready_timeout: protocol::DEFAULT_READY_TIMEOUT,
            apply_timeout: Duration::from_millis(protocol::DEFAULT_APPLY_TIMEOUT_MS),
        }
    }
}

impl TextureConfig {
    pub fn protocol_limits(&self) -> ProtocolLimits {
        ProtocolLimits {
            max_pixel_bytes: self.max_texture_bytes,
            min_frame_interval_ms: protocol::MIN_FRAME_INTERVAL_MS,
            apply_timeout_ms: self.apply_timeout.as_millis() as u64,
        }
    }
}

/// One accepted frame awaiting its final acknowledgment from the webview.
#[derive(Debug, Clone)]
pub struct AckPending {
    pub session_id: String,
    pub seq: u64,
    pub received_at: Instant,
}

/// Result returned only to the webview that started pairing. The token is never
/// logged or included in a broadcast status event.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TexturePairingInfo {
    pub url: String,
    pub code: String,
    pub protocol_version: u32,
    pub max_texture_bytes: usize,
    pub expires_in_ms: u64,
}

/// One accepted snapshot. `bytes` is compact top-down row-major RGBA.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextureUpdate {
    pub session_id: String,
    pub seq: u64,
    pub width: u32,
    pub height: u32,
    pub checksum: u32,
    pub byte_length: usize,
    pub bytes: Vec<u8>,
    pub received_at_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextureStatus {
    /// idle, pairing, connected, linked, paused, disconnected
    pub state: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
    /// Host-generated opaque session id of the attached peer, when paired.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    /// Display name announced by the connected app in `hello`, when paired.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub document_id: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_seq: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum TextureEvent {
    Status {
        status: TextureStatus,
    },
    Frame {
        session_id: String,
        seq: u64,
        width: u32,
        height: u32,
        byte_length: usize,
        checksum: u32,
    },
    Error {
        code: String,
        message: String,
    },
}

pub trait TextureEventSink: Send + Sync {
    fn send(&self, event: &TextureEvent) -> Result<(), String>;
}

#[derive(Clone)]
pub struct ChannelSink {
    channel: Channel<TextureEvent>,
}

impl ChannelSink {
    pub fn new(channel: Channel<TextureEvent>) -> Self {
        Self { channel }
    }
}

impl TextureEventSink for ChannelSink {
    fn send(&self, event: &TextureEvent) -> Result<(), String> {
        self.channel
            .send(event.clone())
            .map_err(|error| error.to_string())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LinkPhase {
    Idle,
    Pairing { expires_at: Instant },
    Connected,
    Linked { width: u32, height: u32 },
    Paused { width: u32, height: u32 },
    Disconnected,
}

impl LinkPhase {
    fn state_name(self) -> &'static str {
        match self {
            LinkPhase::Idle => "idle",
            LinkPhase::Pairing { .. } => "pairing",
            LinkPhase::Connected => "connected",
            LinkPhase::Linked { .. } => "linked",
            LinkPhase::Paused { .. } => "paused",
            LinkPhase::Disconnected => "disconnected",
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextureLinkInput {
    pub width: u32,
    pub height: u32,
    pub pixels: Vec<u8>,
    /// Display name announced in `welcome`; texture ids never leave the host.
    #[serde(default)]
    pub name: Option<String>,
    /// Whether other parts share this texture page.
    #[serde(default)]
    pub shared: Option<bool>,
}

pub(crate) enum ServerCommand {
    SendSeed {
        width: u32,
        height: u32,
        pixels: Vec<u8>,
        name: String,
        shared: bool,
    },
    /// Final acknowledgment for one accepted frame, routed from the webview.
    AckFrame {
        session_id: String,
        seq: u64,
        outcome: String,
    },
    /// Pause terminally with a published fault reason; the worker sends
    /// `status` and closes the socket. A fresh pairing resumes editing.
    Pause(String),
    /// End the session with an explicit terminal status (paused or
    /// disconnected) and published fault, e.g. layout-changed.
    EndSession {
        state: String,
        reason: String,
    },
    Stop,
}

pub(crate) struct ServerHandle {
    pub url: String,
    pub code: String,
    pub token: String,
    pub expires_at: Instant,
    pub stop: Arc<AtomicBool>,
    pub command: Sender<ServerCommand>,
}

pub(crate) struct Inner {
    phase: LinkPhase,
    sink: Option<Arc<dyn TextureEventSink>>,
    pending: Option<TextureUpdate>,
    expected: Option<(u32, u32)>,
    last_seq: u64,
    session_id: Option<String>,
    client_name: Option<String>,
    ack_pending: Option<AckPending>,
    document_id: Option<u64>,
    reason: Option<String>,
    handle: Option<ServerHandle>,
}

impl Default for Inner {
    fn default() -> Self {
        Self {
            phase: LinkPhase::Idle,
            sink: None,
            pending: None,
            expected: None,
            last_seq: 0,
            session_id: None,
            client_name: None,
            ack_pending: None,
            document_id: None,
            reason: None,
            handle: None,
        }
    }
}

/// Shared manager installed in Tauri state and in tests.
#[derive(Clone)]
pub struct TextureManager {
    inner: Arc<Mutex<Inner>>,
    config: TextureConfig,
}

impl TextureManager {
    pub fn new(config: TextureConfig) -> Self {
        Self {
            inner: Arc::new(Mutex::new(Inner::default())),
            config,
        }
    }

    pub fn config(&self) -> &TextureConfig {
        &self.config
    }

    pub fn set_sink(&self, sink: Arc<dyn TextureEventSink>) {
        if let Ok(mut inner) = self.inner.lock() {
            inner.sink = Some(sink);
        }
    }

    pub fn status(&self) -> TextureStatus {
        let inner = self.inner.lock().unwrap();
        status_locked(&inner)
    }

    pub fn start_pairing(&self) -> Result<TexturePairingInfo, String> {
        self.stop_pairing();
        let started = server::spawn(self.clone(), self.config.clone())?;
        let info = TexturePairingInfo {
            url: started.url.clone(),
            code: started.code.clone(),
            protocol_version: PROTOCOL_VERSION as u32,
            max_texture_bytes: self.config.max_texture_bytes,
            expires_in_ms: self.config.pairing_ttl.as_millis() as u64,
        };
        let status = {
            let mut inner = self.inner.lock().map_err(|_| "texture state poisoned")?;
            inner.phase = LinkPhase::Pairing {
                expires_at: started.expires_at,
            };
            inner.expected = None;
            inner.pending = None;
            inner.last_seq = 0;
            inner.session_id = None;
            inner.client_name = None;
            inner.ack_pending = None;
            inner.document_id = None;
            inner.reason = None;
            inner.handle = Some(started);
            status_locked(&inner)
        };
        self.emit(TextureEvent::Status { status });
        Ok(info)
    }

    pub fn stop_pairing(&self) {
        let handle = {
            let mut inner = match self.inner.lock() {
                Ok(inner) => inner,
                Err(_) => return,
            };
            let handle = inner.handle.take();
            if !matches!(inner.phase, LinkPhase::Idle | LinkPhase::Disconnected) {
                inner.phase = LinkPhase::Idle;
                inner.reason = Some("stopped".to_owned());
            }
            inner.pending = None;
            inner.expected = None;
            inner.session_id = None;
            inner.client_name = None;
            inner.ack_pending = None;
            inner.document_id = None;
            handle
        };
        if let Some(handle) = handle {
            handle.stop.store(true, Ordering::SeqCst);
            let _ = handle.command.send(ServerCommand::Stop);
            let _ = self.emit(TextureEvent::Status {
                status: self.status(),
            });
        }
    }

    pub fn send_seed(&self, link: TextureLinkInput) -> Result<(), String> {
        if link.width == 0 || link.height == 0 {
            return Err("linked dimensions must be positive".to_owned());
        }
        let expected = (link.width as usize)
            .checked_mul(link.height as usize)
            .and_then(|pixels| pixels.checked_mul(4))
            .ok_or_else(|| "linked dimensions overflow".to_owned())?;
        if expected > self.config.max_texture_bytes {
            return Err(format!(
                "texture exceeds the {} byte bound",
                self.config.max_texture_bytes
            ));
        }
        if link.pixels.len() != expected {
            return Err(format!(
                "seed must contain exactly {expected} RGBA bytes, received {}",
                link.pixels.len()
            ));
        }

        let mut inner = self.inner.lock().map_err(|_| "texture state poisoned")?;
        if !matches!(
            inner.phase,
            LinkPhase::Pairing { .. } | LinkPhase::Connected
        ) {
            return Err("No Aseprite pairing is waiting for a texture".to_owned());
        }
        if inner.expected.is_some() {
            return Err("This Aseprite pairing already has a texture".to_owned());
        }

        let name = link
            .name
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| "Texture page".to_owned());
        let shared = link.shared.unwrap_or(false);
        // The worker only reads this queue after an authenticated hello.
        inner
            .handle
            .as_ref()
            .ok_or_else(|| "no active pairing session".to_owned())?
            .command
            .send(ServerCommand::SendSeed {
                width: link.width,
                height: link.height,
                pixels: link.pixels,
                name: name.clone(),
                shared,
            })
            .map_err(|_| "texture connection is closed".to_owned())?;
        inner.expected = Some((link.width, link.height));
        Ok(())
    }

    /// Pause a live link terminally. The worker sends `status`
    /// `{state:"paused", reason}` with the published fault and closes the
    /// socket; editing resumes only after a fresh explicit pairing. Passing
    /// `paused: false` is therefore an error in v1.
    pub fn set_paused(&self, paused: bool, reason: Option<String>) -> Result<(), String> {
        if !paused {
            return Err("a paused external texture link cannot resume; pair again".to_owned());
        }
        let fault = reason
            .filter(|value| protocol::is_fault(&value))
            .unwrap_or_else(|| protocol::FAULT_LOCAL_EDIT.to_owned());
        let (sender, status) = {
            let mut inner = self.inner.lock().map_err(|_| "texture state poisoned")?;
            let handle = inner
                .handle
                .as_ref()
                .ok_or_else(|| "no active pairing session".to_owned())?;
            let sender = handle.command.clone();
            inner.phase = match inner.phase {
                LinkPhase::Linked { width, height } | LinkPhase::Paused { width, height } => {
                    LinkPhase::Paused { width, height }
                }
                LinkPhase::Connected => match inner.expected {
                    Some((width, height)) => LinkPhase::Paused { width, height },
                    None => inner.phase,
                },
                other => other,
            };
            inner.reason = Some(fault.clone());
            inner.pending = None;
            inner.ack_pending = None;
            (sender, status_locked(&inner))
        };
        let _ = sender.send(ServerCommand::Pause(fault));
        self.emit(TextureEvent::Status { status });
        Ok(())
    }

    /// End the attached session with a published terminal status. Used when
    /// the pinned layout or project changed underneath the link: the peer
    /// receives `status` with the specific fault before the socket closes.
    pub fn end_session(&self, state: &str, reason: &str) -> Result<(), String> {
        if state != "paused" && state != "disconnected" {
            return Err("terminal status must be paused or disconnected".to_owned());
        }
        if !protocol::is_fault(reason) {
            return Err("terminal reason must be a published fault code".to_owned());
        }
        let (sender, status) = {
            let mut inner = self.inner.lock().map_err(|_| "texture state poisoned")?;
            let handle = inner
                .handle
                .as_ref()
                .ok_or_else(|| "no active pairing session".to_owned())?;
            let sender = handle.command.clone();
            if state == "paused" {
                let dimensions = match inner.phase {
                    LinkPhase::Linked { width, height } | LinkPhase::Paused { width, height } => {
                        Some((width, height))
                    }
                    _ => inner.expected,
                };
                if let Some((width, height)) = dimensions {
                    inner.phase = LinkPhase::Paused { width, height };
                }
            } else {
                inner.phase = LinkPhase::Disconnected;
            }
            inner.reason = Some(reason.to_owned());
            inner.pending = None;
            inner.ack_pending = None;
            (sender, status_locked(&inner))
        };
        let _ = sender.send(ServerCommand::EndSession {
            state: state.to_owned(),
            reason: reason.to_owned(),
        });
        self.emit(TextureEvent::Status { status });
        Ok(())
    }

    /// Route the webview's final disposition for one accepted frame to the
    /// peer as `frame-ack`. A reply from an old session (or for a sequence
    /// that is no longer pending) is rejected without touching the socket, so
    /// stale async work can never ack into a newer link.
    pub fn ack_update(&self, session_id: &str, seq: u64, outcome: &str) -> Result<(), String> {
        if outcome != "applied" && outcome != "unchanged" {
            return Err("frame outcome must be applied or unchanged".to_owned());
        }
        let sender = {
            let mut inner = self.inner.lock().map_err(|_| "texture state poisoned")?;
            let pending = inner
                .ack_pending
                .as_ref()
                .ok_or_else(|| "no frame is awaiting acknowledgment".to_owned())?;
            if pending.session_id != session_id || pending.seq != seq {
                return Err("acknowledgment does not match the pending frame".to_owned());
            }
            inner.ack_pending = None;
            let handle = inner
                .handle
                .as_ref()
                .ok_or_else(|| "no active pairing session".to_owned())?;
            handle.command.clone()
        };
        sender
            .send(ServerCommand::AckFrame {
                session_id: session_id.to_owned(),
                seq,
                outcome: outcome.to_owned(),
            })
            .map_err(|_| "texture connection is closed".to_owned())
    }

    /// The frame currently awaiting its final acknowledgment, if any.
    pub fn ack_pending(&self) -> Option<AckPending> {
        self.inner.lock().ok()?.ack_pending.clone()
    }

    /// Pause the attached session with a published fault (used for the
    /// client's own `pause` message). Returns false for a stale session.
    pub(crate) fn pause_internal(&self, session_id: &str, fault: &str) -> bool {
        let Ok(mut inner) = self.inner.lock() else {
            return false;
        };
        if inner.session_id.as_deref() != Some(session_id) {
            return false;
        }
        let dimensions = match inner.phase {
            LinkPhase::Linked { width, height } | LinkPhase::Paused { width, height } => {
                Some((width, height))
            }
            _ => inner.expected,
        };
        if let Some((width, height)) = dimensions {
            inner.phase = LinkPhase::Paused { width, height };
        }
        inner.reason = Some(fault.to_owned());
        inner.pending = None;
        inner.ack_pending = None;
        true
    }

    /// Apply the ack deadline: pause when the pending frame for this session
    /// and sequence exceeded its bound without a final disposition.
    pub(crate) fn expire_ack(&self, session_id: &str, seq: u64) -> bool {
        {
            let Ok(inner) = self.inner.lock() else {
                return false;
            };
            let Some(pending) = inner.ack_pending.as_ref() else {
                return false;
            };
            if pending.session_id != session_id || pending.seq != seq {
                return false;
            }
        }
        self.pause_internal(session_id, protocol::FAULT_EDITOR_BUSY)
    }

    /// Drain the newest accepted snapshot. Older accepted snapshots are
    /// intentionally dropped, matching the coalescing contract.
    pub fn take_update(&self) -> Option<TextureUpdate> {
        self.inner.lock().ok()?.pending.take()
    }

    pub fn shutdown(&self) {
        self.stop_pairing();
    }

    pub(crate) fn inner(&self) -> &Arc<Mutex<Inner>> {
        &self.inner
    }

    pub(crate) fn emit(&self, event: TextureEvent) {
        let sink = self.inner.lock().ok().and_then(|inner| inner.sink.clone());
        if let Some(sink) = sink {
            let _ = sink.send(&event);
        }
    }
}

pub(crate) fn status_locked(inner: &Inner) -> TextureStatus {
    let mut status = TextureStatus {
        state: inner.phase.state_name(),
        expires_at_ms: None,
        width: None,
        height: None,
        session_id: inner.session_id.clone(),
        client_name: inner.client_name.clone(),
        document_id: inner.document_id,
        reason: inner.reason.clone(),
        last_seq: if inner.last_seq > 0 {
            Some(inner.last_seq)
        } else {
            None
        },
    };
    match inner.phase {
        LinkPhase::Pairing { expires_at } => {
            status.expires_at_ms = Some(epoch_ms_after(expires_at));
        }
        LinkPhase::Linked { width, height } | LinkPhase::Paused { width, height } => {
            status.width = Some(width);
            status.height = Some(height);
        }
        _ => {}
    }
    status
}

pub(crate) fn epoch_ms_after(instant: Instant) -> u64 {
    let now = Instant::now();
    let remaining = instant.saturating_duration_since(now);
    epoch_ms_now() + remaining.as_millis() as u64
}

pub(crate) fn epoch_ms_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

pub(crate) fn checksum32(bytes: &[u8]) -> u32 {
    let mut hash: u32 = 2_166_136_261;
    for byte in bytes {
        hash ^= *byte as u32;
        hash = hash.wrapping_mul(16_777_619);
    }
    hash
}

#[cfg(test)]
mod tests;

use tauri::State;

#[tauri::command]
pub fn texture_start_pairing(
    manager: State<'_, TextureManager>,
) -> Result<TexturePairingInfo, String> {
    manager.start_pairing()
}

#[tauri::command]
pub fn texture_stop_pairing(manager: State<'_, TextureManager>) {
    manager.stop_pairing();
}

#[tauri::command]
pub fn texture_status(manager: State<'_, TextureManager>) -> TextureStatus {
    manager.status()
}

#[tauri::command]
pub fn texture_send_seed(
    manager: State<'_, TextureManager>,
    link: TextureLinkInput,
) -> Result<(), String> {
    manager.send_seed(link)
}

#[tauri::command]
pub fn texture_take_update(manager: State<'_, TextureManager>) -> Option<TextureUpdate> {
    manager.take_update()
}

#[tauri::command]
pub fn texture_set_paused(
    manager: State<'_, TextureManager>,
    paused: bool,
    reason: Option<String>,
) -> Result<(), String> {
    manager.set_paused(paused, reason)
}

#[tauri::command]
pub fn texture_end_session(
    manager: State<'_, TextureManager>,
    state: String,
    reason: String,
) -> Result<(), String> {
    manager.end_session(&state, &reason)
}

#[tauri::command]
pub fn texture_ack_update(
    manager: State<'_, TextureManager>,
    session_id: String,
    seq: u64,
    outcome: String,
) -> Result<(), String> {
    manager.ack_update(&session_id, seq, &outcome)
}

#[tauri::command]
pub fn texture_subscribe(manager: State<'_, TextureManager>, channel: Channel<TextureEvent>) {
    manager.set_sink(Arc::new(ChannelSink::new(channel)));
}
