//! Lifecycle tests against the independent scripted ACP fixture.
//!
//! These tests never invoke a model. They exercise the real SDK connection,
//! process launch, ordered stream and failure mapping.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use lowpoly_modler_lib::acp::{
    AcpConfig, AcpError, AcpEvent, AcpEventSink, AcpManager, AcpStatus, AgentProfile,
    ProfileConfig, OPENCODE_PROFILE_ID,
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
            .join("acp-lifecycle-tests")
            .join(id);
        std::fs::create_dir_all(&path).unwrap();
        Self(path)
    }

    fn log(&self) -> PathBuf {
        self.0.join("fixture.log")
    }
}

impl Drop for TestDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[derive(Default)]
struct Sink {
    events: Mutex<Vec<AcpEvent>>,
    changed: Condvar,
}

impl Sink {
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
            let remaining = deadline.saturating_duration_since(now);
            let (next, result) = self.changed.wait_timeout(events, remaining).unwrap();
            events = next;
            if result.timed_out() {
                return predicate(&events);
            }
        }
        true
    }
}

impl AcpEventSink for Sink {
    fn send(&self, event: &AcpEvent) -> Result<(), String> {
        self.events.lock().unwrap().push(event.clone());
        self.changed.notify_all();
        Ok(())
    }
}

fn fixture() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_acp-fixture"))
}

fn mode_manager(dir: &TestDir, mode: &str) -> AcpManager {
    mode_manager_with(dir, mode, Duration::from_secs(3))
}

fn mode_manager_with(dir: &TestDir, mode: &str, permission_timeout: Duration) -> AcpManager {
    let mut config = AcpConfig::new(dir.0.clone());
    config.startup_timeout = Duration::from_secs(2);
    config.cancel_timeout = Duration::from_secs(2);
    config.permission_timeout = permission_timeout;
    AcpManager::new(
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
            ],
        }]),
    )
}

fn subscribe(manager: &AcpManager, label: &str, registration: &str, generation: u64) -> Arc<Sink> {
    let sink = Arc::new(Sink::default());
    manager.subscribe(label, registration.to_owned(), generation, sink.clone());
    sink
}

fn start(manager: &AcpManager, label: &str, registration: &str, generation: u64) -> String {
    manager
        .start(
            label,
            registration,
            generation,
            OPENCODE_PROFILE_ID,
            None,
            true,
        )
        .unwrap()
        .session_id
}

fn wait_status(sink: &Sink, status: AcpStatus) -> bool {
    sink.wait_until(Duration::from_secs(6), |events| {
        events.iter().any(
            |event| matches!(event, AcpEvent::Status { status: current, .. } if *current == status),
        )
    })
}

fn wait_failure(sink: &Sink) -> Option<AcpError> {
    sink.wait_until(Duration::from_secs(6), |events| {
        events.iter().any(|event| {
            matches!(
                event,
                AcpEvent::Status {
                    status: AcpStatus::Failed,
                    ..
                }
            )
        })
    });
    sink.events().into_iter().find_map(|event| match event {
        AcpEvent::Status {
            status: AcpStatus::Failed,
            error,
            ..
        } => error.map(|error| AcpError {
            code: error.code,
            message: error.message,
        }),
        _ => None,
    })
}

fn wait_permission(sink: &Sink) -> Option<(String, Option<String>, Vec<String>)> {
    sink.wait_until(Duration::from_secs(6), |events| {
        events
            .iter()
            .any(|event| matches!(event, AcpEvent::Permission { .. }))
    });
    sink.events().into_iter().find_map(|event| match event {
        AcpEvent::Permission {
            permission_id,
            turn_id,
            options,
            ..
        } => Some((
            permission_id,
            turn_id,
            options.into_iter().map(|option| option.option_id).collect(),
        )),
        _ => None,
    })
}

fn wait_turn_end(sink: &Sink) -> Option<String> {
    sink.wait_until(Duration::from_secs(6), |events| {
        events
            .iter()
            .any(|event| matches!(event, AcpEvent::TurnEnded { .. }))
    });
    sink.events().into_iter().find_map(|event| match event {
        AcpEvent::TurnEnded { stop_reason, .. } => Some(stop_reason),
        _ => None,
    })
}

fn process_alive(pid: u32) -> bool {
    std::process::Command::new("kill")
        .args(["-0", &pid.to_string()])
        .stderr(std::process::Stdio::null())
        .status()
        .map(|status| status.success())
        .unwrap_or(false)
}

fn logged_lines(dir: &TestDir) -> Vec<serde_json::Value> {
    let text = std::fs::read_to_string(dir.log()).unwrap_or_default();
    text.lines()
        .filter_map(|line| serde_json::from_str(line).ok())
        .collect()
}

