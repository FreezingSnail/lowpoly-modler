use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use super::*;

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
            .join("acp-manager-tests")
            .join(id);
        std::fs::create_dir_all(&path).unwrap();
        Self(path)
    }
}

impl Drop for TestDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[derive(Default)]
struct Sink(Mutex<Vec<AcpEvent>>);

impl AcpEventSink for Sink {
    fn send(&self, event: &AcpEvent) -> Result<(), String> {
        self.0.lock().unwrap().push(event.clone());
        Ok(())
    }
}

fn manager(dir: &TestDir) -> AcpManager {
    let mut config = AcpConfig::new(dir.0.clone());
    config.startup_timeout = std::time::Duration::from_millis(300);
    config.cancel_timeout = std::time::Duration::from_millis(300);
    config.permission_timeout = std::time::Duration::from_millis(300);
    AcpManager::new(
        config,
        ProfileConfig::explicit(vec![AgentProfile::opencode(dir.0.join("missing-agent"))]),
    )
}

#[test]
fn subscribe_binds_registration_and_generation() {
    let dir = TestDir::new("subscribe");
    let manager = manager(&dir);
    let sink = Arc::new(Sink::default());
    let snapshot = manager.subscribe("main", "registration-1".to_owned(), 7, sink);
    assert_eq!(snapshot.registration_id, "registration-1");
    assert_eq!(snapshot.project_generation, 7);

    let error = manager
        .prompt(
            "main",
            "registration-1",
            8,
            "acp-session-1",
            "hello".to_owned(),
        )
        .unwrap_err();
    assert_eq!(error.code, "stale_generation");
}

#[test]
fn missing_executable_is_actionable_before_spawn() {
    let dir = TestDir::new("missing");
    let manager = manager(&dir);
    manager.subscribe(
        "main",
        "registration-1".to_owned(),
        1,
        Arc::new(Sink::default()),
    );
    let error = manager
        .start("main", "registration-1", 1, OPENCODE_PROFILE_ID, None, true)
        .unwrap_err();
    assert_eq!(error.code, "missing_executable");
    assert!(error.message.contains("OpenCode"));
}

#[test]
fn wrong_registration_and_window_are_rejected() {
    let dir = TestDir::new("wrong");
    let manager = manager(&dir);
    manager.subscribe(
        "main",
        "registration-1".to_owned(),
        1,
        Arc::new(Sink::default()),
    );
    manager.subscribe(
        "other",
        "registration-2".to_owned(),
        1,
        Arc::new(Sink::default()),
    );

    let error = manager
        .prompt("main", "registration-2", 1, "acp-session-1", "x".to_owned())
        .unwrap_err();
    assert_eq!(error.code, "wrong_registration");

    let error = manager
        .prompt(
            "other",
            "registration-2",
            1,
            "acp-session-1",
            "x".to_owned(),
        )
        .unwrap_err();
    assert_eq!(error.code, "unknown_session");
}

#[test]
fn project_change_invalidates_binding() {
    let dir = TestDir::new("project");
    let manager = manager(&dir);
    manager.subscribe(
        "main",
        "registration-1".to_owned(),
        1,
        Arc::new(Sink::default()),
    );
    manager.project_changed("main", 2);
    let error = manager
        .prompt("main", "registration-1", 1, "acp-session-1", "x".to_owned())
        .unwrap_err();
    assert_eq!(error.code, "not_subscribed");
}
