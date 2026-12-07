//! End-to-end smoke: the real stdio MCP command, the real Unix socket, normal
//! approval routing and a synthetic renderer. This deliberately uses no
//! test-only production command: approval goes through the same manager method
//! the desktop commands call.

use std::io::{BufRead, BufReader, Read, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use modler_scene_ipc::endpoint::effective_uid;
use serde_json::{json, Value};

use super::*;

static COUNTER: AtomicU64 = AtomicU64::new(0);

struct Fixture {
    dir: PathBuf,
    path: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let base = PathBuf::from("/tmp/modler-scene-smoke");
        std::fs::create_dir_all(&base).unwrap();
        let dir = base.join(format!(
            "u{}-{}",
            effective_uid(),
            COUNTER.fetch_add(1, Ordering::SeqCst)
        ));
        modler_scene_ipc::endpoint::ensure_private_dir(&dir).unwrap();
        let path = dir.join("scene-v1.sock");
        Self { dir, path }
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

#[derive(Clone)]
struct FakeScene {
    revision: u64,
    has_part: bool,
}

impl FakeScene {
    fn inspection(&self) -> Value {
        let parts = if self.has_part {
            json!([{
                "id": "part-sign",
                "name": "Sign",
                "parentGroupId": null,
                "position": { "x": 0.0, "y": 1.0, "z": 0.0 },
                "rotation": { "x": 0.0, "y": 0.0, "z": 0.0, "w": 1.0 },
                "scale": { "x": 1.0, "y": 1.0, "z": 1.0 },
                "pivot": { "x": 0.0, "y": 0.0, "z": 0.0 }
            }])
        } else {
            json!([])
        };
        json!({
            "revision": self.revision,
            "selection": { "partIds": [], "groupIds": [], "faceIds": [] },
            "groups": [],
            "parts": parts,
            "faces": []
        })
    }
}

#[derive(Default)]
struct Sink {
    requests: Mutex<Vec<SceneRequestEvent>>,
    states: Mutex<Vec<SceneStateSnapshot>>,
}

impl SceneEventSink for Sink {
    fn send(&self, event: &SceneEvent) -> Result<(), String> {
        match event {
            SceneEvent::Request { request } => self.requests.lock().unwrap().push(request.clone()),
            SceneEvent::State { state } => self.states.lock().unwrap().push(state.clone()),
        }
        Ok(())
    }
}

fn spawn_renderer(
    manager: SceneManager,
    registration_id: String,
    sink: Arc<Sink>,
    scene: Arc<Mutex<FakeScene>>,
    suppress_apply: Arc<AtomicBool>,
    stop: Arc<AtomicBool>,
) -> std::thread::JoinHandle<()> {
    std::thread::spawn(move || {
        while !stop.load(Ordering::SeqCst) {
            let request = {
                let mut requests = sink.requests.lock().unwrap();
                if requests.is_empty() {
                    None
                } else {
                    Some(requests.remove(0))
                }
            };
            let Some(request) = request else {
                std::thread::sleep(Duration::from_millis(5));
                continue;
            };

            let result = match request.action {
                RequestAction::Inspect => {
                    let data = scene.lock().unwrap().inspection();
                    SceneReplyPayload::Result {
                        data: data.as_object().unwrap().clone(),
                    }
                }
                RequestAction::Apply if suppress_apply.load(Ordering::SeqCst) => continue,
                RequestAction::Apply => {
                    let mut scene = scene.lock().unwrap();
                    scene.revision += 1;
                    scene.has_part = true;
                    SceneReplyPayload::Result {
                        data: json!({
                            "ok": true,
                            "revision": scene.revision,
                            "affected": { "partIds": ["part-sign"], "faceIds": [] },
                            "label": null
                        })
                        .as_object()
                        .unwrap()
                        .clone(),
                    }
                }
            };
            let _ = manager.reply("main", &registration_id, 1, &request.request_id, result);
        }
    })
}

struct Mcp {
    child: Child,
    stdin: Option<ChildStdin>,
    stdout: BufReader<ChildStdout>,
    stderr: Option<std::process::ChildStderr>,
    next_id: u64,
}

impl Mcp {
    fn spawn(endpoint: &std::path::Path) -> Self {
        let binary = mcp_binary();
        let mut child = Command::new(binary)
            .env("MODLER_SCENE_SOCKET", endpoint)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("modler-mcp should start");
        let stdin = child.stdin.take().unwrap();
        let stdout = BufReader::new(child.stdout.take().unwrap());
        let stderr = child.stderr.take().unwrap();
        Self {
            child,
            stdin: Some(stdin),
            stdout,
            stderr: Some(stderr),
            next_id: 1,
        }
    }

    fn request(&mut self, method: &str, params: Value) -> Value {
        let id = self.next_id;
        self.next_id += 1;
        let message = json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params});
        {
            let stdin = self.stdin.as_mut().unwrap();
            serde_json::to_writer(&mut *stdin, &message).unwrap();
            stdin.write_all(b"\n").unwrap();
            stdin.flush().unwrap();
        }
        loop {
            let mut line = String::new();
            assert!(self.stdout.read_line(&mut line).unwrap() > 0, "MCP exited");
            let value: Value = serde_json::from_str(line.trim()).unwrap();
            if value.get("id") == Some(&json!(id)) {
                return value;
            }
        }
    }

    fn initialize(&mut self) {
        self.request(
            "initialize",
            json!({
                "protocolVersion": "2025-11-25",
                "capabilities": {},
                "clientInfo": { "name": "scene-smoke", "version": "0.0.0" }
            }),
        );
        let note = json!({"jsonrpc": "2.0", "method": "notifications/initialized", "params": {}});
        let stdin = self.stdin.as_mut().unwrap();
        serde_json::to_writer(&mut *stdin, &note).unwrap();
        stdin.write_all(b"\n").unwrap();
        stdin.flush().unwrap();
    }

    fn call(&mut self, name: &str, arguments: Value) -> Value {
        self.request(
            "tools/call",
            json!({ "name": name, "arguments": arguments }),
        )["result"]
            .clone()
    }

    fn finish(mut self) {
        drop(self.stdin.take());
        let mut remaining = String::new();
        self.stdout.read_to_string(&mut remaining).unwrap();
        let status = self.child.wait().unwrap();
        let mut stderr = String::new();
        self.stderr
            .take()
            .unwrap()
            .read_to_string(&mut stderr)
            .unwrap();
        assert!(status.success(), "modler-mcp failed: {stderr}");
    }
}

