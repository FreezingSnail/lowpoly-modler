//! Host-configurable ACP subprocesses for the Tauri core.
//!
//! This module owns agent profiles, one child process per editor window,
//! protocol mapping and the narrow commands the editor panel uses. It does not
//! own MCP grants (`.3`) or the React panel (`.2`).

mod profile;
mod protocol;
mod specialist;
mod worker;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use agent_client_protocol::v1::schema::{EnvVariable, McpServer, McpServerStdio};
use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;

use crate::mcp_setup::{
    McpCapabilities, McpSetupResult, ACP_ATTACH_TICKET_ENV, ACP_SERVER_NAME,
};
use modler_mcp::specialist::SpecialistRole;
use modler_mcp::CatalogProfile;

pub use profile::{AgentProfile, AgentProfileView, ProfileConfig, OPENCODE_PROFILE_ID};
pub use protocol::{
    AcpEvent, AcpPermissionOption, AcpReviewFinding, AcpSpecialistStatus, AcpStatus, AcpToolCall,
    MessageRole, ProtocolError,
};
pub use specialist::{
    AcpSpecialistHost, ACP_SPECIALIST_CONFIG_ENV, MODE_GUIDED_SINGLE_CONTEXT,
    MODE_ISOLATED_SPECIALISTS, MODE_ROLE_FILTERED, SPECIALIST_CONFIG_FILENAME,
    SPECIALIST_META_KEY,
};
use worker::{Command, RuntimeState};

/// Structured command failure shared with the editor.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpError {
    pub code: String,
    pub message: String,
}

impl AcpError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }
}

impl std::fmt::Display for AcpError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for AcpError {}

/// Sink used by the Tauri channel and by tests.
pub trait AcpEventSink: Send + Sync {
    fn send(&self, event: &AcpEvent) -> Result<(), String>;
}

/// Channel-backed sink installed by `acp_subscribe`.
#[derive(Clone)]
pub struct ChannelSink {
    channel: Channel<AcpEvent>,
}

impl ChannelSink {
    pub fn new(channel: Channel<AcpEvent>) -> Self {
        Self { channel }
    }
}

impl AcpEventSink for ChannelSink {
    fn send(&self, event: &AcpEvent) -> Result<(), String> {
        self.channel
            .send(event.clone())
            .map_err(|error| error.to_string())
    }
}

/// Resolves the exact packaged MCP command for a new in-app session.
pub type McpSetupHook = Arc<dyn Fn() -> McpSetupResult + Send + Sync>;

/// Lifecycle bounds and workspace defaults.
#[derive(Clone)]
pub struct AcpConfig {
    /// App-owned directory used when the editor does not select a workspace.
    pub workspace_root: PathBuf,
    pub startup_timeout: Duration,
    pub cancel_timeout: Duration,
    pub permission_timeout: Duration,
    pub stderr_limit: usize,
    /// Packaged scene MCP command. Production points this at
    /// `mcp_setup_command`; tests can inject a verified fixture path.
    pub mcp_setup: McpSetupHook,
    /// Native attachment registry paired with these sessions.
    pub scene: Option<crate::scene::SceneManager>,
    /// Trusted host specialist workflow configuration. Loaded only from local
    /// app/host state; prompts and agent events can never select or widen it.
    pub specialist_config: Option<PathBuf>,
}

impl AcpConfig {
    pub fn new(workspace_root: PathBuf) -> Self {
        Self {
            workspace_root,
            startup_timeout: Duration::from_secs(15),
            cancel_timeout: Duration::from_secs(5),
            permission_timeout: Duration::from_secs(120),
            stderr_limit: 8 * 1024,
            mcp_setup: Arc::new(|| McpSetupResult::Unavailable {
                code: "mcp-sidecar-missing".to_owned(),
                message: "The bundled MCP helper could not be resolved.".to_owned(),
                development: false,
            }),
            scene: None,
            specialist_config: None,
        }
    }
}