#[test]
fn normal_lifecycle_streams_in_order_and_preserves_option_ids() {
    let dir = TestDir::new("normal");
    let manager = mode_manager(&dir, "normal");
    let sink = subscribe(&manager, "main", "registration-main", 3);
    let session = start(&manager, "main", "registration-main", 3);
    assert!(wait_status(&sink, AcpStatus::Ready));

    let prompt = manager
        .prompt(
            "main",
            "registration-main",
            3,
            &session,
            "say hello".to_owned(),
        )
        .unwrap();

    // A second prompt is rejected while this one is active.
    let second = manager
        .prompt("main", "registration-main", 3, &session, "again".to_owned())
        .unwrap_err();
    assert_eq!(second.code, "prompt_in_progress");

    let (permission_id, turn_id, options) = wait_permission(&sink).expect("permission event");
    assert_eq!(turn_id.as_deref(), Some(prompt.turn_id.as_str()));
    assert_eq!(options, vec!["allow-once", "reject-once"]);

    // A stale or foreign reply cannot be applied.
    let mismatch = manager
        .permission(
            "main",
            "registration-main",
            3,
            &session,
            turn_id.as_deref(),
            "permission-does-not-exist",
            Some("allow-once"),
        )
        .unwrap_err();
    assert_eq!(mismatch.code, "permission_mismatch");
    let stale = manager
        .permission(
            "main",
            "registration-main",
            3,
            &session,
            Some("turn-does-not-match"),
            &permission_id,
            Some("allow-once"),
        )
        .unwrap_err();
    assert_eq!(stale.code, "stale_permission");

    manager
        .permission(
            "main",
            "registration-main",
            3,
            &session,
            turn_id.as_deref(),
            &permission_id,
            Some("allow-once"),
        )
        .unwrap();

    let duplicate = manager
        .permission(
            "main",
            "registration-main",
            3,
            &session,
            turn_id.as_deref(),
            &permission_id,
            Some("allow-once"),
        )
        .unwrap_err();
    assert_eq!(duplicate.code, "permission_not_pending");

    assert_eq!(wait_turn_end(&sink).as_deref(), Some("endTurn"));
    let events = sink.events();
    let sequences: Vec<u64> = events.iter().map(AcpEvent::seq).collect();
    assert!(
        sequences.windows(2).all(|pair| pair[0] < pair[1]),
        "event sequence must be strictly ordered: {sequences:?}"
    );
    let messages: Vec<_> = events
        .iter()
        .filter_map(|event| match event {
            AcpEvent::Message { text, .. } => Some(text.clone()),
            _ => None,
        })
        .collect();
    let hello = messages.iter().position(|text| text == "Hel").unwrap();
    let lo = messages.iter().position(|text| text == "lo").unwrap();
    let done = messages.iter().position(|text| text == "Done").unwrap();
    assert!(hello < lo && lo < done, "ordered chunks: {messages:?}");

    let tool_statuses: Vec<_> = events
        .iter()
        .filter_map(|event| match event {
            AcpEvent::ToolCall { tool_call, .. } if tool_call.tool_call_id == "tool-1" => {
                Some(tool_call.status.clone().unwrap_or_default())
            }
            _ => None,
        })
        .collect();
    assert_eq!(tool_statuses.last().map(String::as_str), Some("completed"));

    let log = logged_lines(&dir);
    let session_new = log
        .iter()
        .find(|entry| entry["method"] == "session/new")
        .expect("session/new logged");
    let cwd = session_new["params"]["cwd"].as_str().unwrap();
    assert!(Path::new(cwd).is_absolute());
    assert_eq!(Path::new(cwd), dir.0.as_path());
    assert_eq!(session_new["params"]["mcpServers"], serde_json::json!([]));
    let prompt_entry = log
        .iter()
        .find(|entry| entry["method"] == "session/prompt")
        .expect("prompt logged");
    assert_eq!(
        prompt_entry["params"]["prompt"],
        serde_json::json!([{ "type": "text", "text": "say hello" }])
    );
    let permission_reply = log
        .iter()
        .find(|entry| entry["id"] == 900 && entry["params"]["outcome"].is_object())
        .expect("permission reply logged");
    assert_eq!(
        permission_reply["params"]["outcome"]["optionId"],
        "allow-once"
    );

    manager
        .stop("main", "registration-main", 3, &session)
        .unwrap();
    assert!(wait_status(&sink, AcpStatus::Stopped));
    // Stop is idempotent after completion.
    manager
        .stop("main", "registration-main", 3, &session)
        .unwrap();
    manager.shutdown();
}

