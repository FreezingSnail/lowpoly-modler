//! Pairing and transport state for the Aseprite texture link.
//!
//! The desktop core owns the loopback listener, the short-lived single-use
//! pairing token, the one attached connection and the newest accepted RGBA
//! snapshot. Pixel acceptance, undo and project identity stay in the webview;
//! this module never mutates a project.

mod server;
mod wire;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::Sender;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;

pub const PROTOCOL_VERSION: u32 = 1;
/// Bounded first-release payload. The standard 256 x 265 atlas is 271,360
/// bytes; this admits 1024 x 1024 RGBA while a large-texture benchmark is
/// still pending.
pub const DEFAULT_MAX_TEXTURE_BYTES: usize = 4 * 1024 * 1024;
pub const DEFAULT_PAIRING_TTL: Duration = Duration::from_secs(120);

#[derive(Debug, Clone)]
pub struct TextureConfig {
    pub max_texture_bytes: usize,
    pub pairing_ttl: Duration,
}

impl Default for TextureConfig {
    fn default() -> Self {
        Self {
            max_texture_bytes: DEFAULT_MAX_TEXTURE_BYTES,
            pairing_ttl: DEFAULT_PAIRING_TTL,
        }
    }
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
    Status { status: TextureStatus },
    Frame {
        seq: u64,
        width: u32,
        height: u32,
        byte_length: usize,
        checksum: u32,
    },
    Error { code: String, message: String },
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
        self.channel.send(event.clone()).map_err(|error| error.to_string())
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
}

pub(crate) enum ServerCommand {
    SendSeed {
        width: u32,
        height: u32,
        pixels: Vec<u8>,
    },
    Pause(bool),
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
        let mut status = TextureStatus {
            state: inner.phase.state_name(),
            expires_at_ms: None,
            width: None,
            height: None,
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

    pub fn start_pairing(&self) -> Result<TexturePairingInfo, String> {
        self.stop_pairing();
        let started = server::spawn(self.clone(), self.config.clone())?;
        let info = TexturePairingInfo {
            url: started.url.clone(),
            code: started.code.clone(),
            protocol_version: PROTOCOL_VERSION,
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

        let (sender, phase) = {
            let inner = self.inner.lock().map_err(|_| "texture state poisoned")?;
            (
                inner
                    .handle
                    .as_ref()
                    .map(|handle| handle.command.clone())
                    .ok_or_else(|| "no active pairing session".to_owned())?,
                inner.phase,
            )
        };
        if !matches!(phase, LinkPhase::Connected) {
            return Err("Aseprite is not connected".to_owned());
        }

        sender
            .send(ServerCommand::SendSeed {
                width: link.width,
                height: link.height,
                pixels: link.pixels,
            })
            .map_err(|_| "texture connection is closed".to_owned())?;
        let mut inner = self.inner.lock().map_err(|_| "texture state poisoned")?;
        inner.expected = Some((link.width, link.height));
        inner.last_seq = 0;
        Ok(())
    }

    pub fn set_paused(&self, paused: bool) -> Result<(), String> {
        let (sender, current) = {
            let inner = self.inner.lock().map_err(|_| "texture state poisoned")?;
            let handle = inner
                .handle
                .as_ref()
                .ok_or_else(|| "no active pairing session".to_owned())?;
            (handle.command.clone(), inner.phase)
        };
        {
            let mut inner = self.inner.lock().map_err(|_| "texture state poisoned")?;
            inner.phase = if paused {
                match current {
                    LinkPhase::Linked { width, height } => LinkPhase::Paused { width, height },
                    other => other,
                }
            } else {
                match current {
                    LinkPhase::Paused { width, height } => LinkPhase::Linked { width, height },
                    other => other,
                }
            };
        }
        let _ = sender.send(ServerCommand::Pause(paused));
        let status = self.status();
        self.emit(TextureEvent::Status { status });
        Ok(())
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
        let sink = self
            .inner
            .lock()
            .ok()
            .and_then(|inner| inner.sink.clone());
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
) -> Result<(), String> {
    manager.set_paused(paused)
}

#[tauri::command]
pub fn texture_subscribe(
    manager: State<'_, TextureManager>,
    channel: Channel<TextureEvent>,
) {
    manager.set_sink(Arc::new(ChannelSink::new(channel)));
}