/// Build the standard `session/new` MCP entry for the packaged helper.
///
/// The ticket lives only in the child environment. The executable path and
/// argv come from the verified compact setup command used by in-app ACP
/// sessions (`--profile compact`); the external setup panel still serves the
/// full default configuration.
fn mcp_servers_for(
    setup: McpSetupResult,
    ticket: &str,
    specialist_args: Vec<String>,
) -> Result<Vec<McpServer>, AcpError> {
    match setup {
        McpSetupResult::Ready {
            executable,
            mut args,
            ..
        } => {
            args.extend(specialist_args);
            Ok(vec![McpServer::Stdio(
                McpServerStdio::new(ACP_SERVER_NAME, executable)
                    .args(args)
                    .env(vec![EnvVariable::new(ACP_ATTACH_TICKET_ENV, ticket)]),
            )])
        }
        McpSetupResult::Unavailable { code, message, .. } => Err(AcpError::new(
            "mcp_setup_unavailable",
            format!("{code}: {message}"),
        )),
    }
}

impl std::fmt::Debug for AcpConfig {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("AcpConfig")
            .field("workspace_root", &self.workspace_root)
            .field("startup_timeout", &self.startup_timeout)
            .field("cancel_timeout", &self.cancel_timeout)
            .field("permission_timeout", &self.permission_timeout)
            .field("stderr_limit", &self.stderr_limit)
            .finish_non_exhaustive()
    }
}

/// Snapshot returned by `acp_subscribe`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpSnapshot {
    pub registration_id: String,
    pub project_generation: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub specialist: Option<AcpSpecialistStatus>,
}

/// Result returned by `acp_start`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpSessionInfo {
    pub session_id: String,
    pub profile_id: String,
    pub display_name: String,
    pub workspace: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub specialist: Option<AcpSpecialistStatus>,
}

/// Result returned by `acp_prompt`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptStarted {
    pub session_id: String,
    pub turn_id: String,
}

/// Profiles and the default workspace shown by the panel.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpProfilesView {
    pub workspace: String,
    pub profiles: Vec<AgentProfileView>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub specialist: Option<AcpSpecialistStatus>,
    /// Bounded static profile/mode/enforcement/review/ownership summary derived
    /// from the trusted ACP configuration. Never contains config paths or
    /// credentials.
    pub capabilities: McpCapabilities,
}

struct Binding {
    registration_id: String,
    generation: u64,
    sink: Arc<dyn AcpEventSink>,
}

struct SessionRecord {
    session_id: String,
    label: String,
    registration_id: String,
    generation: u64,
    sender: tokio::sync::mpsc::UnboundedSender<Command>,
    thread: Option<std::thread::JoinHandle<()>>,
}

struct ManagerInner {
    config: AcpConfig,
    profiles: Mutex<ProfileConfig>,
    bindings: Mutex<HashMap<String, Binding>>,
    sessions: Mutex<HashMap<String, SessionRecord>>,
    reaper: Mutex<Vec<std::thread::JoinHandle<()>>>,
    specialist: Option<AcpSpecialistHost>,
    specialist_error: Option<AcpError>,
    next_session: AtomicU64,
    next_turn: AtomicU64,
}

/// Thread-safe ACP manager owned by the Tauri app.
#[derive(Clone)]
pub struct AcpManager {
    inner: Arc<ManagerInner>,
}

/// Test-only profile injection used by the packaged WebDriver smoke.
///
/// Production builds ignore `LOWPOLY_ACP_FIXTURE_EXECUTABLE`; the feature-gated
/// test binary uses it to point the OpenCode profile at the scripted fixture.
#[cfg(feature = "wdio-webdriver")]
fn test_fixture_profiles() -> Option<ProfileConfig> {
    let executable = std::env::var_os("LOWPOLY_ACP_FIXTURE_EXECUTABLE")?;
    let executable = PathBuf::from(executable);
    if !executable.is_absolute() {
        return None;
    }
    let mut args = Vec::new();
    if let Ok(mode) = std::env::var("LOWPOLY_ACP_FIXTURE_MODE") {
        if !mode.is_empty() {
            args.push("--mode".to_owned());
            args.push(mode);
        }
    }
    if let Ok(log) = std::env::var("LOWPOLY_ACP_FIXTURE_LOG") {
        if !log.is_empty() {
            args.push("--log".to_owned());
            args.push(log);
        }
    }
    Some(ProfileConfig::explicit(vec![AgentProfile {
        id: OPENCODE_PROFILE_ID.to_owned(),
        display_name: "OpenCode".to_owned(),
        executable,
        args,
    }]))
}

