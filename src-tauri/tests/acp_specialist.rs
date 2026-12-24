//! Deterministic specialist workflow integration over a real ACP child.
//!
//! The scripted ACP fixture exercises motion, a routed correction, denied
//! permission, cancellation and resume against the native scene socket and a
//! trusted specialist config. No live model run is claimed.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use lowpoly_modler_lib::acp::{
    AcpConfig, AcpEvent, AcpEventSink, AcpManager, AcpSpecialistStatus, AcpStatus, AgentProfile,
    ProfileConfig, MODE_GUIDED_SINGLE_CONTEXT, MODE_ISOLATED_SPECIALISTS, MODE_ROLE_FILTERED,
    OPENCODE_PROFILE_ID,
};
use lowpoly_modler_lib::mcp_setup::{
    McpSetupResult, ACP_ATTACH_TICKET_ENV, ACP_SERVER_NAME, COMPACT_PROFILE_ARGS,
};
use lowpoly_modler_lib::scene::{
    start_server, SceneConfig, SceneEvent, SceneEventSink, SceneManager, SceneReplyPayload,
    SceneRequestEvent,
};
use modler_mcp::specialist::{SpecialistHost, SpecialistRole};
use modler_mcp::CatalogProfile;
use serde_json::{json, Map, Value};

static COUNTER: AtomicU64 = AtomicU64::new(0);

struct TestDir(PathBuf);

impl TestDir {
    fn new(label: &str) -> Self {
        let id = format!(
            "{}-{}-{}",
            std::process::id(),
            COUNTER.fetch_add(1, Ordering::SeqCst),
            label.replace('/', "-")
        );
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join("acp-specialist-tests")
            .join(id);
        std::fs::create_dir_all(&path).unwrap();
        Self(path)
    }

    fn log(&self) -> PathBuf {
        self.0.join("fixture.log")
    }

    fn socket(&self) -> PathBuf {
        Path::new("/tmp")
            .join(format!(
                "lowpoly-acp-specialist-{}",
                self.0.file_name().unwrap().to_string_lossy()
            ))
            .join("scene-v1.sock")
    }
}

impl Drop for TestDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
        if let Some(parent) = self.socket().parent() {
            let _ = std::fs::remove_dir_all(parent);
        }
    }
}

fn repo_fixture(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("crates")
        .join("modler-mcp")
        .join("fixtures")
        .join(name)
}

fn fixture_json(name: &str) -> Map<String, Value> {
    let text = std::fs::read_to_string(repo_fixture(name)).unwrap();
    serde_json::from_str::<Value>(&text)
        .unwrap()
        .as_object()
        .unwrap()
        .clone()
}

#[derive(Default)]
struct SceneSink {
    events: Mutex<Vec<SceneEvent>>,
    changed: Condvar,
}

impl SceneSink {
    fn wait_request(&self, seen: usize, timeout: Duration) -> Option<SceneRequestEvent> {
        let deadline = Instant::now() + timeout;
        let mut events = self.events.lock().unwrap();
        loop {
            let requests: Vec<_> = events
                .iter()
                .filter_map(|event| match event {
                    SceneEvent::Request { request } => Some(request.clone()),
                    _ => None,
                })
                .collect();
            if requests.len() > seen {
                return Some(requests[seen].clone());
            }
            let now = Instant::now();
            if now >= deadline {
                return None;
            }
            let (next, _) = self
                .changed
                .wait_timeout(events, deadline.saturating_duration_since(now))
                .unwrap();
            events = next;
        }
    }
}

impl SceneEventSink for SceneSink {
    fn send(&self, event: &SceneEvent) -> Result<(), String> {
        self.events.lock().unwrap().push(event.clone());
        self.changed.notify_all();
        Ok(())
    }
}

#[derive(Default)]
struct AcpSink {
    events: Mutex<Vec<AcpEvent>>,
    changed: Condvar,
}

impl AcpSink {
    fn events(&self) -> Vec<AcpEvent> {
        self.events.lock().unwrap().clone()
    }

    fn wait_until<F>(&self, timeout: Duration, predicate: F) -> bool
    where
        F: Fn(&[AcpEvent]) -> bool,
    {
        let deadline = Instant::now() + timeout;
        let mut events = self.events.lock().unwrap();
        while !predicate(&events) {
            let now = Instant::now();
            if now >= deadline {
                return false;
            }
            let (next, _) = self
                .changed
                .wait_timeout(events, deadline.saturating_duration_since(now))
                .unwrap();
            events = next;
        }
        true
    }

    fn wait_permission(&self, seen: usize) -> Option<(String, Option<String>)> {
        self.wait_until(Duration::from_secs(6), |events| {
            events
                .iter()
                .filter(|event| matches!(event, AcpEvent::Permission { .. }))
                .count()
                > seen
        });
        self.events()
            .into_iter()
            .filter_map(|event| match event {
                AcpEvent::Permission {
                    permission_id,
                    turn_id,
                    ..
                } => Some((permission_id, turn_id)),
                _ => None,
            })
            .nth(seen)
    }

    fn wait_turn_ended(&self, seen: usize) -> Option<String> {
        self.wait_until(Duration::from_secs(6), |events| {
            events
                .iter()
                .filter(|event| matches!(event, AcpEvent::TurnEnded { .. }))
                .count()
                > seen
        });
        self.events()
            .into_iter()
            .filter_map(|event| match event {
                AcpEvent::TurnEnded { stop_reason, .. } => Some(stop_reason),
                _ => None,
            })
            .nth(seen)
    }

    fn latest_specialist(&self) -> Option<AcpSpecialistStatus> {
        self.events().into_iter().rev().find_map(|event| match event {
            AcpEvent::Specialist { specialist, .. } => Some(specialist),
            AcpEvent::Status { specialist, .. } => specialist,
            _ => None,
        })
    }

    fn specialist_update_count(&self) -> usize {
        self.events()
            .iter()
            .filter(|event| matches!(event, AcpEvent::Specialist { .. }))
            .count()
    }
}