fn mcp_binary() -> PathBuf {
    let current = std::env::current_exe().unwrap();
    let deps = current.parent().unwrap();
    let debug = deps.parent().unwrap();
    let binary = debug.join("modler-mcp");
    assert!(
        binary.exists(),
        "build the real MCP binary first: cargo build -p modler-mcp"
    );
    binary
}

fn config(path: &std::path::Path) -> SceneConfig {
    SceneConfig {
        endpoint: path.to_path_buf(),
        hello_timeout: Duration::from_millis(500),
        pending_timeout: Duration::from_secs(3),
        call_timeout: Duration::from_millis(300),
        max_pending: 8,
        agent_ticket_timeout: Duration::from_secs(60),
    }
}

fn wait_for_pending(manager: &SceneManager, registration_id: &str) -> String {
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        if let Ok(snapshot) = manager.snapshot("main", registration_id) {
            if let Some(pending) = snapshot.pending.first() {
                return pending.attachment_id.clone();
            }
        }
        assert!(Instant::now() < deadline, "no pending attachment appeared");
        std::thread::sleep(Duration::from_millis(10));
    }
}

fn grant_id(manager: &SceneManager, registration_id: &str) -> String {
    manager
        .snapshot("main", registration_id)
        .unwrap()
        .active_grant
        .expect("approved grant")
        .grant_id
}