#[test]
fn cancellation_sends_session_cancel_and_waits_for_prompt_result() {
    let dir = TestDir::new("cancel");
    let manager = mode_manager(&dir, "cancel");
    let sink = subscribe(&manager, "main", "registration-main", 1);
    let session = start(&manager, "main", "registration-main", 1);
    assert!(wait_status(&sink, AcpStatus::Ready));
    let prompt = manager
        .prompt("main", "registration-main", 1, &session, "work".to_owned())
        .unwrap();
    assert!(sink.wait_until(Duration::from_secs(6), |events| {
        events
            .iter()
            .any(|event| matches!(event, AcpEvent::Message { text, .. } if text == "Working"))
    }));

    manager
        .cancel("main", "registration-main", 1, &session, &prompt.turn_id)
        .unwrap();
    assert_eq!(wait_turn_end(&sink).as_deref(), Some("cancelled"));
    assert!(wait_status(&sink, AcpStatus::Ready));
    assert!(sink.events().iter().any(|event| matches!(
        event,
        AcpEvent::Status {
            status: AcpStatus::Cancelling,
            ..
        }
    )));
    assert!(logged_lines(&dir)
        .iter()
        .any(|entry| entry["method"] == "session/cancel"));
    manager.shutdown();
}

#[test]
fn permission_timeout_resolves_with_the_cancelled_outcome() {
    let dir = TestDir::new("permission-timeout");
    let manager = mode_manager_with(&dir, "normal", Duration::from_millis(100));
    let sink = subscribe(&manager, "main", "registration-main", 1);
    let session = start(&manager, "main", "registration-main", 1);
    assert!(wait_status(&sink, AcpStatus::Ready));
    manager
        .prompt(
            "main",
            "registration-main",
            1,
            &session,
            "timeout".to_owned(),
        )
        .unwrap();
    let (permission_id, turn_id, _) = wait_permission(&sink).expect("permission");
    assert_eq!(wait_turn_end(&sink).as_deref(), Some("endTurn"));
    let log = logged_lines(&dir);
    let reply = log
        .iter()
        .find(|entry| entry["id"] == 900 && entry["params"]["outcome"].is_object())
        .expect("permission reply");
    assert_eq!(reply["params"]["outcome"]["outcome"], "cancelled");
    let stale = manager
        .permission(
            "main",
            "registration-main",
            1,
            &session,
            turn_id.as_deref(),
            &permission_id,
            Some("allow-once"),
        )
        .unwrap_err();
    assert_eq!(stale.code, "permission_not_pending");
    manager.shutdown();
}

#[test]
fn permission_from_another_window_is_rejected() {
    let dir = TestDir::new("foreign-permission");
    let manager = mode_manager(&dir, "normal");
    let main = subscribe(&manager, "main", "registration-main", 1);
    let _other = subscribe(&manager, "other", "registration-other", 1);
    let session = start(&manager, "main", "registration-main", 1);
    assert!(wait_status(&main, AcpStatus::Ready));
    manager
        .prompt("main", "registration-main", 1, &session, "hello".to_owned())
        .unwrap();
    let (permission_id, turn_id, _) = wait_permission(&main).expect("permission");
    let error = manager
        .permission(
            "other",
            "registration-other",
            1,
            &session,
            turn_id.as_deref(),
            &permission_id,
            Some("allow-once"),
        )
        .unwrap_err();
    assert_eq!(error.code, "wrong_window");
    manager
        .permission(
            "main",
            "registration-main",
            1,
            &session,
            turn_id.as_deref(),
            &permission_id,
            Some("allow-once"),
        )
        .unwrap();
    manager.shutdown();
}

#[test]
fn failure_modes_are_actionable() {
    let cases = [
        ("auth-required", "auth_required"),
        ("unsupported-version", "unsupported_version"),
        ("failed-startup", "agent_exited"),
        ("early-eof", "agent_exited"),
        ("silent", "startup_timeout"),
        ("malformed-stdout", "invalid_output"),
    ];
    for (mode, code) in cases {
        let dir = TestDir::new(mode);
        let manager = mode_manager(&dir, mode);
        let sink = subscribe(&manager, "main", "registration-main", 1);
        let _session = start(&manager, "main", "registration-main", 1);
        let failure = wait_failure(&sink).unwrap_or_else(|| panic!("{mode} did not fail"));
        assert_eq!(failure.code, code, "{mode}: {failure:?}");
        if mode == "auth-required" {
            assert!(failure.message.contains("OpenCode"));
            assert!(failure.message.contains("authentication"));
        }
        manager.shutdown();
    }
}