#[cfg(not(feature = "wdio-webdriver"))]
fn test_fixture_profiles() -> Option<ProfileConfig> {
    None
}

impl AcpManager {
    /// Build the production manager from app config and local data directories.
    pub(crate) fn for_app(
        config_dir: &Path,
        data_dir: &Path,
        scene: crate::scene::SceneManager,
    ) -> Self {
        let workspace = data_dir.join("agent-workspace");
        if let Err(error) = std::fs::create_dir_all(&workspace) {
            eprintln!("agent workspace unavailable: {error}");
        }
        let profiles =
            test_fixture_profiles().unwrap_or_else(|| ProfileConfig::load_default(config_dir));
        let mut config = AcpConfig::new(workspace);
        config.mcp_setup = Arc::new(crate::mcp_setup::mcp_setup_compact_command);
        config.scene = Some(scene);
        config.specialist_config = specialist::app_specialist_config_path(config_dir);
        Self::new(config, profiles)
    }

    pub fn new(config: AcpConfig, profiles: ProfileConfig) -> Self {
        let (specialist, specialist_error) = match &config.specialist_config {
            Some(path) => match AcpSpecialistHost::load(path) {
                Ok(host) => (Some(host), None),
                Err(error) => (None, Some(error)),
            },
            None => (None, None),
        };
        Self {
            inner: Arc::new(ManagerInner {
                config,
                profiles: Mutex::new(profiles),
                bindings: Mutex::new(HashMap::new()),
                sessions: Mutex::new(HashMap::new()),
                reaper: Mutex::new(Vec::new()),
                specialist,
                specialist_error,
                next_session: AtomicU64::new(0),
                next_turn: AtomicU64::new(0),
            }),
        }
    }

    fn specialist_initial(&self) -> Option<AcpSpecialistStatus> {
        self.inner
            .specialist
            .as_ref()
            .map(|host| host.initial_status().clone())
    }

    /// In-app ACP sessions always launch the compact helper profile. The
    /// capability summary is static and derived from the same trusted config
    /// validation used by `start`, so it never exposes paths or secrets.
    fn capabilities(&self) -> McpCapabilities {
        const PROFILE: CatalogProfile = CatalogProfile::Compact;
        if let Some(error) = &self.inner.specialist_error {
            return McpCapabilities::invalid(PROFILE, &error.code, &error.message);
        }
        match &self.inner.specialist {
            Some(host) if host.requires_orchestrator() => McpCapabilities::isolated(PROFILE),
            Some(host) => match host
                .initial_status()
                .role
                .as_deref()
                .and_then(SpecialistRole::parse)
            {
                Some(role) => McpCapabilities::role_filtered(PROFILE, role),
                None => McpCapabilities::guided(PROFILE),
            },
            None => McpCapabilities::standard(PROFILE),
        }
    }

    pub fn profiles(&self) -> AcpProfilesView {
        AcpProfilesView {
            workspace: self
                .inner
                .config
                .workspace_root
                .to_string_lossy()
                .into_owned(),
            profiles: self
                .inner
                .profiles
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .list(),
            specialist: self.specialist_initial(),
            capabilities: self.capabilities(),
        }
    }

    pub fn choose_executable(
        &self,
        profile_id: &str,
        executable: &Path,
    ) -> Result<AgentProfileView, AcpError> {
        self.inner
            .profiles
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .choose_executable(profile_id, executable)
    }

    /// Bind one webview registration and generation to an event stream.
    ///
    /// Reloading or re-subscribing the same window stops its old child.
    pub fn subscribe(
        &self,
        label: &str,
        registration_id: String,
        generation: u64,
        sink: Arc<dyn AcpEventSink>,
    ) -> AcpSnapshot {
        self.stop_label(label);
        self.inner
            .bindings
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .insert(
                label.to_owned(),
                Binding {
                    registration_id: registration_id.clone(),
                    generation,
                    sink,
                },
            );
        AcpSnapshot {
            registration_id,
            project_generation: generation,
            specialist: self.specialist_initial(),
        }
    }

