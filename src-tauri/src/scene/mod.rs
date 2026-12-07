//! Desktop scene attachment state, approvals and request routing.
//!
//! The Rust core owns the Unix socket, attachment identities, grants and
//! request correlation. It never parses scene payloads, validates edits or
//! keeps geometry: those stay in the TypeScript editor. Every renderer reply is
//! checked against the exact registration, project generation and request id
//! that created the dispatch.

mod server;

pub use server::start as start_server;

use std::collections::HashMap;
use std::io::Read;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use modler_scene_ipc::endpoint::resolve_socket_path;
use modler_scene_ipc::{codes, AttachmentState, RequestAction};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tauri::ipc::Channel;

/// Configurable lifecycle bounds. Tests inject short values; production uses
/// the limits from the child ticket.
#[derive(Debug, Clone)]
pub struct SceneConfig {
    pub endpoint: std::path::PathBuf,
    pub hello_timeout: Duration,
    pub pending_timeout: Duration,
    pub call_timeout: Duration,
    pub max_pending: usize,
    /// Hard safety bound for an unclaimed ACP attachment ticket. The normal
    /// lifetime is the matching in-app agent session, which clears it earlier.
    pub agent_ticket_timeout: Duration,
}

impl Default for SceneConfig {
    fn default() -> Self {
        Self {
            endpoint: resolve_socket_path(),
            hello_timeout: Duration::from_secs(5),
            pending_timeout: Duration::from_secs(120),
            call_timeout: Duration::from_secs(10),
            max_pending: 8,
            agent_ticket_timeout: Duration::from_secs(24 * 60 * 60),
        }
    }
}

/// Renderer event stream. The initial snapshot is returned by the subscribe
/// command, then ordered state updates and targeted requests follow.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum SceneEvent {
    State { state: SceneStateSnapshot },
    Request { request: SceneRequestEvent },
}

/// One pending attachment visible to eligible windows.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScenePendingAttachment {
    pub attachment_id: String,
    pub client_name: String,
    pub expires_at: u64,
}

/// The one approved attachment bound to a window and project generation.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SceneActiveGrant {
    pub grant_id: String,
    pub attachment_id: String,
    pub client_name: String,
    pub project_generation: u64,
}

/// Per-window state consumed by the access panel in the next child ticket.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SceneStateSnapshot {
    pub registration_id: String,
    pub project_generation: u64,
    pub project_name: String,
    pub pending: Vec<ScenePendingAttachment>,
    pub active_grant: Option<SceneActiveGrant>,
}

/// One validated scene request forwarded to the intended webview.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SceneRequestEvent {
    pub request_id: String,
    pub attachment_id: String,
    pub grant_id: String,
    pub action: RequestAction,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub batch: Option<Map<String, Value>>,
    /// Optional opaque inspection selector forwarded unchanged.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub query: Option<Map<String, Value>>,
    /// Unix epoch milliseconds after which the renderer must not dispatch.
    pub expires_at: u64,
}

/// Renderer reply envelope. Transport errors are explicit and stay outside the
/// canonical EditBatchResult shape.
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum SceneReplyPayload {
    Result { data: Map<String, Value> },
    Error { code: String, message: String },
}

/// Sink used by the router so tests can avoid a Tauri event loop.
pub trait SceneEventSink: Send + Sync {
    fn send(&self, event: &SceneEvent) -> Result<(), String>;
}

/// Channel-backed sink installed by the Tauri commands.
#[derive(Clone)]
pub struct ChannelSink {
    channel: Channel<SceneEvent>,
}

impl ChannelSink {
    pub fn new(channel: Channel<SceneEvent>) -> Self {
        Self { channel }
    }
}

impl SceneEventSink for ChannelSink {
    fn send(&self, event: &SceneEvent) -> Result<(), String> {
        self.channel
            .send(event.clone())
            .map_err(|error| error.to_string())
    }
}

/// Closes a socket when its grant is revoked or its window disappears.
pub trait AttachmentControl: Send + Sync {
    fn close(&self);
}

/// Result passed from an accepted renderer reply back to the socket thread.
#[derive(Debug, Clone)]
pub enum ReplyOutcome {
    Result(Map<String, Value>),
    Error { code: String, message: String },
}

/// Transport failure returned by the router to the socket thread.
#[derive(Debug, Clone)]
pub struct SceneFailure {
    pub code: &'static str,
    pub message: String,
}