#[test]
fn stop_reaps_the_child_owned_by_this_session() {
    let dir = TestDir::new("reap");
    let manager = mode_manager(&dir, "cancel");
    let sink = subscribe(&manager, "main", "registration-main", 1);
    let session = start(&manager, "main", "registration-main", 1);
    assert!(wait_status(&sink, AcpStatus::Ready));
    assert!(sink.wait_until(Duration::from_secs(3), |_| {
        logged_lines(&dir)
            .iter()
            .any(|entry| entry["event"] == "startup")
    }));
    let pid = logged_lines(&dir)
        .iter()
        .find(|entry| entry["event"] == "startup")
        .and_then(|entry| entry["params"]["pid"].as_u64())
        .expect("fixture pid") as u32;
    assert!(process_alive(pid));

    manager
        .stop("main", "registration-main", 1, &session)
        .unwrap();
    assert!(wait_status(&sink, AcpStatus::Stopped));
    let deadline = Instant::now() + Duration::from_secs(4);
    while process_alive(pid) && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(25));
    }
    assert!(!process_alive(pid), "child pid {pid} was not reaped");
    manager.shutdown();
}

#[test]
fn dropped_permission_invalidates_pending_reply() {
    let dir = TestDir::new("dropped-permission");
    let manager = mode_manager(&dir, "dropped-permission");
    let sink = subscribe(&manager, "main", "registration-main", 1);
    let session = start(&manager, "main", "registration-main", 1);
    assert!(wait_status(&sink, AcpStatus::Ready));
    manager
        .prompt("main", "registration-main", 1, &session, "hello".to_owned())
        .unwrap();
    let (permission_id, turn_id, _) = wait_permission(&sink).expect("permission");
    let failure = wait_failure(&sink).expect("dropped child failure");
    assert_eq!(failure.code, "agent_exited", "{failure:?}");
    let stale = manager
        .permission(
            "main",
            "registration-main",
            1,
            &session,
            turn_id.as_deref(),
            &permission_id,
            Some("allow-once"),
        )
        .unwrap_err();
    assert!(
        ["permission_not_pending", "session_ended", "unknown_session"]
            .contains(&stale.code.as_str()),
        "{stale:?}"
    );
    manager.shutdown();
}

#[test]
fn project_change_invalidates_a_pending_permission() {
    let dir = TestDir::new("project-permission");
    let manager = mode_manager(&dir, "normal");
    let sink = subscribe(&manager, "main", "registration-main", 1);
    let session = start(&manager, "main", "registration-main", 1);
    assert!(wait_status(&sink, AcpStatus::Ready));
    manager
        .prompt(
            "main",
            "registration-main",
            1,
            &session,
            "needs permission".to_owned(),
        )
        .unwrap();
    let (permission_id, turn_id, _) = wait_permission(&sink).expect("permission");
    manager.project_changed("main", 2);
    assert!(wait_status(&sink, AcpStatus::Stopped));
    let error = manager
        .permission(
            "main",
            "registration-main",
            2,
            &session,
            turn_id.as_deref(),
            &permission_id,
            Some("allow-once"),
        )
        .unwrap_err();
    assert_eq!(error.code, "not_subscribed");
    manager.shutdown();
}

#[test]
fn project_change_stops_only_the_matching_window() {
    let dir = TestDir::new("project-change");
    let manager = mode_manager(&dir, "cancel");
    let main = subscribe(&manager, "main", "registration-main", 1);
    let other = subscribe(&manager, "other", "registration-other", 1);
    let main_session = start(&manager, "main", "registration-main", 1);
    let other_session = start(&manager, "other", "registration-other", 1);
    assert!(wait_status(&main, AcpStatus::Ready));
    assert!(wait_status(&other, AcpStatus::Ready));

    manager.project_changed("main", 2);
    assert!(wait_status(&main, AcpStatus::Stopped));
    let error = manager
        .prompt(
            "main",
            "registration-main",
            2,
            &main_session,
            "after".to_owned(),
        )
        .unwrap_err();
    assert_eq!(error.code, "not_subscribed");

    manager
        .prompt(
            "other",
            "registration-other",
            1,
            &other_session,
            "still alive".to_owned(),
        )
        .unwrap();
    manager.window_destroyed("other");
    assert!(wait_status(&other, AcpStatus::Stopped));
    let error = manager
        .prompt(
            "other",
            "registration-other",
            1,
            &other_session,
            "after close".to_owned(),
        )
        .unwrap_err();
    assert_eq!(error.code, "not_subscribed");
    manager.shutdown();
}