    /// Resolve an explicitly selected workspace or fall back to the app root.
    pub fn resolve_workspace(&self, workspace: Option<&Path>) -> Result<PathBuf, AcpError> {
        let path = match workspace {
            Some(path) => path.to_path_buf(),
            None => self.inner.config.workspace_root.clone(),
        };
        if !path.is_absolute() {
            return Err(AcpError::new(
                "invalid_workspace",
                "The agent workspace must be an absolute path.",
            ));
        }
        if !path.is_dir() {
            return Err(AcpError::new(
                "invalid_workspace",
                format!("{} is not a directory.", path.display()),
            ));
        }
        Ok(path)
    }

    fn binding(
        &self,
        label: &str,
        registration_id: &str,
        generation: u64,
    ) -> Result<(u64, Arc<dyn AcpEventSink>), AcpError> {
        let bindings = self
            .inner
            .bindings
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let binding = bindings.get(label).ok_or_else(|| {
            AcpError::new(
                "not_subscribed",
                "This window is not subscribed to agent events.",
            )
        })?;
        if binding.registration_id != registration_id {
            return Err(AcpError::new(
                "wrong_registration",
                "The agent stream belongs to another window registration.",
            ));
        }
        if binding.generation != generation {
            return Err(AcpError::new(
                "stale_generation",
                "The project changed; start a new agent session.",
            ));
        }
        Ok((binding.generation, binding.sink.clone()))
    }

    /// Start one child for this window, replacing any existing child.
    pub fn start(
        &self,
        label: &str,
        registration_id: &str,
        generation: u64,
        profile_id: &str,
        workspace: Option<&Path>,
        consent: bool,
    ) -> Result<AcpSessionInfo, AcpError> {
        let (_, sink) = self.binding(label, registration_id, generation)?;
        let profile = self
            .inner
            .profiles
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(profile_id)?;
        let workspace = self.resolve_workspace(workspace)?;
        let scene = self.inner.config.scene.clone();
        if scene.is_some() && !consent {
            return Err(AcpError::new(
                "consent_required",
                "Confirm that this agent may access the exact open project before starting.",
            ));
        }
        if let Some(scene) = &scene {
            scene
                .assert_agent_start_allowed(label, registration_id, generation)
                .map_err(|message| AcpError::new("scene_conflict", message))?;
        }
        if let Some(error) = &self.inner.specialist_error {
            return Err(error.clone());
        }
        if self
            .inner
            .specialist
            .as_ref()
            .is_some_and(AcpSpecialistHost::requires_orchestrator)
        {
            return Err(AcpError::new(
                "specialist_orchestration_required",
                "Isolated specialist workflows are orchestrated by the host; start a role-configured session per fresh context instead.",
            ));
        }

        self.stop_label(label);

        let session_id = format!(
            "acp-session-{}",
            self.inner.next_session.fetch_add(1, Ordering::SeqCst) + 1
        );
        let mcp_servers = if let Some(scene) = &scene {
            let setup = (self.inner.config.mcp_setup)();
            let ticket = scene
                .reserve_agent_ticket(label, registration_id, generation, &session_id)
                .map_err(|message| AcpError::new("ticket_unavailable", message))?;
            let specialist_args = self
                .inner
                .specialist
                .as_ref()
                .map(AcpSpecialistHost::mcp_args)
                .unwrap_or_default();
            match mcp_servers_for(setup, &ticket, specialist_args) {
                Ok(servers) => servers,
                Err(error) => {
                    scene.release_agent_session(&session_id);
                    return Err(error);
                }
            }
        } else {
            Vec::new()
        };
        let initial_specialist = self.specialist_initial();
        let state = Arc::new(RuntimeState::new(
            session_id.clone(),
            profile.clone(),
            sink,
            self.inner.config.stderr_limit,
            initial_specialist.clone(),
        ));
        let (sender, receiver) = tokio::sync::mpsc::unbounded_channel();
        let thread_state = state.clone();
        let config = self.inner.config.clone();
        let thread_workspace = workspace.clone();
        let spawn = std::thread::Builder::new()
            .name(format!("acp-{session_id}"))
            .spawn(move || {
                worker::run(
                    thread_state,
                    thread_workspace,
                    config,
                    receiver,
                    mcp_servers,
                )
            });
        let thread = match spawn {
            Ok(thread) => thread,
            Err(error) => {
                if let Some(scene) = &scene {
                    scene.release_agent_session(&session_id);
                }
                return Err(AcpError::new(
                    "spawn_failed",
                    format!("Could not start the agent worker: {error}"),
                ));
            }
        };

        let info = AcpSessionInfo {
            session_id: session_id.clone(),
            profile_id: profile.id,
            display_name: profile.display_name,
            workspace: workspace.to_string_lossy().into_owned(),
            specialist: initial_specialist,
        };
        self.inner
            .sessions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(
                session_id.clone(),
                SessionRecord {
                    session_id,
                    label: label.to_owned(),
                    registration_id: registration_id.to_owned(),
                    generation,
                    sender,
                    thread: Some(thread),
                },
            );
        Ok(info)
    }

