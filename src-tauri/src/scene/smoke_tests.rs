//! Runs the real stdio MCP helper through the desktop scene socket and a
//! synthetic renderer.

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
                RequestAction::Render
                | RequestAction::Export
                | RequestAction::SaveProject
                | RequestAction::SnapshotProject
                | RequestAction::NewProject
                | RequestAction::OpenProject
                | RequestAction::ImportModel
                | RequestAction::BakeNormals
                | RequestAction::InsertComponent
                | RequestAction::CameraView
                | RequestAction::GeneratedComponent
                | RequestAction::AssignNormalMap => continue,
            };
            let _ = manager.reply(
                "main",
                &registration_id,
                1,
                &request.attachment_id,
                &request.request_id,
                result,
            );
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
        let mut result = self.request(
            "tools/call",
            json!({ "name": name, "arguments": arguments }),
        )["result"]
            .clone();
        if name == "inspect_scene" && result["isError"] == false {
            // inspect_scene success is TOON 4.4 text-only: no structuredContent.
            // Assert the wire contract, then decode the text via the official
            // reader into a test-local structuredContent view for assertions.
            assert!(
                result.get("structuredContent").is_none(),
                "inspect_scene success must not carry structuredContent: {result}"
            );
            let content = result["content"].as_array().expect("content array");
            assert_eq!(content.len(), 1, "inspect_scene must emit one text block");
            assert_eq!(content[0]["type"], "text");
            let text = content[0]["text"].as_str().expect("text content");
            assert!(
                text.starts_with("# TOON 4.4\n"),
                "inspect_scene text must be a TOON 4.4 document: {text}"
            );
            result["structuredContent"] = decode_inspection_text(text);
        }
        result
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

