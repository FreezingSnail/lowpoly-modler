//! Desktop scene attachments and request routing.
//!
//! The Rust core owns the Unix socket, attachment identities, grants and
//! request correlation. It never parses scene payloads, validates edits or
//! keeps geometry: those stay in the TypeScript editor. Every renderer reply is
//! checked against the exact attachment, registration, project generation and
//! request id that created the dispatch.

mod server;

pub use server::start as start_server;

use std::collections::HashMap;
use std::io::Read;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use modler_scene_ipc::endpoint::resolve_socket_path;
use modler_scene_ipc::{
    codes, is_recovery_inspection, DelegationFrame, DelegationRole, RequestAction,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tauri::ipc::Channel;

/// Configurable lifecycle bounds. Tests inject short values; production uses
/// the limits from the child ticket.
#[derive(Debug, Clone)]
pub struct SceneConfig {
    pub endpoint: std::path::PathBuf,
    pub hello_timeout: Duration,
    pub call_timeout: Duration,
    /// Hard safety bound for an unclaimed ACP attachment ticket. The normal
    /// lifetime is the matching in-app agent session, which clears it earlier.
    pub agent_ticket_timeout: Duration,
}

impl Default for SceneConfig {
    fn default() -> Self {
        Self {
            endpoint: resolve_socket_path(),
            hello_timeout: Duration::from_secs(5),
            call_timeout: Duration::from_secs(10),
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

/// The active attachment bound to a window and project generation.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SceneActiveGrant {
    pub grant_id: String,
    pub attachment_id: String,
    pub client_name: String,
    pub project_generation: u64,
}

/// Active delegated write lease tied to one run/specialist/generation/grant.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SceneWriteOwner {
    pub lease_id: String,
    pub run_id: String,
    pub specialist_id: String,
    pub role: String,
    pub attachment_id: String,
    pub grant_id: String,
    pub project_generation: u64,
    pub plan_invalidated: bool,
}

/// Per-window state consumed by the project access panel.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SceneStateSnapshot {
    pub registration_id: String,
    pub project_generation: u64,
    pub project_name: String,
    pub active_grant: Option<SceneActiveGrant>,
    /// All active grants for this window/project generation. Ordinary
    /// unconfigured sessions keep one grant; delegated role-configured
    /// sessions may attach multiple grants for pinned parallel readers.
    pub grants: Vec<SceneActiveGrant>,
    /// Current delegated writer lease, when a role-configured authoring
    /// specialist holds write ownership for this project generation.
    pub delegated_write_owner: Option<SceneWriteOwner>,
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
    /// Optional revision-pinned render request forwarded unchanged.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub render: Option<Map<String, Value>>,
    /// Optional revision-pinned GLB export request forwarded unchanged.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub export: Option<Map<String, Value>>,
    /// Optional revision-pinned native save request forwarded unchanged.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub save: Option<Map<String, Value>>,
    /// Optional revision-pinned native snapshot request forwarded unchanged.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub snapshot: Option<Map<String, Value>>,
    /// Optional revision-pinned guarded template replacement forwarded unchanged.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub new_project: Option<Map<String, Value>>,
    /// Optional revision-pinned async native-open request forwarded unchanged.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub open_project: Option<Map<String, Value>>,
    /// Optional revision-pinned async model-import request forwarded unchanged.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub import_model: Option<Map<String, Value>>,
    /// Optional revision-pinned async component-insert request forwarded unchanged.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub insert_component: Option<Map<String, Value>>,
    /// Optional revision-pinned async normal-map pick request forwarded unchanged.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub assign_normal_map: Option<Map<String, Value>>,
    /// Normal-bake job action forwarded unchanged (8ya.2). Carried here
    /// instead of `query` so the webview dispatch stays action-named.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bake: Option<Map<String, Value>>,
    /// Lease token for a delegated write request. The renderer rechecks this
    /// against the latest state snapshot before dispatch and before any
    /// asynchronous commit; ordinary unconfigured sessions omit it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ownership_lease_id: Option<String>,
    /// Unix epoch milliseconds after which the renderer must not dispatch.
    pub expires_at: u64,
}

/// Renderer reply envelope. Transport errors are explicit and stay outside the
/// canonical EditBatchResult shape.
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum SceneReplyPayload {
    Result {
        data: Map<String, Value>,
    },
    Error {
        code: String,
        message: String,
        /// Optional sanitized validation details (D08), forwarded
        /// verbatim into the IPC error frame when present.
        #[serde(default)]
        details: Option<modler_scene_ipc::ErrorDetails>,
    },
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
    /// Best-effort machine-readable end signal written before the socket is
    /// closed. The code distinguishes a deliberate revoke from a project
    /// replacement so the helper never treats an opaque EOF as recoverable.
    fn signal_end(&self, _attachment_id: &str, _code: &str) {}

    fn close(&self);
}

/// Result passed from an accepted renderer reply back to the socket thread.
#[derive(Debug, Clone)]
pub enum ReplyOutcome {
    Result(Map<String, Value>),
    Error {
        code: String,
        message: String,
        details: Option<modler_scene_ipc::ErrorDetails>,
    },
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

#[derive(Debug, Clone)]
struct DelegationRecord {
    run_id: String,
    specialist_id: String,
    role: DelegationRole,
    lease_lost: bool,
}

struct AttachmentRecord {
    client_name: String,
    control: Arc<dyn AttachmentControl>,
    grant_id: String,
    /// Set when the attachment was claimed through an in-app ACP ticket.
    acp_session_id: Option<String>,
    /// Present only for explicitly role-configured delegated sessions.
    delegation: Option<DelegationRecord>,
    unknown_outcome: bool,
    in_flight: bool,
}

#[derive(Debug, Clone)]
struct WriteLease {
    id: String,
    run_id: String,
    specialist_id: String,
    role: DelegationRole,
    attachment_id: String,
    grant_id: String,
    generation: u64,
    revision: Option<u64>,
    invalidated: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AgentTicketState {
    /// Reserved before session/new. A hello reports agent-starting until it is live.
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
    order: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct DispatchKey {
    /// The attachment that created this dispatch. A helper can restart and
    /// reuse the same wire request id under a new attachment; the old
    /// attachment's late reply must not resolve the successor.
    attachment_id: String,
    registration_id: String,
    generation: u64,
    request_id: String,
}

#[derive(Debug)]
struct PendingDispatch {
    key: DispatchKey,
    attachment_id: String,
    action: RequestAction,
    /// Apply, or a bake commit (8ya.2): a lost result is outcome-unknown.
    may_commit: bool,
    /// Write actions forwarded under delegated write ownership; release the
    /// lease on error/timeout and reject late completions.
    write_action: bool,
    /// First-page summary or full inspection; a successful one reconciles a
    /// delegated owner's pinned plan after a revision change.
    recovery_inspect: bool,
    reply: Sender<ReplyOutcome>,
}

#[derive(Default)]
struct Router {
    registrations: HashMap<String, Registration>,
    attachments: HashMap<String, AttachmentRecord>,
    grants: HashMap<String, GrantRecord>,
    dispatches: HashMap<DispatchKey, PendingDispatch>,
    agent_tickets: HashMap<String, AgentTicket>,
    write_leases: HashMap<String, WriteLease>,
    observed_revisions: HashMap<String, u64>,
    next_id: u64,
}

impl Router {
    fn id(&mut self, prefix: &str) -> String {
        self.next_id += 1;
        format!("{prefix}-{}", self.next_id)
    }

    fn bind_attachment(
        &mut self,
        registration_id: String,
        generation: u64,
        client_name: String,
        control: Arc<dyn AttachmentControl>,
        acp_session_id: Option<String>,
        delegation: Option<DelegationFrame>,
    ) -> String {
        let attachment_id = self.id("attachment");
        let grant_id = self.id("grant");
        let order = self.next_id;
        let delegation = delegation.map(|frame| DelegationRecord {
            run_id: frame.run_id,
            specialist_id: frame.specialist_id,
            role: frame.role,
            lease_lost: false,
        });
        self.grants.insert(
            grant_id.clone(),
            GrantRecord {
                id: grant_id.clone(),
                attachment_id: attachment_id.clone(),
                registration_id: registration_id.clone(),
                generation,
                order,
            },
        );
        self.attachments.insert(
            attachment_id.clone(),
            AttachmentRecord {
                client_name,
                control,
                grant_id,
                acp_session_id,
                delegation,
                unknown_outcome: false,
                in_flight: false,
            },
        );
        self.notify_state(&registration_id);
        attachment_id
    }

    fn active_grant_for_registration(&self, registration: &Registration) -> Option<&GrantRecord> {
        let lease = self
            .write_leases
            .get(&registration.id)
            .filter(|lease| lease.generation == registration.generation);
        if let Some(lease) = lease {
            if let Some(grant) = self.grants.get(&lease.grant_id).filter(|grant| {
                grant.registration_id == registration.id
                    && grant.generation == registration.generation
                    && grant.attachment_id == lease.attachment_id
            }) {
                return Some(grant);
            }
        }
        self.grants
            .values()
            .filter(|grant| {
                grant.registration_id == registration.id
                    && grant.generation == registration.generation
            })
            .min_by_key(|grant| grant.order)
    }

    fn active_grants_for_registration(&self, registration: &Registration) -> Vec<SceneActiveGrant> {
        let mut grants: Vec<&GrantRecord> = self
            .grants
            .values()
            .filter(|grant| {
                grant.registration_id == registration.id
                    && grant.generation == registration.generation
            })
            .collect();
        grants.sort_by_key(|grant| grant.order);
        grants
            .into_iter()
            .filter_map(|grant| {
                self.attachments
                    .get(&grant.attachment_id)
                    .map(|attachment| SceneActiveGrant {
                        grant_id: grant.id.clone(),
                        attachment_id: grant.attachment_id.clone(),
                        client_name: attachment.client_name.clone(),
                        project_generation: grant.generation,
                    })
            })
            .collect()
    }

    fn snapshot(&self, registration: &Registration) -> SceneStateSnapshot {
        let grants = self.active_grants_for_registration(registration);
        let active_grant_id = self
            .active_grant_for_registration(registration)
            .map(|grant| grant.id.clone());
        let active_grant = active_grant_id
            .as_deref()
            .and_then(|id| grants.iter().find(|grant| grant.grant_id == id).cloned())
            .or_else(|| grants.first().cloned());
        let delegated_write_owner = self
            .write_leases
            .get(&registration.id)
            .filter(|lease| lease.generation == registration.generation)
            .and_then(|lease| {
                self.grants
                    .get(&lease.grant_id)
                    .filter(|grant| {
                        grant.registration_id == registration.id
                            && grant.generation == registration.generation
                            && grant.attachment_id == lease.attachment_id
                    })
                    .map(|_| SceneWriteOwner {
                        lease_id: lease.id.clone(),
                        run_id: lease.run_id.clone(),
                        specialist_id: lease.specialist_id.clone(),
                        role: lease.role.as_str().to_owned(),
                        attachment_id: lease.attachment_id.clone(),
                        grant_id: lease.grant_id.clone(),
                        project_generation: lease.generation,
                        plan_invalidated: lease.invalidated,
                    })
            });

        SceneStateSnapshot {
            registration_id: registration.id.clone(),
            project_generation: registration.generation,
            project_name: registration.project_name.clone(),
            active_grant,
            grants,
            delegated_write_owner,
        }
    }

    fn release_lease_owned_by_attachment(&mut self, attachment_id: &str) -> bool {
        let registration_id = self
            .write_leases
            .iter()
            .find(|(_, lease)| lease.attachment_id == attachment_id)
            .map(|(registration_id, _)| registration_id.clone());
        let Some(registration_id) = registration_id else {
            return false;
        };
        if let Some(lease) = self.write_leases.remove(&registration_id) {
            if let Some(attachment) = self.attachments.get_mut(&lease.attachment_id) {
                if let Some(delegation) = attachment.delegation.as_mut() {
                    delegation.lease_lost = true;
                }
            }
            return true;
        }
        false
    }

    fn release_lease_for_registration(&mut self, registration_id: &str) -> bool {
        let Some(lease) = self.write_leases.remove(registration_id) else {
            return false;
        };
        if let Some(attachment) = self.attachments.get_mut(&lease.attachment_id) {
            if let Some(delegation) = attachment.delegation.as_mut() {
                delegation.lease_lost = true;
            }
        }
        true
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
        self.release_lease_owned_by_attachment(attachment_id);
        let Some(attachment) = self.attachments.remove(attachment_id) else {
            return;
        };
        // An in-app ticket belongs to the specific editor and agent session.
        let reason = if reason == codes::SCENE_RESET && attachment.acp_session_id.is_some() {
            codes::SESSION_ENDED
        } else {
            reason
        };
        // Tell the helper why this attachment ended before the socket is torn
        // down. The signal is written for idle and in-flight shutdown alike so
        // a positively identified replacement stays recoverable and a revoke
        // or generic close stays terminal.
        attachment.control.signal_end(attachment_id, reason);
        self.fail_dispatches_for(attachment_id, reason);
        attachment.control.close();
        self.grants.remove(&attachment.grant_id);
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
                    details: None,
                });
            }
        }
    }

    fn invalidate_registration(&mut self, registration_id: &str, reason: &'static str) {
        self.registrations.remove(registration_id);
        self.release_lease_for_registration(registration_id);
        self.observed_revisions.remove(registration_id);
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
        let grant = self
            .grants
            .get(&attachment.grant_id)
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

fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

/// Whether a native request may mutate the project and therefore needs
/// delegated write ownership when the attachment is a role-configured helper.
/// Reads (including pinned render/review/export/snapshot) stay available to
/// parallel delegated readers.
fn action_requires_write_ownership(
    action: RequestAction,
    query: Option<&Map<String, Value>>,
) -> bool {
    match action {
        RequestAction::Apply
        | RequestAction::NewProject
        | RequestAction::OpenProject
        | RequestAction::ImportModel
        | RequestAction::InsertComponent
        | RequestAction::AssignNormalMap => true,
        RequestAction::GeneratedComponent => {
            query
                .and_then(|payload| payload.get("mode"))
                .and_then(Value::as_str)
                == Some("apply")
        }
        RequestAction::BakeNormals => {
            query
                .and_then(|payload| payload.get("action"))
                .and_then(Value::as_str)
                == Some("commit")
        }
        RequestAction::Inspect => {
            // Cinematic-plan execute (A3) rides the inspect action but
            // commits a write: it requires the same lease ownership.
            query.is_some_and(|payload| {
                payload.get("kind").and_then(Value::as_str) == Some("cinematic-plan")
                    && payload.get("action").and_then(Value::as_str) == Some("execute")
            })
        }
        RequestAction::CameraView
        | RequestAction::Render
        | RequestAction::Export
        | RequestAction::SaveProject
        | RequestAction::SnapshotProject => false,
    }
}

fn payload_base_revision(
    action: RequestAction,
    batch: Option<&Map<String, Value>>,
    query: Option<&Map<String, Value>>,
    new_project: Option<&Map<String, Value>>,
    open_project: Option<&Map<String, Value>>,
    import_model: Option<&Map<String, Value>>,
    insert_component: Option<&Map<String, Value>>,
    assign_normal_map: Option<&Map<String, Value>>,
) -> Option<u64> {
    // Cinematic-plan execute pins `revision` (not `baseRevision`).
    if action == RequestAction::Inspect {
        if let Some(payload) = query {
            let cinematic_execute = payload.get("kind").and_then(Value::as_str) == Some("cinematic-plan")
                && payload.get("action").and_then(Value::as_str) == Some("execute");
            if cinematic_execute {
                return payload
                    .get("revision")
                    .and_then(Value::as_u64)
                    .filter(|revision| *revision <= 9_007_199_254_740_991);
            }
        }
        return None;
    }
    let payload = match action {
        RequestAction::Apply => batch,
        RequestAction::BakeNormals => query,
        RequestAction::GeneratedComponent => query,
        RequestAction::NewProject => new_project,
        RequestAction::OpenProject => open_project,
        RequestAction::ImportModel => import_model,
        RequestAction::InsertComponent => insert_component,
        RequestAction::AssignNormalMap => assign_normal_map,
        _ => None,
    }?;
    payload
        .get("baseRevision")
        .and_then(Value::as_u64)
        .filter(|revision| *revision <= 9_007_199_254_740_991)
}

fn stale_delegated_plan() -> SceneFailure {
    SceneFailure::new(
        codes::STALE_REVISION,
        "The project revision advanced after this delegated plan was pinned. Inspect a fresh summary, reconcile and recompute; never replay stale writes.",
    )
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
            router.invalidate_registration(&id, codes::SCENE_RESET);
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
        router.invalidate_registration(registration_id, codes::SCENE_RESET);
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
            router.invalidate_registration(&id, codes::SCENE_RESET);
        }
    }

    /// Advance or rename the current project registration. A new generation
    /// atomically invalidates the old grant before another attachment can bind. A rename keeps the generation and grant.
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
            router.release_lease_for_registration(&current_id);
            router.observed_revisions.remove(&current_id);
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
                    router.close_attachment(&grant.attachment_id, codes::PROJECT_REPLACED);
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

    /// Accept a renderer reply only for the exact attachment, registration,
    /// generation and wire request id tuple that dispatched it. The first reply
    /// wins, and a late reply from a revoked attachment cannot resolve a
    /// successor that reused the same wire request id.
    pub fn reply(
        &self,
        label: &str,
        registration_id: &str,
        generation: u64,
        attachment_id: &str,
        request_id: &str,
        payload: SceneReplyPayload,
    ) -> Result<(), String> {
        self.sender_matches(registration_id, label)?;
        let key = DispatchKey {
            attachment_id: attachment_id.to_owned(),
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
            // A successful recovery inspection only clears the unknown-outcome
            // barrier after its reply frame was written; the server
            // owns that transition so an oversized result cannot recover.
            if (dispatch.action == RequestAction::Apply || dispatch.may_commit)
                && matches!(&payload, SceneReplyPayload::Error { .. })
            {
                let SceneReplyPayload::Error { code, .. } = &payload else {
                    unreachable!()
                };
                if code == codes::TIMEOUT || code == codes::EDIT_OUTCOME_UNKNOWN {
                    attachment.unknown_outcome = true;
                }
            }
        }

        let result_revision = match &payload {
            SceneReplyPayload::Result { data } => data
                .get("revision")
                .and_then(Value::as_u64)
                .filter(|revision| *revision <= 9_007_199_254_740_991),
            SceneReplyPayload::Error { .. } => None,
        };
        let mut ownership_changed = false;
        let previous_revision = router.observed_revisions.get(registration_id).copied();
        if let Some(lease) = router.write_leases.get_mut(registration_id) {
            if lease.generation == generation {
                if dispatch.write_action {
                    match &payload {
                        SceneReplyPayload::Result { .. } => {
                            if let Some(revision) = result_revision {
                                lease.revision = Some(revision);
                            }
                            lease.invalidated = false;
                        }
                        SceneReplyPayload::Error { .. } => {
                            // A failed delegated write releases ownership so
                            // another worker can recover; late completions
                            // from this attachment are rejected.
                            ownership_changed = true;
                        }
                    }
                } else if let Some(revision) = result_revision {
                    if lease.attachment_id == dispatch.attachment_id && dispatch.recovery_inspect {
                        lease.revision = Some(revision);
                        lease.invalidated = false;
                    } else if previous_revision.is_some_and(|old| old != revision)
                        || lease.revision.is_some_and(|old| old != revision)
                    {
                        // A user edit, reviewer read or other writer advanced
                        // the project revision; invalidate the pinned plan.
                        lease.invalidated = true;
                        ownership_changed = true;
                    }
                }
            }
        }
        if let Some(revision) = result_revision {
            router
                .observed_revisions
                .insert(registration_id.to_owned(), revision);
        }
        if ownership_changed {
            if dispatch.write_action && matches!(&payload, SceneReplyPayload::Error { .. }) {
                router.release_lease_for_registration(registration_id);
            }
            router.broadcast_state();
        }

        let outcome = match payload {
            SceneReplyPayload::Result { data } => ReplyOutcome::Result(data),
            SceneReplyPayload::Error {
                code,
                message,
                details,
            } => ReplyOutcome::Error {
                code,
                message,
                details,
            },
        };
        let _ = dispatch.reply.send(outcome);
        Ok(())
    }

    /// Acknowledge a first-page summary or full inspection only after its
    /// result frame was written. Detail and oversized replies do not recover.
    pub fn confirm_recovery_inspection(&self, attachment_id: &str) {
        let mut router = self.lock();
        if let Some(attachment) = router.attachments.get_mut(attachment_id) {
            attachment.unknown_outcome = false;
        }
        let registration_id = router
            .write_leases
            .iter()
            .find(|(_, lease)| lease.attachment_id == attachment_id)
            .map(|(registration_id, _)| registration_id.clone());
        if let Some(registration_id) = registration_id {
            let observed = router.observed_revisions.get(&registration_id).copied();
            if let Some(lease) = router.write_leases.get_mut(&registration_id) {
                if observed.is_some() {
                    lease.revision = observed;
                }
                lease.invalidated = false;
            }
            router.broadcast_state();
        }
    }

    /// Bind a same-user standalone client to the open project. Without an ACP
    /// ticket the client has no window selector, so require an unambiguous target.
    pub fn attach(
        &self,
        client_name: String,
        control: Arc<dyn AttachmentControl>,
    ) -> Result<String, SceneFailure> {
        let mut router = self.lock();
        if self.is_stopped() {
            return Err(SceneFailure::new(
                codes::APP_UNAVAILABLE,
                "Modler is closing.",
            ));
        }
        let mut registrations = router.registrations.values();
        let registration = registrations.next().cloned().ok_or_else(|| {
            SceneFailure::new(
                codes::APP_UNAVAILABLE,
                "Open a project in Modler to use scene tools.",
            )
        })?;
        if registrations.next().is_some() {
            return Err(SceneFailure::new(
                codes::BUSY,
                "More than one Modler project window is open. Leave one open to connect a standalone client.",
            ));
        }
        if router
            .grants
            .values()
            .any(|grant| grant.registration_id == registration.id)
            || router.agent_tickets.values().any(|ticket| {
                ticket.registration_id == registration.id && ticket.expires_at > Instant::now()
            })
        {
            return Err(SceneFailure::new(
                codes::BUSY,
                "This project already has a scene connection or an in-app agent is starting. Disconnect the client or stop the agent first.",
            ));
        }
        Ok(router.bind_attachment(
            registration.id,
            registration.generation,
            client_name,
            control,
            None,
            None,
        ))
    }

    /// Bind one explicitly role-configured delegated helper. Delegated
    /// sessions may coexist as pinned readers; write ownership is acquired
    /// and rechecked atomically on dispatch. Ordinary single-grant behavior
    /// stays unchanged for unconfigured helpers.
    pub fn attach_delegated(
        &self,
        client_name: String,
        control: Arc<dyn AttachmentControl>,
        delegation: DelegationFrame,
    ) -> Result<String, SceneFailure> {
        if delegation.validate().is_err() {
            return Err(SceneFailure::new(
                codes::INCOMPATIBLE,
                "The delegated specialist identity is invalid.",
            ));
        }
        let mut router = self.lock();
        if self.is_stopped() {
            return Err(SceneFailure::new(
                codes::APP_UNAVAILABLE,
                "Modler is closing.",
            ));
        }
        let mut registrations = router.registrations.values();
        let registration = registrations.next().cloned().ok_or_else(|| {
            SceneFailure::new(
                codes::APP_UNAVAILABLE,
                "Open a project in Modler to use scene tools.",
            )
        })?;
        if registrations.next().is_some() {
            return Err(SceneFailure::new(
                codes::BUSY,
                "More than one Modler project window is open. Leave one open to connect a standalone client.",
            ));
        }
        let has_ordinary_grant = router.grants.values().any(|grant| {
            grant.registration_id == registration.id
                && router
                    .attachments
                    .get(&grant.attachment_id)
                    .is_some_and(|attachment| attachment.delegation.is_none())
        });
        if has_ordinary_grant
            || router.agent_tickets.values().any(|ticket| {
                ticket.registration_id == registration.id && ticket.expires_at > Instant::now()
            })
        {
            return Err(SceneFailure::new(
                codes::BUSY,
                "This project already has a scene connection or an in-app agent is starting. Disconnect the client or stop the agent first.",
            ));
        }
        Ok(router.bind_attachment(
            registration.id,
            registration.generation,
            client_name,
            control,
            None,
            Some(delegation),
        ))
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
    ) -> Result<String, SceneFailure> {
        self.attach_with_ticket_inner(client_name, control, ticket, None)
    }

    /// Claim an in-app ACP ticket for an explicitly role-configured delegated
    /// helper. Ticket lifecycle remains unchanged.
    pub fn attach_with_ticket_delegated(
        &self,
        client_name: String,
        control: Arc<dyn AttachmentControl>,
        ticket: &str,
        delegation: DelegationFrame,
    ) -> Result<String, SceneFailure> {
        if delegation.validate().is_err() {
            return Err(SceneFailure::new(
                codes::INCOMPATIBLE,
                "The delegated specialist identity is invalid.",
            ));
        }
        self.attach_with_ticket_inner(client_name, control, ticket, Some(delegation))
    }

    fn attach_with_ticket_inner(
        &self,
        client_name: String,
        control: Arc<dyn AttachmentControl>,
        ticket: &str,
        delegation: Option<DelegationFrame>,
    ) -> Result<String, SceneFailure> {
        let mut router = self.lock();
        if self.is_stopped() {
            return Err(SceneFailure::new(
                codes::APP_UNAVAILABLE,
                "Modler is closing.",
            ));
        }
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
        let current = router
            .registrations
            .get(&record.registration_id)
            .is_some_and(|registration| {
                registration.label == record.label && registration.generation == record.generation
            });
        if !current {
            return Err(SceneFailure::new(
                codes::ACCESS_DENIED,
                "That in-app agent ticket belongs to a stale project or window.",
            ));
        }
        let conflicting_grant = router.grants.values().any(|grant| {
            grant.registration_id == record.registration_id
                && (delegation.is_none()
                    || router
                        .attachments
                        .get(&grant.attachment_id)
                        .is_some_and(|attachment| attachment.delegation.is_none()))
        });
        if conflicting_grant {
            return Err(SceneFailure::new(
                codes::ACCESS_DENIED,
                "This project already has an active scene connection. Disconnect it first.",
            ));
        }
        Ok(router.bind_attachment(
            record.registration_id,
            record.generation,
            client_name,
            control,
            Some(record.acp_session_id),
            delegation,
        ))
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

    pub fn attachment_closed(&self, attachment_id: &str) {
        let mut router = self.lock();
        router.close_attachment(attachment_id, codes::SESSION_ENDED);
        router.broadcast_state();
    }

    /// Forward one inspect/apply scene request using the legacy signature.
    pub fn dispatch(
        &self,
        attachment_id: &str,
        request_id: &str,
        action: RequestAction,
        batch: Option<Map<String, Value>>,
        query: Option<Map<String, Value>>,
        expires_at: u64,
    ) -> Result<Receiver<ReplyOutcome>, SceneFailure> {
        self.dispatch_render(
            attachment_id,
            request_id,
            action,
            batch,
            query,
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            expires_at,
        )
    }

    /// Forward one scene request to the bound renderer. Revoked and stale
    /// attachments are rejected without queuing.
    #[allow(clippy::too_many_arguments)]
    pub fn dispatch_render(
        &self,
        attachment_id: &str,
        request_id: &str,
        action: RequestAction,
        batch: Option<Map<String, Value>>,
        query: Option<Map<String, Value>>,
        render: Option<Map<String, Value>>,
        export: Option<Map<String, Value>>,
        save: Option<Map<String, Value>>,
        snapshot: Option<Map<String, Value>>,
        new_project: Option<Map<String, Value>>,
        open_project: Option<Map<String, Value>>,
        import_model: Option<Map<String, Value>>,
        insert_component: Option<Map<String, Value>>,
        assign_normal_map: Option<Map<String, Value>>,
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
            RequestAction::Inspect if render.is_some() => {
                return Err(SceneFailure::new(
                    codes::INCOMPATIBLE,
                    "inspect_scene does not accept a render request.",
                ))
            }
            RequestAction::Inspect if export.is_some() => {
                return Err(SceneFailure::new(
                    codes::INCOMPATIBLE,
                    "inspect_scene does not accept an export request.",
                ))
            }
            RequestAction::Inspect if save.is_some() || snapshot.is_some() || new_project.is_some() || open_project.is_some() || import_model.is_some() || insert_component.is_some() || assign_normal_map.is_some() => {
                return Err(SceneFailure::new(
                    codes::INCOMPATIBLE,
                    "inspect_scene does not accept a save, snapshot or new project or open project or import model or insert component request.",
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
            RequestAction::Apply if render.is_some() => {
                return Err(SceneFailure::new(
                    codes::INCOMPATIBLE,
                    "apply_edits does not accept a render request.",
                ))
            }
            RequestAction::Apply if export.is_some() => {
                return Err(SceneFailure::new(
                    codes::INCOMPATIBLE,
                    "apply_edits does not accept an export request.",
                ))
            }
            RequestAction::Apply if save.is_some() || snapshot.is_some() || new_project.is_some() || open_project.is_some() || import_model.is_some() || insert_component.is_some() || assign_normal_map.is_some() => {
                return Err(SceneFailure::new(
                    codes::INCOMPATIBLE,
                    "apply_edits does not accept a save, snapshot or new project or open project or import model or insert component request.",
                ))
            }
            RequestAction::Render if render.is_none() => {
                return Err(SceneFailure::new(
                    codes::INCOMPATIBLE,
                    "render_scene requires a render request.",
                ))
            }
            RequestAction::Render
                if batch.is_some()
                    || query.is_some()
                    || export.is_some()
                    || save.is_some()
                    || snapshot.is_some()
                    || new_project.is_some()
                    || open_project.is_some()
                    || import_model.is_some()
                    || insert_component.is_some() || assign_normal_map.is_some() =>
            {
                return Err(SceneFailure::new(
                    codes::INCOMPATIBLE,
                    "render_scene does not accept a batch, inspection query, export, save, snapshot or new project or open project or import model or insert component request.",
                ))
            }
            RequestAction::Export if export.is_none() => {
                return Err(SceneFailure::new(
                    codes::INCOMPATIBLE,
                    "export_scene requires an export request.",
                ))
            }
            RequestAction::Export
                if batch.is_some()
                    || query.is_some()
                    || render.is_some()
                    || save.is_some()
                    || snapshot.is_some()
                    || new_project.is_some()
                    || open_project.is_some()
                    || import_model.is_some()
                    || insert_component.is_some() || assign_normal_map.is_some() =>
            {
                return Err(SceneFailure::new(
                    codes::INCOMPATIBLE,
                    "export_scene does not accept a batch, inspection query, render, save, snapshot or new project or open project or import model or insert component request.",
                ))
            }
            RequestAction::SaveProject if save.is_none() => {
                return Err(SceneFailure::new(
                    codes::INCOMPATIBLE,
                    "save_project requires a save request.",
                ))
            }
            RequestAction::SaveProject
                if batch.is_some()
                    || query.is_some()
                    || render.is_some()
                    || export.is_some()
                    || snapshot.is_some()
                    || new_project.is_some()
                    || open_project.is_some()
                    || import_model.is_some()
                    || insert_component.is_some() || assign_normal_map.is_some() =>
            {
                return Err(SceneFailure::new(
                    codes::INCOMPATIBLE,
                    "save_project does not accept a batch, inspection query, render, export, snapshot or new project or open project or import model or insert component request.",
                ))
            }
            RequestAction::SnapshotProject if snapshot.is_none() => {
                return Err(SceneFailure::new(
                    codes::INCOMPATIBLE,
                    "snapshot_project requires a snapshot request.",
                ))
            }
            RequestAction::SnapshotProject
                if batch.is_some()
                    || query.is_some()
                    || render.is_some()
                    || export.is_some()
                    || save.is_some()
                    || new_project.is_some()
                    || open_project.is_some()
                    || import_model.is_some()
                    || insert_component.is_some() || assign_normal_map.is_some() =>
            {
                return Err(SceneFailure::new(
                    codes::INCOMPATIBLE,
                    "snapshot_project does not accept a batch, inspection query, render, export, save or new project or open project or import model or insert component request.",
                ))
            }
            RequestAction::NewProject if new_project.is_none() => {
                return Err(SceneFailure::new(
                    codes::INCOMPATIBLE,
                    "new_project requires a new project request.",
                ))
            }
            RequestAction::NewProject
                if batch.is_some()
                    || query.is_some()
                    || render.is_some()
                    || export.is_some()
                    || save.is_some()
                    || snapshot.is_some()
                    || open_project.is_some()
                    || import_model.is_some()
                    || insert_component.is_some() || assign_normal_map.is_some() =>
            {
                return Err(SceneFailure::new(
                    codes::INCOMPATIBLE,
                    "new_project does not accept a batch, inspection query, render, export, save, snapshot or open project or import model or insert component request.",
                ))
            }
            RequestAction::OpenProject if open_project.is_none() => {
                return Err(SceneFailure::new(
                    codes::INCOMPATIBLE,
                    "open_project requires an open project request.",
                ))
            }
            RequestAction::OpenProject
                if batch.is_some()
                    || query.is_some()
                    || render.is_some()
                    || export.is_some()
                    || save.is_some()
                    || snapshot.is_some()
                    || new_project.is_some()
                    || import_model.is_some()
                    || insert_component.is_some() || assign_normal_map.is_some() =>
            {
                return Err(SceneFailure::new(
                    codes::INCOMPATIBLE,
                    "open_project does not accept a batch, inspection query, render, export, save, snapshot, new project or import model or insert component request.",
                ))
            }
            RequestAction::ImportModel if import_model.is_none() => {
                return Err(SceneFailure::new(
                    codes::INCOMPATIBLE,
                    "import_model requires an import model request.",
                ))
            }
            RequestAction::ImportModel
                if batch.is_some()
                    || query.is_some()
                    || render.is_some()
                    || export.is_some()
                    || save.is_some()
                    || snapshot.is_some()
                    || new_project.is_some()
                    || open_project.is_some()
                    || insert_component.is_some() || assign_normal_map.is_some() =>
            {
                return Err(SceneFailure::new(
                    codes::INCOMPATIBLE,
                    "import_model does not accept a batch, inspection query, render, export, save, snapshot, new project, open project or insert component request.",
                ))
            }
            RequestAction::InsertComponent if insert_component.is_none() => {
                return Err(SceneFailure::new(
                    codes::INCOMPATIBLE,
                    "insert_component requires an insert component request.",
                ))
            }
            RequestAction::InsertComponent
                if batch.is_some()
                    || query.is_some()
                    || render.is_some()
                    || export.is_some()
                    || save.is_some()
                    || snapshot.is_some()
                    || new_project.is_some()
                    || open_project.is_some()
                    || import_model.is_some()
                    || assign_normal_map.is_some() =>
            {
                return Err(SceneFailure::new(
                    codes::INCOMPATIBLE,
                    "insert_component does not accept a batch, inspection query, render, export, save, snapshot, new project, open project, import model or assign normal map request.",
                ))
            }
            RequestAction::AssignNormalMap if assign_normal_map.is_none() => {
                return Err(SceneFailure::new(
                    codes::INCOMPATIBLE,
                    "assign_normal_map requires an assign normal map request.",
                ))
            }
            RequestAction::AssignNormalMap
                if batch.is_some()
                    || query.is_some()
                    || render.is_some()
                    || export.is_some()
                    || save.is_some()
                    || snapshot.is_some()
                    || new_project.is_some()
                    || open_project.is_some()
                    || import_model.is_some()
                    || insert_component.is_some() =>
            {
                return Err(SceneFailure::new(
                    codes::INCOMPATIBLE,
                    "assign_normal_map does not accept a batch, inspection query, render, export, save, snapshot, new project, open project, import model or insert component request.",
                ))
            }
            RequestAction::GeneratedComponent if query.is_none() => {
                return Err(SceneFailure::new(codes::INCOMPATIBLE, "generatedComponent requires its verified request payload."));
            }
            RequestAction::GeneratedComponent
                if batch.is_some() || render.is_some() || export.is_some() || save.is_some()
                    || snapshot.is_some() || new_project.is_some() || open_project.is_some()
                    || import_model.is_some() || insert_component.is_some() || assign_normal_map.is_some() =>
            {
                return Err(SceneFailure::new(codes::INCOMPATIBLE, "generatedComponent accepts only its query payload."));
            }
            RequestAction::CameraView | RequestAction::BakeNormals if query.is_none() => {
                return Err(SceneFailure::new(
                    codes::INCOMPATIBLE,
                    "This action requires a query object.",
                ))
            }
            RequestAction::CameraView | RequestAction::BakeNormals
                if batch.is_some()
                    || render.is_some()
                    || export.is_some()
                    || save.is_some()
                    || snapshot.is_some()
                    || new_project.is_some()
                    || open_project.is_some()
                    || import_model.is_some()
                    || insert_component.is_some() || assign_normal_map.is_some() =>
            {
                return Err(SceneFailure::new(
                    codes::INCOMPATIBLE,
                    "This action does not accept a batch, render, export, save, snapshot, new project, open project, import model or insert component request.",
                ))
            }
            _ => {}
        }
        let attachment = router
            .attachments
            .get(attachment_id)
            .ok_or_else(|| SceneFailure::new(codes::SESSION_ENDED, "The attachment ended."))?;
        if attachment.in_flight {
            return Err(SceneFailure::new(
                codes::BUSY,
                "One scene request is already outstanding on this attachment.",
            ));
        }
        // A bake commit (8ya.2) is a write: same lost-outcome barrier as Apply.
        let bake_commit = action == RequestAction::BakeNormals
            && query
                .as_ref()
                .and_then(|payload| payload.get("action"))
                .and_then(Value::as_str)
                == Some("commit");
        let write_action = action_requires_write_ownership(action, query.as_ref());
        let generated_apply = action == RequestAction::GeneratedComponent
            && query
                .as_ref()
                .and_then(|payload| payload.get("mode"))
                .and_then(Value::as_str)
                == Some("apply");
        let cinematic_execute = action == RequestAction::Inspect
            && query
                .as_ref()
                .is_some_and(|payload| {
                    payload.get("kind").and_then(Value::as_str) == Some("cinematic-plan")
                        && payload.get("action").and_then(Value::as_str) == Some("execute")
                });
        if (action == RequestAction::Apply || bake_commit || generated_apply || cinematic_execute)
            && attachment.unknown_outcome
        {
            return Err(SceneFailure::new(
                codes::EDIT_OUTCOME_UNKNOWN,
                "A previous edit result was lost. Inspect the scene successfully before another edit.",
            ));
        }
        let delegation = attachment.delegation.clone();
        let (registration_id, generation, grant_id) = {
            let grant = router.active_grant_for(attachment_id)?;
            (
                grant.registration_id.clone(),
                grant.generation,
                grant.id.clone(),
            )
        };

        let observed_revision = router.observed_revisions.get(&registration_id).copied();
        let base_revision = if write_action {
            payload_base_revision(
                action,
                batch.as_ref(),
                query.as_ref(),
                new_project.as_ref(),
                open_project.as_ref(),
                import_model.as_ref(),
                insert_component.as_ref(),
                assign_normal_map.as_ref(),
            )
        } else {
            None
        };

        let mut ownership_lease_id: Option<String> = None;
        if let Some(delegation) = delegation {
            if write_action {
                // Cinematic-plan execute (A3) is the one write a pinned
                // read-only sequence-director may make, and only under a
                // lease whose principal role is sequence-director (bound
                // from the delegation frame, never caller text).
                let cinematic_principal = cinematic_execute
                    && delegation.role == DelegationRole::SequenceDirector;
                if !delegation.role.is_authoring() && !cinematic_principal {
                    return Err(SceneFailure::new(
                        codes::WRITE_OWNERSHIP_CONFLICT,
                        "This delegated specialist role is read-only and cannot write.",
                    ));
                }
                let existing = router
                    .write_leases
                    .get(&registration_id)
                    .filter(|lease| lease.generation == generation)
                    .cloned();
                match existing {
                    Some(lease)
                        if lease.attachment_id == attachment_id && lease.grant_id == grant_id =>
                    {
                        if lease.invalidated {
                            return Err(stale_delegated_plan());
                        }
                        if let (Some(base), Some(observed)) = (base_revision, observed_revision) {
                            if base != observed {
                                return Err(stale_delegated_plan());
                            }
                        }
                        ownership_lease_id = Some(lease.id);
                    }
                    Some(_) => {
                        let lost = router
                            .attachments
                            .get(attachment_id)
                            .and_then(|attachment| attachment.delegation.as_ref())
                            .is_some_and(|delegation| delegation.lease_lost);
                        return Err(if lost {
                            SceneFailure::new(
                                codes::WRITE_OWNERSHIP_LOST,
                                "This delegated specialist lost write ownership for the project generation. Inspect a fresh summary before reacquiring; late completions are never replayed.",
                            )
                        } else {
                            SceneFailure::new(
                                codes::WRITE_OWNERSHIP_CONFLICT,
                                "Another delegated specialist session owns writes for this project generation. Nothing was forwarded or applied.",
                            )
                        });
                    }
                    None => {
                        if let (Some(base), Some(observed)) = (base_revision, observed_revision) {
                            if base != observed {
                                return Err(stale_delegated_plan());
                            }
                        }
                        let lease_id = router.id("ownership");
                        router.write_leases.insert(
                            registration_id.clone(),
                            WriteLease {
                                id: lease_id.clone(),
                                run_id: delegation.run_id.clone(),
                                specialist_id: delegation.specialist_id.clone(),
                                role: delegation.role,
                                attachment_id: attachment_id.to_owned(),
                                grant_id: grant_id.clone(),
                                generation,
                                revision: observed_revision,
                                invalidated: false,
                            },
                        );
                        if let Some(attachment) = router.attachments.get_mut(attachment_id) {
                            if let Some(record) = attachment.delegation.as_mut() {
                                record.lease_lost = false;
                            }
                        }
                        ownership_lease_id = Some(lease_id);
                        router.broadcast_state();
                    }
                }
            }
        }

        let recovery_inspect =
            action == RequestAction::Inspect && is_recovery_inspection(query.as_ref());
        let key = DispatchKey {
            attachment_id: attachment_id.to_owned(),
            registration_id: registration_id.clone(),
            generation,
            request_id: request_id.to_owned(),
        };
        if router.dispatches.contains_key(&key) {
            // A failed ownership claim above already mutated only the lease; a
            // duplicate key must not leave an un-forwarded lease behind.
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
                may_commit: bake_commit || generated_apply || cinematic_execute,
                write_action: ownership_lease_id.is_some(),
                recovery_inspect,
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
        // Bake requests ride the dispatch `query` slot on the wire; the
        // webview event names them `bake` (8ya.2).
        let (event_query, event_bake) = if action == RequestAction::BakeNormals {
            (None, query)
        } else {
            (query, None)
        };
        let event = SceneEvent::Request {
            request: SceneRequestEvent {
                request_id: request_id.to_owned(),
                attachment_id: attachment_id.to_owned(),
                grant_id,
                action,
                batch,
                query: event_query,
                render,
                export,
                save,
                snapshot,
                new_project,
                open_project,
                import_model,
                insert_component,
                assign_normal_map,
                bake: event_bake,
                ownership_lease_id,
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
            if dispatch.action == RequestAction::Apply || dispatch.may_commit {
                attachment.unknown_outcome = true;
            }
        }
        if dispatch.write_action {
            if router.release_lease_owned_by_attachment(attachment_id) {
                router.broadcast_state();
            }
        }
    }

    pub fn shutdown(&self) {
        self.inner.stopped.store(true, Ordering::SeqCst);
        {
            let mut router = self.lock();
            let attachments: Vec<_> = router.attachments.keys().cloned().collect();
            for attachment_id in attachments {
                router.close_attachment(&attachment_id, codes::SCENE_RESET);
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
    attachment_id: String,
    request_id: String,
    result: SceneReplyPayload,
) -> Result<(), String> {
    manager.reply(
        webview.label(),
        &registration_id,
        project_generation,
        &attachment_id,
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