impl SceneFailure {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

#[derive(Clone)]
struct Registration {
    id: String,
    label: String,
    generation: u64,
    project_name: String,
    sink: Arc<dyn SceneEventSink>,
}

struct AttachmentRecord {
    id: String,
    client_name: String,
    state: AttachmentState,
    expires_at: Instant,
    control: Arc<dyn AttachmentControl>,
    registration_id: Option<String>,
    generation: Option<u64>,
    grant_id: Option<String>,
    /// Set when the attachment was claimed through an in-app ACP ticket.
    acp_session_id: Option<String>,
    unknown_outcome: bool,
    in_flight: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AgentTicketState {
    /// Reserved before session/new. A hello may report pending but cannot claim.
    Reserved,
    /// The ACP session was created. The next valid hello claims the ticket.
    Live,
}

#[derive(Debug, Clone)]
struct AgentTicket {
    registration_id: String,
    label: String,
    generation: u64,
    acp_session_id: String,
    state: AgentTicketState,
    expires_at: Instant,
}

#[derive(Debug, Clone)]
struct GrantRecord {
    id: String,
    attachment_id: String,
    registration_id: String,
    generation: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct DispatchKey {
    registration_id: String,
    generation: u64,
    request_id: String,
}

#[derive(Debug)]
struct PendingDispatch {
    key: DispatchKey,
    attachment_id: String,
    action: RequestAction,
    reply: Sender<ReplyOutcome>,
}

#[derive(Default)]
struct Router {
    registrations: HashMap<String, Registration>,
    attachments: HashMap<String, AttachmentRecord>,
    grants: HashMap<String, GrantRecord>,
    dispatches: HashMap<DispatchKey, PendingDispatch>,
    agent_tickets: HashMap<String, AgentTicket>,
    next_id: u64,
}

impl Router {
    fn id(&mut self, prefix: &str) -> String {
        self.next_id += 1;
        format!("{prefix}-{}", self.next_id)
    }

    fn snapshot(&self, registration: &Registration) -> SceneStateSnapshot {
        let mut pending: Vec<_> = self
            .attachments
            .values()
            .filter(|attachment| attachment.state == AttachmentState::Pending)
            .map(|attachment| ScenePendingAttachment {
                attachment_id: attachment.id.clone(),
                client_name: attachment.client_name.clone(),
                expires_at: epoch_millis(attachment.expires_at),
            })
            .collect();
        pending.sort_by(|left, right| left.attachment_id.cmp(&right.attachment_id));

        let active_grant = self
            .grants
            .values()
            .find(|grant| {
                grant.registration_id == registration.id
                    && grant.generation == registration.generation
            })
            .and_then(|grant| {
                self.attachments
                    .get(&grant.attachment_id)
                    .map(|attachment| SceneActiveGrant {
                        grant_id: grant.id.clone(),
                        attachment_id: grant.attachment_id.clone(),
                        client_name: attachment.client_name.clone(),
                        project_generation: grant.generation,
                    })
            });

        SceneStateSnapshot {
            registration_id: registration.id.clone(),
            project_generation: registration.generation,
            project_name: registration.project_name.clone(),
            pending,
            active_grant,
        }
    }

    fn notify_state(&self, registration_id: &str) {
        let Some(registration) = self.registrations.get(registration_id) else {
            return;
        };
        let state = self.snapshot(registration);
        let _ = registration.sink.send(&SceneEvent::State { state });
    }

    fn broadcast_state(&self) {
        for registration in self.registrations.values() {
            let state = self.snapshot(registration);
            let _ = registration.sink.send(&SceneEvent::State { state });
        }
    }

    fn close_attachment(&mut self, attachment_id: &str, reason: &'static str) {
        let Some(attachment) = self.attachments.remove(attachment_id) else {
            return;
        };
        attachment.control.close();
        self.fail_dispatches_for(attachment_id, reason);
        if let Some(grant_id) = attachment.grant_id {
            self.grants.remove(&grant_id);
        }
    }

    fn fail_dispatches_for(&mut self, attachment_id: &str, reason: &'static str) {
        let keys: Vec<_> = self
            .dispatches
            .iter()
            .filter(|(_, dispatch)| dispatch.attachment_id == attachment_id)
            .map(|(key, _)| key.clone())
            .collect();
        for key in keys {
            if let Some(dispatch) = self.dispatches.remove(&key) {
                let _ = dispatch.reply.send(ReplyOutcome::Error {
                    code: reason.to_owned(),
                    message: "The scene attachment is no longer active.".to_owned(),
                });
            }
        }
    }

    fn invalidate_registration(&mut self, registration_id: &str, reason: &'static str) {
        self.registrations.remove(registration_id);
        self.agent_tickets
            .retain(|_, ticket| ticket.registration_id != registration_id);
        let grants: Vec<_> = self
            .grants
            .iter()
            .filter(|(_, grant)| grant.registration_id == registration_id)
            .map(|(id, _)| id.clone())
            .collect();
        for grant_id in grants {
            if let Some(grant) = self.grants.remove(&grant_id) {
                self.close_attachment(&grant.attachment_id, reason);
            }
        }
        self.broadcast_state();
    }

