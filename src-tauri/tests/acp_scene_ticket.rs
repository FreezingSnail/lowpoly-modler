//! In-app ACP sessions claim the same native scene attachment as standalone MCP.
//!
//! The independent ACP fixture receives the standard `session/new` MCP entry,
//! presents its ticket over the real scene socket, and inspects through the
//! same request path. Tickets are never written to the fixture log.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use lowpoly_modler_lib::acp::{
    AcpConfig, AcpEvent, AcpEventSink, AcpManager, AcpStatus, AgentProfile, ProfileConfig,
    OPENCODE_PROFILE_ID,
};
use lowpoly_modler_lib::mcp_setup::{
    McpSetupResult, ACP_ATTACH_TICKET_ENV, ACP_SERVER_NAME, COMPACT_PROFILE_ARGS,
};
use lowpoly_modler_lib::scene::{
    start_server, SceneConfig, SceneEvent, SceneEventSink, SceneManager, SceneReplyPayload,
    SceneRequestEvent,
};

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
            .join("acp-scene-ticket-tests")
            .join(id);
        std::fs::create_dir_all(&path).unwrap();
        Self(path)
    }

    fn log(&self) -> PathBuf {
        self.0.join("fixture.log")
    }

    fn socket(&self) -> PathBuf {
        // sockaddr_un is short on macOS; keep runtime sockets under /tmp.
        Path::new("/tmp")
            .join(format!(
                "lowpoly-acp-ticket-{}",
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

#[derive(Default)]
struct SceneSink {
    events: Mutex<Vec<SceneEvent>>,
    changed: Condvar,
}

impl SceneSink {
    fn wait_request(&self, timeout: Duration) -> Option<SceneRequestEvent> {
        let deadline = Instant::now() + timeout;
        let mut events = self.events.lock().unwrap();
        loop {
            if let Some(request) = events.iter().find_map(|event| match event {
                SceneEvent::Request { request } => Some(request.clone()),
                _ => None,
            }) {
                return Some(request);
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

    fn snapshot(&self) -> Vec<AcpEvent> {
        self.events.lock().unwrap().clone()
    }

    fn failure(&self) -> Option<String> {
        self.events
            .lock()
            .unwrap()
            .iter()
            .find_map(|event| match event {
                AcpEvent::Status {
                    status: AcpStatus::Failed,
                    error: Some(error),
                    ..
                } => Some(error.code.clone()),
                _ => None,
            })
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
    generation: u64,
    session_id: String,
}

fn harness(dir: &TestDir, scenario: &str, mode: &str) -> Harness {
    harness_with_mcp_args(dir, scenario, mode, Vec::new())
}

fn harness_with_mcp_args(
    dir: &TestDir,
    scenario: &str,
    mode: &str,
    mcp_args: Vec<String>,
) -> Harness {
    let scene = SceneManager::new(scene_config(&dir.socket()));
    let scene_sink = Arc::new(SceneSink::default());
    let snapshot = scene.register("main", 1, "Test project".to_owned(), scene_sink.clone());
    start_server(scene.clone()).unwrap();

    let mut config = AcpConfig::new(dir.0.clone());
    config.startup_timeout = Duration::from_secs(3);
    config.cancel_timeout = Duration::from_secs(2);
    config.permission_timeout = Duration::from_secs(2);
    config.scene = Some(scene.clone());
    config.mcp_setup = Arc::new(move || McpSetupResult::Ready {
        executable: "/opt/Lowpoly Modler.app/Contents/MacOS/modler-mcp".to_owned(),
        args: mcp_args.clone(),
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
                mode.to_owned(),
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
    manager.subscribe("main", snapshot.registration_id.clone(), 1, sink.clone());
    let session_id = manager
        .start(
            "main",
            &snapshot.registration_id,
            1,
            OPENCODE_PROFILE_ID,
            None,
            true,
        )
        .unwrap()
        .session_id;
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
        "ACP session did not become ready"
    );
    Harness {
        manager,
        scene,
        scene_sink,
        sink,
        registration_id: snapshot.registration_id,
        generation: 1,
        session_id,
    }
}

fn prompt_and_answer(harness: &Harness, revision: u64) {
    harness
        .manager
        .prompt(
            "main",
            &harness.registration_id,
            harness.generation,
            &harness.session_id,
            "inspect the scratch scene".to_owned(),
        )
        .unwrap();
    let request = harness
        .scene_sink
        .wait_request(Duration::from_secs(6))
        .expect("fixture did not forward a scene request");
    harness
        .scene
        .reply(
            "main",
            &harness.registration_id,
            harness.generation,
            &request.attachment_id,
            &request.request_id,
            SceneReplyPayload::Result {
                data: serde_json::Map::from_iter([(
                    "revision".to_owned(),
                    serde_json::Value::from(revision),
                )]),
            },
        )
        .unwrap();
    assert!(
        harness
            .sink
            .wait_until(Duration::from_secs(6), |events| events
                .iter()
                .any(|event| matches!(event, AcpEvent::TurnEnded { .. }))),
        "scene prompt did not finish"
    );
}

fn prompt_second_turn_and_answer(harness: &Harness) {
    let prompt = harness
        .manager
        .prompt(
            "main",
            &harness.registration_id,
            harness.generation,
            &harness.session_id,
            "inspect the scene again".to_owned(),
        )
        .unwrap();
    assert!(
        harness
            .sink
            .wait_until(Duration::from_secs(6), |events| events
                .iter()
                .any(|event| matches!(event, AcpEvent::Permission { .. }))),
        "second turn did not request permission"
    );
    let (permission_id, turn_id) = harness
        .sink
        .snapshot()
        .into_iter()
        .find_map(|event| match event {
            AcpEvent::Permission {
                permission_id,
                turn_id,
                ..
            } => Some((permission_id, turn_id)),
            _ => None,
        })
        .expect("permission event");
    assert_eq!(turn_id.as_deref(), Some(prompt.turn_id.as_str()));
    harness
        .manager
        .permission(
            "main",
            &harness.registration_id,
            harness.generation,
            &harness.session_id,
            turn_id.as_deref(),
            &permission_id,
            Some("allow-once"),
        )
        .unwrap();
    assert!(
        harness
            .sink
            .wait_until(Duration::from_secs(6), |events| events
                .iter()
                .filter(|event| matches!(event, AcpEvent::TurnEnded { .. }))
                .count()
                >= 2),
        "second prompt did not finish"
    );
}

fn logged_lines(dir: &TestDir) -> Vec<serde_json::Value> {
    std::fs::read_to_string(dir.log())
        .unwrap_or_default()
        .lines()
        .filter_map(|line| serde_json::from_str(line).ok())
        .collect()
}

fn scene_event(lines: &[serde_json::Value], name: &str) -> serde_json::Value {
    lines
        .iter()
        .find(|entry| entry["event"] == name)
        .unwrap_or_else(|| panic!("missing {name} event in {lines:?}"))
        .clone()
}

fn assert_scene_guidance(text: &str) {
    let lower = text.to_ascii_lowercase();
    assert!(
        text.len() <= 7_500,
        "scene guidance must stay significantly shortened, got {} bytes",
        text.len()
    );
    for marker in [
        "inspect_scene({query:{kind:\"summary\"}})",
        "scoped",
        "instead of a blanket",
        "full read",
        "kind:\"parts\"",
        "kind:\"faces\"",
        "fields",
        "nextcursor",
        "never guess ids",
        "counts only",
        "resolve the selected ids",
        "read-only",
        "baserevision",
        "kind:\"changes\"",
        "sincerevision",
        "generation",
        "resyncrequired",
        "changed generation",
        "never reuse cached rows or prior ids",
        "never cache across a project replacement",
        "get_modeling_reference",
        "reference is unavailable",
        "tool schemas and validation errors",
        "topic=primitives",
        "topic=query",
        "topic=examples",
        "topic=intent",
        "scale and palette",
        "silhouette before surface detail",
        "two views",
        "render early",
        "repetition and detail",
        "final contact and appearance checks",
        "make-face-paintable",
        "fill-face",
        "one undoable",
        "advanced fallback",
        "targeted review and correction loop",
        "important features",
        "small set of views",
        "correct one supported issue",
        "remeasure",
        "simple edits",
        "paint and animation survived",
        "incomplete or missing coverage",
        "numeric deltas never prove visual improvement",
        "specialist_review",
        "read-only reviewer",
        "owner roles",
        "the reviewer never writes",
        "weld-preview",
        "explicit authorization",
        "preview grants no authority",
        "never replay an interrupted destructive write",
        "bake_surface_normals",
        "posepolicy:\"rigid-rest\"",
        "keyed lineage",
        "stale-revision",
        "uncertain",
        "never automatically replay",
        "never replay the stale batch",
        "access is denied",
        "consent is missing",
        "scene is unavailable",
        "tell the user what blocked the request",
        "verify the result",
        "create_part",
        "assemble",
        "repeat",
        "style_parts",
        "build_assembly",
        "render_preview",
        "inspect_object",
        "review_model",
        "text-only",
        "includepreview:true",
        "capturebaseline",
        "compareto",
        "baselineid",
        "focusids",
        "detailpairs",
    ] {
        assert!(
            lower.contains(marker),
            "scene guidance missing marker: {marker}"
        );
    }
    assert!(
        !lower.contains("start each scene task with `inspect_scene({})`"),
        "scene guidance must not require a blanket full read"
    );
    assert!(
        !lower.contains("inspect the full scene with `inspect_scene({})`"),
        "paint guidance must not repeat full inspection"
    );
}

#[test]
fn lazy_acp_session_claims_the_standard_mcp_entry_after_ready() {
    let dir = TestDir::new("lazy");
    let harness = harness(&dir, "lazy", "normal");

    let lines = logged_lines(&dir);
    let session_new = lines
        .iter()
        .find(|entry| entry["method"] == "session/new")
        .expect("session/new logged");
    let server = &session_new["params"]["mcpServers"][0];
    assert_eq!(server["name"], ACP_SERVER_NAME);
    assert_eq!(
        server["command"],
        "/opt/Lowpoly Modler.app/Contents/MacOS/modler-mcp"
    );
    assert_eq!(server["args"], serde_json::json!([]));
    assert_eq!(server["env"][0]["name"], ACP_ATTACH_TICKET_ENV);
    assert_eq!(server["env"][0]["value"], "[redacted]");
    assert!(session_new["params"].get("systemPrompt").is_none());

    prompt_and_answer(&harness, 7);
    let lines = logged_lines(&dir);
    let prompt = lines
        .iter()
        .find(|entry| entry["event"] == "request" && entry["method"] == "session/prompt")
        .expect("prompt logged");
    assert_eq!(
        prompt["params"]["prompt"],
        serde_json::json!([
            { "type": "text", "text": "inspect the scratch scene" },
            {
                "type": "text",
                "text": include_str!("../src/acp/scene-instructions.md"),
                "annotations": { "audience": ["assistant"] },
            },
        ])
    );
    let injected = prompt["params"]["prompt"][1]["text"]
        .as_str()
        .expect("assistant-context text is present");
    assert_scene_guidance(injected);
    let scene = scene_event(&lines, "scene");
    assert_eq!(scene["params"]["state"], "approved");
    assert_eq!(scene["params"]["revision"], 7);
    assert_eq!(harness.scene.agent_ticket_count(), 0);

    harness
        .manager
        .stop(
            "main",
            &harness.registration_id,
            harness.generation,
            &harness.session_id,
        )
        .unwrap();
    assert!(harness
        .scene
        .snapshot("main", &harness.registration_id)
        .unwrap()
        .active_grant
        .is_none());
    harness.manager.shutdown();
    harness.scene.shutdown();
}

#[test]
fn in_app_compact_profile_args_reach_the_mcp_session_entry() {
    let dir = TestDir::new("compact-profile-args");
    let harness = harness_with_mcp_args(
        &dir,
        "lazy",
        "normal",
        COMPACT_PROFILE_ARGS
            .iter()
            .map(|arg| (*arg).to_owned())
            .collect(),
    );
    let lines = logged_lines(&dir);
    let session_new = lines
        .iter()
        .find(|entry| entry["method"] == "session/new")
        .expect("session/new logged");
    let server = &session_new["params"]["mcpServers"][0];
    assert_eq!(server["name"], ACP_SERVER_NAME);
    assert_eq!(
        server["args"],
        serde_json::json!(["--profile", "compact"]),
        "in-app ACP sessions launch the helper with the explicit compact catalog selection"
    );
    assert_eq!(server["env"][0]["value"], "[redacted]");
    harness
        .manager
        .stop(
            "main",
            &harness.registration_id,
            harness.generation,
            &harness.session_id,
        )
        .unwrap();
    harness.manager.shutdown();
    harness.scene.shutdown();
}

#[test]
fn in_app_compact_launch_aligns_the_appended_scene_prompt() {
    let dir = TestDir::new("compact-prompt");
    let harness = harness_with_mcp_args(
        &dir,
        "lazy",
        "system-prompt",
        COMPACT_PROFILE_ARGS
            .iter()
            .map(|arg| (*arg).to_owned())
            .collect(),
    );
    let lines = logged_lines(&dir);
    let session_new = lines
        .iter()
        .find(|entry| entry["method"] == "session/new")
        .expect("session/new logged");
    assert_eq!(
        session_new["params"]["mcpServers"][0]["args"],
        serde_json::json!(["--profile", "compact"])
    );
    assert_eq!(
        session_new["params"]["systemPrompt"],
        serde_json::json!({
            "mode": "append",
            "content": [{ "type": "text", "text": include_str!("../src/acp/scene-instructions.md") }],
        })
    );
    let injected = session_new["params"]["systemPrompt"]["content"][0]["text"]
        .as_str()
        .expect("appended system prompt text is present");
    assert_scene_guidance(injected);
    harness.manager.shutdown();
    harness.scene.shutdown();
}

#[test]
fn capable_agent_receives_scene_instructions_as_an_appended_system_prompt() {
    let dir = TestDir::new("system-prompt");
    let harness = harness(&dir, "lazy", "system-prompt");
    prompt_and_answer(&harness, 7);
    prompt_second_turn_and_answer(&harness);

    let lines = logged_lines(&dir);
    let session_new = lines
        .iter()
        .find(|entry| entry["method"] == "session/new")
        .expect("session/new logged");
    assert_eq!(
        session_new["params"]["systemPrompt"],
        serde_json::json!({
            "mode": "append",
            "content": [{ "type": "text", "text": include_str!("../src/acp/scene-instructions.md") }],
        })
    );
    let injected = session_new["params"]["systemPrompt"]["content"][0]["text"]
        .as_str()
        .expect("appended system prompt text is present");
    assert_scene_guidance(injected);
    let prompts: Vec<_> = lines
        .iter()
        .filter(|entry| entry["event"] == "request" && entry["method"] == "session/prompt")
        .collect();
    assert_eq!(prompts.len(), 2, "both turns logged");
    assert_eq!(
        prompts[0]["params"]["prompt"],
        serde_json::json!([{ "type": "text", "text": "inspect the scratch scene" }])
    );
    assert_eq!(
        prompts[1]["params"]["prompt"],
        serde_json::json!([{ "type": "text", "text": "inspect the scene again" }])
    );

    harness.manager.shutdown();
    harness.scene.shutdown();
}

#[test]
fn assistant_only_guidance_repeats_each_turn_across_history() {
    let dir = TestDir::new("assistant-repeat");
    let harness = harness(&dir, "lazy", "normal");
    prompt_and_answer(&harness, 7);
    prompt_second_turn_and_answer(&harness);

    let lines = logged_lines(&dir);
    let session_new = lines
        .iter()
        .find(|entry| entry["method"] == "session/new")
        .expect("session/new logged");
    assert!(session_new["params"].get("systemPrompt").is_none());
    let prompts: Vec<_> = lines
        .iter()
        .filter(|entry| entry["event"] == "request" && entry["method"] == "session/prompt")
        .collect();
    assert_eq!(prompts.len(), 2, "both turns logged");
    for (index, prompt) in prompts.iter().enumerate() {
        let content = prompt["params"]["prompt"]
            .as_array()
            .expect("prompt content array");
        assert_eq!(content.len(), 2, "turn {} prompt blocks", index + 1);
        assert_eq!(content[0]["type"], "text");
        assert_ne!(
            content[0]["text"],
            include_str!("../src/acp/scene-instructions.md"),
            "guidance must not masquerade as user text"
        );
        assert_eq!(
            content[1]["text"],
            include_str!("../src/acp/scene-instructions.md"),
            "every turn carries the guidance independently of compacted or resumed history"
        );
        assert_eq!(
            content[1]["annotations"]["audience"],
            serde_json::json!(["assistant"])
        );
        let injected = content[1]["text"]
            .as_str()
            .expect("assistant-context text is present");
        assert_scene_guidance(injected);
    }

    harness.manager.shutdown();
    harness.scene.shutdown();
}

#[test]
fn early_ticket_reports_starting_and_claims_after_session_new() {
    let dir = TestDir::new("early");
    let harness = harness(&dir, "early", "normal");
    let lines = logged_lines(&dir);
    let early = scene_event(&lines, "scene-early");
    assert_eq!(early["params"]["errorCode"], "agent-starting");
    assert_eq!(harness.scene.agent_ticket_count(), 1);

    prompt_and_answer(&harness, 8);
    let scene = scene_event(&logged_lines(&dir), "scene");
    assert_eq!(scene["params"]["state"], "approved");
    assert_eq!(scene["params"]["revision"], 8);
    harness.manager.shutdown();
    harness.scene.shutdown();
}

#[test]
fn replayed_ticket_fails_closed_after_the_first_claim() {
    let dir = TestDir::new("replay");
    let harness = harness(&dir, "replay", "normal");
    prompt_and_answer(&harness, 9);
    let scene = scene_event(&logged_lines(&dir), "scene");
    assert_eq!(scene["params"]["state"], "approved");
    assert_eq!(scene["params"]["replayCode"], "access-denied");
    harness.manager.shutdown();
    harness.scene.shutdown();
}

#[test]
fn start_without_project_consent_reserves_nothing() {
    let dir = TestDir::new("consent");
    let scene = SceneManager::new(scene_config(&dir.socket()));
    let scene_sink = Arc::new(SceneSink::default());
    let snapshot = scene.register("main", 1, "Test project".to_owned(), scene_sink);
    start_server(scene.clone()).unwrap();
    let mut config = AcpConfig::new(dir.0.clone());
    config.scene = Some(scene.clone());
    config.mcp_setup = Arc::new(|| McpSetupResult::Ready {
        executable: "/opt/Lowpoly Modler.app/Contents/MacOS/modler-mcp".to_owned(),
        args: Vec::new(),
        development: false,
    });
    let manager = AcpManager::new(
        config,
        ProfileConfig::explicit(vec![AgentProfile {
            id: OPENCODE_PROFILE_ID.to_owned(),
            display_name: "OpenCode".to_owned(),
            executable: fixture(),
            args: Vec::new(),
        }]),
    );
    manager.subscribe(
        "main",
        snapshot.registration_id.clone(),
        1,
        Arc::new(AcpSink::default()),
    );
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
    assert_eq!(scene.agent_ticket_count(), 0);
    assert!(
        !logged_lines(&dir)
            .iter()
            .any(|entry| entry["method"] == "session/new"),
        "denied access must not open a scene session"
    );
    manager.shutdown();
    scene.shutdown();
}

#[test]
fn failed_session_new_releases_the_reserved_ticket() {
    let dir = TestDir::new("failed-startup");
    let scene = SceneManager::new(scene_config(&dir.socket()));
    let scene_sink = Arc::new(SceneSink::default());
    let snapshot = scene.register("main", 1, "Test project".to_owned(), scene_sink);
    start_server(scene.clone()).unwrap();

    let mut config = AcpConfig::new(dir.0.clone());
    config.startup_timeout = Duration::from_secs(3);
    config.scene = Some(scene.clone());
    config.mcp_setup = Arc::new(|| McpSetupResult::Ready {
        executable: "/opt/Lowpoly Modler.app/Contents/MacOS/modler-mcp".to_owned(),
        args: Vec::new(),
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
                "session-fail".to_owned(),
                "--log".to_owned(),
                dir.log().to_string_lossy().into_owned(),
                "--scene".to_owned(),
                "lazy".to_owned(),
                "--scene-endpoint".to_owned(),
                dir.socket().to_string_lossy().into_owned(),
            ],
        }]),
    );
    let sink = Arc::new(AcpSink::default());
    manager.subscribe("main", snapshot.registration_id.clone(), 1, sink.clone());
    manager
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
                    status: AcpStatus::Failed,
                    ..
                }
            )
        ))
    );
    assert!(sink.failure().is_some());
    let deadline = Instant::now() + Duration::from_secs(3);
    while scene.agent_ticket_count() != 0 && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(scene.agent_ticket_count(), 0);
    assert!(scene
        .snapshot("main", &snapshot.registration_id)
        .unwrap()
        .active_grant
        .is_none());
    manager.shutdown();
    scene.shutdown();
}

#[test]
fn project_change_stops_the_agent_and_clears_its_grant() {
    let dir = TestDir::new("project-change");
    let harness = harness(&dir, "lazy", "normal");
    prompt_and_answer(&harness, 10);
    assert!(harness
        .scene
        .snapshot("main", &harness.registration_id)
        .unwrap()
        .active_grant
        .is_some());

    harness
        .scene
        .project_changed(
            "main",
            &harness.registration_id,
            2,
            "Replacement project".to_owned(),
        )
        .unwrap();
    harness.manager.project_changed("main", 2);
    assert!(harness.sink.wait_until(Duration::from_secs(6), |events| {
        events.iter().any(|event| {
            matches!(
                event,
                AcpEvent::Status {
                    status: AcpStatus::Stopped,
                    ..
                }
            )
        })
    }));
    assert_eq!(harness.scene.agent_ticket_count(), 0);
    assert!(harness
        .scene
        .snapshot("main", &harness.registration_id)
        .unwrap()
        .active_grant
        .is_none());
    harness.manager.shutdown();
    harness.scene.shutdown();
}