impl AcpEventSink for AcpSink {
    fn send(&self, event: &AcpEvent) -> Result<(), String> {
        self.events.lock().unwrap().push(event.clone());
        self.changed.notify_all();
        Ok(())
    }
}

fn fixture() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_acp-fixture"))
}

fn scene_config(endpoint: &Path) -> SceneConfig {
    SceneConfig {
        endpoint: endpoint.to_path_buf(),
        hello_timeout: Duration::from_secs(1),
        call_timeout: Duration::from_secs(5),
        agent_ticket_timeout: Duration::from_secs(60),
    }
}

struct Harness {
    manager: AcpManager,
    scene: SceneManager,
    scene_sink: Arc<SceneSink>,
    sink: Arc<AcpSink>,
    registration_id: String,
    session_id: String,
    initial_specialist: Option<AcpSpecialistStatus>,
    snapshot_specialist: Option<AcpSpecialistStatus>,
}

fn harness(dir: &TestDir, scenario: &str, specialist_config: Option<PathBuf>) -> Harness {
    let scene = SceneManager::new(scene_config(&dir.socket()));
    let scene_sink = Arc::new(SceneSink::default());
    let snapshot = scene.register("main", 1, "Test project".to_owned(), scene_sink.clone());
    start_server(scene.clone()).unwrap();

    let mut config = AcpConfig::new(dir.0.clone());
    config.startup_timeout = Duration::from_secs(3);
    config.cancel_timeout = Duration::from_secs(2);
    config.permission_timeout = Duration::from_secs(2);
    config.scene = Some(scene.clone());
    config.specialist_config = specialist_config;
    config.mcp_setup = Arc::new(|| McpSetupResult::Ready {
        executable: "/opt/Lowpoly Modler.app/Contents/MacOS/modler-mcp".to_owned(),
        args: COMPACT_PROFILE_ARGS.iter().map(|arg| (*arg).to_owned()).collect(),
        development: false,
    });
    let manager = AcpManager::new(
        config,
        ProfileConfig::explicit(vec![AgentProfile {
            id: OPENCODE_PROFILE_ID.to_owned(),
            display_name: "OpenCode".to_owned(),
            executable: fixture(),
            args: vec![
                "--mode".to_owned(),
                "specialist".to_owned(),
                "--log".to_owned(),
                dir.log().to_string_lossy().into_owned(),
                "--scene".to_owned(),
                scenario.to_owned(),
                "--scene-endpoint".to_owned(),
                dir.socket().to_string_lossy().into_owned(),
            ],
        }]),
    );
    let sink = Arc::new(AcpSink::default());
    let subscribed = manager.subscribe("main", snapshot.registration_id.clone(), 1, sink.clone());
    let info = manager
        .start(
            "main",
            &snapshot.registration_id,
            1,
            OPENCODE_PROFILE_ID,
            None,
            true,
        )
        .unwrap();
    assert!(
        sink.wait_until(Duration::from_secs(6), |events| events.iter().any(
            |event| matches!(
                event,
                AcpEvent::Status {
                    status: AcpStatus::Ready,
                    ..
                }
            )
        )),
        "ACP specialist fixture did not become ready"
    );
    Harness {
        manager,
        scene,
        scene_sink,
        sink,
        registration_id: snapshot.registration_id,
        session_id: info.session_id,
        initial_specialist: info.specialist,
        snapshot_specialist: subscribed.specialist,
    }
}

fn reply_scene(harness: &Harness, request: &SceneRequestEvent, data: Map<String, Value>) {
    harness
        .scene
        .reply(
            "main",
            &harness.registration_id,
            1,
            &request.attachment_id,
            &request.request_id,
            SceneReplyPayload::Result { data },
        )
        .unwrap();
}

fn logged_lines(dir: &TestDir) -> Vec<Value> {
    std::fs::read_to_string(dir.log())
        .unwrap_or_default()
        .lines()
        .filter_map(|line| serde_json::from_str(line).ok())
        .collect()
}

fn assert_session_new_forwarding(dir: &TestDir, specialist_path: &Path) {
    let lines = logged_lines(dir);
    let session_new = lines
        .iter()
        .find(|entry| entry["method"] == "session/new")
        .expect("session/new logged");
    let params = &session_new["params"];
    let servers = params["mcpServers"].as_array().unwrap();
    assert_eq!(servers.len(), 1, "only the bundled scene helper is forwarded");
    let server = &servers[0];
    assert_eq!(server["name"], ACP_SERVER_NAME);
    assert_eq!(
        server["command"],
        "/opt/Lowpoly Modler.app/Contents/MacOS/modler-mcp"
    );
    assert_eq!(
        server["args"],
        json!([
            "--profile",
            "compact",
            "--specialist-config",
            specialist_path.to_string_lossy()
        ])
    );
    let env = server["env"].as_array().unwrap();
    assert_eq!(env.len(), 1, "ticket env only; no credentials forwarded");
    assert_eq!(env[0]["name"], ACP_ATTACH_TICKET_ENV);
    assert_eq!(env[0]["value"], "[redacted]");
    let log_text = serde_json::to_string(session_new).unwrap();
    for forbidden in [
        "credentials",
        "hostTools",
        "unrestrictedHostTools",
        "transcript",
        "api_key",
        "authorization",
        "shell",
    ] {
        assert!(!log_text.contains(forbidden), "leaked {forbidden}: {log_text}");
    }
    assert!(params.get("systemPrompt").is_none());
}

fn assert_assistant_guidance_on_every_prompt(dir: &TestDir) {
    let guidance = include_str!("../src/acp/scene-instructions.md");
    let lines = logged_lines(dir);
    let prompts: Vec<_> = lines
        .iter()
        .filter(|entry| entry["event"] == "request" && entry["method"] == "session/prompt")
        .collect();
    assert!(!prompts.is_empty(), "session prompts were logged");
    for prompt in prompts {
        let content = prompt["params"]["prompt"]
            .as_array()
            .expect("prompt content array");
        assert!(
            content.iter().any(|block| {
                block["type"] == "text"
                    && block["text"] == guidance
                    && block["annotations"]["audience"] == json!(["assistant"])
            }),
            "every specialist turn carries assistant-only scene guidance: {content:?}"
        );
    }
}