#[test]
fn real_stdio_mcp_edits_the_approved_desktop_project_and_sees_undo() {
    let fixture = Fixture::new();
    let manager = SceneManager::new(config(&fixture.path));
    let sink = Arc::new(Sink::default());
    let initial = manager.register("main", 1, "Smoke".to_owned(), sink.clone());
    start_server(manager.clone()).unwrap();
    use std::os::unix::fs::FileTypeExt;
    assert!(std::fs::symlink_metadata(&fixture.path)
        .unwrap()
        .file_type()
        .is_socket());

    let scene = Arc::new(Mutex::new(FakeScene {
        revision: 7,
        has_part: true,
    }));
    let suppress_apply = Arc::new(AtomicBool::new(false));
    let stop = Arc::new(AtomicBool::new(false));
    let renderer = spawn_renderer(
        manager.clone(),
        initial.registration_id.clone(),
        sink.clone(),
        scene.clone(),
        suppress_apply.clone(),
        stop.clone(),
    );

    let mut mcp = Mcp::spawn(&fixture.path);
    mcp.initialize();

    let first = mcp.call("inspect_scene", json!({}));
    assert_eq!(first["isError"], true);
    assert_eq!(first["structuredContent"]["code"], codes::APPROVAL_REQUIRED);

    let attachment = wait_for_pending(&manager, &initial.registration_id);
    manager
        .approval("main", &initial.registration_id, 1, &attachment, true)
        .unwrap();

    let inspected = mcp.call("inspect_scene", json!({}));
    assert_eq!(inspected["isError"], false);
    assert_eq!(inspected["structuredContent"]["revision"], 7);

    let applied = mcp.call(
        "apply_edits",
        json!({
            "dslVersion": 1,
            "baseRevision": 7,
            "label": "smoke",
            "commands": [{
                "type": "add-part",
                "primitive": "box",
                "position": { "x": 0, "y": 0, "z": 0 }
            }]
        }),
    );
    assert_eq!(applied["isError"], false);
    assert_eq!(applied["structuredContent"]["revision"], 8);

    let after_edit = mcp.call("inspect_scene", json!({}));
    assert_eq!(after_edit["structuredContent"]["revision"], 8);

    // Simulate one human Undo: the editor restores the original document but
    // advances the revision identity, exactly like EditorSession.undo().
    {
        let mut scene = scene.lock().unwrap();
        scene.revision += 1;
        scene.has_part = false;
    }
    let after_undo = mcp.call("inspect_scene", json!({}));
    assert_eq!(after_undo["structuredContent"]["revision"], 9);
    assert_eq!(after_undo["structuredContent"]["parts"], json!([]));

    // Revoke and verify a denied connection closes without reopening a prompt.
    let grant = grant_id(&manager, &initial.registration_id);
    manager
        .revoke("main", &initial.registration_id, 1, &grant)
        .unwrap();
    mcp.finish();

    let mut denied = Mcp::spawn(&fixture.path);
    denied.initialize();
    let pending = denied.call("inspect_scene", json!({}));
    assert_eq!(
        pending["structuredContent"]["code"],
        codes::APPROVAL_REQUIRED
    );
    let second_attachment = wait_for_pending(&manager, &initial.registration_id);
    manager
        .approval(
            "main",
            &initial.registration_id,
            1,
            &second_attachment,
            false,
        )
        .unwrap();
    let denied_result = denied.call("inspect_scene", json!({}));
    assert_eq!(denied_result["isError"], true);
    let denied_code = denied_result["structuredContent"]["code"].as_str().unwrap();
    assert!(
        denied_code == codes::ACCESS_DENIED || denied_code == codes::SESSION_ENDED,
        "unexpected denied code {denied_code}"
    );
    denied.finish();

    // A lost edit result becomes edit-outcome-unknown, then a successful
    // inspection clears the attachment for later edits.
    let mut lost = Mcp::spawn(&fixture.path);
    lost.initialize();
    let _ = lost.call("inspect_scene", json!({}));
    let third_attachment = wait_for_pending(&manager, &initial.registration_id);
    manager
        .approval("main", &initial.registration_id, 1, &third_attachment, true)
        .unwrap();
    suppress_apply.store(true, Ordering::SeqCst);
    let unknown = lost.call(
        "apply_edits",
        json!({
            "dslVersion": 1,
            "baseRevision": 9,
            "commands": [{
                "type": "resize-part",
                "partId": "part-sign",
                "axis": "y",
                "factor": 1.1
            }]
        }),
    );
    assert_eq!(unknown["isError"], true);
    assert_eq!(
        unknown["structuredContent"]["code"],
        codes::EDIT_OUTCOME_UNKNOWN
    );
    suppress_apply.store(false, Ordering::SeqCst);
    let recovered = lost.call("inspect_scene", json!({}));
    assert_eq!(recovered["isError"], false);
    lost.finish();

    stop.store(true, Ordering::SeqCst);
    renderer.join().unwrap();
    manager.shutdown();
}