    fn active_grant_for(&self, attachment_id: &str) -> Result<&GrantRecord, SceneFailure> {
        let attachment = self
            .attachments
            .get(attachment_id)
            .ok_or_else(|| SceneFailure::new(codes::SESSION_ENDED, "The attachment ended."))?;
        if attachment.state != AttachmentState::Approved {
            return Err(SceneFailure::new(
                codes::ACCESS_DENIED,
                "The attachment is not approved.",
            ));
        }
        let grant_id = attachment
            .grant_id
            .as_ref()
            .ok_or_else(|| SceneFailure::new(codes::SESSION_ENDED, "The grant is missing."))?;
        let grant = self
            .grants
            .get(grant_id)
            .ok_or_else(|| SceneFailure::new(codes::SESSION_ENDED, "The grant ended."))?;
        let registration = self
            .registrations
            .get(&grant.registration_id)
            .ok_or_else(|| SceneFailure::new(codes::SESSION_ENDED, "The window closed."))?;
        if registration.generation != grant.generation {
            return Err(SceneFailure::new(
                codes::SESSION_ENDED,
                "The project changed; the grant is no longer valid.",
            ));
        }
        Ok(grant)
    }
}

fn epoch_millis(instant: Instant) -> u64 {
    let now = Instant::now();
    let remaining = instant.saturating_duration_since(now);
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .saturating_add(remaining)
        .as_millis() as u64
}

fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

/// One-use unpredictable ticket from the OS entropy source.
fn random_ticket() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    std::fs::File::open("/dev/urandom")
        .and_then(|mut file| file.read_exact(&mut bytes))
        .map_err(|error| format!("Could not read the system random source: {error}"))?;
    let mut ticket = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        use std::fmt::Write;
        let _ = write!(ticket, "{byte:02x}");
    }
    Ok(ticket)
}

struct ManagerInner {
    router: Mutex<Router>,
    config: SceneConfig,
    stopped: Arc<AtomicBool>,
    server_thread: Mutex<Option<std::thread::JoinHandle<()>>>,
}

/// Thread-safe handle owned by the Tauri app and shared with the socket server.
#[derive(Clone)]
pub struct SceneManager {
    inner: Arc<ManagerInner>,
}

impl SceneManager {
    pub fn new(config: SceneConfig) -> Self {
        Self {
            inner: Arc::new(ManagerInner {
                router: Mutex::new(Router::default()),
                config,
                stopped: Arc::new(AtomicBool::new(false)),
                server_thread: Mutex::new(None),
            }),
        }
    }

    pub fn config(&self) -> &SceneConfig {
        &self.inner.config
    }

    pub fn is_stopped(&self) -> bool {
        self.inner.stopped.load(Ordering::SeqCst)
    }