#[test]
fn guided_motion_session_surfaces_bounded_status_and_never_grants_role_from_metadata() {
    let dir = TestDir::new("guided");
    let config_path = repo_fixture("specialist-config-guided-motion.json");
    let harness = harness(&dir, "specialist-guided", Some(config_path.clone()));
    assert_session_new_forwarding(&dir, &config_path);

    let helper_host = SpecialistHost::from_file(&config_path).unwrap();
    assert!(helper_host.configured_role().is_none());

    let initial = harness.initial_specialist.clone().expect("guided status");
    assert_eq!(initial.mode, MODE_GUIDED_SINGLE_CONTEXT);
    assert!(!initial.role_configured);
    assert!(initial.role.is_none());
    assert_eq!(initial.active_role.as_deref(), Some("blockout"));
    assert_eq!(initial.stage.as_deref(), Some("blockout"));
    assert_eq!(initial.revision, Some(7));
    assert_eq!(
        harness.manager.profiles().specialist,
        Some(initial.clone())
    );
    assert_eq!(harness.snapshot_specialist, Some(initial.clone()));

    let capabilities = harness.manager.profiles().capabilities;
    assert_eq!(capabilities.catalog_profile, "compact");
    assert_eq!(capabilities.base_tool_count, 22);
    assert_eq!(capabilities.mode, MODE_GUIDED_SINGLE_CONTEXT);
    assert_eq!(capabilities.configuration, "configured");
    assert!(!capabilities.role_configured);
    assert!(capabilities.role.is_none());
    assert_eq!(capabilities.enforcement, "guidance-only");
    assert!(capabilities.review_available);
    assert_eq!(capabilities.writer_ownership, "single-native-grant");
    assert!(!capabilities.requires_host_orchestration);
    assert!(capabilities.single_session_launchable);
    assert_eq!(capabilities.advertised_tools.len(), 26);
    assert_eq!(capabilities.specialist_tools.len(), 4);
    assert_eq!(capabilities.absent_roles.len(), 8);
    assert_eq!(capabilities.capability_matrix.len(), 8);
    assert!(capabilities.config_error.is_none());
    let capabilities_json = serde_json::to_string(&capabilities).unwrap();
    assert!(!capabilities_json.contains(&config_path.to_string_lossy().to_string()));
    assert!(!capabilities_json.contains("fixture-secret"));
    assert!(!capabilities_json.contains("credentials"));

    // Turn 1: fixture injects a role/mode claim in metadata; host ignores it.
    let prompt = harness
        .manager
        .prompt(
            "main",
            &harness.registration_id,
            1,
            &harness.session_id,
            "build the kiosk and add a looping indicator".to_owned(),
        )
        .unwrap();
    let inspect = harness
        .scene_sink
        .wait_request(0, Duration::from_secs(6))
        .expect("guided inspect request");
    reply_scene(&harness, &inspect, fixture_json("specialist-summary.json"));
    let permission = harness.sink.wait_permission(0).expect("permission request");
    assert_eq!(permission.1.as_deref(), Some(prompt.turn_id.as_str()));
    harness
        .manager
        .permission(
            "main",
            &harness.registration_id,
            1,
            &harness.session_id,
            permission.1.as_deref(),
            &permission.0,
            Some("reject-once"),
        )
        .unwrap();
    assert_eq!(harness.sink.wait_turn_ended(0).as_deref(), Some("endTurn"));

    let status = harness.sink.latest_specialist().expect("guided update");
    assert_eq!(status.mode, MODE_GUIDED_SINGLE_CONTEXT);
    assert!(!status.role_configured);
    assert!(status.role.is_none());
    assert_eq!(status.stage.as_deref(), Some("reviewer"));
    assert_eq!(status.revision, Some(7));
    assert_eq!(status.findings.len(), 1);
    assert_eq!(status.findings[0].code, "sampled-pose");
    assert_eq!(status.findings[0].owner_role.as_deref(), Some("geometry"));
    assert_eq!(status.findings[0].affected_ids, vec!["part-window"]);
    assert!(!status.cancelled && !status.resume_available);

    // Bounded events never carry fixture paths/secrets or summary text.
    let events_json = serde_json::to_string(&harness.sink.events()).unwrap();
    assert!(!events_json.contains("/private/path"), "{events_json}");
    assert!(!events_json.contains("fixture-secret"), "{events_json}");
    assert!(!events_json.contains(&config_path.to_string_lossy().to_string()));

    let log = logged_lines(&dir);
    let permission_log = log
        .iter()
        .find(|entry| entry["event"] == "specialist-permission")
        .expect("fixture permission log");
    assert_eq!(permission_log["params"]["denied"], true);
    assert_eq!(permission_log["params"]["sceneMutated"], false);

    // Turn 2: cancellation surfaces bounded cancelled/resume status.
    let started = harness
        .manager
        .prompt(
            "main",
            &harness.registration_id,
            1,
            &harness.session_id,
            "continue geometry".to_owned(),
        )
        .unwrap();
    assert!(harness.sink.wait_until(Duration::from_secs(6), |events| {
        events.iter().any(
            |event| matches!(event, AcpEvent::Message { text, .. } if text.contains("Applying routed geometry correction")),
        )
    }));
    harness
        .manager
        .cancel(
            "main",
            &harness.registration_id,
            1,
            &harness.session_id,
            &started.turn_id,
        )
        .unwrap();
    assert_eq!(
        harness.sink.wait_turn_ended(1).as_deref(),
        Some("cancelled")
    );
    assert!(harness.sink.wait_until(Duration::from_secs(6), |events| {
        events.iter().any(|event| matches!(
            event,
            AcpEvent::Status {
                status: AcpStatus::Ready,
                ..
            }
        ))
    }));
    assert!(harness.sink.wait_until(Duration::from_secs(6), |events| {
        events.iter().any(|event| matches!(
            event,
            AcpEvent::Specialist { specialist, .. }
                if specialist.cancelled && specialist.resume_available
        ))
    }));
    let cancelled = harness
        .sink
        .events()
        .into_iter()
        .rev()
        .find_map(|event| match event {
            AcpEvent::Specialist { specialist, .. }
                if specialist.cancelled && specialist.resume_available =>
            {
                Some(specialist)
            }
            _ => None,
        })
        .expect("cancellation specialist update");
    assert!(cancelled.cancelled);
    assert!(cancelled.resume_available);
    let latest = harness.sink.latest_specialist().unwrap();
    assert!(latest.cancelled && latest.resume_available);

    // Turn 3: resume clears cancellation and stays in the same ordinary access
    // (no role restriction was inferred from any metadata).
    let updates_before_resume = harness.sink.specialist_update_count();
    let _ = harness
        .manager
        .prompt(
            "main",
            &harness.registration_id,
            1,
            &harness.session_id,
            "resume from fresh summary".to_owned(),
        )
        .unwrap();
    let resumed_inspect = harness
        .scene_sink
        .wait_request(1, Duration::from_secs(6))
        .expect("resume fresh summary request");
    assert_eq!(resumed_inspect.action, modler_mcp_scene_action_inspect());
    reply_scene(&harness, &resumed_inspect, fixture_json("specialist-summary.json"));
    assert_eq!(harness.sink.wait_turn_ended(2).as_deref(), Some("endTurn"));
    let resumed = harness.sink.latest_specialist().expect("resume specialist update");
    assert!(!resumed.cancelled && !resumed.resume_available);
    assert!(!resumed.role_configured);
    assert_eq!(resumed.revision, Some(7));
    assert!(updates_before_resume < harness.sink.specialist_update_count());

    harness
        .manager
        .stop(
            "main",
            &harness.registration_id,
            1,
            &harness.session_id,
        )
        .unwrap();
    assert!(harness.sink.wait_until(Duration::from_secs(6), |events| {
        events.iter().any(|event| matches!(
            event,
            AcpEvent::Status {
                status: AcpStatus::Stopped,
                ..
            }
        ))
    }));
    assert_eq!(harness.scene.agent_ticket_count(), 0);
    assert_assistant_guidance_on_every_prompt(&dir);
    harness.manager.shutdown();
    harness.scene.shutdown();
}