    /// Accept a prompt and return the host-assigned turn id.
    pub fn prompt(
        &self,
        label: &str,
        registration_id: &str,
        generation: u64,
        session_id: &str,
        text: String,
    ) -> Result<PromptStarted, AcpError> {
        self.validate_session(label, registration_id, generation, session_id)?;
        let turn_id = format!(
            "turn-{}",
            self.inner.next_turn.fetch_add(1, Ordering::SeqCst) + 1
        );
        let (ack_tx, ack_rx) = std::sync::mpsc::channel();
        self.send(
            session_id,
            Command::Prompt {
                turn_id: turn_id.clone(),
                text,
                ack: ack_tx,
            },
        )?;
        wait_ack(ack_rx, "The agent did not accept the prompt in time.")?;
        Ok(PromptStarted {
            session_id: session_id.to_owned(),
            turn_id,
        })
    }

    pub fn set_config(
        &self,
        label: &str,
        registration_id: &str,
        generation: u64,
        session_id: &str,
        config_id: String,
        value: String,
    ) -> Result<(), AcpError> {
        self.validate_session(label, registration_id, generation, session_id)?;
        let (ack, rx) = std::sync::mpsc::channel();
        self.send(
            session_id,
            Command::SetConfig {
                config_id,
                value,
                ack,
            },
        )?;
        wait_ack(rx, "The model change timed out.")
    }

    pub fn cancel(
        &self,
        label: &str,
        registration_id: &str,
        generation: u64,
        session_id: &str,
        turn_id: &str,
    ) -> Result<(), AcpError> {
        self.validate_session(label, registration_id, generation, session_id)?;
        self.send(
            session_id,
            Command::Cancel {
                turn_id: turn_id.to_owned(),
            },
        )
    }

    pub fn permission(
        &self,
        label: &str,
        registration_id: &str,
        generation: u64,
        session_id: &str,
        turn_id: Option<&str>,
        permission_id: &str,
        option_id: Option<&str>,
    ) -> Result<(), AcpError> {
        self.validate_session(label, registration_id, generation, session_id)?;
        let (ack_tx, ack_rx) = std::sync::mpsc::channel();
        self.send(
            session_id,
            Command::Permission {
                permission_id: permission_id.to_owned(),
                turn_id: turn_id.map(str::to_owned),
                option_id: option_id.map(str::to_owned),
                ack: ack_tx,
            },
        )?;
        wait_ack(ack_rx, "The permission reply could not be applied in time.")
    }

    /// Stop is idempotent; stopping an unknown session succeeds.
    pub fn stop(
        &self,
        label: &str,
        registration_id: &str,
        generation: u64,
        session_id: &str,
    ) -> Result<(), AcpError> {
        self.binding(label, registration_id, generation)?;
        {
            let sessions = self
                .inner
                .sessions
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(session) = sessions.get(session_id) {
                if session.label != label
                    || session.registration_id != registration_id
                    || session.generation != generation
                {
                    return Err(AcpError::new(
                        "wrong_window",
                        "That agent session belongs to another window or project.",
                    ));
                }
            }
        }
        self.stop_session(session_id);
        Ok(())
    }

    /// Project replacement invalidates the binding and every older child.
    pub fn project_changed(&self, label: &str, generation: u64) {
        let invalid = {
            let mut bindings = self
                .inner
                .bindings
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            match bindings.get(label) {
                Some(binding) if binding.generation != generation => {
                    bindings.remove(label);
                    true
                }
                None => true,
                _ => false,
            }
        };
        if invalid {
            self.stop_label(label);
        }
    }