fn decode_inspection_text(text: &str) -> Value {
    let mut decoder = Command::new("node")
        .current_dir(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(".."))
        .args([
            "--input-type=module",
            "-e",
            r#"
                import { inspectionData } from './scripts/inspection-result.mjs'
                import { readFileSync } from 'node:fs'
                process.stdout.write(JSON.stringify(inspectionData(readFileSync(0, 'utf8'))))
            "#,
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("node TOON decoder should start");
    decoder
        .stdin
        .take()
        .unwrap()
        .write_all(text.as_bytes())
        .unwrap();
    let output = decoder.wait_with_output().unwrap();
    assert!(
        output.status.success(),
        "TOON decode failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).expect("decoded TOON must be JSON")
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
        call_timeout: Duration::from_millis(300),
        agent_ticket_timeout: Duration::from_secs(60),
    }
}

fn grant_id(manager: &SceneManager, registration_id: &str) -> String {
    manager
        .snapshot("main", registration_id)
        .unwrap()
        .active_grant
        .expect("active grant")
        .grant_id
}

#[test]
fn real_stdio_mcp_edits_the_open_project_without_approval_and_sees_undo() {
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

    // Disconnect ends the existing MCP session and reports the machine-readable
    // revoke reason rather than an opaque EOF.
    let grant = grant_id(&manager, &initial.registration_id);
    manager
        .revoke("main", &initial.registration_id, 1, &grant)
        .unwrap();
    let revoked = mcp.call("inspect_scene", json!({}));
    assert_eq!(revoked["structuredContent"]["code"], codes::ACCESS_DENIED);
    mcp.finish();

    // A lost edit result becomes edit-outcome-unknown, then a successful
    // inspection clears the attachment for later edits.
    let mut lost = Mcp::spawn(&fixture.path);
    lost.initialize();
    let first = lost.call("inspect_scene", json!({}));
    assert_eq!(first["isError"], false);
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

#[test]
fn cold_listener_reports_app_unavailable_then_first_unsaved_inspection_is_revision_zero() {
    let fixture = Fixture::new();
    let manager = SceneManager::new(config(&fixture.path));
    start_server(manager.clone()).unwrap();

    let mut mcp = Mcp::spawn(&fixture.path);
    mcp.initialize();

    // The listener is reachable before the renderer registers. The helper must
    // get an immediate structured failure, not a timeout that depends on the
    // renderer's startup time.
    let before_started = Instant::now();
    let before_registration = mcp.call("inspect_scene", json!({}));
    let before_latency = before_started.elapsed();
    assert_eq!(before_registration["isError"], true);
    assert_eq!(
        before_registration["structuredContent"]["code"],
        codes::APP_UNAVAILABLE
    );
    assert!(
        before_latency < Duration::from_secs(2),
        "pre-registration inspection took {before_latency:?}"
    );

    // The ordinary packaged app registers its unsaved Untitled project as
    // generation 1. The first successful inspection after that must be the
    // empty revision-0 snapshot; no saved file is opened.
    let sink = Arc::new(Sink::default());
    let registration = manager.register("main", 1, "Untitled project".to_owned(), sink.clone());
    let scene = Arc::new(Mutex::new(FakeScene {
        revision: 0,
        has_part: false,
    }));
    let suppress_apply = Arc::new(AtomicBool::new(false));
    let stop = Arc::new(AtomicBool::new(false));
    let renderer = spawn_renderer(
        manager.clone(),
        registration.registration_id.clone(),
        sink,
        scene,
        suppress_apply,
        stop.clone(),
    );

    let first = mcp.call("inspect_scene", json!({}));
    assert_eq!(first["isError"], false);
    assert_eq!(first["structuredContent"]["revision"], 0);
    assert_eq!(first["structuredContent"]["parts"], json!([]));
    assert_eq!(first["structuredContent"]["groups"], json!([]));
    assert_eq!(first["structuredContent"]["faces"], json!([]));

    mcp.finish();
    stop.store(true, Ordering::SeqCst);
    renderer.join().unwrap();
    manager.shutdown();
}

#[test]
fn real_stdio_mcp_reconnects_to_a_new_editor_session_on_summary() {
    let fixture = Fixture::new();
    let manager = SceneManager::new(config(&fixture.path));
    start_server(manager.clone()).unwrap();

    let mut mcp = Mcp::spawn(&fixture.path);
    mcp.initialize();
    let summary = json!({ "query": { "kind": "summary" } });

    let old_sink = Arc::new(Sink::default());
    let old = manager.register("main", 1, "Old project".to_owned(), old_sink.clone());
    let old_stop = Arc::new(AtomicBool::new(false));
    let old_renderer = spawn_renderer(
        manager.clone(),
        old.registration_id.clone(),
        old_sink,
        Arc::new(Mutex::new(FakeScene {
            revision: 7,
            has_part: true,
        })),
        Arc::new(AtomicBool::new(false)),
        old_stop.clone(),
    );
    let first = mcp.call("inspect_scene", summary.clone());
    assert_eq!(first["structuredContent"]["revision"], 7);
    let old_grant = grant_id(&manager, &old.registration_id);

    // The old UI unsubscribes before the new one registers.
    manager.unsubscribe("main", &old.registration_id).unwrap();
    old_stop.store(true, Ordering::SeqCst);
    old_renderer.join().unwrap();
    let blocked = mcp.call(
        "apply_edits",
        json!({
            "dslVersion": 1,
            "baseRevision": 7,
            "commands": [{
                "type": "resize-part", "partId": "part-sign", "axis": "y", "factor": 1.1
            }]
        }),
    );
    assert_eq!(blocked["structuredContent"]["code"], codes::SCENE_RESET);
    let loading = mcp.call("inspect_scene", summary.clone());
    assert_eq!(loading["structuredContent"]["code"], codes::APP_UNAVAILABLE);

    let sink = Arc::new(Sink::default());
    let current = manager.register("main", 1, "New project".to_owned(), sink.clone());
    let stop = Arc::new(AtomicBool::new(false));
    let renderer = spawn_renderer(
        manager.clone(),
        current.registration_id.clone(),
        sink,
        Arc::new(Mutex::new(FakeScene {
            revision: 0,
            has_part: false,
        })),
        Arc::new(AtomicBool::new(false)),
        stop.clone(),
    );
    let recovered = mcp.call("inspect_scene", summary);
    assert_eq!(recovered["isError"], false, "{recovered}");
    assert_eq!(recovered["structuredContent"]["revision"], 0);
    assert_ne!(grant_id(&manager, &current.registration_id), old_grant);

    mcp.finish();
    stop.store(true, Ordering::SeqCst);
    renderer.join().unwrap();
    manager.shutdown();
}

#[test]
fn inspect_scene_success_is_toon_text_only_and_carries_revision_in_text() {
    let fixture = Fixture::new();
    let manager = SceneManager::new(config(&fixture.path));
    let sink = Arc::new(Sink::default());
    let registration = manager.register("main", 1, "Smoke".to_owned(), sink.clone());
    start_server(manager.clone()).unwrap();

    let stop = Arc::new(AtomicBool::new(false));
    let renderer = spawn_renderer(
        manager.clone(),
        registration.registration_id.clone(),
        sink,
        Arc::new(Mutex::new(FakeScene {
            revision: 7,
            has_part: true,
        })),
        Arc::new(AtomicBool::new(false)),
        stop.clone(),
    );

    let mut mcp = Mcp::spawn(&fixture.path);
    mcp.initialize();
    let raw = mcp.request(
        "tools/call",
        json!({ "name": "inspect_scene", "arguments": { "query": { "kind": "summary" } } }),
    );
    let result = &raw["result"];
    assert_eq!(result["isError"], false, "{raw}");
    assert!(result.get("structuredContent").is_none(), "{raw}");
    let content = result["content"].as_array().expect("content array");
    assert_eq!(content.len(), 1);
    assert_eq!(content[0]["type"], "text");
    let text = content[0]["text"].as_str().expect("text content");
    assert!(text.starts_with("# TOON 4.4\n"), "{text}");
    assert!(text.lines().any(|line| line == "revision: 7"), "{text}");
    assert_eq!(decode_inspection_text(text)["revision"], 7);

    mcp.finish();
    stop.store(true, Ordering::SeqCst);
    renderer.join().unwrap();
    manager.shutdown();
}