fn modler_mcp_scene_action_inspect() -> modler_scene_ipc::RequestAction {
    modler_scene_ipc::RequestAction::Inspect
}

#[test]
fn role_animation_session_applies_motion_fixture_and_rejects_permission_without_mutation() {
    let dir = TestDir::new("motion");
    let config_path = repo_fixture("specialist-config-role-animation-motion.json");
    let harness = harness(&dir, "specialist-motion", Some(config_path.clone()));
    assert_session_new_forwarding(&dir, &config_path);

    let helper_host = SpecialistHost::from_file(&config_path).unwrap();
    assert_eq!(helper_host.configured_role(), Some(SpecialistRole::Animation));

    let initial = harness.initial_specialist.clone().expect("role status");
    assert_eq!(initial.mode, MODE_ROLE_FILTERED);
    assert!(initial.role_configured);
    assert_eq!(initial.role.as_deref(), Some("animation"));
    assert_eq!(initial.active_role.as_deref(), Some("animation"));
    assert_eq!(initial.stage.as_deref(), Some("animation"));
    assert_eq!(initial.revision, Some(10));

    let capabilities = harness.manager.profiles().capabilities;
    assert_eq!(capabilities.catalog_profile, "compact");
    assert_eq!(capabilities.mode, MODE_ROLE_FILTERED);
    assert_eq!(capabilities.configuration, "configured");
    assert_eq!(capabilities.role.as_deref(), Some("animation"));
    assert!(capabilities.role_configured);
    assert!(!capabilities.read_only);
    assert_eq!(capabilities.enforcement, "role-enforced");
    assert!(capabilities.review_available);
    assert_eq!(capabilities.writer_ownership, "one-delegated-writer");
    assert!(!capabilities.requires_host_orchestration);
    assert!(capabilities.single_session_launchable);
    assert_eq!(
        capabilities.advertised_tools,
        modler_mcp::specialist::advertised_tools_for_role(
            SpecialistRole::Animation,
            CatalogProfile::Compact
        )
    );
    assert!(!capabilities.advertised_tools.contains(&"style_parts".to_owned()));
    assert!(capabilities.advertised_tools.contains(&"specialist_review".to_owned()));
    assert!(capabilities.absent_roles.contains(&"geometry".to_owned()));
    assert!(!capabilities.absent_roles.contains(&"animation".to_owned()));
    let capabilities_json = serde_json::to_string(&capabilities).unwrap();
    assert!(!capabilities_json.contains(&config_path.to_string_lossy().to_string()));
    assert!(!capabilities_json.contains("fixture-secret"));
    assert!(!capabilities_json.contains("credentials"));

    let prompt = harness
        .manager
        .prompt(
            "main",
            &harness.registration_id,
            1,
            &harness.session_id,
            "animate the kiosk indicator".to_owned(),
        )
        .unwrap();
    let inspect = harness
        .scene_sink
        .wait_request(0, Duration::from_secs(6))
        .expect("motion inspect request");
    assert_eq!(inspect.query.as_ref().and_then(|q| q.get("kind")).and_then(Value::as_str), Some("summary"));
    reply_scene(
        &harness,
        &inspect,
        fixture_json("specialist-kiosk-surface-summary.json"),
    );

    let apply = harness
        .scene_sink
        .wait_request(1, Duration::from_secs(6))
        .expect("motion apply request");
    assert_eq!(apply.action, modler_scene_ipc::RequestAction::Apply);
    let expected_batch = fixture_json("specialist-kiosk-animation-batch.json");
    assert_eq!(apply.batch, Some(expected_batch.clone()));
    reply_scene(
        &harness,
        &apply,
        fixture_json("specialist-kiosk-animation-apply-result.json"),
    );

    let permission = harness.sink.wait_permission(0).expect("permission request");
    assert_eq!(permission.1.as_deref(), Some(prompt.turn_id.as_str()));
    harness
        .manager
        .permission(
            "main",
            &harness.registration_id,
            1,
            &harness.session_id,
            permission.1.as_deref(),
            &permission.0,
            Some("reject-once"),
        )
        .unwrap();
    assert_eq!(harness.sink.wait_turn_ended(0).as_deref(), Some("endTurn"));

    let status = harness.sink.latest_specialist().expect("role status update");
    assert_eq!(status.mode, MODE_ROLE_FILTERED);
    assert_eq!(status.role.as_deref(), Some("animation"));
    assert!(status.role_configured);
    // Metadata attempted activeRole geometry/director; configured role stays fixed.
    assert_eq!(status.active_role.as_deref(), Some("animation"));
    assert_eq!(status.stage.as_deref(), Some("reviewer"));
    assert_eq!(status.revision, Some(11));
    assert_eq!(status.findings[0].owner_role.as_deref(), Some("geometry"));
    assert_eq!(status.findings[0].affected_ids, vec!["part-window"]);

    let events_json = serde_json::to_string(&harness.sink.events()).unwrap();
    assert!(!events_json.contains("/private/path"));
    assert!(!events_json.contains(&config_path.to_string_lossy().to_string()));

    let log = logged_lines(&dir);
    let apply_log = log
        .iter()
        .find(|entry| {
            entry["event"] == "specialist-scene" && entry["params"]["step"] == "apply"
        })
        .expect("fixture apply scene log");
    assert_eq!(apply_log["params"]["batch"], json!(expected_batch));
    assert_eq!(apply_log["params"]["result"]["revision"], 11);
    assert_eq!(
        apply_log["params"]["result"]["affected"]["clipIds"],
        json!(["clip-indicator"])
    );
    let permission_log = log
        .iter()
        .find(|entry| entry["event"] == "specialist-permission")
        .expect("fixture permission log");
    assert_eq!(permission_log["params"]["denied"], true);
    assert_eq!(permission_log["params"]["sceneMutated"], false);

    // Turn 2 cancellation and turn 3 resume after the denied write.
    let started = harness
        .manager
        .prompt(
            "main",
            &harness.registration_id,
            1,
            &harness.session_id,
            "apply routed geometry correction".to_owned(),
        )
        .unwrap();
    assert!(harness.sink.wait_until(Duration::from_secs(6), |events| {
        events.iter().any(
            |event| matches!(event, AcpEvent::Message { text, .. } if text.contains("Applying routed geometry correction")),
        )
    }));
    harness
        .manager
        .cancel(
            "main",
            &harness.registration_id,
            1,
            &harness.session_id,
            &started.turn_id,
        )
        .unwrap();
    assert_eq!(
        harness.sink.wait_turn_ended(1).as_deref(),
        Some("cancelled")
    );
    assert!(harness.sink.wait_until(Duration::from_secs(6), |events| {
        events.iter().any(|event| matches!(
            event,
            AcpEvent::Specialist { specialist, .. }
                if specialist.cancelled && specialist.resume_available
        ))
    }));
    let cancelled = harness
        .sink
        .events()
        .into_iter()
        .rev()
        .find_map(|event| match event {
            AcpEvent::Specialist { specialist, .. }
                if specialist.cancelled && specialist.resume_available =>
            {
                Some(specialist)
            }
            _ => None,
        })
        .expect("cancelled update");
    assert!(cancelled.cancelled && cancelled.resume_available);

    let updates_before_resume = harness.sink.specialist_update_count();
    let _ = harness
        .manager
        .prompt(
            "main",
            &harness.registration_id,
            1,
            &harness.session_id,
            "resume after cancellation".to_owned(),
        )
        .unwrap();
    let resume_inspect = harness
        .scene_sink
        .wait_request(2, Duration::from_secs(6))
        .expect("resume fresh summary request");
    assert_eq!(resume_inspect.action, modler_scene_ipc::RequestAction::Inspect);
    reply_scene(
        &harness,
        &resume_inspect,
        fixture_json("specialist-kiosk-animation-summary.json"),
    );
    assert_eq!(harness.sink.wait_turn_ended(2).as_deref(), Some("endTurn"));
    let resumed = harness.sink.latest_specialist().expect("resumed update");
    assert!(!resumed.cancelled && !resumed.resume_available);
    assert_eq!(resumed.revision, Some(11));
    assert_eq!(resumed.role.as_deref(), Some("animation"));
    assert!(updates_before_resume < harness.sink.specialist_update_count());

    let resume_log = logged_lines(&dir)
        .into_iter()
        .find(|entry| {
            entry["event"] == "specialist-scene" && entry["params"]["step"] == "resume"
        })
        .expect("resume scene log");
    assert_eq!(resume_log["params"]["freshSummary"], true);
    assert_eq!(resume_log["params"]["revision"], 11);
    assert_assistant_guidance_on_every_prompt(&dir);

    harness
        .manager
        .stop(
            "main",
            &harness.registration_id,
            1,
            &harness.session_id,
        )
        .unwrap();
    assert_eq!(harness.scene.agent_ticket_count(), 0);
    harness.manager.shutdown();
    harness.scene.shutdown();
}