    pub fn window_destroyed(&self, label: &str) {
        self.inner
            .bindings
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(label);
        self.stop_label(label);
    }

    /// Stop every child and wait for its process group to be reaped.
    pub fn shutdown(&self) {
        let ids: Vec<_> = self
            .inner
            .sessions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .keys()
            .cloned()
            .collect();
        for id in ids {
            if let Some(record) = self
                .inner
                .sessions
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .remove(&id)
            {
                self.reap(record);
            }
        }
        let reaper = std::mem::take(
            &mut *self
                .inner
                .reaper
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner()),
        );
        for thread in reaper {
            let _ = thread.join();
        }
    }

    fn validate_session(
        &self,
        label: &str,
        registration_id: &str,
        generation: u64,
        session_id: &str,
    ) -> Result<(), AcpError> {
        self.binding(label, registration_id, generation)?;
        let sessions = self
            .inner
            .sessions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let session = sessions.get(session_id).ok_or_else(|| {
            AcpError::new("unknown_session", "That agent session is no longer active.")
        })?;
        if session.label != label {
            return Err(AcpError::new(
                "wrong_window",
                "That agent session belongs to another window.",
            ));
        }
        if session.registration_id != registration_id {
            return Err(AcpError::new(
                "wrong_registration",
                "The agent session belongs to another registration.",
            ));
        }
        if session.generation != generation {
            return Err(AcpError::new(
                "stale_generation",
                "The project changed; this agent session is invalid.",
            ));
        }
        Ok(())
    }

    fn send(&self, session_id: &str, command: Command) -> Result<(), AcpError> {
        let sessions = self
            .inner
            .sessions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let session = sessions.get(session_id).ok_or_else(|| {
            AcpError::new("unknown_session", "That agent session is no longer active.")
        })?;
        session.sender.send(command).map_err(|_| {
            AcpError::new(
                "session_ended",
                "The agent session ended before the command was delivered.",
            )
        })
    }

    fn stop_session(&self, session_id: &str) {
        let record = self
            .inner
            .sessions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(session_id);
        if let Some(record) = record {
            self.reap(record);
        }
    }

    fn stop_label(&self, label: &str) {
        let records: Vec<_> = {
            let mut sessions = self
                .inner
                .sessions
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let ids: Vec<_> = sessions
                .iter()
                .filter(|(_, session)| session.label == label)
                .map(|(id, _)| id.clone())
                .collect();
            ids.into_iter()
                .filter_map(|id| sessions.remove(&id))
                .collect()
        };
        for record in records {
            self.reap(record);
        }
    }

    fn reap(&self, mut record: SessionRecord) {
        // Close grants before the child can observe or issue another request.
        if let Some(scene) = &self.inner.config.scene {
            scene.release_agent_session(&record.session_id);
        }
        let _ = record.sender.send(Command::Stop);
        if let Some(thread) = record.thread.take() {
            self.inner
                .reaper
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .push(thread);
        }
    }
}

fn wait_ack(
    receiver: std::sync::mpsc::Receiver<Result<(), AcpError>>,
    timeout_message: &str,
) -> Result<(), AcpError> {
    match receiver.recv_timeout(Duration::from_secs(5)) {
        Ok(result) => result,
        Err(_) => Err(AcpError::new("command_timeout", timeout_message)),
    }
}

// ---------------------------------------------------------------------------
// Tauri commands
// ---------------------------------------------------------------------------

/// Return trusted local profiles and the app-owned workspace.
#[tauri::command]
pub fn acp_profiles(manager: tauri::State<'_, AcpManager>) -> AcpProfilesView {
    manager.profiles()
}

/// Open a native picker and persist an absolute executable selection.
#[tauri::command]
pub fn acp_choose_executable(
    app: tauri::AppHandle,
    manager: tauri::State<'_, AcpManager>,
    profile_id: String,
) -> Result<Option<AgentProfileView>, AcpError> {
    use tauri_plugin_dialog::DialogExt;
    let picked = app
        .dialog()
        .file()
        .set_title("Select the agent executable")
        .blocking_pick_file();
    let Some(picked) = picked else {
        return Ok(None);
    };
    let path = picked.into_path().map_err(|error| {
        AcpError::new(
            "invalid_executable",
            format!("That file selection is not a local path: {error}"),
        )
    })?;
    manager.choose_executable(&profile_id, &path).map(Some)
}