    pub(crate) fn store_server_thread(&self, handle: std::thread::JoinHandle<()>) {
        *self
            .inner
            .server_thread
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(handle);
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Router> {
        self.inner
            .router
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn sender_matches(&self, registration_id: &str, label: &str) -> Result<(), String> {
        let router = self.lock();
        let registration = router
            .registrations
            .get(registration_id)
            .ok_or_else(|| "This window is not registered for scene access.".to_owned())?;
        if registration.label != label {
            return Err("The scene registration belongs to another window.".to_owned());
        }
        Ok(())
    }

    /// Register a renderer. A reload of the same window label replaces its
    /// prior registration and closes any grant it held.
    pub fn register(
        &self,
        label: &str,
        generation: u64,
        project_name: String,
        sink: Arc<dyn SceneEventSink>,
    ) -> SceneStateSnapshot {
        let mut router = self.lock();
        let stale: Vec<_> = router
            .registrations
            .iter()
            .filter(|(_, registration)| registration.label == label)
            .map(|(id, _)| id.clone())
            .collect();
        for id in stale {
            router.invalidate_registration(&id, codes::SESSION_ENDED);
        }

        let id = router.id("registration");
        let registration = Registration {
            id: id.clone(),
            label: label.to_owned(),
            generation,
            project_name,
            sink,
        };
        let snapshot = router.snapshot(&registration);
        router.registrations.insert(id.clone(), registration);
        router.notify_state(&id);
        snapshot
    }

    pub fn unsubscribe(&self, label: &str, registration_id: &str) -> Result<(), String> {
        self.sender_matches(registration_id, label)?;
        let mut router = self.lock();
        router.invalidate_registration(registration_id, codes::SESSION_ENDED);
        Ok(())
    }

    /// Invalidate a label after its window/webview is destroyed.
    pub fn invalidate_window(&self, label: &str) {
        let mut router = self.lock();
        let ids: Vec<_> = router
            .registrations
            .iter()
            .filter(|(_, registration)| registration.label == label)
            .map(|(id, _)| id.clone())
            .collect();
        for id in ids {
            router.invalidate_registration(&id, codes::SESSION_ENDED);
        }
    }

    /// Advance or rename the current project registration. A new generation
    /// atomically invalidates the old grant before the renderer can approve
    /// another attachment. A rename keeps the generation and grant.
    pub fn project_changed(
        &self,
        label: &str,
        registration_id: &str,
        generation: u64,
        project_name: String,
    ) -> Result<SceneStateSnapshot, String> {
        self.sender_matches(registration_id, label)?;
        let mut router = self.lock();
        let (old_generation, current_id) = {
            let registration = router
                .registrations
                .get(registration_id)
                .ok_or_else(|| "This window is not registered for scene access.".to_owned())?;
            (registration.generation, registration.id.clone())
        };

        if generation != old_generation {
            router
                .agent_tickets
                .retain(|_, ticket| ticket.registration_id != current_id);
            let grants: Vec<_> = router
                .grants
                .iter()
                .filter(|(_, grant)| grant.registration_id == current_id)
                .map(|(id, _)| id.clone())
                .collect();
            for grant_id in grants {
                if let Some(grant) = router.grants.remove(&grant_id) {
                    router.close_attachment(&grant.attachment_id, codes::SESSION_ENDED);
                }
            }
        }

        {
            let registration = router
                .registrations
                .get_mut(registration_id)
                .ok_or_else(|| "This window is not registered for scene access.".to_owned())?;
            registration.generation = generation;
            registration.project_name = project_name;
        }
        let snapshot = router
            .registrations
            .get(registration_id)
            .map(|registration| router.snapshot(registration))
            .ok_or_else(|| "This window is not registered for scene access.".to_owned())?;
        router.broadcast_state();
        Ok(snapshot)
    }

    #[allow(dead_code)]
    pub fn snapshot(
        &self,
        label: &str,
        registration_id: &str,
    ) -> Result<SceneStateSnapshot, String> {
        self.sender_matches(registration_id, label)?;
        let router = self.lock();
        let registration = router
            .registrations
            .get(registration_id)
            .ok_or_else(|| "This window is not registered for scene access.".to_owned())?;
        Ok(router.snapshot(registration))
    }

    /// Approve or deny one pending attachment from exactly one window. Approval
    /// binds the socket to that registration, generation and a new Rust grant.
    pub fn approval(
        &self,
        label: &str,
        registration_id: &str,
        generation: u64,
        attachment_id: &str,
        approve: bool,
    ) -> Result<SceneStateSnapshot, String> {
        self.sender_matches(registration_id, label)?;
        let mut router = self.lock();
        let registration = router
            .registrations
            .get(registration_id)
            .ok_or_else(|| "This window is not registered for scene access.".to_owned())?;
        if registration.generation != generation {
            return Err("The project changed before approval was applied.".to_owned());
        }
        let attachment = router
            .attachments
            .get(attachment_id)
            .ok_or_else(|| "The pending attachment is no longer available.".to_owned())?;
        if attachment.state != AttachmentState::Pending || attachment.expires_at <= Instant::now() {
            return Err("The pending attachment expired or is no longer pending.".to_owned());
        }

        if !approve {
            router.close_attachment(attachment_id, codes::ACCESS_DENIED);
            router.broadcast_state();
            let registration = router
                .registrations
                .get(registration_id)
                .ok_or_else(|| "This window is not registered for scene access.".to_owned())?;
            return Ok(router.snapshot(registration));
        }

        if router
            .grants
            .values()
            .any(|grant| grant.registration_id == registration_id)
        {
            return Err("This window already has an approved attachment.".to_owned());
        }

        let grant_id = router.id("grant");
        router.grants.insert(
            grant_id.clone(),
            GrantRecord {
                id: grant_id.clone(),
                attachment_id: attachment_id.to_owned(),
                registration_id: registration_id.to_owned(),
                generation,
            },
        );
        let attachment = router
            .attachments
            .get_mut(attachment_id)
            .expect("attachment checked above");
        attachment.state = AttachmentState::Approved;
        attachment.registration_id = Some(registration_id.to_owned());
        attachment.generation = Some(generation);
        attachment.grant_id = Some(grant_id);

        router.broadcast_state();
        let registration = router
            .registrations
            .get(registration_id)
            .ok_or_else(|| "This window is not registered for scene access.".to_owned())?;
        Ok(router.snapshot(registration))
    }

    pub fn revoke(
        &self,
        label: &str,
        registration_id: &str,
        generation: u64,
        grant_id: &str,
    ) -> Result<SceneStateSnapshot, String> {
        self.sender_matches(registration_id, label)?;
        let mut router = self.lock();
        let registration = router
            .registrations
            .get(registration_id)
            .ok_or_else(|| "This window is not registered for scene access.".to_owned())?;
        if registration.generation != generation {
            return Err("The project changed before revoke was applied.".to_owned());
        }
        let grant = router
            .grants
            .get(grant_id)
            .ok_or_else(|| "The grant is no longer active.".to_owned())?;
        if grant.registration_id != registration_id || grant.generation != generation {
            return Err("The grant does not belong to this window and project.".to_owned());
        }
        let grant = grant.clone();
        router.grants.remove(grant_id);
        router.close_attachment(&grant.attachment_id, codes::ACCESS_DENIED);
        router.broadcast_state();
        let registration = router
            .registrations
            .get(registration_id)
            .ok_or_else(|| "This window is not registered for scene access.".to_owned())?;
        Ok(router.snapshot(registration))
    }

    /// Accept a renderer reply only for the exact registration/generation/id
    /// tuple that dispatched it. The first reply wins.
    pub fn reply(
        &self,
        label: &str,
        registration_id: &str,
        generation: u64,
        request_id: &str,
        payload: SceneReplyPayload,
    ) -> Result<(), String> {
        self.sender_matches(registration_id, label)?;
        let key = DispatchKey {
            registration_id: registration_id.to_owned(),
            generation,
            request_id: request_id.to_owned(),
        };
        let mut router = self.lock();
        let dispatch = router
            .dispatches
            .remove(&key)
            .ok_or_else(|| "The request is stale, foreign or already answered.".to_owned())?;

        if let Some(attachment) = router.attachments.get_mut(&dispatch.attachment_id) {
            attachment.in_flight = false;
            // A successful full inspection only clears the unknown-outcome
            // barrier after its reply frame was written; `confirm_full_inspect`
            // owns that transition so an oversized result cannot recover.
            if let (RequestAction::Apply, SceneReplyPayload::Error { code, .. }) =
                (&dispatch.action, &payload)
            {
                if code == codes::TIMEOUT || code == codes::EDIT_OUTCOME_UNKNOWN {
                    attachment.unknown_outcome = true;
                }
            }
        }

        let outcome = match payload {
            SceneReplyPayload::Result { data } => ReplyOutcome::Result(data),
            SceneReplyPayload::Error { code, message } => ReplyOutcome::Error { code, message },
        };
        let _ = dispatch.reply.send(outcome);
        Ok(())
    }

    /// Acknowledge a full, query-free inspection only after its result frame was
    /// successfully written to the socket. Detail inspections and oversized
    /// results never reach this method, so they cannot recover a lost edit.
    pub fn confirm_full_inspect(&self, attachment_id: &str) {
        let mut router = self.lock();
        if let Some(attachment) = router.attachments.get_mut(attachment_id) {
            attachment.unknown_outcome = false;
        }
    }

    /// Create the pending attachment for one valid hello.
    pub fn attach(
        &self,
        client_name: String,
        control: Arc<dyn AttachmentControl>,
    ) -> Result<(String, AttachmentState), SceneFailure> {
        if self.is_stopped() {
            return Err(SceneFailure::new(
                codes::APP_UNAVAILABLE,
                "Modler is closing.",
            ));
        }
        let mut router = self.lock();
        let pending = router
            .attachments
            .values()
            .filter(|attachment| attachment.state == AttachmentState::Pending)
            .count();
        if pending >= self.inner.config.max_pending {
            return Err(SceneFailure::new(
                codes::BUSY,
                "Too many pending scene connections are waiting for approval.",
            ));
        }
        let id = router.id("attachment");
        router.attachments.insert(
            id.clone(),
            AttachmentRecord {
                id: id.clone(),
                client_name,
                state: AttachmentState::Pending,
                expires_at: Instant::now() + self.inner.config.pending_timeout,
                control,
                registration_id: None,
                generation: None,
                grant_id: None,
                acp_session_id: None,
                unknown_outcome: false,
                in_flight: false,
            },
        );
        router.broadcast_state();
        Ok((id, AttachmentState::Pending))
    }

    /// Reject an ACP start when this window already has a scene grant.
    ///
    /// The user must use the existing Disconnect or Stop action before a new
    /// embedded or standalone session can bind this project generation.
    pub fn assert_agent_start_allowed(
        &self,
        label: &str,
        registration_id: &str,
        generation: u64,
    ) -> Result<(), String> {
        self.sender_matches(registration_id, label)?;
        let router = self.lock();
        let registration = router
            .registrations
            .get(registration_id)
            .ok_or_else(|| "This window is not registered for scene access.".to_owned())?;
        if registration.generation != generation {
            return Err("The project changed; reopen agent settings.".to_owned());
        }
        if router
            .grants
            .values()
            .any(|grant| grant.registration_id == registration_id)
        {
            return Err(
                "This project already has an active scene connection. Disconnect it or stop the current agent before starting another."
                    .to_owned(),
            );
        }
        Ok(())
    }

    /// Reserve a one-use attachment ticket before the ACP session/new request.
    pub fn reserve_agent_ticket(
        &self,
        label: &str,
        registration_id: &str,
        generation: u64,
        acp_session_id: &str,
    ) -> Result<String, String> {
        self.sender_matches(registration_id, label)?;
        let mut router = self.lock();
        let registration = router
            .registrations
            .get(registration_id)
            .ok_or_else(|| "This window is not registered for scene access.".to_owned())?;
        if registration.generation != generation {
            return Err("The project changed; reopen agent settings.".to_owned());
        }
        if router
            .grants
            .values()
            .any(|grant| grant.registration_id == registration_id)
        {
            return Err(
                "This project already has an active scene connection. Disconnect it or stop the current agent before starting another."
                    .to_owned(),
            );
        }
        router.agent_tickets.retain(|_, ticket| {
            ticket.registration_id != registration_id && ticket.acp_session_id != acp_session_id
        });
        let ticket = random_ticket()?;
        let expires_at = Instant::now() + self.inner.config.agent_ticket_timeout;
        router.agent_tickets.insert(
            ticket.clone(),
            AgentTicket {
                registration_id: registration_id.to_owned(),
                label: label.to_owned(),
                generation,
                acp_session_id: acp_session_id.to_owned(),
                state: AgentTicketState::Reserved,
                expires_at,
            },
        );
        Ok(ticket)
    }

    /// Mark this agent session live after a successful ACP `session/new`.
    pub fn activate_agent_ticket(&self, acp_session_id: &str) -> Result<(), String> {
        let mut router = self.lock();
        let mut found = false;
        let now = Instant::now();
        for ticket in router.agent_tickets.values_mut() {
            if ticket.acp_session_id == acp_session_id {
                if ticket.expires_at <= now {
                    continue;
                }
                ticket.state = AgentTicketState::Live;
                found = true;
            }
        }
        router
            .agent_tickets
            .retain(|_, ticket| ticket.expires_at > now);
        if found {
            Ok(())
        } else {
            Err("The in-app agent ticket reservation is no longer active.".to_owned())
        }
    }

    /// Claim a ticket from the original MCP connection.
    ///
    /// A reserved ticket reports `agent-starting` without being consumed, so a
    /// harness that connects during startup can retry after the ACP session is
    /// live. Live tickets are removed atomically before the grant is created.
    pub fn attach_with_ticket(
        &self,
        client_name: String,
        control: Arc<dyn AttachmentControl>,
        ticket: &str,
    ) -> Result<(String, AttachmentState), SceneFailure> {
        if self.is_stopped() {
            return Err(SceneFailure::new(
                codes::APP_UNAVAILABLE,
                "Modler is closing.",
            ));
        }
        let mut router = self.lock();
        let Some(record) = router.agent_tickets.get(ticket) else {
            return Err(SceneFailure::new(
                codes::ACCESS_DENIED,
                "That in-app agent ticket is invalid, stale or already used.",
            ));
        };
        if record.expires_at <= Instant::now() {
            router.agent_tickets.remove(ticket);
            return Err(SceneFailure::new(
                codes::ACCESS_DENIED,
                "That in-app agent ticket expired. Start a fresh agent session in Modler.",
            ));
        }
        if record.state == AgentTicketState::Reserved {
            return Err(SceneFailure::new(
                codes::AGENT_STARTING,
                "The in-app agent session is still starting. Retry this tool when the session is ready.",
            ));
        }

        let record = router.agent_tickets.remove(ticket).expect("checked above");
        let registration = match router.registrations.get(&record.registration_id) {
            Some(registration)
                if registration.label == record.label
                    && registration.generation == record.generation =>
            {
                registration
            }
            _ => {
                return Err(SceneFailure::new(
                    codes::ACCESS_DENIED,
                    "That in-app agent ticket belongs to a stale project or window.",
                ))
            }
        };
        if router
            .grants
            .values()
            .any(|grant| grant.registration_id == record.registration_id)
        {
            return Err(SceneFailure::new(
                codes::ACCESS_DENIED,
                "This project already has an active scene connection. Disconnect it first.",
            ));
        }
        let _ = registration;

        let attachment_id = router.id("attachment");
        let grant_id = router.id("grant");
        let now = Instant::now();
        router.grants.insert(
            grant_id.clone(),
            GrantRecord {
                id: grant_id.clone(),
                attachment_id: attachment_id.clone(),
                registration_id: record.registration_id.clone(),
                generation: record.generation,
            },
        );
        router.attachments.insert(
            attachment_id.clone(),
            AttachmentRecord {
                id: attachment_id.clone(),
                client_name,
                state: AttachmentState::Approved,
                expires_at: now + self.inner.config.agent_ticket_timeout,
                control,
                registration_id: Some(record.registration_id),
                generation: Some(record.generation),
                grant_id: Some(grant_id),
                acp_session_id: Some(record.acp_session_id),
                unknown_outcome: false,
                in_flight: false,
            },
        );
        router.broadcast_state();
        Ok((attachment_id, AttachmentState::Approved))
    }

    /// Clear all tickets and grants owned by one in-app ACP session.
    pub fn release_agent_session(&self, acp_session_id: &str) {
        let mut router = self.lock();
        router
            .agent_tickets
            .retain(|_, ticket| ticket.acp_session_id != acp_session_id);
        let attachments: Vec<_> = router
            .attachments
            .iter()
            .filter(|(_, attachment)| attachment.acp_session_id.as_deref() == Some(acp_session_id))
            .map(|(id, _)| id.clone())
            .collect();
        for attachment_id in attachments {
            router.close_attachment(&attachment_id, codes::SESSION_ENDED);
        }
        router.broadcast_state();
    }

    /// Number of reserved or live unclaimed ACP tickets (diagnostics/tests).
    pub fn agent_ticket_count(&self) -> usize {
        self.lock().agent_tickets.len()
    }

    pub fn attachment_state(&self, attachment_id: &str) -> Option<AttachmentState> {
        self.lock()
            .attachments
            .get(attachment_id)
            .map(|attachment| attachment.state)
    }

    pub fn pending_deadline(&self, attachment_id: &str) -> Option<Instant> {
        self.lock()
            .attachments
            .get(attachment_id)
            .map(|attachment| attachment.expires_at)
    }

    pub fn expire_attachment(&self, attachment_id: &str) {
        let mut router = self.lock();
        router.close_attachment(attachment_id, codes::APPROVAL_REQUIRED);
        router.broadcast_state();
    }

    pub fn attachment_closed(&self, attachment_id: &str) {
        let mut router = self.lock();
        router.close_attachment(attachment_id, codes::SESSION_ENDED);
        router.broadcast_state();
    }

    /// Forward one scene request to the bound renderer. Pending, revoked and
    /// stale attachments are rejected without queuing.
    pub fn dispatch(
        &self,
        attachment_id: &str,
        request_id: &str,
        action: RequestAction,
        batch: Option<Map<String, Value>>,
        query: Option<Map<String, Value>>,
        expires_at: u64,
    ) -> Result<Receiver<ReplyOutcome>, SceneFailure> {
        let mut router = self.lock();
        match action {
            RequestAction::Inspect if batch.is_some() => {
                return Err(SceneFailure::new(
                    codes::INCOMPATIBLE,
                    "inspect_scene does not accept a batch.",
                ))
            }
            RequestAction::Apply if batch.is_none() => {
                return Err(SceneFailure::new(
                    codes::INCOMPATIBLE,
                    "apply_edits requires an edit batch.",
                ))
            }
            RequestAction::Apply if query.is_some() => {
                return Err(SceneFailure::new(
                    codes::INCOMPATIBLE,
                    "apply_edits does not accept an inspection query.",
                ))
            }
            _ => {}
        }
        let attachment = router
            .attachments
            .get(attachment_id)
            .ok_or_else(|| SceneFailure::new(codes::SESSION_ENDED, "The attachment ended."))?;
        if attachment.state == AttachmentState::Pending {
            return Err(SceneFailure::new(
                codes::APPROVAL_REQUIRED,
                "Approve this MCP connection in the Modler project window before calling scene tools.",
            ));
        }
        if attachment.state != AttachmentState::Approved {
            return Err(SceneFailure::new(
                codes::ACCESS_DENIED,
                "The attachment was denied.",
            ));
        }
        if attachment.in_flight {
            return Err(SceneFailure::new(
                codes::BUSY,
                "One scene request is already outstanding on this attachment.",
            ));
        }
        if action == RequestAction::Apply && attachment.unknown_outcome {
            return Err(SceneFailure::new(
                codes::EDIT_OUTCOME_UNKNOWN,
                "A previous edit result was lost. Inspect the scene successfully before another edit.",
            ));
        }
        if attachment.expires_at <= Instant::now() {
            router.close_attachment(attachment_id, codes::APPROVAL_REQUIRED);
            router.broadcast_state();
            return Err(SceneFailure::new(
                codes::APPROVAL_REQUIRED,
                "The pending approval expired.",
            ));
        }

        let (registration_id, generation, grant_id) = {
            let grant = router.active_grant_for(attachment_id)?;
            (
                grant.registration_id.clone(),
                grant.generation,
                grant.id.clone(),
            )
        };

        let key = DispatchKey {
            registration_id: registration_id.clone(),
            generation,
            request_id: request_id.to_owned(),
        };
        if router.dispatches.contains_key(&key) {
            return Err(SceneFailure::new(
                codes::BUSY,
                "That request id is already outstanding.",
            ));
        }

        let (sender, receiver) = mpsc::channel();
        router.dispatches.insert(
            key.clone(),
            PendingDispatch {
                key: key.clone(),
                attachment_id: attachment_id.to_owned(),
                action,
                reply: sender,
            },
        );
        if let Some(attachment) = router.attachments.get_mut(attachment_id) {
            attachment.in_flight = true;
        }

        let registration = router
            .registrations
            .get(&registration_id)
            .ok_or_else(|| SceneFailure::new(codes::SESSION_ENDED, "The window closed."))?;
        let event = SceneEvent::Request {
            request: SceneRequestEvent {
                request_id: request_id.to_owned(),
                attachment_id: attachment_id.to_owned(),
                grant_id,
                action,
                batch,
                query,
                expires_at: expires_at.max(now_millis()),
            },
        };
        if let Err(error) = registration.sink.send(&event) {
            router.dispatches.remove(&key);
            if let Some(attachment) = router.attachments.get_mut(attachment_id) {
                attachment.in_flight = false;
            }
            return Err(SceneFailure::new(
                codes::SESSION_ENDED,
                format!("The project window is unavailable: {error}"),
            ));
        }
        Ok(receiver)
    }

    /// Mark a dispatched request as timed out. Apply outcomes become unknown
    /// until a later successful inspection.
    pub fn dispatch_timed_out(&self, attachment_id: &str, request_id: &str) {
        let mut router = self.lock();
        let key = router
            .dispatches
            .iter()
            .find(|(_, dispatch)| {
                dispatch.attachment_id == attachment_id && dispatch.key.request_id == request_id
            })
            .map(|(key, _)| key.clone());
        let Some(key) = key else {
            return;
        };
        let Some(dispatch) = router.dispatches.remove(&key) else {
            return;
        };
        if let Some(attachment) = router.attachments.get_mut(attachment_id) {
            attachment.in_flight = false;
            if dispatch.action == RequestAction::Apply {
                attachment.unknown_outcome = true;
            }
        }
    }

    pub fn shutdown(&self) {
        self.inner.stopped.store(true, Ordering::SeqCst);
        {
            let mut router = self.lock();
            let attachments: Vec<_> = router.attachments.keys().cloned().collect();
            for attachment_id in attachments {
                router.close_attachment(&attachment_id, codes::SESSION_ENDED);
            }
            router.registrations.clear();
        }
        let handle = self
            .inner
            .server_thread
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take();
        if let Some(handle) = handle {
            if handle.join().is_err() {
                eprintln!("scene socket thread panicked during shutdown");
            }
        }
    }
}

#[tauri::command]
pub fn scene_subscribe(
    webview: tauri::Webview,
    manager: tauri::State<'_, SceneManager>,
    project_generation: u64,
    project_name: String,
    on_event: Channel<SceneEvent>,
) -> Result<SceneStateSnapshot, String> {
    Ok(manager.register(
        webview.label(),
        project_generation,
        project_name,
        Arc::new(ChannelSink::new(on_event)),
    ))
}

#[tauri::command]
pub fn scene_project_changed(
    webview: tauri::Webview,
    manager: tauri::State<'_, SceneManager>,
    acp: tauri::State<'_, crate::acp::AcpManager>,
    registration_id: String,
    project_generation: u64,
    project_name: String,
) -> Result<SceneStateSnapshot, String> {
    let snapshot = manager.project_changed(
        webview.label(),
        &registration_id,
        project_generation,
        project_name,
    )?;
    acp.project_changed(webview.label(), project_generation);
    Ok(snapshot)
}

#[tauri::command]
pub fn scene_approval(
    webview: tauri::Webview,
    manager: tauri::State<'_, SceneManager>,
    registration_id: String,
    project_generation: u64,
    attachment_id: String,
    decision: String,
) -> Result<SceneStateSnapshot, String> {
    let approve = match decision.as_str() {
        "approve" => true,
        "deny" => false,
        other => return Err(format!("unknown approval decision {other}")),
    };
    manager.approval(
        webview.label(),
        &registration_id,
        project_generation,
        &attachment_id,
        approve,
    )
}

#[tauri::command]
pub fn scene_revoke(
    webview: tauri::Webview,
    manager: tauri::State<'_, SceneManager>,
    registration_id: String,
    project_generation: u64,
    grant_id: String,
) -> Result<SceneStateSnapshot, String> {
    manager.revoke(
        webview.label(),
        &registration_id,
        project_generation,
        &grant_id,
    )
}

#[tauri::command]
pub fn scene_reply(
    webview: tauri::Webview,
    manager: tauri::State<'_, SceneManager>,
    registration_id: String,
    project_generation: u64,
    request_id: String,
    result: SceneReplyPayload,
) -> Result<(), String> {
    manager.reply(
        webview.label(),
        &registration_id,
        project_generation,
        &request_id,
        result,
    )
}

#[tauri::command]
pub fn scene_unsubscribe(
    webview: tauri::Webview,
    manager: tauri::State<'_, SceneManager>,
    registration_id: String,
) -> Result<(), String> {
    manager.unsubscribe(webview.label(), &registration_id)
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod smoke_tests;