#[test]
fn role_cinematographer_session_surfaces_camera_only_capabilities_and_keeps_fixed_role() {
    let dir = TestDir::new("cinematographer");
    let config_path = repo_fixture("specialist-config-role-cinematographer.json");
    let harness = harness(&dir, "specialist-guided", Some(config_path.clone()));
    assert_session_new_forwarding(&dir, &config_path);

    let helper_host = SpecialistHost::from_file(&config_path).unwrap();
    assert_eq!(
        helper_host.configured_role(),
        Some(SpecialistRole::Cinematographer)
    );

    let initial = harness.initial_specialist.clone().expect("role status");
    assert_eq!(initial.mode, MODE_ROLE_FILTERED);
    assert!(initial.role_configured);
    assert_eq!(initial.role.as_deref(), Some("cinematographer"));
    assert_eq!(initial.active_role.as_deref(), Some("cinematographer"));
    assert_eq!(initial.stage.as_deref(), Some("cinematographer"));
    assert_eq!(initial.revision, Some(10));

    let capabilities = harness.manager.profiles().capabilities;
    assert_eq!(capabilities.catalog_profile, "compact");
    assert_eq!(capabilities.mode, MODE_ROLE_FILTERED);
    assert_eq!(capabilities.configuration, "configured");
    assert_eq!(capabilities.role.as_deref(), Some("cinematographer"));
    assert!(capabilities.role_configured);
    assert!(!capabilities.read_only);
    assert_eq!(capabilities.enforcement, "role-enforced");
    assert!(capabilities.review_available);
    assert_eq!(capabilities.writer_ownership, "one-delegated-writer");
    assert!(!capabilities.requires_host_orchestration);
    assert!(capabilities.single_session_launchable);
    assert_eq!(
        capabilities.advertised_tools,
        modler_mcp::specialist::advertised_tools_for_role(
            SpecialistRole::Cinematographer,
            CatalogProfile::Compact
        )
    );
    assert!(capabilities.advertised_tools.contains(&"apply_edits".to_owned()));
    assert!(capabilities.advertised_tools.contains(&"render_preview".to_owned()));
    assert!(!capabilities.advertised_tools.contains(&"export_scene".to_owned()));
    assert!(!capabilities.advertised_tools.contains(&"save_project".to_owned()));
    assert!(!capabilities.advertised_tools.contains(&"style_parts".to_owned()));
    assert!(capabilities.absent_roles.contains(&"animation".to_owned()));
    assert!(!capabilities.absent_roles.contains(&"cinematographer".to_owned()));
    assert_eq!(capabilities.absent_roles.len(), 7);
    assert_eq!(capabilities.capability_matrix.len(), 8);
    let camera_row = capabilities
        .capability_matrix
        .iter()
        .find(|row| row.role == "cinematographer")
        .expect("cinematographer matrix row");
    assert!(camera_row.authoring);
    assert!(!camera_row.read_only);
    assert!(!camera_row.export_authorized);
    assert_eq!(camera_row.allowed_command_count, 7);
    let capabilities_json = serde_json::to_string(&capabilities).unwrap();
    assert!(!capabilities_json.contains(&config_path.to_string_lossy().to_string()));
    assert!(!capabilities_json.contains("fixture-secret"));
    assert!(!capabilities_json.contains("credentials"));

    let _prompt = harness
        .manager
        .prompt(
            "main",
            &harness.registration_id,
            1,
            &harness.session_id,
            "author the escort camera move".to_owned(),
        )
        .unwrap();
    let inspect = harness
        .scene_sink
        .wait_request(0, Duration::from_secs(6))
        .expect("cinematographer inspect request");
    assert_eq!(
        inspect
            .query
            .as_ref()
            .and_then(|query| query.get("kind"))
            .and_then(Value::as_str),
        Some("summary")
    );
    reply_scene(
        &harness,
        &inspect,
        fixture_json("specialist-kiosk-surface-summary.json"),
    );
    let permission = harness.sink.wait_permission(0).expect("permission request");
    harness
        .manager
        .permission(
            "main",
            &harness.registration_id,
            1,
            &harness.session_id,
            permission.1.as_deref(),
            &permission.0,
            Some("reject-once"),
        )
        .unwrap();
    assert_eq!(harness.sink.wait_turn_ended(0).as_deref(), Some("endTurn"));

    // Metadata attempted role animation/geometry updates; the configured
    // camera-only role and permissions stay fixed.
    let status = harness.sink.latest_specialist().expect("role status update");
    assert_eq!(status.mode, MODE_ROLE_FILTERED);
    assert_eq!(status.role.as_deref(), Some("cinematographer"));
    assert!(status.role_configured);
    assert_eq!(status.active_role.as_deref(), Some("cinematographer"));
    assert_eq!(status.stage.as_deref(), Some("reviewer"));
    assert_eq!(status.findings[0].owner_role.as_deref(), Some("geometry"));
    let events_json = serde_json::to_string(&harness.sink.events()).unwrap();
    assert!(!events_json.contains("/private/path"));
    assert!(!events_json.contains(&config_path.to_string_lossy().to_string()));

    harness
        .manager
        .stop(
            "main",
            &harness.registration_id,
            1,
            &harness.session_id,
        )
        .unwrap();
    assert!(harness.sink.wait_until(Duration::from_secs(6), |events| {
        events.iter().any(|event| matches!(
            event,
            AcpEvent::Status {
                status: AcpStatus::Stopped,
                ..
            }
        ))
    }));
    assert_eq!(harness.scene.agent_ticket_count(), 0);
    assert_assistant_guidance_on_every_prompt(&dir);
    harness.manager.shutdown();
    harness.scene.shutdown();
}