/// Bind this webview registration and project generation to an event stream.
#[tauri::command]
pub fn acp_subscribe(
    webview: tauri::Webview,
    manager: tauri::State<'_, AcpManager>,
    scene: tauri::State<'_, crate::scene::SceneManager>,
    registration_id: String,
    project_generation: u64,
    on_event: Channel<AcpEvent>,
) -> Result<AcpSnapshot, AcpError> {
    let snapshot = scene
        .snapshot(webview.label(), &registration_id)
        .map_err(|message| AcpError::new("wrong_registration", message))?;
    if snapshot.project_generation != project_generation {
        return Err(AcpError::new(
            "stale_generation",
            "The project changed; reopen agent settings.",
        ));
    }
    Ok(manager.subscribe(
        webview.label(),
        registration_id,
        project_generation,
        Arc::new(ChannelSink::new(on_event)),
    ))
}

#[tauri::command]
pub fn acp_start(
    webview: tauri::Webview,
    manager: tauri::State<'_, AcpManager>,
    scene: tauri::State<'_, crate::scene::SceneManager>,
    registration_id: String,
    project_generation: u64,
    profile_id: String,
    workspace: Option<String>,
    consent: bool,
) -> Result<AcpSessionInfo, AcpError> {
    let snapshot = scene
        .snapshot(webview.label(), &registration_id)
        .map_err(|message| AcpError::new("wrong_registration", message))?;
    if snapshot.project_generation != project_generation {
        return Err(AcpError::new(
            "stale_generation",
            "The project changed; reopen agent settings.",
        ));
    }
    let workspace = workspace.map(PathBuf::from);
    manager.start(
        webview.label(),
        &registration_id,
        project_generation,
        &profile_id,
        workspace.as_deref(),
        consent,
    )
}

#[tauri::command]
pub fn acp_prompt(
    webview: tauri::Webview,
    manager: tauri::State<'_, AcpManager>,
    registration_id: String,
    project_generation: u64,
    session_id: String,
    text: String,
) -> Result<PromptStarted, AcpError> {
    manager.prompt(
        webview.label(),
        &registration_id,
        project_generation,
        &session_id,
        text,
    )
}

#[tauri::command]
pub fn acp_set_config(
    webview: tauri::Webview,
    manager: tauri::State<'_, AcpManager>,
    registration_id: String,
    project_generation: u64,
    session_id: String,
    config_id: String,
    value: String,
) -> Result<(), AcpError> {
    manager.set_config(
        webview.label(),
        &registration_id,
        project_generation,
        &session_id,
        config_id,
        value,
    )
}

#[tauri::command]
pub fn acp_cancel(
    webview: tauri::Webview,
    manager: tauri::State<'_, AcpManager>,
    registration_id: String,
    project_generation: u64,
    session_id: String,
    turn_id: String,
) -> Result<(), AcpError> {
    manager.cancel(
        webview.label(),
        &registration_id,
        project_generation,
        &session_id,
        &turn_id,
    )
}

#[tauri::command]
pub fn acp_permission(
    webview: tauri::Webview,
    manager: tauri::State<'_, AcpManager>,
    registration_id: String,
    project_generation: u64,
    session_id: String,
    turn_id: Option<String>,
    permission_id: String,
    option_id: Option<String>,
) -> Result<(), AcpError> {
    manager.permission(
        webview.label(),
        &registration_id,
        project_generation,
        &session_id,
        turn_id.as_deref(),
        &permission_id,
        option_id.as_deref(),
    )
}

#[tauri::command]
pub fn acp_stop(
    webview: tauri::Webview,
    manager: tauri::State<'_, AcpManager>,
    registration_id: String,
    project_generation: u64,
    session_id: String,
) -> Result<(), AcpError> {
    manager.stop(
        webview.label(),
        &registration_id,
        project_generation,
        &session_id,
    )
}

#[cfg(test)]
mod tests;