#[test]
fn isolated_specialists_mode_c_config_is_never_forwarded_to_a_single_session() {
    let dir = TestDir::new("mode-c");
    let orchestration_fixture: Value = serde_json::from_str(
        &std::fs::read_to_string(repo_fixture("specialist-mode-c-orchestration.json")).unwrap(),
    )
    .unwrap();
    let config_path = dir.0.join("specialist-config.json");
    std::fs::write(
        &config_path,
        serde_json::to_vec(&orchestration_fixture["config"]).unwrap(),
    )
    .unwrap();

    let scene = SceneManager::new(scene_config(&dir.socket()));
    let scene_sink = Arc::new(SceneSink::default());
    let snapshot = scene.register("main", 1, "Test project".to_owned(), scene_sink);
    start_server(scene.clone()).unwrap();
    let mut config = AcpConfig::new(dir.0.clone());
    config.scene = Some(scene.clone());
    config.specialist_config = Some(config_path.clone());
    config.mcp_setup = Arc::new(|| McpSetupResult::Ready {
        executable: "/opt/Lowpoly Modler.app/Contents/MacOS/modler-mcp".to_owned(),
        args: COMPACT_PROFILE_ARGS.iter().map(|arg| (*arg).to_owned()).collect(),
        development: false,
    });
    let manager = AcpManager::new(
        config,
        ProfileConfig::explicit(vec![AgentProfile {
            id: OPENCODE_PROFILE_ID.to_owned(),
            display_name: "OpenCode".to_owned(),
            executable: fixture(),
            args: vec![
                "--mode".to_owned(),
                "specialist".to_owned(),
                "--log".to_owned(),
                dir.log().to_string_lossy().into_owned(),
            ],
        }]),
    );
    let profiles = manager.profiles();
    let status = profiles.specialist.expect("mode C status");
    assert_eq!(status.mode, MODE_ISOLATED_SPECIALISTS);
    assert!(!status.role_configured);
    let capabilities = profiles.capabilities;
    assert_eq!(capabilities.catalog_profile, "compact");
    assert_eq!(capabilities.mode, MODE_ISOLATED_SPECIALISTS);
    assert_eq!(capabilities.configuration, "configured");
    assert_eq!(capabilities.enforcement, "host-orchestrated");
    assert!(capabilities.review_available);
    assert_eq!(
        capabilities.writer_ownership,
        "host-coordinated-one-writer"
    );
    assert!(capabilities.requires_host_orchestration);
    assert!(!capabilities.single_session_launchable);
    assert!(capabilities.advertised_tools.is_empty());
    assert_eq!(capabilities.specialist_tools.len(), 4);
    assert!(capabilities.absent_roles.is_empty());
    let capabilities_json = serde_json::to_string(&capabilities).unwrap();
    assert!(!capabilities_json.contains(&config_path.to_string_lossy().to_string()));
    assert!(!capabilities_json.contains("credentials"));
    let sink = Arc::new(AcpSink::default());
    manager.subscribe("main", snapshot.registration_id.clone(), 1, sink);
    let error = manager
        .start(
            "main",
            &snapshot.registration_id,
            1,
            OPENCODE_PROFILE_ID,
            None,
            true,
        )
        .unwrap_err();
    assert_eq!(error.code, "specialist_orchestration_required");
    assert!(!error.message.contains(&dir.0.to_string_lossy().to_string()));
    assert!(!dir.log().exists(), "no child or helper config was forwarded");
    assert_eq!(scene.agent_ticket_count(), 0);
    manager.shutdown();
    scene.shutdown();
}

#[test]
fn invalid_specialist_config_surfaces_safe_capabilities_and_fails_closed() {
    let dir = TestDir::new("invalid-config");
    let config_path = dir.0.join("specialist-config.json");
    std::fs::write(
        &config_path,
        br#"{"version":1,"role":"artist","brief":{},"credentials":{"token":"fixture-secret"},"note":"/private/path"}"#,
    )
    .unwrap();
    let scene = SceneManager::new(scene_config(&dir.socket()));
    let scene_sink = Arc::new(SceneSink::default());
    let snapshot = scene.register("main", 1, "Test project".to_owned(), scene_sink);
    start_server(scene.clone()).unwrap();
    let mut config = AcpConfig::new(dir.0.clone());
    config.scene = Some(scene.clone());
    config.specialist_config = Some(config_path.clone());
    config.mcp_setup = Arc::new(|| McpSetupResult::Ready {
        executable: "/opt/Lowpoly Modler.app/Contents/MacOS/modler-mcp".to_owned(),
        args: COMPACT_PROFILE_ARGS.iter().map(|arg| (*arg).to_owned()).collect(),
        development: false,
    });
    let manager = AcpManager::new(
        config,
        ProfileConfig::explicit(vec![AgentProfile {
            id: OPENCODE_PROFILE_ID.to_owned(),
            display_name: "OpenCode".to_owned(),
            executable: fixture(),
            args: vec![
                "--mode".to_owned(),
                "specialist".to_owned(),
                "--log".to_owned(),
                dir.log().to_string_lossy().into_owned(),
            ],
        }]),
    );
    let profiles = manager.profiles();
    assert!(profiles.specialist.is_none());
    let capabilities = profiles.capabilities;
    assert_eq!(capabilities.catalog_profile, "compact");
    assert_eq!(capabilities.configuration, "invalid");
    assert_eq!(capabilities.mode, "standard");
    assert_eq!(capabilities.enforcement, "none");
    assert!(!capabilities.review_available);
    assert!(!capabilities.single_session_launchable);
    assert!(capabilities.advertised_tools.is_empty());
    assert_eq!(capabilities.absent_roles.len(), 8);
    let error = capabilities.config_error.as_ref().expect("config error");
    assert_eq!(error.code, "invalid_specialist_config");
    let config_path_text = config_path.to_string_lossy().to_string();
    let dir_text = dir.0.to_string_lossy().to_string();
    let serialized = format!(
        "{} {} {}",
        serde_json::to_string(&capabilities).unwrap(),
        serde_json::to_string(&profiles.specialist).unwrap(),
        error.message
    );
    for forbidden in [
        "fixture-secret",
        "/private/path",
        "credentials",
        "artist",
        config_path_text.as_str(),
        dir_text.as_str(),
    ] {
        assert!(
            !serialized.contains(forbidden),
            "capabilities leaked {forbidden}: {serialized}"
        );
    }
    let sink = Arc::new(AcpSink::default());
    manager.subscribe("main", snapshot.registration_id.clone(), 1, sink);
    let error = manager
        .start(
            "main",
            &snapshot.registration_id,
            1,
            OPENCODE_PROFILE_ID,
            None,
            true,
        )
        .unwrap_err();
    assert_eq!(error.code, "invalid_specialist_config");
    assert!(!error.message.contains("fixture-secret"));
    assert!(!error.message.contains("/private/path"));
    assert!(!error.message.contains(&config_path.to_string_lossy().to_string()));
    assert!(!dir.log().exists(), "no child was launched for invalid config");
    assert_eq!(scene.agent_ticket_count(), 0);
    manager.shutdown();
    scene.shutdown();
}

#[test]
fn denied_consent_blocks_guided_launch_without_ticket_or_child() {
    let dir = TestDir::new("denied-consent");
    let config_path = repo_fixture("specialist-config-guided-motion.json");
    let scene = SceneManager::new(scene_config(&dir.socket()));
    let scene_sink = Arc::new(SceneSink::default());
    let snapshot = scene.register("main", 1, "Test project".to_owned(), scene_sink);
    start_server(scene.clone()).unwrap();
    let mut config = AcpConfig::new(dir.0.clone());
    config.scene = Some(scene.clone());
    config.specialist_config = Some(config_path);
    config.mcp_setup = Arc::new(|| McpSetupResult::Ready {
        executable: "/opt/Lowpoly Modler.app/Contents/MacOS/modler-mcp".to_owned(),
        args: COMPACT_PROFILE_ARGS.iter().map(|arg| (*arg).to_owned()).collect(),
        development: false,
    });
    let manager = AcpManager::new(
        config,
        ProfileConfig::explicit(vec![AgentProfile {
            id: OPENCODE_PROFILE_ID.to_owned(),
            display_name: "OpenCode".to_owned(),
            executable: fixture(),
            args: vec![
                "--mode".to_owned(),
                "specialist".to_owned(),
                "--log".to_owned(),
                dir.log().to_string_lossy().into_owned(),
            ],
        }]),
    );
    let profiles = manager.profiles();
    assert_eq!(profiles.capabilities.mode, MODE_GUIDED_SINGLE_CONTEXT);
    assert_eq!(profiles.capabilities.configuration, "configured");
    assert_eq!(profiles.capabilities.enforcement, "guidance-only");
    let sink = Arc::new(AcpSink::default());
    manager.subscribe("main", snapshot.registration_id.clone(), 1, sink);
    let error = manager
        .start(
            "main",
            &snapshot.registration_id,
            1,
            OPENCODE_PROFILE_ID,
            None,
            false,
        )
        .unwrap_err();
    assert_eq!(error.code, "consent_required");
    assert!(!dir.log().exists(), "no child launched without consent");
    assert_eq!(scene.agent_ticket_count(), 0);
    manager.shutdown();
    scene.shutdown();
}

#[test]
fn unconfigured_acp_session_keeps_exact_compact_args_and_no_specialist_status() {
    let dir = TestDir::new("ordinary");
    let scene = SceneManager::new(scene_config(&dir.socket()));
    let scene_sink = Arc::new(SceneSink::default());
    let snapshot = scene.register("main", 1, "Test project".to_owned(), scene_sink);
    start_server(scene.clone()).unwrap();
    let mut config = AcpConfig::new(dir.0.clone());
    config.startup_timeout = Duration::from_secs(3);
    config.scene = Some(scene.clone());
    config.mcp_setup = Arc::new(|| McpSetupResult::Ready {
        executable: "/opt/Lowpoly Modler.app/Contents/MacOS/modler-mcp".to_owned(),
        args: COMPACT_PROFILE_ARGS.iter().map(|arg| (*arg).to_owned()).collect(),
        development: false,
    });
    let manager = AcpManager::new(
        config,
        ProfileConfig::explicit(vec![AgentProfile {
            id: OPENCODE_PROFILE_ID.to_owned(),
            display_name: "OpenCode".to_owned(),
            executable: fixture(),
            args: vec![
                "--mode".to_owned(),
                "specialist".to_owned(),
                "--scene".to_owned(),
                "specialist-guided".to_owned(),
                "--scene-endpoint".to_owned(),
                dir.socket().to_string_lossy().into_owned(),
                "--log".to_owned(),
                dir.log().to_string_lossy().into_owned(),
            ],
        }]),
    );
    let profiles = manager.profiles();
    assert!(profiles.specialist.is_none());
    let capabilities = profiles.capabilities;
    assert_eq!(capabilities.catalog_profile, "compact");
    assert_eq!(capabilities.base_tool_count, 22);
    assert_eq!(capabilities.mode, "standard");
    assert_eq!(capabilities.configuration, "unconfigured");
    assert!(!capabilities.role_configured);
    assert!(capabilities.role.is_none());
    assert_eq!(capabilities.enforcement, "none");
    assert!(!capabilities.review_available);
    assert_eq!(capabilities.writer_ownership, "single-native-grant");
    assert!(!capabilities.requires_host_orchestration);
    assert!(capabilities.single_session_launchable);
    assert_eq!(capabilities.advertised_tools.len(), 22);
    assert_eq!(
        capabilities.advertised_tools,
        CatalogProfile::Compact
            .tool_names()
            .iter()
            .map(|name| (*name).to_owned())
            .collect::<Vec<_>>()
    );
    assert!(capabilities.specialist_tools.is_empty());
    assert_eq!(capabilities.absent_roles.len(), 8);
    let capabilities_json = serde_json::to_string(&capabilities).unwrap();
    assert!(!capabilities_json.contains("specialist-config.json"));
    assert!(!capabilities_json.contains(&dir.0.to_string_lossy().to_string()));
    assert!(!capabilities_json.contains("credentials"));
    let sink = Arc::new(AcpSink::default());
    let subscribed = manager.subscribe("main", snapshot.registration_id.clone(), 1, sink.clone());
    assert!(subscribed.specialist.is_none());
    let info = manager
        .start(
            "main",
            &snapshot.registration_id,
            1,
            OPENCODE_PROFILE_ID,
            None,
            true,
        )
        .unwrap();
    assert!(info.specialist.is_none());
    assert!(sink.wait_until(Duration::from_secs(6), |events| events.iter().any(
        |event| matches!(
            event,
            AcpEvent::Status {
                status: AcpStatus::Ready,
                ..
            }
        )
    )));
    let lines = logged_lines(&dir);
    let session_new = lines
        .iter()
        .find(|entry| entry["method"] == "session/new")
        .unwrap();
    assert_eq!(
        session_new["params"]["mcpServers"][0]["args"],
        json!(["--profile", "compact"])
    );
    assert!(!serde_json::to_string(session_new)
        .unwrap()
        .contains("specialist-config"));
    assert!(sink
        .events()
        .iter()
        .all(|event| !matches!(event, AcpEvent::Specialist { .. })));
    manager
        .stop(
            "main",
            &snapshot.registration_id,
            1,
            &info.session_id,
        )
        .unwrap();
    manager.shutdown();
    scene.shutdown();
}
