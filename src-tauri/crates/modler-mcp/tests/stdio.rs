//! Independent-process MCP client tests over the real `modler-mcp` stdin/stdout.
//!
//! Each test launches the built binary, speaks line-delimited MCP JSON-RPC and
//! checks that stdout never carries diagnostics. Scene traffic uses the
//! checked-in fixture transport, or the detached transport when no fixture is
//! configured.

use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStderr, ChildStdin, ChildStdout, Command, Stdio};

use base64::Engine as _;
use serde_json::{json, Value};

struct McpClient {
    child: Child,
    stdin: Option<ChildStdin>,
    stdout: BufReader<ChildStdout>,
    stderr: Option<ChildStderr>,
    next_id: u64,
    lines: Vec<String>,
}

impl McpClient {
    fn spawn(transport_fixture: Option<&str>) -> Self {
        Self::spawn_binary(
            Path::new(env!("CARGO_BIN_EXE_modler-mcp")),
            transport_fixture,
            &[],
        )
    }

    fn spawn_binary(binary: &Path, transport_fixture: Option<&str>, args: &[&str]) -> Self {
        let mut command = Command::new(binary);
        command.args(args);
        command.env_remove("MODLER_MCP_PROFILE");
        command.env_remove("MODLER_SPECIALIST_CONFIG");
        if let Some(name) = transport_fixture {
            command.env("MODLER_MCP_FIXTURE_TRANSPORT", fixture_dir().join(name));
        }
        Self::start(command)
    }

    fn spawn_profile(
        transport_fixture: Option<&str>,
        args: &[&str],
        env_profile: Option<&str>,
    ) -> Self {
        let mut command = Command::new(env!("CARGO_BIN_EXE_modler-mcp"));
        command.env_remove("MODLER_MCP_PROFILE");
        command.env_remove("MODLER_SPECIALIST_CONFIG");
        if let Some(profile) = env_profile {
            command.env("MODLER_MCP_PROFILE", profile);
        }
        if let Some(name) = transport_fixture {
            command.env("MODLER_MCP_FIXTURE_TRANSPORT", fixture_dir().join(name));
        }
        command.args(args);
        Self::start(command)
    }

    fn spawn_profile_with_specialist(
        transport_fixture: Option<&str>,
        args: &[&str],
        env_profile: Option<&str>,
        specialist_config: &str,
    ) -> Self {
        let mut command = Command::new(env!("CARGO_BIN_EXE_modler-mcp"));
        command.env_remove("MODLER_MCP_PROFILE");
        if let Some(profile) = env_profile {
            command.env("MODLER_MCP_PROFILE", profile);
        }
        if let Some(name) = transport_fixture {
            command.env("MODLER_MCP_FIXTURE_TRANSPORT", fixture_dir().join(name));
        }
        command.env("MODLER_SPECIALIST_CONFIG", fixture_dir().join(specialist_config));
        command.args(args);
        Self::start(command)
    }

    fn start(mut command: Command) -> Self {
        // Keep detached child processes isolated from a running desktop app.
        // An absent endpoint makes app-unavailable behavior deterministic even
        // when the parent environment points at the live editor socket.
        let isolated_socket = std::env::temp_dir().join(format!(
            "modler-mcp-stdio-{}-absent.sock",
            std::process::id()
        ));
        command
            .env_remove("MODLER_SCENE_SOCKET")
            .env("MODLER_SCENE_SOCKET", isolated_socket);
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        let mut child = command.spawn().expect("modler-mcp should start");
        let stdin = child.stdin.take().unwrap();
        let stdout = BufReader::new(child.stdout.take().unwrap());
        let stderr = child.stderr.take().unwrap();
        Self {
            child,
            stdin: Some(stdin),
            stdout,
            stderr: Some(stderr),
            next_id: 1,
            lines: Vec::new(),
        }
    }

    fn send(&mut self, message: &Value) {
        let stdin = self.stdin.as_mut().expect("stdin remains open");
        serde_json::to_writer(&mut *stdin, message).expect("JSON-RPC request serializes");
        stdin.write_all(b"\n").unwrap();
        stdin.flush().unwrap();
    }

    fn notify(&mut self, method: &str, params: Value) {
        self.send(&json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params
        }));
    }

    fn request(&mut self, method: &str, params: Value) -> Value {
        let id = self.next_id;
        self.next_id += 1;
        self.send(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params
        }));

        loop {
            let mut line = String::new();
            let read = self.stdout.read_line(&mut line).unwrap();
            assert!(read > 0, "stdout closed before response id {id}");
            let trimmed = line.trim();
            assert!(!trimmed.is_empty(), "stdout produced an empty line");
            self.lines.push(trimmed.to_owned());
            let value: Value = serde_json::from_str(trimmed).unwrap_or_else(|error| {
                panic!("stdout is not protocol-only: {trimmed:?} ({error})")
            });
            assert_eq!(value["jsonrpc"], "2.0");
            if value.get("id") == Some(&json!(id)) {
                return value;
            }
            // Server notifications may precede the response.
        }
    }

    fn initialize(&mut self) -> Value {
        let response = self.request(
            "initialize",
            json!({
                "protocolVersion": "2025-11-25",
                "capabilities": {},
                "clientInfo": { "name": "modler-mcp-test", "version": "0.0.0" }
            }),
        );
        self.notify("notifications/initialized", json!({}));
        response
    }

    fn call_tool(&mut self, name: &str, arguments: Value) -> Value {
        let mut result = self.request(
            "tools/call",
            json!({ "name": name, "arguments": arguments }),
        )["result"].clone();
        if name == "inspect_scene" && result["isError"] == false {
            // Validate the actual wire shape before adapting it for existing
            // semantic assertions. The client alone decodes the text.
            assert!(result.get("structuredContent").is_none());
            assert_eq!(result["content"].as_array().unwrap().len(), 1);
            let text = result["content"][0]["text"].as_str().unwrap();
            assert!(text.starts_with("# TOON 4.4\n"));
            let mut decoder = Command::new("node")
                .current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.."))
                .args(["--input-type=module", "-e", r#"
                    import { inspectionData } from './scripts/inspection-result.mjs'
                    import { readFileSync } from 'node:fs'
                    process.stdout.write(JSON.stringify(inspectionData(readFileSync(0, 'utf8'))))
                "#])
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .spawn().unwrap();
            decoder.stdin.take().unwrap().write_all(text.as_bytes()).unwrap();
            let decoded = decoder.wait_with_output().unwrap();
            assert!(decoded.status.success());
            result["structuredContent"] = serde_json::from_slice(&decoded.stdout).unwrap();
        }
        result
    }

    fn call_tool_without_arguments(&mut self, name: &str) -> Value {
        self.request("tools/call", json!({ "name": name }))["result"].clone()
    }

    fn finish(mut self) -> String {
        drop(self.stdin.take());

        let mut remaining = String::new();
        self.stdout.read_to_string(&mut remaining).unwrap();
        self.lines.extend(
            remaining
                .lines()
                .filter(|line| !line.is_empty())
                .map(str::to_owned),
        );

        let status = self.child.wait().unwrap();
        let mut stderr = String::new();
        self.stderr
            .take()
            .unwrap()
            .read_to_string(&mut stderr)
            .unwrap();

        for line in &self.lines {
            let value: Value = serde_json::from_str(line)
                .unwrap_or_else(|error| panic!("stdout is not protocol-only: {line:?} ({error})"));
            assert_eq!(value["jsonrpc"], "2.0");
        }
        assert!(
            stderr.contains("modler-mcp"),
            "expected diagnostics on stderr, got {stderr:?}"
        );
        assert!(
            status.success(),
            "modler-mcp exited with {status}: {stderr}"
        );
        stderr
    }
}

fn fixture_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("fixtures")
}

fn host_target_triple() -> Option<&'static str> {
    match (std::env::consts::ARCH, std::env::consts::OS) {
        ("aarch64", "macos") => Some("aarch64-apple-darwin"),
        ("x86_64", "macos") => Some("x86_64-apple-darwin"),
        ("x86_64", "linux") => Some("x86_64-unknown-linux-gnu"),
        ("aarch64", "linux") => Some("aarch64-unknown-linux-gnu"),
        _ => None,
    }
}

/// The staged desktop sidecar the host actually launches, when present.
fn staged_helper() -> Option<PathBuf> {
    if let Some(path) = std::env::var_os("MODLER_MCP_STAGED_HELPER") {
        let path = PathBuf::from(path);
        return path.is_file().then_some(path);
    }
    let triple = host_target_triple()?;
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../binaries")
        .join(format!("modler-mcp-{triple}"));
    path.is_file().then_some(path)
}

fn fixture(name: &str) -> Value {
    let path = fixture_dir().join(name);
    let text = std::fs::read_to_string(&path).expect("fixture is checked in");
    serde_json::from_str(&text).expect("fixture is valid JSON")
}

fn compact(value: &Value) -> String {
    serde_json::to_string(value).unwrap()
}

fn all_four_command_batch() -> Value {
    fixture("edit-batches.json")["valid"][0]["batch"].clone()
}

fn named_valid_batch(name: &str) -> Value {
    fixture("edit-batches.json")["valid"]
        .as_array()
        .unwrap()
        .iter()
        .find(|entry| entry["name"] == name)
        .unwrap_or_else(|| panic!("missing valid fixture {name}"))["batch"]
        .clone()
}

fn assert_text_matches_structured(result: &Value) {
    if result["content"][0]["text"].as_str().is_some_and(|text| text.starts_with("# TOON 4.4\n")) {
        // call_tool decoded this document with the official TOON reader.
        assert!(result["structuredContent"].is_object());
        return;
    }
    assert_eq!(
        result["content"][0]["text"],
        compact(&result["structuredContent"]),
        "text result must mirror structuredContent"
    );
}

#[test]
fn native_inspection_cache_round_trips_over_stdio_for_both_profiles() {
    for (profile, args) in [
        ("full", vec![]),
        ("compact", vec!["--profile", "compact"]),
    ] {
        let mut client = McpClient::spawn_profile(
            Some("transport-success.json"),
            &args,
            None,
        );
        client.initialize();

        let remembered = client.call_tool(
            "inspect_scene",
            json!({"query":{"kind":"clips"},"remember":true}),
        );
        assert_eq!(remembered["isError"], false, "{profile}");
        assert_text_matches_structured(&remembered);
        let first_token = remembered["structuredContent"]["cacheToken"]
            .as_str()
            .expect("remembered result returns a cache token")
            .to_owned();

        let unknown = client.call_tool(
            "inspect_scene",
            json!({"query":{"kind":"clips"},"ifUnchanged":"unknown-token"}),
        );
        assert_eq!(unknown["isError"], false, "{profile}");
        assert_text_matches_structured(&unknown);
        assert!(unknown["structuredContent"].get("parts").is_some(), "{unknown}");
        let fresh_token = unknown["structuredContent"]["cacheToken"]
            .as_str()
            .expect("unknown token falls back to full result and stores a new token");
        assert_ne!(fresh_token, "unknown-token");
        assert_ne!(fresh_token, first_token);

        let ordinary = client.call_tool("inspect_scene", json!({"query":{"kind":"clips"}}));
        assert_eq!(ordinary["isError"], false, "{profile}");
        assert!(ordinary["structuredContent"].get("cacheToken").is_none());
        let mut remembered_without_token = remembered["structuredContent"].clone();
        remembered_without_token.as_object_mut().unwrap().remove("cacheToken");
        assert_eq!(ordinary["structuredContent"], remembered_without_token);

        for invalid_args in [
            json!({"query":{"kind":"clips"},"ifUnchanged":"bad token!"}),
            json!({"query":{"kind":"clips"},"remember":true,"ifUnchanged":first_token}),
            json!({"query":{"kind":"unsupported-cache-test"},"remember":true}),
            json!({"query":{"kind":"clips","_modlerCache":{"match":first_token}}}),
        ] {
            let invalid = client.call_tool("inspect_scene", invalid_args);
            assert_eq!(invalid["isError"], true, "{profile}: {invalid}");
            assert_text_matches_structured(&invalid);
            assert!(
                !invalid["content"][0]["text"].as_str().unwrap().contains(&first_token),
                "private cache token leaked into error"
            );
        }
        client.finish();
    }

    let mut detached = McpClient::spawn_profile(None, &[], None);
    detached.initialize();
    let offline = detached.call_tool(
        "inspect_scene",
        json!({"query":{"kind":"clips"},"ifUnchanged":"well-formed-token"}),
    );
    assert_eq!(offline["isError"], true);
    assert_eq!(offline["structuredContent"]["code"], "app-unavailable");
    assert_text_matches_structured(&offline);
    detached.finish();
}

fn bounded_review_summary(result: &Value) -> Value {
    let text = result["content"][0]["text"]
        .as_str()
        .expect("review_model first block is bounded JSON text");
    assert!(
        text.len() <= 4096,
        "review_model text is {} UTF-8 bytes",
        text.len()
    );
    let summary: Value = serde_json::from_str(text).expect("review text is complete JSON");
    assert_eq!(summary["revision"], result["structuredContent"]["revision"]);
    summary
}

#[test]
fn initialize_publishes_stable_build_and_catalog_identity() {
    let expected = modler_mcp::embedded_build_identity();
    assert_eq!(expected.profile, modler_mcp::active_profile());

    let mut first = McpClient::spawn_profile(None, &["--profile", "full"], None);
    let first_init = first.initialize();
    let first_meta = &first_init["result"]["_meta"][modler_mcp::BUILD_IDENTITY_META_KEY];
    assert_eq!(first_meta["buildId"], expected.build_id);
    assert_eq!(first_meta["profile"], expected.profile);
    assert_eq!(first_meta["catalogProfile"], "full");
    assert_eq!(
        first_meta["catalogFingerprint"],
        expected.catalog_fingerprint
    );
    assert_eq!(
        first_init["result"]["serverInfo"]["version"],
        env!("CARGO_PKG_VERSION")
    );
    for value in [
        first_meta["buildId"].as_str().unwrap(),
        first_meta["profile"].as_str().unwrap(),
        first_meta["catalogFingerprint"].as_str().unwrap(),
    ] {
        assert!(!value.contains('/'), "identity leaks a path: {value}");
        assert!(
            !value.contains("lowpoly-modler-dtw"),
            "identity leaks a ticket"
        );
    }
    first.finish();

    let mut second = McpClient::spawn_profile(None, &["--profile", "full"], None);
    let second_init = second.initialize();
    assert_eq!(
        second_init["result"]["_meta"][modler_mcp::BUILD_IDENTITY_META_KEY],
        *first_meta,
        "repeated helper starts publish identical identity"
    );
    let listed = second.request("tools/list", json!({}));
    assert_eq!(listed["result"]["tools"].as_array().unwrap().len(), 14);
    second.finish();
}

#[test]
fn detached_server_initializes_and_lists_tools() {
    let mut client = McpClient::spawn_profile(None, &["--profile", "full"], None);
    let initialized = client.initialize();

    assert_eq!(
        initialized["result"]["serverInfo"]["name"],
        "lowpoly-modler"
    );
    assert_eq!(initialized["result"]["protocolVersion"], "2025-11-25");
    assert!(
        initialized["result"]["capabilities"]["tools"].is_object(),
        "tools capability must be advertised"
    );

    let listed = client.request("tools/list", json!({}));
    let tools = listed["result"]["tools"].as_array().unwrap();
    let names: Vec<_> = tools
        .iter()
        .map(|tool| tool["name"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(
        names,
        [
            "inspect_scene",
            "apply_edits",
            "render_scene",
            "export_scene",
            "save_project",
            "snapshot_project",
            "new_project",
            "open_project",
            "import_model",
            "insert_component",
            "bake_surface_normals",
            "assign_normal_map",
            "camera_view",
            "get_modeling_reference"
        ]
    );
    assert_eq!(tools[0]["annotations"]["readOnlyHint"], true);
    assert_eq!(tools[1]["annotations"]["readOnlyHint"], false);
    assert_eq!(tools[2]["annotations"]["readOnlyHint"], true);
    assert_eq!(tools[4]["annotations"]["readOnlyHint"], false);
    assert_eq!(tools[5]["annotations"]["readOnlyHint"], true);
    assert_eq!(tools[6]["annotations"]["readOnlyHint"], false);
    assert_eq!(tools[6]["annotations"]["destructiveHint"], true);
    assert_eq!(tools[7]["annotations"]["readOnlyHint"], false);
    assert_eq!(tools[7]["annotations"]["destructiveHint"], true);
    assert_eq!(tools[8]["annotations"]["readOnlyHint"], false);
    assert_eq!(tools[8]["annotations"]["destructiveHint"], false);
    assert_eq!(tools[9]["annotations"]["readOnlyHint"], false);
    assert_eq!(tools[9]["annotations"]["destructiveHint"], false);
    assert_eq!(tools[10]["annotations"]["readOnlyHint"], false);
    assert_eq!(tools[10]["annotations"]["destructiveHint"], false);
    assert_eq!(tools[11]["annotations"]["readOnlyHint"], false);
    assert_eq!(tools[11]["annotations"]["destructiveHint"], false);
    assert_eq!(tools[12]["annotations"]["readOnlyHint"], false);
    assert_eq!(tools[12]["annotations"]["destructiveHint"], false);
    assert_eq!(tools[13]["annotations"]["readOnlyHint"], true);
    assert_eq!(tools[13]["annotations"]["destructiveHint"], false);
    let component_schema = &tools[9]["inputSchema"];
    assert_eq!(component_schema["required"], json!(["baseRevision"]));
    assert_eq!(component_schema["properties"]["animated"]["type"], "boolean");
    assert_eq!(component_schema["properties"]["parentGroupId"]["type"], "string");
    assert_eq!(component_schema["properties"]["requestId"]["type"], "string");
    let camera_schema = &tools[12]["inputSchema"];
    assert_eq!(camera_schema["required"], json!(["baseRevision", "cameraId"]));
    assert_eq!(camera_schema["properties"]["cameraId"]["type"], json!(["string", "null"]));
    assert!(tools[1]["description"]
        .as_str()
        .unwrap()
        .contains("edit-outcome-unknown"));

    let inspect = client.call_tool("inspect_scene", json!({}));
    assert_eq!(inspect["isError"], true);
    assert_eq!(inspect["structuredContent"]["code"], "app-unavailable");
    assert_text_matches_structured(&inspect);

    let omitted_arguments = client.call_tool_without_arguments("inspect_scene");
    assert_eq!(omitted_arguments["isError"], true);
    assert_eq!(
        omitted_arguments["structuredContent"]["code"],
        "app-unavailable"
    );

    // Outer MCP validation runs before the transport, so invalid arguments
    // report invalid-arguments even while the app is closed.
    for arguments in [
        json!({ "query": { "kind": "clips" }, "extra": true }),
        json!({ "query": null }),
    ] {
        let invalid = client.call_tool("inspect_scene", arguments);
        assert_eq!(invalid["isError"], true);
        assert_eq!(invalid["structuredContent"]["code"], "invalid-arguments");
        assert_text_matches_structured(&invalid);
    }

    // The modeling reference is served offline (no app): page topic=index
    // to completion and confirm every command appears exactly once.
    let mut names: Vec<String> = Vec::new();
    let mut cursor: Option<String> = None;
    loop {
        let mut arguments = json!({ "topic": "index" });
        if let Some(cursor) = &cursor {
            arguments["cursor"] = json!(cursor);
        }
        let page = client.call_tool("get_modeling_reference", arguments);
        assert_eq!(page["isError"], false);
        assert_text_matches_structured(&page);
        let structured = &page["structuredContent"];
        assert_eq!(structured["topic"], "index");
        assert_eq!(structured["total"], 168);
        for row in structured["commands"].as_array().unwrap() {
            names.push(row["name"].as_str().unwrap().to_owned());
            assert!(!row["category"].as_str().unwrap().is_empty());
            assert!(!row["purpose"].as_str().unwrap().is_empty());
        }
        match structured["nextCursor"].as_str() {
            Some(next) => cursor = Some(next.to_owned()),
            None => break,
        }
    }
    assert_eq!(names.len(), 168);
    assert!(names.iter().any(|name| name == "animate-rotation"));
    let unique: std::collections::BTreeSet<_> = names.iter().collect();
    assert_eq!(unique.len(), names.len(), "each command must appear once");

    let forged = client.call_tool(
        "get_modeling_reference",
        json!({ "topic": "index", "cursor": "v1:index:16:0000000000000000" }),
    );
    assert_eq!(forged["isError"], true);
    assert_eq!(forged["structuredContent"]["code"], "invalid-arguments");
    assert_text_matches_structured(&forged);

    client.finish();
}

#[test]
fn staged_helper_smoke_test_covers_catalog_same_batch_and_unavailable_app() {
    let Some(staged) = staged_helper() else {
        eprintln!(
            "NOT RUN staged helper smoke test: no sidecar for this host; \
             run `npm run desktop:stage-mcp` to create src-tauri/binaries/modler-mcp-<triple>"
        );
        return;
    };

    // 1. The staged helper advertises the current schema: annular-sector and
    //    the optional partId on every procedural profile command.
    let mut client = McpClient::spawn_binary(
        &staged,
        Some("transport-success.json"),
        &["--profile", "full"],
    );
    client.initialize();
    let listed = client.request("tools/list", json!({}));
    let tools = listed["result"]["tools"].as_array().unwrap();
    let apply = tools
        .iter()
        .find(|tool| tool["name"] == "apply_edits")
        .expect("staged helper advertises apply_edits");
    let schema = &apply["inputSchema"];
    let definitions = schema["$defs"]
        .as_object()
        .expect("advertised apply_edits schema carries $defs");
    let current_schema = definitions
        .get("createShape")
        .and_then(|shape| shape["properties"]["shape"]["enum"].as_array())
        .map(|values| values.iter().any(|value| value == "annular-sector"))
        .unwrap_or(false)
        && [
            "loftProfile",
            "latheProfile",
            "sweepProfile",
            "extrudeProfile",
        ]
        .iter()
        .all(|command| definitions[*command]["properties"].get("partId").is_some());
    if !current_schema {
        // A concurrent checkout change can leave an older sidecar behind;
        // the diagnose/staging check owns the hard drift gate.
        eprintln!(
            "staged helper is stale (run `npm run desktop:stage-mcp`); \
             skipping schema capability assertions"
        );
    } else {
        let shape_values = definitions["createShape"]["properties"]["shape"]["enum"]
            .as_array()
            .expect("create-shape carries a shape enum");
        assert!(
            shape_values.iter().any(|value| value == "annular-sector"),
            "staged helper must expose annular-sector: {shape_values:?}"
        );
        for command in [
            "loftProfile",
            "latheProfile",
            "sweepProfile",
            "extrudeProfile",
        ] {
            assert!(
                definitions[command]["properties"].get("partId").is_some(),
                "{command} must expose the optional partId field"
            );
        }
    }

    // 2. Same-batch addressing: create-shape mints the caller-supplied
    //    partId, and a later command in the same batch targets it.
    let batch = json!({
        "dslVersion": 1,
        "baseRevision": 7,
        "commands": [
            {
                "type": "create-shape",
                "position": { "x": 0.0, "y": 0.0, "z": 0.0 },
                "partId": "ring-a",
                "shape": "annular-sector",
                "innerRadius": 1.0,
                "outerRadius": 2.0,
                "height": 0.5,
                "spanDegrees": 180.0,
                "segments": 4
            },
            {
                "type": "transform-part",
                "partId": "ring-a",
                "position": { "x": 3.0, "y": 0.0, "z": 0.0 }
            }
        ]
    });
    let applied = client.call_tool("apply_edits", batch);
    assert_eq!(applied["isError"], false);
    let expected = fixture("apply-success-result.json");
    assert_eq!(applied["structuredContent"], expected);
    assert_text_matches_structured(&applied);
    client.finish();

    // 3. With no desktop app connected, scene calls stay structured
    //    app-unavailable while discovery keeps working.
    let mut detached = McpClient::spawn_binary(&staged, None, &[]);
    detached.initialize();
    let tools = detached.request("tools/list", json!({}));
    assert_eq!(
        tools["result"]["tools"].as_array().unwrap().len(),
        modler_mcp::CatalogProfile::Compact.tool_names().len(),
        "staged sidecar must be restaged when its catalog is stale"
    );
    let inspect = detached.call_tool("inspect_scene", json!({}));
    assert_eq!(inspect["isError"], true);
    assert_eq!(inspect["structuredContent"]["code"], "app-unavailable");
    assert_text_matches_structured(&inspect);
    detached.finish();
}

#[test]
fn fixture_transport_forwards_new_project_over_stdio() {
    let mut client = McpClient::spawn(Some("transport-new-project.json"));
    client.initialize();

    let created = client.call_tool(
        "new_project",
        json!({ "baseRevision": 7, "template": "prop-starter" }),
    );
    assert_eq!(created["isError"], false);
    assert_eq!(
        created["structuredContent"],
        json!({
            "ok": true,
            "outcome": "created",
            "revision": 8,
            "generation": "project#1.2.session.1",
            "template": "prop-starter",
            "dirty": false,
            "savedRevision": 8,
        })
    );
    assert_text_matches_structured(&created);

    // Malformed arguments (unknown template, force flag, path) are
    // rejected by the sidecar before any transport call.
    for arguments in [
        json!({ "baseRevision": 7, "template": "nope" }),
        json!({ "baseRevision": 7, "template": "blank", "force": true }),
        json!({ "baseRevision": 7, "template": "blank", "path": "/tmp/x.lowpoly" }),
        json!({ "baseRevision": 7 }),
    ] {
        let rejected = client.call_tool("new_project", arguments);
        assert_eq!(rejected["isError"], true);
        assert_eq!(rejected["structuredContent"]["code"], "invalid-arguments");
    }

    client.finish();
}

#[test]
fn fixture_transport_forwards_open_project_over_stdio() {
    let mut client = McpClient::spawn(Some("transport-open-project.json"));
    client.initialize();

    let pending = client.call_tool("open_project", json!({ "baseRevision": 7 }));
    assert_eq!(pending["isError"], false);
    assert_eq!(
        pending["structuredContent"],
        json!({
            "ok": true,
            "outcome": "pending",
            "revision": 7,
            "generation": "project#1.1.session.0",
            "dirty": false,
            "requestId": "open-1",
        })
    );
    assert_text_matches_structured(&pending);
    // No path ever crosses the wire in either direction.
    assert!(pending["structuredContent"].get("filename").is_none());
    assert!(pending["structuredContent"].get("path").is_none());

    // Malformed arguments are rejected by the sidecar before forwarding:
    // wrong-typed requestId, caller-supplied path, extra fields.
    for arguments in [
        json!({ "baseRevision": 7, "requestId": 42 }),
        json!({ "baseRevision": 7, "requestId": "" }),
        json!({ "baseRevision": 7, "path": "/tmp/x.lowpoly" }),
        json!({ "requestId": "open-1" }),
    ] {
        let rejected = client.call_tool("open_project", arguments);
        assert_eq!(rejected["isError"], true);
        assert_eq!(rejected["structuredContent"]["code"], "invalid-arguments");
    }

    client.finish();
}

#[test]
fn fixture_transport_forwards_import_model_over_stdio() {
    let mut client = McpClient::spawn(Some("transport-import-model.json"));
    client.initialize();

    let pending = client.call_tool("import_model", json!({ "baseRevision": 7 }));
    assert_eq!(pending["isError"], false);
    assert_eq!(pending["structuredContent"]["outcome"], "pending");
    assert_eq!(pending["structuredContent"]["kind"], "import");
    assert_eq!(pending["structuredContent"]["requestId"], "import-1");
    assert_text_matches_structured(&pending);
    assert!(pending["structuredContent"].get("filename").is_none());
    assert!(pending["structuredContent"].get("path").is_none());

    for arguments in [
        json!({ "baseRevision": 7, "requestId": 42 }),
        json!({ "baseRevision": 7, "path": "/tmp/model.glb" }),
        json!({ "requestId": "import-1" }),
    ] {
        let rejected = client.call_tool("import_model", arguments);
        assert_eq!(rejected["isError"], true);
        assert_eq!(rejected["structuredContent"]["code"], "invalid-arguments");
    }

    client.finish();
}

#[test]
fn fixture_transport_forwards_insert_component_over_stdio() {
    let mut client = McpClient::spawn(Some("transport-insert-component.json"));
    client.initialize();

    let pending = client.call_tool(
        "insert_component",
        json!({ "baseRevision": 7, "animated": true, "parentGroupId": "mount" }),
    );
    assert_eq!(pending["isError"], false);
    assert_eq!(pending["structuredContent"]["outcome"], "pending");
    assert_eq!(pending["structuredContent"]["kind"], "component");
    assert_eq!(pending["structuredContent"]["requestId"], "component-1");
    assert_text_matches_structured(&pending);
    assert!(pending["structuredContent"].get("filename").is_none());
    assert!(pending["structuredContent"].get("path").is_none());

    for arguments in [
        json!({ "baseRevision": 7, "requestId": 42 }),
        json!({ "baseRevision": 7, "path": "/tmp/wheel.lowpoly" }),
        json!({ "baseRevision": 7, "animated": "yes" }),
        json!({ "baseRevision": 7, "parentGroupId": " " }),
        json!({ "baseRevision": 7, "unknown": true }),
        json!({ "requestId": "component-1" }),
    ] {
        let rejected = client.call_tool("insert_component", arguments);
        assert_eq!(rejected["isError"], true);
        assert_eq!(rejected["structuredContent"]["code"], "invalid-arguments");
    }

    client.finish();
}

#[test]
fn fixture_transport_returns_png_image_content_over_stdio() {
    let mut client = McpClient::spawn(Some("transport-render.json"));
    client.initialize();

    let rendered = client.call_tool(
        "render_scene",
        json!({ "baseRevision": 7, "width": 16, "height": 16, "yawDegrees": 45 }),
    );

    assert_eq!(rendered["isError"], false);
    assert_eq!(
        rendered["structuredContent"],
        json!({ "ok": true, "revision": 7, "width": 16, "height": 16 })
    );
    assert_eq!(rendered["content"][0]["type"], "image");
    assert_eq!(rendered["content"][0]["mimeType"], "image/png");
    let data = rendered["content"][0]["data"].as_str().unwrap();
    assert_eq!(
        data,
        fixture("render-result.json")["png"].as_str().unwrap(),
        "the independent MCP client receives the exact base64 PNG"
    );
    assert!(
        data.starts_with("iVBORw0KGgo"),
        "the payload must be a PNG signature"
    );
    assert!(
        rendered["content"][0].get("text").is_none(),
        "render must not duplicate the PNG as text"
    );

    client.finish();
}

#[test]
fn fixture_transport_returns_a_gif_artifact_over_stdio() {
    let mut client = McpClient::spawn(Some("transport-gif.json"));
    client.initialize();
    let exported = client.call_tool(
        "export_scene",
        json!({"format":"gif", "baseRevision":7, "requestId":"gif-test", "artifactIndex":0}),
    );
    assert_eq!(exported["isError"], false);
    assert_eq!(exported["structuredContent"]["outcome"], "ready");
    assert!(exported["structuredContent"].get("gif").is_none());
    let resource = &exported["content"][0]["resource"];
    assert_eq!(resource["mimeType"], "image/gif");
    assert_eq!(resource["blob"], fixture("gif-result.json")["gif"]);
    client.finish();
}

#[test]
fn fixture_transport_returns_a_parseable_glb_resource_over_stdio() {
    let mut client = McpClient::spawn(Some("transport-export.json"));
    client.initialize();

    let exported = client.call_tool("export_scene", json!({ "baseRevision": 7 }));

    assert_eq!(exported["isError"], false);
    let expected = fixture("export-result.json");
    assert_eq!(
        exported["structuredContent"],
        json!({
            "ok": true,
            "revision": 7,
            "filename": "Export fixture.glb",
            "mediaType": "model/gltf-binary",
            "byteLength": 1344,
        })
    );
    assert!(
        exported["structuredContent"].get("glb").is_none(),
        "the base64 GLB must not duplicate the blob"
    );
    assert_eq!(exported["content"][0]["type"], "resource");
    assert_eq!(
        exported["content"][0]["resource"]["mimeType"],
        "model/gltf-binary"
    );
    assert_eq!(
        exported["content"][0]["resource"]["uri"],
        "modler://export/Export-fixture.glb"
    );
    let blob = exported["content"][0]["resource"]["blob"]
        .as_str()
        .expect("resource carries one base64 GLB");
    assert_eq!(
        blob,
        expected["glb"].as_str().unwrap(),
        "the independent MCP client receives the exact base64 GLB"
    );

    let bytes = base64::engine::general_purpose::STANDARD
        .decode(blob)
        .expect("blob is standard base64");
    assert_eq!(bytes.len(), 1344);
    assert_eq!(&bytes[..4], b"glTF");
    let version = u32::from_le_bytes(bytes[4..8].try_into().unwrap());
    assert_eq!(version, 2);
    let total = u32::from_le_bytes(bytes[8..12].try_into().unwrap());
    assert_eq!(total as usize, bytes.len());

    let json_length = u32::from_le_bytes(bytes[12..16].try_into().unwrap()) as usize;
    let json_type = u32::from_le_bytes(bytes[16..20].try_into().unwrap());
    assert_eq!(json_type, 0x4e4f534a, "first GLB chunk must be JSON");
    let document: Value =
        serde_json::from_slice(&bytes[20..20 + json_length]).expect("GLB JSON chunk parses");
    assert_eq!(document["asset"]["version"], "2.0");
    assert_eq!(document["scenes"][0]["name"], "Self Contained");
    assert!(!document["meshes"].as_array().unwrap().is_empty());

    client.finish();
}

#[test]
fn fixture_transport_forwards_export_modes_over_stdio() {
    let mut client = McpClient::spawn(Some("transport-export.json"));
    client.initialize();

    // Each advertised mode crosses stdio unmodified; the fixture transport
    // answers with the checked-in GLB for every shape.
    for arguments in [
        json!({ "baseRevision": 7, "mode": "model-with-animations" }),
        json!({ "baseRevision": 7, "mode": "model-only" }),
        json!({
            "baseRevision": 7,
            "mode": "animation-library",
            "clipIds": ["clip-drive"]
        }),
    ] {
        let exported = client.call_tool("export_scene", arguments);
        assert_eq!(exported["isError"], false);
        assert_eq!(
            exported["structuredContent"]["filename"],
            "Export fixture.glb"
        );
        assert_eq!(exported["content"][0]["type"], "resource");
        assert_eq!(
            exported["content"][0]["resource"]["mimeType"],
            "model/gltf-binary"
        );
    }

    client.finish();
}

#[test]
fn fixture_transport_exercises_both_tools_over_stdio() {
    let mut client = McpClient::spawn(Some("transport-success.json"));
    client.initialize();

    let scene = fixture("scene-inspection.json");
    let inspect = client.call_tool("inspect_scene", json!({}));
    assert_eq!(inspect["isError"], false);
    assert_eq!(inspect["structuredContent"], scene);
    assert_text_matches_structured(&inspect);
    assert_eq!(inspect["structuredContent"]["revision"], 7);
    assert_eq!(
        inspect["structuredContent"]["faces"][0]["id"],
        "part-sign-face-front"
    );

    // An explicit inspection query is accepted and forwarded through MCP. The
    // fixture transport answers with the checked-in scene snapshot; the real
    // approval smoke covers full query parity against the desktop renderer.
    let detail = client.call_tool("inspect_scene", json!({ "query": { "kind": "clips" } }));
    assert_eq!(detail["isError"], false);
    assert_eq!(detail["structuredContent"], scene);
    assert_text_matches_structured(&detail);

    let batch = all_four_command_batch();
    let applied = client.call_tool("apply_edits", batch);
    let expected = fixture("apply-success-result.json");
    assert_eq!(applied["isError"], false);
    assert_eq!(applied["structuredContent"], expected);
    assert_text_matches_structured(&applied);
    assert_eq!(applied["structuredContent"]["revision"], 8);
    assert_eq!(
        applied["structuredContent"]["affected"]["partIds"][0],
        "part-box-r7-0"
    );

    client.finish();
}

#[test]
fn fixture_transport_forwards_set_part_batches() {
    let mut client = McpClient::spawn(Some("transport-success.json"));
    client.initialize();

    let batch = named_valid_batch("set-part-name-and-color");
    let applied = client.call_tool("apply_edits", batch);
    let expected = fixture("apply-success-result.json");
    assert_eq!(applied["isError"], false);
    assert_eq!(applied["structuredContent"], expected);
    assert_text_matches_structured(&applied);

    client.finish();
}

#[test]
fn fixture_transport_forwards_group_batches() {
    let mut client = McpClient::spawn(Some("transport-success.json"));
    client.initialize();

    let batch = named_valid_batch("group-command-shapes");
    let applied = client.call_tool("apply_edits", batch);
    let expected = fixture("apply-success-result.json");
    assert_eq!(applied["isError"], false);
    assert_eq!(applied["structuredContent"], expected);
    assert_text_matches_structured(&applied);

    client.finish();
}

#[test]
fn fixture_transport_forwards_set_pivot_batches() {
    let mut client = McpClient::spawn(Some("transport-success.json"));
    client.initialize();

    let batch = named_valid_batch("set-pivot-before-set-key");
    let applied = client.call_tool("apply_edits", batch);
    let expected = fixture("apply-success-result.json");
    assert_eq!(applied["isError"], false);
    assert_eq!(applied["structuredContent"], expected);
    assert_text_matches_structured(&applied);

    client.finish();
}

#[test]
fn stale_and_invalid_batches_keep_the_canonical_result_shape() {
    let mut stale = McpClient::spawn(Some("transport-stale.json"));
    stale.initialize();
    let stale_result = stale.call_tool("apply_edits", all_four_command_batch());
    let stale_fixture = fixture("apply-stale-result.json");
    assert_eq!(stale_result["isError"], true);
    let stale_structured = &stale_result["structuredContent"];
    assert_eq!(stale_structured["ok"], stale_fixture["ok"]);
    assert_eq!(stale_structured["code"], stale_fixture["code"]);
    assert_eq!(stale_structured["revision"], stale_fixture["revision"]);
    assert_eq!(stale_structured["issues"], stale_fixture["issues"]);
    assert_eq!(stale_structured["path"], "baseRevision");
    assert!(stale_structured["guidance"]
        .as_str()
        .unwrap()
        .contains("inspect_scene"));
    assert_eq!(
        stale_structured["reference"],
        "inspect_scene {\"query\":{\"kind\":\"summary\"}}"
    );
    assert_text_matches_structured(&stale_result);
    assert_eq!(stale_result["structuredContent"]["code"], "stale-revision");
    stale.finish();

    let mut invalid = McpClient::spawn(Some("transport-invalid.json"));
    invalid.initialize();
    let invalid_result = invalid.call_tool("apply_edits", all_four_command_batch());
    let invalid_fixture = fixture("apply-invalid-result.json");
    assert_eq!(invalid_result["isError"], true);
    assert_eq!(invalid_result["structuredContent"], invalid_fixture);
    assert_text_matches_structured(&invalid_result);
    assert_eq!(invalid_result["structuredContent"]["code"], "invalid-batch");
    assert_eq!(
        invalid_result["structuredContent"]["issues"][0]["path"],
        "commands[0].speed"
    );
    invalid.finish();
}

#[test]
fn edit_outcome_unknown_is_structured_and_guides_recovery_over_stdio() {
    let mut client = McpClient::spawn(Some("transport-outcome-unknown.json"));
    client.initialize();
    let result = client.call_tool("apply_edits", all_four_command_batch());
    assert_eq!(result["isError"], true);
    let structured = &result["structuredContent"];
    assert_eq!(structured["code"], "edit-outcome-unknown");
    assert!(structured.get("ok").is_none());
    assert!(structured.get("revision").is_none());
    assert!(structured["guidance"]
        .as_str()
        .unwrap()
        .contains("do not replay"));
    assert_eq!(structured["reference"], "inspect_scene {}");
    assert_text_matches_structured(&result);
    let serialized = compact(&result);
    assert!(!serialized.contains("secret-token-xyz"));
    client.finish();
}

#[test]
fn bundled_helper_discovery_and_clean_exit_without_node_on_path() {
    let Some(path) = std::env::var_os("MODLER_MCP_BUNDLED_PATH") else {
        eprintln!("skipping bundled helper check: MODLER_MCP_BUNDLED_PATH is not set");
        return;
    };
    let path = PathBuf::from(path);
    assert!(path.is_absolute(), "bundled helper path must be absolute");
    assert!(
        path.to_string_lossy().contains(' '),
        "the packaged-path check expects a moved install with spaces: {}",
        path.display()
    );

    let mut command = Command::new(&path);
    command
        .env_clear()
        .env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
        .env("HOME", std::env::var_os("HOME").unwrap_or_default());
    let mut client = McpClient::start(command);
    client.initialize();
    let listed = client.request("tools/list", json!({}));
    let names: Vec<_> = listed["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| tool["name"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(names, modler_mcp::CatalogProfile::Compact.tool_names());
    let stderr = client.finish();
    assert!(
        !stderr.to_ascii_lowercase().contains("npm"),
        "the bundled helper must not invoke npm: {stderr}"
    );
}

#[test]
fn busy_and_timeout_errors_are_outside_the_edit_result_shape() {
    let mut busy = McpClient::spawn(Some("transport-busy.json"));
    busy.initialize();
    let busy_result = busy.call_tool("apply_edits", all_four_command_batch());
    assert_eq!(busy_result["isError"], true);
    assert_eq!(busy_result["structuredContent"]["code"], "busy");
    assert!(busy_result["structuredContent"].get("ok").is_none());
    assert!(busy_result["structuredContent"].get("revision").is_none());
    assert_text_matches_structured(&busy_result);
    busy.finish();

    let mut timeout = McpClient::spawn(Some("transport-timeout.json"));
    timeout.initialize();
    let timed_out = timeout.call_tool("apply_edits", all_four_command_batch());
    assert_eq!(timed_out["isError"], true);
    assert_eq!(timed_out["structuredContent"]["code"], "timeout");
    assert_text_matches_structured(&timed_out);

    let oversized = timeout.call_tool("inspect_scene", json!({}));
    assert_eq!(oversized["isError"], true);
    assert_eq!(oversized["structuredContent"]["code"], "scene-too-large");
    assert_text_matches_structured(&oversized);
    timeout.finish();
}

#[test]
fn oversized_inspection_keeps_stdio_usable() {
    let path =
        std::env::temp_dir().join(format!("modler-large-inspect-{}.json", std::process::id()));
    let fixture = json!({
        "inspect": { "data": { "faces": "x".repeat(modler_scene_ipc::MAX_INSPECTION_RESPONSE_BYTES) }},
        "apply": { "data": { "ok": true, "revision": 1, "affected": {}}}
    });
    std::fs::write(&path, fixture.to_string()).unwrap();
    let mut command = Command::new(env!("CARGO_BIN_EXE_modler-mcp"));
    command.env("MODLER_MCP_FIXTURE_TRANSPORT", &path);
    let mut client = McpClient::start(command);
    client.initialize();
    std::fs::remove_file(path).unwrap();

    let result = client.call_tool("inspect_scene", json!({}));
    assert_eq!(result["isError"], true);
    assert_eq!(result["structuredContent"]["code"], "scene-too-large");
    assert_text_matches_structured(&result);
    assert!(client.lines.last().unwrap().len() < 1024);
    assert!(client.request("tools/list", json!({}))["result"]["tools"].is_array());
    client.finish();
}

#[test]
fn inspect_bad_limit_returns_structured_details_over_stdio() {
    let mut client = McpClient::spawn(Some("transport-inspect-details.json"));
    client.initialize();
    let result = client.call_tool(
        "inspect_scene",
        json!({ "query": { "kind": "faces", "limit": 5 } }),
    );
    assert_eq!(result["isError"], true);
    let structured = &result["structuredContent"];
    assert_eq!(structured["code"], "invalid-arguments");
    assert_eq!(structured["details"]["path"], "query.limit");
    assert_eq!(structured["details"]["reason"], "unknown-field");
    assert_eq!(
        structured["details"]["allowedFields"],
        json!([
            "kind",
            "groupId",
            "partId",
            "includeDescendants",
            "fields",
            "cursor"
        ])
    );
    assert!(structured["details"]["guidance"]
        .as_str()
        .unwrap()
        .contains("nextCursor"));
    assert!(structured["message"]
        .as_str()
        .unwrap()
        .contains("query.limit"));
    assert_text_matches_structured(&result);
    client.finish();
}

#[test]
fn fixture_transport_forwards_camera_key_binding_and_scoped_inspection_over_stdio() {
    let mut client = McpClient::spawn(Some("transport-camera-mcp.json"));
    client.initialize();

    let cameras = client.call_tool(
        "inspect_scene",
        json!({ "query": { "kind": "cameras", "cameraId": "garden-view" } }),
    );
    assert_eq!(cameras["isError"], false);
    assert_eq!(cameras["structuredContent"]["items"][0]["id"], "garden-view");
    assert_text_matches_structured(&cameras);

    let camera_keys = client.call_tool(
        "inspect_scene",
        json!({
            "query": {
                "kind": "camera-keys",
                "cameraId": "garden-view",
                "clipId": "clip-walk",
                "frame": 12
            }
        }),
    );
    assert_eq!(camera_keys["isError"], false);
    assert_eq!(camera_keys["structuredContent"]["cameraId"], "garden-view");
    assert_eq!(camera_keys["structuredContent"]["clipId"], "clip-walk");
    assert_eq!(
        camera_keys["structuredContent"]["keySelection"]["frames"],
        json!([0, 24])
    );
    assert_eq!(
        camera_keys["structuredContent"]["coordinateSpace"],
        "world"
    );
    assert_eq!(
        camera_keys["structuredContent"]["sampled"]["eye"],
        json!({ "x": 3, "y": 2, "z": 10 })
    );
    assert_text_matches_structured(&camera_keys);

    let two_keys = json!([
        {
            "type": "set-camera-key",
            "cameraId": "garden-view",
            "clipId": "clip-walk",
            "frame": 0,
            "eye": { "x": 0, "y": 2, "z": 10 },
            "rotation": { "x": 0, "y": 0, "z": 0, "w": 1 },
            "focus": 10,
            "fovDegrees": 50
        },
        {
            "type": "set-camera-key",
            "cameraId": "garden-view",
            "clipId": "clip-walk",
            "frame": 24,
            "eye": { "x": 6, "y": 2, "z": 10 },
            "rotation": { "x": 0, "y": 0, "z": 0, "w": 1 },
            "focus": 10,
            "fovDegrees": 60
        }
    ]);
    let preflight = client.call_tool(
        "inspect_scene",
        json!({
            "query": {
                "kind": "edit-batch-preflight",
                "baseRevision": 1,
                "commands": two_keys
            }
        }),
    );
    assert_eq!(preflight["isError"], false);
    assert_eq!(preflight["structuredContent"]["ok"], true);
    assert_eq!(
        preflight["structuredContent"]["affected"]["cameraCount"],
        1
    );
    assert_eq!(
        preflight["structuredContent"]["cameraEdits"][0]["keySelection"],
        json!([0])
    );
    assert_text_matches_structured(&preflight);

    let applied = client.call_tool(
        "apply_edits",
        json!({ "dslVersion": 1, "baseRevision": 1, "commands": two_keys }),
    );
    assert_eq!(applied["isError"], false);
    assert_eq!(applied["structuredContent"]["revision"], 2);
    assert_eq!(
        applied["structuredContent"]["affected"]["cameraEdits"].as_array().unwrap().len(),
        2
    );
    assert_eq!(
        applied["structuredContent"]["affected"]["cameraEdits"][1]["coordinateSpace"],
        "world"
    );
    assert_text_matches_structured(&applied);

    let stale = client.call_tool(
        "apply_edits",
        json!({
            "dslVersion": 1,
            "baseRevision": 1,
            "commands": [{ "type": "detach-camera", "cameraId": "garden-view" }]
        }),
    );
    assert_eq!(stale["isError"], true);
    assert_eq!(stale["structuredContent"]["code"], "stale-revision");

    let rejected_cases = [
        (
            json!([{ "type": "bind-camera", "cameraId": "garden-view", "attachmentNodeId": "missing-node" }]),
            "unknown-node",
        ),
        (
            json!([{
                "type": "set-camera-key",
                "cameraId": "ortho-cam",
                "clipId": "clip-walk",
                "frame": 0,
                "eye": { "x": 0, "y": 2, "z": 10 },
                "rotation": { "x": 0, "y": 0, "z": 0, "w": 1 },
                "focus": 10,
                "fovDegrees": 50
            }]),
            "invalid-lens",
        ),
        (
            json!([{
                "type": "move-camera-key",
                "cameraId": "locked-cam",
                "clipId": "clip-walk",
                "fromFrame": 0,
                "toFrame": 12
            }]),
            "camera-locked",
        ),
        (
            json!([
                { "type": "save-camera", "cameraId": "camera-new", "name": "New",
                  "position": { "x": 0, "y": 1, "z": 5 }, "target": { "x": 0, "y": 0, "z": 0 } },
                { "type": "delete-camera-key", "cameraId": "locked-cam", "clipId": "clip-walk", "frame": 0 }
            ]),
            "camera-locked",
        ),
        (
            json!([{
                "type": "save-camera",
                "cameraId": "garden-view",
                "name": "Duplicate",
                "position": { "x": 0, "y": 1, "z": 5 },
                "target": { "x": 0, "y": 0, "z": 0 }
            }]),
            "duplicate-id",
        ),
    ];
    for (commands, code) in rejected_cases {
        let rejected = client.call_tool(
            "apply_edits",
            json!({ "dslVersion": 1, "baseRevision": 2, "commands": commands }),
        );
        assert_eq!(rejected["isError"], true, "{code}");
        assert_eq!(rejected["structuredContent"]["code"], "invalid-batch");
        assert_eq!(rejected["structuredContent"]["issues"][0]["code"], code);
        assert_text_matches_structured(&rejected);
    }

    let next_page = client.call_tool(
        "inspect_scene",
        json!({
            "query": {
                "kind": "camera-keys",
                "cameraId": "garden-view",
                "clipId": "clip-walk",
                "cursor": { "revision": 1, "offset": 64 }
            }
        }),
    );
    assert_eq!(next_page["isError"], false);
    assert_eq!(
        next_page["structuredContent"]["keySelection"]["frames"],
        json!([64, 65])
    );
    assert_eq!(next_page["structuredContent"]["nextCursor"], Value::Null);
    assert_text_matches_structured(&next_page);
    client.finish();
}

#[test]
fn startup_selects_catalog_profile_from_flag_or_environment() {
    // An environment override must be effective even when the flag is absent.
    for (env, profile) in [
        (None, modler_mcp::CatalogProfile::Compact),
        (Some("compact"), modler_mcp::CatalogProfile::Compact),
        (Some("full"), modler_mcp::CatalogProfile::Full),
    ] {
        let mut client = McpClient::spawn_profile(None, &[], env);
        let init = client.initialize();
        let meta = &init["result"]["_meta"][modler_mcp::BUILD_IDENTITY_META_KEY];
        assert_eq!(meta["catalogProfile"], profile.as_str());
        assert_eq!(
            meta["buildId"],
            modler_mcp::embedded_build_identity_for(profile).build_id
        );
        client.finish();
    }

    // Explicit --profile compact overrides a full environment.
    let mut flag_compact =
        McpClient::spawn_profile(None, &["--profile", "compact"], Some("full"));
    let init = flag_compact.initialize();
    let meta = &init["result"]["_meta"][modler_mcp::BUILD_IDENTITY_META_KEY];
    assert_eq!(meta["catalogProfile"], "compact");
    flag_compact.finish();

    // --profile=full overrides a compact environment.
    let mut flag_full =
        McpClient::spawn_profile(None, &["--profile=full"], Some("compact"));
    let init = flag_full.initialize();
    let meta = &init["result"]["_meta"][modler_mcp::BUILD_IDENTITY_META_KEY];
    assert_eq!(meta["catalogProfile"], "full");
    assert_eq!(meta["catalogFingerprint"], modler_mcp::expected_catalog_fingerprint());
    flag_full.finish();

    // Invalid profiles fail closed before any MCP frame.
    for (args, env_value) in [
        (vec!["--profile", "tiny"], None),
        (vec!["--profile"], None),
        (vec![], Some("tiny")),
    ] {
        let mut command = Command::new(env!("CARGO_BIN_EXE_modler-mcp"));
        command
            .args(&args)
            .env_remove("MODLER_MCP_FIXTURE_TRANSPORT")
            .env_remove("MODLER_MCP_PROFILE")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Some(value) = env_value {
            command.env("MODLER_MCP_PROFILE", value);
        }
        let output = command.output().unwrap();
        assert_eq!(output.status.code(), Some(2), "args {args:?}");
        assert!(output.stdout.is_empty(), "invalid selection writes no MCP frames");
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(
            stderr.contains("full or compact") || stderr.contains("catalog profile"),
            "stderr explains selection: {stderr}"
        );
    }
}

#[test]
fn compact_profile_serves_offline_discovery_and_disconnected_errors() {
    let mut client = McpClient::spawn_profile(None, &["--profile", "compact"], None);
    let init = client.initialize();
    let expected = modler_mcp::embedded_build_identity_for(modler_mcp::CatalogProfile::Compact);
    let meta = &init["result"]["_meta"][modler_mcp::BUILD_IDENTITY_META_KEY];
    assert_eq!(meta["catalogProfile"], "compact");
    assert_eq!(meta["buildId"], expected.build_id);
    assert_eq!(meta["catalogFingerprint"], expected.catalog_fingerprint);

    let listed = client.request("tools/list", json!({}));
    let tools = listed["result"]["tools"].as_array().unwrap();
    let names: Vec<_> = tools
        .iter()
        .map(|tool| tool["name"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(names, modler_mcp::CatalogProfile::Compact.tool_names());
    let apply = tools.iter().find(|tool| tool["name"] == "apply_edits").unwrap();
    assert!(apply["inputSchema"].get("$defs").is_none());
    assert!(apply["inputSchema"]["properties"]["commands"]["items"]
        .get("oneOf")
        .is_none());
    assert_eq!(
        apply["inputSchema"]["required"],
        json!(["dslVersion", "baseRevision"])
    );
    assert!(apply["inputSchema"]["examples"][0]["commands"].is_array());
    let inspect_schema = &tools.iter().find(|tool| tool["name"] == "inspect_scene").unwrap()
        ["inputSchema"];
    assert!(inspect_schema["properties"]["query"].get("oneOf").is_none());
    assert_eq!(inspect_schema["examples"][0], json!({"query":{"kind":"summary"}}));
    let inspect_object = tools
        .iter()
        .find(|tool| tool["name"] == "inspect_object")
        .expect("compact-only inspect_object advertised");
    assert_eq!(inspect_object["annotations"]["readOnlyHint"], true);
    assert_eq!(
        inspect_object["inputSchema"]["properties"]["nodeId"]["type"],
        "string"
    );
    assert_eq!(
        inspect_object["inputSchema"]["properties"]["selection"]["type"],
        "boolean"
    );
    assert!(inspect_object["inputSchema"].get("oneOf").is_none());
    assert!(inspect_object["inputSchema"].get("anyOf").is_none());
    assert!(inspect_object["inputSchema"].get("$ref").is_none());
    assert_eq!(inspect_object["inputSchema"]["examples"][0], json!({"nodeId":"part-1"}));

    let review_model = tools
        .iter()
        .find(|tool| tool["name"] == "review_model")
        .expect("compact-only review_model advertised");
    assert_eq!(review_model["annotations"]["readOnlyHint"], true);
    assert_eq!(review_model["annotations"]["destructiveHint"], false);
    assert_eq!(
        review_model["inputSchema"]["required"],
        json!(["baseRevision"])
    );
    assert!(review_model["inputSchema"].get("oneOf").is_none());
    assert!(review_model["inputSchema"].get("anyOf").is_none());
    assert!(review_model["inputSchema"].get("$ref").is_none());
    assert_eq!(review_model["inputSchema"]["examples"][0], json!({"baseRevision":7}));

    let object = client.call_tool("inspect_object", json!({"nodeId":"part-post"}));
    assert_eq!(object["isError"], true);
    assert_eq!(object["structuredContent"]["code"], "app-unavailable");
    let invalid = client.call_tool("inspect_object", json!({}));
    assert_eq!(invalid["isError"], true);
    assert_eq!(invalid["structuredContent"]["code"], "invalid-arguments");
    let review = client.call_tool("review_model", json!({"baseRevision":7}));
    assert_eq!(review["isError"], true);
    assert_eq!(review["structuredContent"]["code"], "app-unavailable");
    let review_invalid = client.call_tool("review_model", json!({}));
    assert_eq!(review_invalid["isError"], true);
    assert_eq!(review_invalid["structuredContent"]["code"], "invalid-arguments");

    let create_part = tools
        .iter()
        .find(|tool| tool["name"] == "create_part")
        .expect("compact catalog advertises create_part");
    let create_schema = &create_part["inputSchema"];
    assert!(create_schema.get("$ref").is_none());
    assert!(create_schema.get("oneOf").is_none());
    assert!(create_schema.get("anyOf").is_none());
    assert!(create_schema.get("$defs").is_none());
    assert_eq!(
        create_schema["required"],
        json!(["baseRevision", "partId", "primitive", "dimensions"])
    );
    for field in [
        "baseRevision",
        "partId",
        "primitive",
        "dimensions",
        "position",
        "parentGroupId",
        "rotationDegrees",
        "rotationOrder",
        "color",
        "name",
        "placement",
    ] {
        assert!(create_schema["properties"][field].is_object(), "{field}");
    }
    assert_eq!(
        create_schema["properties"]["rotationOrder"]["enum"],
        json!(["XYZ", "XZY", "YXZ", "YZX", "ZXY", "ZYX"])
    );
    let placement_schema = &create_schema["properties"]["placement"];
    assert_eq!(placement_schema["required"], json!(["relativeTo"]));
    for field in ["relativeTo", "face", "side", "align", "gap", "axis"] {
        assert!(placement_schema["properties"][field].is_object(), "{field}");
    }
    assert!(create_schema["examples"][0]["dimensions"].is_object());
    assert_eq!(create_schema["examples"][0]["partId"], "crate-1");

    let repeat = tools
        .iter()
        .find(|tool| tool["name"] == "repeat")
        .expect("compact catalog advertises repeat");
    let repeat_schema = &repeat["inputSchema"];
    assert!(repeat_schema.get("$ref").is_none());
    assert!(repeat_schema.get("oneOf").is_none());
    assert!(repeat_schema.get("anyOf").is_none());
    assert!(repeat_schema.get("$defs").is_none());
    assert_eq!(
        repeat_schema["required"],
        json!(["baseRevision", "kind", "idPrefix"])
    );
    for field in [
        "baseRevision",
        "kind",
        "partId",
        "groupId",
        "idPrefix",
        "count",
        "includeSource",
        "offset",
        "axis",
        "pivot",
        "sweepDegrees",
        "phaseDegrees",
        "alignRotation",
        "name",
    ] {
        assert!(repeat_schema["properties"][field].is_object(), "{field}");
    }
    assert_eq!(
        repeat_schema["properties"]["kind"]["enum"],
        json!(["linear", "radial", "mirror"])
    );
    assert_eq!(
        repeat_schema["properties"]["axis"]["enum"],
        json!(["x", "y", "z"])
    );
    assert_eq!(repeat_schema["properties"]["count"]["minimum"], json!(1));
    assert_eq!(repeat_schema["properties"]["count"]["maximum"], json!(256));
    assert_eq!(repeat_schema["examples"][0]["kind"], "linear");
    assert_eq!(repeat_schema["examples"][0]["partId"], "post-1");
    let assemble = tools
        .iter()
        .find(|tool| tool["name"] == "assemble")
        .expect("compact catalog advertises assemble");
    let assemble_schema = &assemble["inputSchema"];
    assert!(assemble_schema.get("$ref").is_none());
    assert!(assemble_schema.get("oneOf").is_none());
    assert!(assemble_schema.get("anyOf").is_none());
    assert!(assemble_schema.get("$defs").is_none());
    assert_eq!(assemble_schema["required"], json!(["baseRevision"]));
    assert_eq!(
        assemble_schema["properties"]["mode"]["enum"],
        json!(["placement", "attach", "fit", "connect", "mirror"])
    );
    assert!(assemble_schema["properties"]["placement"]["properties"]["face"].is_object());
    assert!(assemble_schema["examples"][0]["placement"].is_object());
    let build_assembly = tools
        .iter()
        .find(|tool| tool["name"] == "build_assembly")
        .expect("compact catalog advertises build_assembly");
    let assembly_schema = &build_assembly["inputSchema"];
    assert_eq!(build_assembly["annotations"]["readOnlyHint"], false);
    assert!(assembly_schema.get("$ref").is_none());
    assert!(assembly_schema.get("oneOf").is_none());
    assert!(assembly_schema.get("anyOf").is_none());
    assert!(assembly_schema.get("$defs").is_none());
    assert_eq!(
        assembly_schema["required"],
        json!(["baseRevision", "steps"])
    );
    for field in ["baseRevision", "preflight", "palette", "steps"] {
        assert!(assembly_schema["properties"][field].is_object(), "{field}");
    }
    let step_schema = &assembly_schema["properties"]["steps"]["items"];
    assert_eq!(
        step_schema["properties"]["op"]["enum"],
        json!(["group", "create_part", "assemble", "repeat", "style"])
    );
    assert_eq!(assembly_schema["properties"]["steps"]["maxItems"], json!(64));
    assert_eq!(build_assembly["inputSchema"]["examples"][0]["preflight"], true);
    assert_eq!(
        build_assembly["inputSchema"]["examples"][0]["steps"][0]["op"],
        "group"
    );
    let style_parts = tools
        .iter()
        .find(|tool| tool["name"] == "style_parts")
        .expect("compact catalog advertises style_parts");
    let style_schema = &style_parts["inputSchema"];
    assert!(style_schema.get("$ref").is_none());
    assert!(style_schema.get("oneOf").is_none());
    assert!(style_schema.get("anyOf").is_none());
    assert!(style_schema.get("$defs").is_none());
    assert_eq!(style_schema["required"], json!(["baseRevision", "style"]));
    assert_eq!(
        style_schema["properties"]["style"]["enum"],
        json!(["color", "material", "gradient", "stripes", "pattern", "panels", "detail"])
    );
    for field in [
        "baseRevision",
        "style",
        "partIds",
        "groupId",
        "includeDescendants",
        "faceIds",
        "faceRefs",
        "color",
        "palette",
        "direction",
        "period",
        "phase",
        "pattern",
        "materialId",
        "materialName",
        "materialAction",
        "preset",
        "outputGroupId",
        "idPrefix",
        "seed",
        "density",
    ] {
        assert!(style_schema["properties"][field].is_object(), "{field}");
    }
    assert_eq!(style_schema["examples"][0]["style"], "stripes");
    assert!(style_schema["examples"][0]["faceIds"].is_array());

    let inspect = client.call_tool("inspect_scene", json!({}));
    assert_eq!(inspect["isError"], true);
    assert_eq!(inspect["structuredContent"]["code"], "app-unavailable");
    assert_text_matches_structured(&inspect);

    let reference = client.call_tool("get_modeling_reference", json!({"topic":"index"}));
    assert_eq!(reference["isError"], false);
    assert_eq!(reference["structuredContent"]["topic"], "index");
    assert!(!reference["structuredContent"]["commands"]
        .as_array()
        .unwrap()
        .is_empty());

    for (name, arguments) in [
        ("render_scene", json!({"baseRevision": 7})),
        ("render_preview", json!({"baseRevision": 7})),
        ("export_scene", json!({"baseRevision": 7})),
        ("save_project", json!({"baseRevision": 7})),
        ("snapshot_project", json!({"baseRevision": 7})),
        (
            "create_part",
            json!({
                "baseRevision": 7,
                "partId": "crate-1",
                "primitive": "box",
                "dimensions": { "x": 1, "y": 1, "z": 1 }
            }),
        ),
        (
            "repeat",
            json!({
                "baseRevision": 7,
                "kind": "linear",
                "partId": "post-1",
                "count": 4,
                "offset": { "x": 2, "y": 0, "z": 0 },
                "idPrefix": "posts"
            }),
        ),
        (
            "assemble",
            json!({
                "baseRevision": 7,
                "partId": "cap-1",
                "placement": { "relativeTo": "building-1", "face": "top", "gap": 0.25 }
            }),
        ),
        (
            "style_parts",
            json!({
                "baseRevision": 7,
                "style": "color",
                "partIds": ["crate-1"],
                "color": "#c8963c"
            }),
        ),
        (
            "build_assembly",
            json!({
                "baseRevision": 7,
                "steps": [
                    { "op": "group", "groupId": "kiosk", "name": "Kiosk" }
                ]
            }),
        ),
        (
            "assemble",
            json!({
                "baseRevision": 7,
                "mode": "fit",
                "partId": "beam-1",
                "axis": "x",
                "from": { "x": -1, "y": 0, "z": 0 },
                "to": { "x": 1, "y": 0, "z": 0 }
            }),
        ),
        (
            "assemble",
            json!({
                "baseRevision": 7,
                "mode": "connect",
                "partId": "strut-1",
                "primitive": "box",
                "from": { "x": 0, "y": 0, "z": 0 },
                "to": { "x": 0, "y": 2, "z": 0 },
                "size": 0.2
            }),
        ),
        (
            "assemble",
            json!({
                "baseRevision": 7,
                "mode": "mirror",
                "groupId": "group-wing",
                "axis": "x",
                "idPrefix": "mir"
            }),
        ),
    ] {
        let result = client.call_tool(name, arguments);
        assert_eq!(result["isError"], true, "{name}");
        assert_eq!(
            result["structuredContent"]["code"], "app-unavailable",
            "{name} stays reachable disconnected"
        );
    }
    // Compact create_part validates unsafe request shapes before transport.
    let flat = client.call_tool(
        "create_part",
        json!({
            "baseRevision": 7,
            "partId": "ground",
            "primitive": "plane",
            "dimensions": { "x": 2, "y": 123.456, "z": 2 }
        }),
    );
    assert_eq!(flat["isError"], true);
    assert_eq!(flat["structuredContent"]["code"], "invalid-arguments");
    assert_eq!(
        flat["structuredContent"]["details"]["path"],
        "dimensions.y"
    );
    assert!(!flat["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("123.456"));
    // Compact repeat validates malformed request shapes before transport.
    let bad_count = client.call_tool(
        "repeat",
        json!({
            "baseRevision": 7,
            "kind": "linear",
            "partId": "post-1",
            "count": 0,
            "offset": { "x": 2, "y": 0, "z": 0 },
            "idPrefix": "posts"
        }),
    );
    assert_eq!(bad_count["isError"], true);
    assert_eq!(bad_count["structuredContent"]["code"], "invalid-arguments");
    assert_eq!(bad_count["structuredContent"]["details"]["path"], "count");
    let bad_targets = client.call_tool(
        "style_parts",
        json!({
            "baseRevision": 7,
            "style": "gradient",
            "partIds": ["crate-1"],
            "palette": ["#000000", "#ffffff"]
        }),
    );
    assert_eq!(bad_targets["isError"], true);
    assert_eq!(
        bad_targets["structuredContent"]["code"],
        "invalid-arguments"
    );
    assert_eq!(
        bad_targets["structuredContent"]["details"]["path"],
        "target"
    );
    let bad_assembly = client.call_tool(
        "build_assembly",
        json!({
            "baseRevision": 7,
            "steps": [{ "op": "unknown-op" }]
        }),
    );
    assert_eq!(bad_assembly["isError"], true);
    assert_eq!(
        bad_assembly["structuredContent"]["code"],
        "invalid-arguments"
    );
    assert_eq!(
        bad_assembly["structuredContent"]["details"]["path"],
        "steps[0].op"
    );
    client.finish();
}

#[test]
fn compact_style_parts_serves_valid_shapes_over_fixture_transport() {
    let mut client = McpClient::spawn_profile(
        Some("transport-success.json"),
        &["--profile", "compact"],
        None,
    );
    client.initialize();
    let success = fixture("apply-success-result.json");
    let cases = [
        (
            json!({
                "baseRevision": 7,
                "style": "color",
                "partIds": ["crate-1", "crate-2"],
                "color": "#c8963c"
            }),
            "color",
            2,
        ),
        (
            json!({
                "baseRevision": 7,
                "style": "material",
                "materialAction": "create",
                "materialId": "mat-trim",
                "materialName": "Trim",
                "color": "#2d3138",
                "faceIds": ["crate-1-face-front"]
            }),
            "material",
            2,
        ),
        (
            json!({
                "baseRevision": 7,
                "style": "stripes",
                "faceIds": ["crate-1-face-front", "crate-1-face-top"],
                "palette": ["#c8963c", "#2d3138"],
                "period": 0.5
            }),
            "stripes",
            3,
        ),
        (
            json!({
                "baseRevision": 7,
                "style": "pattern",
                "faceRefs": [{"partId": "crate-1", "name": "front"}],
                "pattern": "window-grid",
                "color": "#c8963c",
                "columns": 2
            }),
            "pattern",
            2,
        ),
        (
            json!({
                "baseRevision": 7,
                "style": "detail",
                "faceIds": ["crate-1-face-front"],
                "preset": "vent",
                "outputGroupId": "detail-group",
                "idPrefix": "detail",
                "seed": 19,
                "density": 0.12
            }),
            "detail",
            1,
        ),
    ];
    for (arguments, kind, commands) in cases {
        let result = client.call_tool("style_parts", arguments.clone());
        assert_eq!(result["isError"], false, "{arguments}");
        let structured = &result["structuredContent"];
        assert_eq!(structured["ok"], success["ok"], "{arguments}");
        assert_eq!(structured["revision"], success["revision"], "{arguments}");
        assert_eq!(structured["affected"], success["affected"], "{arguments}");
        assert_eq!(structured["label"], success["label"], "{arguments}");
        assert_eq!(structured["style"]["kind"], kind, "{arguments}");
        assert_eq!(structured["style"]["commands"], commands, "{arguments}");
        assert_eq!(
            structured["style"]["counts"],
            json!({"parts": 3, "faces": 1}),
            "{arguments}"
        );
        assert_text_matches_structured(&result);
    }

    // Invalid request shapes reject before forwarding; the fixture transport
    // would otherwise have returned success.
    for (arguments, path) in [
        (
            json!({
                "baseRevision": 7,
                "style": "color",
                "color": "#ffffff"
            }),
            "target",
        ),
        (
            json!({
                "baseRevision": 7,
                "style": "material",
                "materialId": "mat-trim",
                "materialName": "Trim",
                "faceIds": ["crate-1-face-front"]
            }),
            "materialAction",
        ),
        (
            json!({
                "baseRevision": 7,
                "style": "stripes",
                "faceIds": ["crate-1-face-front"],
                "palette": ["#000000", "#ffffff"],
                "period": 0
            }),
            "period",
        ),
        (
            json!({
                "baseRevision": 7,
                "style": "detail",
                "faceIds": ["crate-1-face-front"],
                "preset": "unknown-preset",
                "outputGroupId": "detail-group",
                "idPrefix": "detail",
                "seed": 1,
                "density": 0.5
            }),
            "preset",
        ),
    ] {
        let result = client.call_tool("style_parts", arguments.clone());
        assert_eq!(result["isError"], true, "{arguments}");
        assert_eq!(
            result["structuredContent"]["code"], "invalid-arguments",
            "{arguments}"
        );
        assert_eq!(
            result["structuredContent"]["details"]["path"], path,
            "{arguments}"
        );
        assert_text_matches_structured(&result);
    }
    client.finish();
}

#[test]
fn compact_style_parts_preserves_native_stale_locked_and_invalid_errors() {
    let mut stale = McpClient::spawn_profile(
        Some("transport-stale.json"),
        &["--profile", "compact"],
        None,
    );
    stale.initialize();
    let stale_result = stale.call_tool(
        "style_parts",
        json!({
            "baseRevision": 7,
            "style": "color",
            "partIds": ["crate-1"],
            "color": "#ffffff"
        }),
    );
    assert_eq!(stale_result["isError"], true);
    assert_eq!(stale_result["structuredContent"]["code"], "stale-revision");
    assert_eq!(stale_result["structuredContent"]["revision"], 9);
    assert_eq!(stale_result["structuredContent"]["path"], "baseRevision");
    assert!(stale_result["structuredContent"].get("style").is_none());
    assert_text_matches_structured(&stale_result);
    stale.finish();

    let mut locked = McpClient::spawn_profile(
        Some("transport-style-locked.json"),
        &["--profile", "compact"],
        None,
    );
    locked.initialize();
    let locked_result = locked.call_tool(
        "style_parts",
        json!({
            "baseRevision": 7,
            "style": "color",
            "partIds": ["crate-1"],
            "color": "#ffffff"
        }),
    );
    assert_eq!(locked_result["isError"], true);
    let expected = fixture("apply-style-locked-result.json");
    assert_eq!(locked_result["structuredContent"], expected);
    assert_eq!(
        locked_result["structuredContent"]["issues"][0]["code"],
        "part-locked"
    );
    assert_eq!(
        locked_result["structuredContent"]["issues"][0]["path"],
        "commands[0].partId"
    );
    assert_text_matches_structured(&locked_result);
    locked.finish();

    let mut invalid = McpClient::spawn_profile(
        Some("transport-invalid.json"),
        &["--profile", "compact"],
        None,
    );
    invalid.initialize();
    let invalid_result = invalid.call_tool(
        "style_parts",
        json!({
            "baseRevision": 7,
            "style": "color",
            "partIds": ["crate-1"],
            "color": "#ffffff"
        }),
    );
    assert_eq!(invalid_result["isError"], true);
    let expected = fixture("apply-invalid-result.json");
    assert_eq!(invalid_result["structuredContent"], expected);
    assert_text_matches_structured(&invalid_result);
    invalid.finish();
}

#[test]
fn compact_build_assembly_serves_grouped_assembly_and_preserves_native_errors() {
    let mut success = McpClient::spawn_profile(
        Some("transport-success.json"),
        &["--profile", "compact"],
        None,
    );
    success.initialize();
    let result = success.call_tool(
        "build_assembly",
        json!({
            "baseRevision": 7,
            "palette": { "case": "#556070" },
            "steps": [
                { "op": "group", "groupId": "kiosk", "name": "Kiosk" },
                {
                    "op": "create_part",
                    "partId": "base",
                    "primitive": "box",
                    "dimensions": { "x": 2, "y": 0.2, "z": 1 },
                    "position": { "x": 0, "y": 0.1, "z": 0 },
                    "colorRef": "case"
                }
            ]
        }),
    );
    assert_eq!(result["isError"], false);
    assert_text_matches_structured(&result);
    let success_fixture = fixture("apply-success-result.json");
    let structured = &result["structuredContent"];
    assert_eq!(structured["ok"], success_fixture["ok"]);
    assert_eq!(structured["revision"], success_fixture["revision"]);
    assert_eq!(structured["affected"], success_fixture["affected"]);
    assert_eq!(structured["assembly"]["steps"], 2);
    assert_eq!(structured["assembly"]["commands"], 3);
    assert_eq!(
        structured["assembly"]["declared"],
        json!({ "partIds": ["base"], "groupIds": ["kiosk"] })
    );
    assert_eq!(
        structured["assembly"]["counts"],
        json!({ "parts": 3, "faces": 1 })
    );

    let invalid = success.call_tool(
        "build_assembly",
        json!({
            "baseRevision": 7,
            "steps": [{
                "op": "create_part",
                "partId": "base",
                "primitive": "box",
                "dimensions": { "x": 1, "y": 1, "z": 1 },
                "placement": { "relativeTo": "later", "face": "top" }
            }, {
                "op": "create_part",
                "partId": "later",
                "primitive": "box",
                "dimensions": { "x": 1, "y": 1, "z": 1 }
            }]
        }),
    );
    assert_eq!(invalid["isError"], true);
    assert_eq!(invalid["structuredContent"]["code"], "invalid-arguments");
    assert_eq!(
        invalid["structuredContent"]["details"]["path"],
        "steps[0].placement.relativeTo"
    );
    assert_eq!(
        invalid["structuredContent"]["details"]["reason"],
        "invalid-field"
    );
    assert_text_matches_structured(&invalid);
    success.finish();

    let mut locked = McpClient::spawn_profile(
        Some("transport-style-locked.json"),
        &["--profile", "compact"],
        None,
    );
    locked.initialize();
    let locked_result = locked.call_tool(
        "build_assembly",
        json!({
            "baseRevision": 7,
            "steps": [{
                "op": "create_part",
                "partId": "base",
                "primitive": "box",
                "dimensions": { "x": 1, "y": 1, "z": 1 }
            }]
        }),
    );
    assert_eq!(locked_result["isError"], true);
    assert_eq!(locked_result["structuredContent"]["code"], "invalid-batch");
    assert_eq!(
        locked_result["structuredContent"]["issues"][0]["code"],
        "part-locked"
    );
    assert_eq!(
        locked_result["structuredContent"]["issues"][0]["path"],
        "steps[0].partId"
    );
    assert_text_matches_structured(&locked_result);
    locked.finish();

    let mut stale = McpClient::spawn_profile(
        Some("transport-stale.json"),
        &["--profile", "compact"],
        None,
    );
    stale.initialize();
    let stale_result = stale.call_tool(
        "build_assembly",
        json!({
            "baseRevision": 7,
            "steps": [{ "op": "group", "groupId": "kiosk", "name": "Kiosk" }]
        }),
    );
    assert_eq!(stale_result["isError"], true);
    assert_eq!(stale_result["structuredContent"]["code"], "stale-revision");
    assert_eq!(stale_result["structuredContent"]["path"], "baseRevision");
    assert_text_matches_structured(&stale_result);
    stale.finish();
}

#[test]
fn compact_build_assembly_preflight_is_read_only_over_fixture_transport() {
    let mut client = McpClient::spawn_profile(
        Some("transport-build-assembly-preflight.json"),
        &["--profile", "compact"],
        None,
    );
    client.initialize();
    let request = json!({
        "baseRevision": 7,
        "steps": [
            { "op": "group", "groupId": "kiosk", "name": "Kiosk" },
            {
                "op": "create_part",
                "partId": "base",
                "parentGroupId": "kiosk",
                "primitive": "box",
                "dimensions": { "x": 2, "y": 0.2, "z": 1 }
            }
        ]
    });
    let mut preview_request = request.clone();
    preview_request["preflight"] = json!(true);
    let preview = client.call_tool("build_assembly", preview_request);
    assert_eq!(preview["isError"], false);
    let preview_value = &preview["structuredContent"];
    assert_eq!(preview_value["kind"], "edit-batch-preflight");
    assert_eq!(preview_value["ok"], true);
    assert_eq!(preview_value["planned"]["partCount"], 1);
    assert_eq!(preview_value["planned"]["groupCount"], 1);
    assert_eq!(preview_value["assembly"]["steps"], 2);
    assert_eq!(preview_value["assembly"]["commands"], 3);
    assert_text_matches_structured(&preview);

    let applied = client.call_tool("build_assembly", request);
    assert_eq!(applied["isError"], false);
    assert_eq!(applied["structuredContent"]["revision"], 8);
    assert_eq!(applied["structuredContent"]["assembly"]["commands"], 3);
    assert_text_matches_structured(&applied);
    client.finish();
}

#[test]
fn compact_create_part_serves_valid_shapes_over_fixture_transport() {
    let mut client = McpClient::spawn_profile(
        Some("transport-success.json"),
        &["--profile", "compact"],
        None,
    );
    client.initialize();
    let expected = fixture("apply-success-result.json");
    let cases = [
        json!({
            "baseRevision": 7,
            "partId": "crate-1",
            "primitive": "box",
            "dimensions": { "x": 1.2, "y": 0.8, "z": 1 },
            "position": { "x": 1, "y": 0.5, "z": -2 },
            "parentGroupId": "group-cargo",
            "rotationDegrees": { "x": 0, "y": 0, "z": 0 },
            "rotationOrder": "XYZ",
            "color": "#c8963c",
            "name": "Crate"
        }),
        json!({
            "baseRevision": 7,
            "partId": "vehicle-body",
            "primitive": "car-body",
            "dimensions": { "x": 1.6, "y": 1.34, "z": 2.92 },
            "color": [10, 20, 30, 255]
        }),
        json!({
            "baseRevision": 7,
            "partId": "roof-child",
            "primitive": "wedge",
            "dimensions": { "x": 2, "y": 1, "z": 3 },
            "position": { "x": 0.5, "y": 1, "z": -0.25 },
            "parentGroupId": "group-cargo",
            "rotationDegrees": { "x": 0, "y": 90, "z": 0 },
            "rotationOrder": "XYZ"
        }),
        json!({
            "baseRevision": 7,
            "partId": "roof-1",
            "primitive": "box",
            "dimensions": { "x": 2, "y": 1, "z": 2 },
            "placement": {
                "relativeTo": "building-1",
                "face": "top"
            }
        }),
    ];
    for arguments in cases {
        let result = client.call_tool("create_part", arguments.clone());
        assert_eq!(result["isError"], false, "{arguments}");
        assert_eq!(result["structuredContent"], expected, "{arguments}");
        assert_eq!(
            result["structuredContent"]["revision"], 8,
            "one batch advances baseRevision 7 by one revision"
        );
        assert_text_matches_structured(&result);
    }

    // Invalid request shapes reject before forwarding; the fixture transport
    // would otherwise have returned success.
    for (arguments, path) in [
        (
            json!({
                "baseRevision": 7,
                "partId": "part-plane",
                "primitive": "plane",
                "dimensions": { "x": 2, "y": 1.5, "z": 2 }
            }),
            "dimensions.y",
        ),
        (
            json!({
                "baseRevision": 7,
                "partId": "part-zero",
                "primitive": "box",
                "dimensions": { "x": 0, "y": 1, "z": 1 }
            }),
            "dimensions.x",
        ),
        (
            json!({
                "baseRevision": 7,
                "partId": "part-rot",
                "primitive": "box",
                "dimensions": { "x": 1 },
                "rotationDegrees": { "x": 0, "y": 45, "z": 0 }
            }),
            "rotationOrder",
        ),
        (
            json!({
                "baseRevision": 7,
                "partId": "part-color",
                "primitive": "box",
                "dimensions": { "x": 1 },
                "color": "#12"
            }),
            "color",
        ),
        (
            json!({
                "baseRevision": 7,
                "partId": "part-unknown",
                "primitive": "blob",
                "dimensions": { "x": 1 }
            }),
            "primitive",
        ),
        (
            json!({
                "baseRevision": 7,
                "partId": "part-placement",
                "primitive": "box",
                "dimensions": { "x": 1 },
                "placement": {
                    "relativeTo": "building-1",
                    "face": "top",
                    "align": ["x", "y", "z"]
                }
            }),
            "placement.align",
        ),
    ] {
        let result = client.call_tool("create_part", arguments.clone());
        assert_eq!(result["isError"], true, "{arguments}");
        assert_eq!(
            result["structuredContent"]["code"], "invalid-arguments",
            "{arguments}"
        );
        assert_eq!(
            result["structuredContent"]["details"]["path"], path,
            "{arguments}"
        );
        assert_text_matches_structured(&result);
    }
    client.finish();
}

#[test]
fn compact_repeat_serves_valid_shapes_and_preserves_native_errors() {
    let mut client = McpClient::spawn_profile(
        Some("transport-success.json"),
        &["--profile", "compact"],
        None,
    );
    client.initialize();
    let expected = fixture("apply-success-result.json");
    let cases = [
        json!({
            "baseRevision": 7,
            "kind": "linear",
            "partId": "post-1",
            "count": 4,
            "offset": { "x": 2, "y": 0, "z": 0 },
            "idPrefix": "posts"
        }),
        json!({
            "baseRevision": 7,
            "kind": "radial",
            "partId": "panel-1",
            "count": 8,
            "idPrefix": "ring",
            "axis": "y",
            "pivot": { "x": 0, "y": 0, "z": 0 },
            "sweepDegrees": 360
        }),
        json!({
            "baseRevision": 7,
            "kind": "radial",
            "groupId": "group-panel",
            "count": 6,
            "idPrefix": "spokes",
            "axis": "z",
            "pivot": { "x": 0, "y": 1, "z": 0 },
            "sweepDegrees": 360,
            "alignRotation": false,
            "includeSource": false
        }),
        json!({
            "baseRevision": 7,
            "kind": "mirror",
            "groupId": "group-wing",
            "axis": "x",
            "idPrefix": "mir",
            "name": "Right wing"
        }),
        json!({
            "baseRevision": 7,
            "kind": "mirror",
            "partId": "post-1",
            "axis": "z",
            "idPrefix": "mir"
        }),
    ];
    for arguments in cases {
        let result = client.call_tool("repeat", arguments.clone());
        assert_eq!(result["isError"], false, "{arguments}");
        assert_eq!(result["structuredContent"], expected, "{arguments}");
        assert_text_matches_structured(&result);
    }

    for (arguments, path) in [
        (
            json!({
                "baseRevision": 7,
                "kind": "radial",
                "partId": "panel-1",
                "count": 8,
                "axis": "y",
                "pivot": { "x": 0, "y": 0, "z": 0 },
                "sweepDegrees": 361,
                "idPrefix": "ring"
            }),
            "sweepDegrees",
        ),
        (
            json!({
                "baseRevision": 7,
                "kind": "mirror",
                "groupId": "group-wing",
                "axis": "x",
                "idPrefix": "mir",
                "count": 2
            }),
            "count",
        ),
        (
            json!({
                "baseRevision": 7,
                "kind": "linear",
                "partId": "post-1",
                "groupId": "group-1",
                "count": 4,
                "offset": { "x": 2, "y": 0, "z": 0 },
                "idPrefix": "posts"
            }),
            "groupId",
        ),
    ] {
        let result = client.call_tool("repeat", arguments.clone());
        assert_eq!(result["isError"], true, "{arguments}");
        assert_eq!(
            result["structuredContent"]["code"], "invalid-arguments",
            "{arguments}"
        );
        assert_eq!(
            result["structuredContent"]["details"]["path"], path,
            "{arguments}"
        );
        assert_text_matches_structured(&result);
    }
    client.finish();

    let mut stale = McpClient::spawn_profile(
        Some("transport-stale.json"),
        &["--profile", "compact"],
        None,
    );
    stale.initialize();
    let stale_result = stale.call_tool(
        "repeat",
        json!({
            "baseRevision": 7,
            "kind": "linear",
            "partId": "post-1",
            "count": 4,
            "offset": { "x": 2, "y": 0, "z": 0 },
            "idPrefix": "posts"
        }),
    );
    assert_eq!(stale_result["isError"], true);
    assert_eq!(stale_result["structuredContent"]["code"], "stale-revision");
    assert_eq!(stale_result["structuredContent"]["revision"], 9);
    assert_eq!(stale_result["structuredContent"]["path"], "baseRevision");
    assert_text_matches_structured(&stale_result);
    stale.finish();

    let mut duplicate = McpClient::spawn_profile(
        Some("transport-duplicate-id.json"),
        &["--profile", "compact"],
        None,
    );
    duplicate.initialize();
    let duplicate_result = duplicate.call_tool(
        "repeat",
        json!({
            "baseRevision": 7,
            "kind": "mirror",
            "groupId": "group-wing",
            "axis": "x",
            "idPrefix": "mir"
        }),
    );
    assert_eq!(duplicate_result["isError"], true);
    assert_eq!(
        duplicate_result["structuredContent"],
        fixture("apply-duplicate-id-result.json")
    );
    assert_eq!(
        duplicate_result["structuredContent"]["issues"][0]["code"],
        "duplicate-id"
    );
    assert_text_matches_structured(&duplicate_result);
    duplicate.finish();

    let mut invalid = McpClient::spawn_profile(
        Some("transport-invalid.json"),
        &["--profile", "compact"],
        None,
    );
    invalid.initialize();
    let invalid_result = invalid.call_tool(
        "repeat",
        json!({
            "baseRevision": 7,
            "kind": "radial",
            "partId": "panel-1",
            "count": 4,
            "axis": "y",
            "pivot": { "x": 0, "y": 0, "z": 0 },
            "sweepDegrees": 360,
            "idPrefix": "ring"
        }),
    );
    assert_eq!(invalid_result["isError"], true);
    assert_eq!(
        invalid_result["structuredContent"],
        fixture("apply-invalid-result.json")
    );
    assert_text_matches_structured(&invalid_result);
    invalid.finish();
}

#[test]
fn compact_assemble_serves_valid_shapes_over_fixture_transport() {
    let mut client = McpClient::spawn_profile(
        Some("transport-success.json"),
        &["--profile", "compact"],
        None,
    );
    client.initialize();
    let expected = fixture("apply-success-result.json");
    for arguments in [
        json!({
            "baseRevision": 7,
            "partId": "cap-1",
            "placement": {
                "relativeTo": "building-1",
                "face": "top",
                "gap": 0.25
            }
        }),
        json!({
            "baseRevision": 7,
            "partId": "cap-1",
            "placement": {
                "relativeTo": "building-1",
                "side": "on-top",
                "align": ["x", "z"]
            }
        }),
        json!({
            "baseRevision": 7,
            "partId": "cap-1",
            "placement": {
                "relativeTo": "building-1",
                "align": ["y"]
            }
        }),
        json!({
            "baseRevision": 7,
            "mode": "attach",
            "nodeId": "part-antenna",
            "parentGroupId": "group-hull"
        }),
        json!({
            "baseRevision": 7,
            "mode": "attach",
            "nodeId": "part-antenna",
            "parentGroupId": "group-hull",
            "offset": { "x": 1, "y": 0, "z": 0 }
        }),
        json!({
            "baseRevision": 7,
            "mode": "fit",
            "partId": "beam-1",
            "axis": "x",
            "from": { "x": -2, "y": 1, "z": 0 },
            "to": { "x": 2, "y": 1, "z": 0 }
        }),
        json!({
            "baseRevision": 7,
            "mode": "connect",
            "partId": "strut-1",
            "primitive": "cylinder",
            "from": { "x": 0, "y": 0, "z": 0 },
            "to": { "x": 0, "y": 3, "z": 0 },
            "size": 0.25,
            "segments": 16
        }),
        json!({
            "baseRevision": 7,
            "mode": "mirror",
            "groupId": "group-wing",
            "axis": "x",
            "idPrefix": "mir",
            "name": "Right wing"
        }),
        json!({
            "baseRevision": 7,
            "mode": "mirror",
            "partId": "post-1",
            "axis": "z",
            "idPrefix": "mir"
        }),
    ] {
        let result = client.call_tool("assemble", arguments.clone());
        assert_eq!(result["isError"], false, "{arguments}");
        assert_eq!(result["structuredContent"], expected, "{arguments}");
        assert_text_matches_structured(&result);
    }
    for (arguments, path) in [
        (
            json!({
                "baseRevision": 7,
                "partId": "cap-1",
                "placement": {
                    "relativeTo": "building-1",
                    "face": "top",
                    "side": "on-top"
                }
            }),
            "placement",
        ),
        (
            json!({
                "baseRevision": 7,
                "partId": "cap-1",
                "placement": {
                    "relativeTo": "building-1",
                    "face": "top",
                    "gap": -0.5
                }
            }),
            "placement.gap",
        ),
        (
            json!({
                "baseRevision": 7,
                "partId": "cap-1",
                "placement": { "relativeTo": "building-1" }
            }),
            "placement",
        ),
        (
            json!({
                "baseRevision": 7,
                "mode": "attach",
                "nodeId": "group-hull",
                "parentGroupId": "group-hull"
            }),
            "parentGroupId",
        ),
        (
            json!({
                "baseRevision": 7,
                "mode": "fit",
                "partId": "beam-1",
                "axis": "x",
                "from": { "x": 1, "y": 1, "z": 1 },
                "to": { "x": 1, "y": 1, "z": 1 }
            }),
            "to",
        ),
        (
            json!({
                "baseRevision": 7,
                "mode": "mirror",
                "partId": "post-1",
                "groupId": "group-wing",
                "axis": "x",
                "idPrefix": "mir"
            }),
            "groupId",
        ),
        (
            json!({
                "baseRevision": 7,
                "mode": "connect",
                "partId": "strut-1",
                "primitive": "box",
                "from": { "x": 0, "y": 0, "z": 0 },
                "to": { "x": 0, "y": 2, "z": 0 },
                "size": 0.2,
                "segments": 8
            }),
            "segments",
        ),
        (
            json!({
                "baseRevision": 7,
                "mode": "fit",
                "partId": "beam-1",
                "axis": "x",
                "from": { "x": 0, "y": 0, "z": 0 },
                "to": { "x": 1, "y": 0, "z": 0 },
                "placement": { "relativeTo": "building-1", "face": "top" }
            }),
            "placement",
        ),
    ] {
        let result = client.call_tool("assemble", arguments.clone());
        assert_eq!(result["isError"], true, "{arguments}");
        assert_eq!(
            result["structuredContent"]["code"], "invalid-arguments",
            "{arguments}"
        );
        assert_eq!(
            result["structuredContent"]["details"]["path"], path,
            "{arguments}"
        );
        assert_text_matches_structured(&result);
    }
    client.finish();
}

#[test]
fn compact_assemble_preserves_native_stale_and_duplicate_errors() {
    let mut stale = McpClient::spawn_profile(
        Some("transport-stale.json"),
        &["--profile", "compact"],
        None,
    );
    stale.initialize();
    let stale_result = stale.call_tool(
        "assemble",
        json!({
            "baseRevision": 7,
            "partId": "cap-1",
            "placement": { "relativeTo": "building-1", "face": "top" }
        }),
    );
    assert_eq!(stale_result["isError"], true);
    assert_eq!(stale_result["structuredContent"]["code"], "stale-revision");
    assert_eq!(stale_result["structuredContent"]["path"], "baseRevision");
    assert_text_matches_structured(&stale_result);
    stale.finish();

    let mut invalid = McpClient::spawn_profile(
        Some("transport-invalid.json"),
        &["--profile", "compact"],
        None,
    );
    invalid.initialize();
    let invalid_result = invalid.call_tool(
        "assemble",
        json!({
            "baseRevision": 7,
            "partId": "cap-1",
            "placement": { "relativeTo": "building-1", "face": "top" }
        }),
    );
    assert_eq!(invalid_result["isError"], true);
    assert_eq!(
        invalid_result["structuredContent"],
        fixture("apply-invalid-result.json")
    );
    assert_text_matches_structured(&invalid_result);
    invalid.finish();
}

#[test]
fn compact_create_part_preserves_native_stale_and_duplicate_errors() {
    let mut stale = McpClient::spawn_profile(
        Some("transport-stale.json"),
        &["--profile", "compact"],
        None,
    );
    stale.initialize();
    let stale_result = stale.call_tool(
        "create_part",
        json!({
            "baseRevision": 7,
            "partId": "fresh-box",
            "primitive": "box",
            "dimensions": { "x": 1, "y": 1, "z": 1 }
        }),
    );
    assert_eq!(stale_result["isError"], true);
    assert_eq!(
        stale_result["structuredContent"]["ok"],
        fixture("apply-stale-result.json")["ok"]
    );
    assert_eq!(
        stale_result["structuredContent"]["code"], "stale-revision"
    );
    assert_eq!(stale_result["structuredContent"]["revision"], 9);
    assert_eq!(
        stale_result["structuredContent"]["path"], "baseRevision"
    );
    assert!(stale_result["structuredContent"]["guidance"]
        .as_str()
        .unwrap()
        .contains("inspect_scene"));
    assert_eq!(
        stale_result["structuredContent"]["reference"],
        "inspect_scene {\"query\":{\"kind\":\"summary\"}}"
    );
    assert_text_matches_structured(&stale_result);
    stale.finish();

    let mut duplicate = McpClient::spawn_profile(
        Some("transport-duplicate-id.json"),
        &["--profile", "compact"],
        None,
    );
    duplicate.initialize();
    let duplicate_result = duplicate.call_tool(
        "create_part",
        json!({
            "baseRevision": 7,
            "partId": "taken-part",
            "primitive": "box",
            "dimensions": { "x": 1, "y": 1, "z": 1 }
        }),
    );
    assert_eq!(duplicate_result["isError"], true);
    let expected = fixture("apply-duplicate-id-result.json");
    assert_eq!(duplicate_result["structuredContent"], expected);
    assert_eq!(
        duplicate_result["structuredContent"]["issues"][0]["code"],
        "duplicate-id"
    );
    assert_eq!(
        duplicate_result["structuredContent"]["issues"][0]["path"],
        "commands[0].partId"
    );
    assert_text_matches_structured(&duplicate_result);
    duplicate.finish();
}

#[test]
fn compact_named_workflow_runs_end_to_end_over_stdio() {
    let mut client = McpClient::spawn_profile(
        Some("transport-compact-workflow.json"),
        &["--profile", "compact"],
        None,
    );
    let initialized = client.initialize();
    let instructions = initialized["result"]["instructions"]
        .as_str()
        .expect("compact initialize carries server instructions");
    for marker in [
        "create_part",
        "assemble",
        "repeat",
        "style_parts",
        "build_assembly",
        "render_preview",
        "inspect_object",
        "review_model",
        "text-only",
        "advanced fallback",
    ] {
        assert!(
            instructions.contains(marker),
            "compact initialize guide missing {marker}"
        );
    }
    assert!(instructions.len() <= 1400);

    let summary = client.call_tool(
        "inspect_scene",
        json!({ "query": { "kind": "summary" } }),
    );
    assert_eq!(summary["isError"], false);
    let mut revision = summary["structuredContent"]["revision"].as_u64().unwrap();

    let preview = client.call_tool(
        "render_preview",
        json!({
            "baseRevision": revision,
            "views": ["front", "side", "three-quarter"],
            "targetGroupIds": ["group-storefront"],
            "padding": 0.15
        }),
    );
    assert_eq!(preview["isError"], false);
    assert_eq!(preview["content"][0]["type"], "image");
    assert_eq!(preview["structuredContent"]["revision"], revision);
    assert_eq!(preview["structuredContent"]["views"], json!(["front", "side", "three-quarter"]));
    assert!(preview["structuredContent"].get("png").is_none());

    let created = client.call_tool(
        "create_part",
        json!({
            "baseRevision": revision,
            "partId": "crate-1",
            "primitive": "box",
            "dimensions": { "x": 1.2, "y": 0.8, "z": 1.0 },
            "position": { "x": 0.0, "y": 0.4, "z": 0.0 },
            "color": "#c8963c"
        }),
    );
    assert_eq!(created["isError"], false);
    revision = created["structuredContent"]["revision"].as_u64().unwrap();

    for (name, arguments) in [
        (
            "assemble",
            json!({
                "baseRevision": revision,
                "mode": "placement",
                "partId": "crate-1",
                "placement": { "relativeTo": "part-sign", "face": "top", "gap": 0.25 }
            }),
        ),
        (
            "assemble",
            json!({
                "baseRevision": revision,
                "mode": "fit",
                "partId": "beam-1",
                "axis": "x",
                "from": { "x": -1.0, "y": 0.0, "z": 0.0 },
                "to": { "x": 1.0, "y": 0.0, "z": 0.0 }
            }),
        ),
        (
            "assemble",
            json!({
                "baseRevision": revision,
                "mode": "connect",
                "partId": "strut-1",
                "primitive": "box",
                "from": { "x": 0.0, "y": 0.0, "z": 0.0 },
                "to": { "x": 0.0, "y": 2.0, "z": 0.0 },
                "size": 0.2
            }),
        ),
        (
            "assemble",
            json!({
                "baseRevision": revision,
                "mode": "mirror",
                "partId": "crate-1",
                "axis": "x",
                "idPrefix": "mir"
            }),
        ),
        (
            "assemble",
            json!({
                "baseRevision": revision,
                "mode": "attach",
                "nodeId": "crate-1",
                "parentGroupId": "group-storefront"
            }),
        ),
        (
            "repeat",
            json!({
                "baseRevision": revision,
                "kind": "linear",
                "partId": "crate-1",
                "count": 3,
                "offset": { "x": 1.5, "y": 0.0, "z": 0.0 },
                "idPrefix": "crates"
            }),
        ),
        (
            "style_parts",
            json!({
                "baseRevision": revision,
                "style": "color",
                "partIds": ["crate-1"],
                "color": "#2d3138"
            }),
        ),
        (
            "apply_edits",
            json!({
                "dslVersion": 1,
                "baseRevision": revision,
                "label": "Advanced fallback",
                "commands": [{
                    "type": "set-part",
                    "partId": "crate-1",
                    "baseColor": [200, 150, 60, 255]
                }]
            }),
        ),
    ] {
        let result = client.call_tool(name, arguments);
        assert_eq!(result["isError"], false, "{name}");
        let returned = result["structuredContent"]["revision"].as_u64().unwrap();
        revision = returned;
        assert_eq!(result["structuredContent"]["revision"], 8);
    }
    assert_eq!(revision, 8);
    client.finish();
}

#[test]
fn full_profile_keeps_legacy_workflow_and_compact_initialize_guide() {
    let mut full = McpClient::spawn_profile(None, &["--profile", "full"], None);
    let initialized = full.initialize();
    let instructions = initialized["result"]["instructions"]
        .as_str()
        .expect("full initialize carries server instructions");
    assert!(instructions.contains("apply_edits"));
    assert!(!instructions.contains("create_part"));
    let rejected = full.request(
        "tools/call",
        json!({ "name": "create_part", "arguments": {} }),
    );
    assert!(rejected["error"]["message"]
        .as_str()
        .is_some_and(|message| message.contains("unknown tool")));
    full.finish();

    let mut compact = McpClient::spawn_profile(None, &["--profile", "compact"], None);
    let initialized = compact.initialize();
    let instructions = initialized["result"]["instructions"]
        .as_str()
        .expect("compact initialize carries server instructions");
    assert!(instructions.contains("create_part"));
    assert!(instructions.contains("review_model"));
    assert!(instructions.contains("advanced fallback"));
    assert!(instructions.len() <= 1400);
    compact.finish();
}

#[test]
fn compact_profile_serves_render_preview_image_and_metadata() {
    let mut client =
        McpClient::spawn_profile(Some("transport-render-preview.json"), &["--profile", "compact"], None);
    client.initialize();
    let rendered = client.call_tool(
        "render_preview",
        json!({
            "baseRevision": 7,
            "views": ["front", "side", "three-quarter"],
            "targetGroupIds": ["g-frigate"],
            "padding": 0.15
        }),
    );
    assert_eq!(rendered["isError"], false);
    assert_eq!(rendered["content"][0]["type"], "image");
    assert_eq!(rendered["content"][0]["mimeType"], "image/png");
    let metadata = &rendered["structuredContent"];
    assert_eq!(metadata["ok"], true);
    assert_eq!(metadata["revision"], 7);
    assert_eq!(metadata["width"], 768);
    assert_eq!(metadata["height"], 256);
    assert_eq!(metadata["columns"], 3);
    assert_eq!(metadata["views"], json!(["front", "side", "three-quarter"]));
    assert_eq!(metadata["framing"]["center"], json!([1.25, 2.5, -0.75]));
    assert_eq!(metadata["cells"][0]["label"], "front");
    assert_eq!(metadata["cells"][1]["label"], "side");
    assert_eq!(metadata["cells"][1]["view"], "left");
    assert_eq!(metadata["cells"][1]["renderHeadingDegrees"], -90);
    assert_eq!(metadata["cells"][2]["label"], "three-quarter");
    assert!(metadata.get("png").is_none());
    assert_eq!(rendered["content"][1]["type"], "text");
    assert_eq!(rendered["content"][1]["text"], compact(metadata));
    assert!(compact(metadata).len() <= 4096);
    client.finish();

    let mut full = McpClient::spawn_profile(Some("transport-render-preview.json"), &["--profile", "full"], None);
    full.initialize();
    let rejected = full.request(
        "tools/call",
        json!({ "name": "render_preview", "arguments": { "baseRevision": 7 } }),
    );
    assert!(
        rejected["error"]["message"]
            .as_str()
            .is_some_and(|message| message.contains("unknown tool")),
        "render_preview is compact-only: {rejected}"
    );
    full.finish();
}

#[test]
fn compact_render_preview_candidate_lighting_probe_reports_compared_mismatch_and_unmeasured_over_stdio() {
    let candidate_arguments = json!({
        "baseRevision": 7,
        "views": ["front", "side"],
        "columns": 2,
        "width": 64,
        "height": 32,
        "targetPartIds": ["part-hull"],
        "padding": 0.1,
        "candidates": [
            {
                "id": "bow-a",
                "previewBatch": {
                    "dslVersion": 1,
                    "baseRevision": 7,
                    "commands": [{
                        "type": "add-part",
                        "partId": "bow-a",
                        "primitive": "box",
                        "parentGroupId": "group-hull",
                        "position": { "x": 0, "y": 0.6, "z": 0 },
                        "scale": { "x": 1.4, "y": 0.2, "z": 0.3 }
                    }]
                }
            },
            {
                "id": "bow-b",
                "previewBatch": {
                    "dslVersion": 1,
                    "baseRevision": 7,
                    "commands": [{
                        "type": "add-part",
                        "partId": "bow-b",
                        "primitive": "box",
                        "parentGroupId": "group-hull",
                        "position": { "x": 0, "y": 0.6, "z": 0 },
                        "scale": { "x": 0.9, "y": 0.2, "z": 0.3 }
                    }]
                }
            }
        ]
    });
    for (fixture_name, expected_status, expected_lighting_status, expected_consistent, expected_source) in [
        (
            "transport-composition-decision.json",
            "compared",
            "matched",
            true,
            "visiblePixelMasks-probe",
        ),
        (
            "transport-composition-decision-mismatch.json",
            "lighting-mismatch",
            "mismatch",
            false,
            "visiblePixelMasks-probe",
        ),
        (
            "transport-composition-decision-unmeasured.json",
            "lighting-unmeasured",
            "unmeasured",
            false,
            "unmeasured",
        ),
    ] {
        let mut client = McpClient::spawn_profile(
            Some(fixture_name),
            &["--profile", "compact"],
            None,
        );
        client.initialize();
        let rendered = client.call_tool("render_preview", candidate_arguments.clone());
        assert_eq!(rendered["isError"], false, "{fixture_name}: {rendered}");
        assert_eq!(rendered["content"].as_array().unwrap().len(), 3, "{fixture_name}");
        assert_eq!(rendered["content"][0]["type"], "image", "{fixture_name}");
        assert_eq!(rendered["content"][1]["type"], "image", "{fixture_name}");
        assert_eq!(rendered["content"][2]["type"], "text", "{fixture_name}");
        // MCP image content blocks carry no label field; order identifies each
        // candidate and the caveat states this explicitly.
        assert!(rendered["content"][0].get("label").is_none(), "{fixture_name}");
        let metadata = &rendered["structuredContent"];
        assert_eq!(metadata["status"], expected_status, "{fixture_name}");
        assert_eq!(metadata["lightingStatus"], expected_lighting_status, "{fixture_name}");
        assert_eq!(metadata["lightingConsistent"], expected_consistent, "{fixture_name}");
        assert_eq!(
            metadata["candidates"][0]["lightingSource"],
            expected_source,
            "{fixture_name}"
        );
        assert!(
            metadata["caveats"]
                .as_array()
                .unwrap()
                .iter()
                .any(|caveat| caveat.as_str().unwrap().contains("unlabeled")),
            "{fixture_name}"
        );
        assert_eq!(rendered["content"][2]["text"], compact(metadata), "{fixture_name}");
        client.finish();
    }
}

#[test]
fn both_profiles_serve_fixture_transport_calls_over_stdio() {
    let batches = [all_four_command_batch()];
    for args in [vec!["--profile", "full"], vec!["--profile", "compact"]] {
        let mut client =
            McpClient::spawn_profile(Some("transport-success.json"), &args, None);
        client.initialize();
        let inspect = client.call_tool("inspect_scene", json!({}));
        assert_eq!(inspect["isError"], false);
        assert_eq!(inspect["structuredContent"], fixture("scene-inspection.json"));
        let applied = client.call_tool("apply_edits", batches[0].clone());
        assert_eq!(applied["isError"], false);
        assert_eq!(
            applied["structuredContent"],
            fixture("apply-success-result.json")
        );
        client.finish();

        let mut render =
            McpClient::spawn_profile(Some("transport-render.json"), &args, None);
        render.initialize();
        let rendered = render.call_tool("render_scene", json!({"baseRevision": 7}));
        assert_eq!(rendered["isError"], false);
        assert_eq!(rendered["content"][0]["type"], "image");
        render.finish();

        let mut export =
            McpClient::spawn_profile(Some("transport-export.json"), &args, None);
        export.initialize();
        let exported = export.call_tool("export_scene", json!({"baseRevision": 7}));
        assert_eq!(exported["isError"], false);
        assert_eq!(exported["content"][0]["type"], "resource");
        export.finish();
    }
}

#[test]
fn compact_and_full_profiles_reject_unsafe_batches_unchanged() {
    let unsafe_batch = json!({
        "dslVersion": 1,
        "baseRevision": 7,
        "commands": [
            { "type": "transform-part", "partId": "part-sign", "scale": { "x": -1, "y": 1, "z": 1 } },
            { "type": "set-metadata", "nodeId": "__proto__", "extras": { "x": 1 } }
        ],
        "force": true,
        "path": "/tmp/unsafe.lowpoly"
    });
    let expected = fixture("apply-invalid-result.json");
    for args in [vec!["--profile", "full"], vec!["--profile", "compact"]] {
        let mut client =
            McpClient::spawn_profile(Some("transport-invalid.json"), &args, None);
        client.initialize();
        let rejected = client.call_tool("apply_edits", unsafe_batch.clone());
        assert_eq!(rejected["isError"], true);
        assert_eq!(rejected["structuredContent"], expected);
        assert_text_matches_structured(&rejected);
        client.finish();
    }
}

#[test]
fn tools_list_utf8_wire_bytes_are_measured_and_compact_reduces_them() {
    let mut full = McpClient::spawn_profile(None, &["--profile", "full"], None);
    full.initialize();
    let full_listed = full.request("tools/list", json!({}));
    let full_tools = full_listed["result"]["tools"].as_array().unwrap();
    assert_eq!(
        full_tools.len(),
        modler_mcp::CatalogProfile::Full.tool_names().len()
    );
    let full_names: Vec<_> = full_tools
        .iter()
        .map(|tool| tool["name"].as_str().unwrap())
        .collect();
    assert_eq!(full_names, modler_mcp::CatalogProfile::Full.tool_names());
    assert!(!full_names.contains(&"create_part"));
    assert!(!full_names.contains(&"repeat"));
    assert!(!full_names.contains(&"build_assembly"));
    let full_bytes = full.lines.last().expect("full tools/list line").len();
    full.finish();

    let mut compact = McpClient::spawn_profile(None, &["--profile", "compact"], None);
    compact.initialize();
    let compact_listed = compact.request("tools/list", json!({}));
    assert_eq!(
        compact_listed["result"]["tools"].as_array().unwrap().len(),
        modler_mcp::CatalogProfile::Compact.tool_names().len()
    );
    assert_eq!(modler_mcp::COMPACT_TOOL_NAMES_WITHOUT_GENERATED.len(), 22);
    let compact_bytes = compact.lines.last().expect("compact tools/list line").len();
    compact.finish();

    assert_eq!(
        full_bytes,
        modler_mcp::FULL_TOOLS_LIST_WIRE_BYTES,
        "full tools/list wire bytes match the recorded regression baseline"
    );
    assert_eq!(
        compact_bytes,
        modler_mcp::COMPACT_TOOLS_LIST_WIRE_BYTES,
        "compact tools/list wire bytes match the recorded regression baseline"
    );
    assert!(
        compact_bytes * 5 < full_bytes,
        "compact tools/list must stay under 20% of full bytes ({compact_bytes} vs {full_bytes})"
    );
    let reduction_percent = (full_bytes - compact_bytes) * 100 / full_bytes;
    assert!(reduction_percent >= 80, "reduction {reduction_percent}%");
}

#[test]
fn external_setup_profile_examples_select_named_catalog_and_diagnose_mismatch() {
    use modler_mcp::diagnose::{run_diagnostic, DiagnoseOptions};
    use std::time::Duration;

    // Empty argv and explicit compact must serve the same catalog.
    let cases: Vec<(Vec<&str>, modler_mcp::CatalogProfile, Vec<&str>, usize)> = vec![
        (
            vec![],
            modler_mcp::CatalogProfile::Compact,
            modler_mcp::CatalogProfile::Compact.tool_names().to_vec(),
            modler_mcp::COMPACT_TOOLS_LIST_WIRE_BYTES,
        ),
        (
            vec!["--profile", "full"],
            modler_mcp::CatalogProfile::Full,
            modler_mcp::CatalogProfile::Full.tool_names().to_vec(),
            modler_mcp::FULL_TOOLS_LIST_WIRE_BYTES,
        ),
        (
            vec!["--profile", "compact"],
            modler_mcp::CatalogProfile::Compact,
            modler_mcp::CatalogProfile::Compact.tool_names().to_vec(),
            modler_mcp::COMPACT_TOOLS_LIST_WIRE_BYTES,
        ),
    ];
    let mut fingerprints = Vec::new();
    for (args, profile, expected_tools, expected_bytes) in cases {
        let mut client = McpClient::spawn_profile(None, &args, None);
        let init = client.initialize();
        let meta = &init["result"]["_meta"][modler_mcp::BUILD_IDENTITY_META_KEY];
        let expected_identity = modler_mcp::embedded_build_identity_for(profile);
        assert_eq!(meta["catalogProfile"], profile.as_str());
        assert_eq!(meta["buildId"], expected_identity.build_id);
        assert_eq!(
            meta["catalogFingerprint"],
            expected_identity.catalog_fingerprint
        );
        fingerprints.push(meta["catalogFingerprint"].as_str().unwrap().to_owned());

        let listed = client.request("tools/list", json!({}));
        let names: Vec<&str> = listed["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|tool| tool["name"].as_str().unwrap())
            .collect();
        assert_eq!(names, expected_tools);
        assert_eq!(names.len(), profile.tool_names().len());
        let last = client.lines.last().expect("tools/list wire line");
        assert_eq!(last.len(), expected_bytes);
        assert_eq!(
            client.lines.len(),
            2,
            "catalog verification sends only initialize and tools/list; no tool calls or model exposure"
        );
        client.finish();
    }
    assert_ne!(fingerprints[0], fingerprints[1]);
    assert_eq!(fingerprints[0], fingerprints[2]);

    // Preserve role configuration alongside the compact profile example.
    let mut role = McpClient::spawn_profile_with_specialist(
        None,
        &["--profile", "compact"],
        None,
        "specialist-config-role-animation.json",
    );
    let init = role.initialize();
    let meta = &init["result"]["_meta"][modler_mcp::BUILD_IDENTITY_META_KEY];
    assert_eq!(meta["catalogProfile"], "compact");
    assert_eq!(
        meta["catalogFingerprint"],
        modler_mcp::expected_catalog_fingerprint_for(modler_mcp::CatalogProfile::Compact)
    );
    let specialist = &init["result"]["_meta"][modler_mcp::specialist::SPECIALIST_META_KEY];
    assert_eq!(specialist["role"], "animation");
    assert_eq!(specialist["roleConfigured"], true);
    assert_eq!(specialist["catalogProfile"], "compact");
    let listed = role.request("tools/list", json!({}));
    let names: Vec<&str> = listed["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| tool["name"].as_str().unwrap())
        .collect();
    assert!(names.contains(&"specialist_review"));
    assert!(!names.contains(&"style_parts"));
    role.finish();

    // Fingerprint/profile mismatch diagnostics for the wrong selected catalog.
    let helper = Path::new(env!("CARGO_BIN_EXE_modler-mcp"));
    let mut options = DiagnoseOptions {
        timeout: Duration::from_secs(10),
        ..DiagnoseOptions::default()
    };
    options.helper_args = vec!["--profile".to_owned(), "full".to_owned()];
    let mismatch = run_diagnostic(helper, &options).expect("full helper answers diagnostic");
    assert_eq!(mismatch.identity_status, "drift");
    let diagnostic = mismatch
        .identity_diagnostic
        .as_deref()
        .expect("mismatch names profile and fingerprint");
    assert!(diagnostic.contains("catalog profile"));
    assert!(diagnostic.contains("catalog fingerprint"));
    assert!(mismatch
        .capability_mismatches
        .iter()
        .any(|row| row.kind == "catalog-profile"));
    assert!(mismatch
        .capability_mismatches
        .iter()
        .any(|row| row.kind == "catalog-fingerprint"));

    options.helper_args = vec!["--profile".to_owned(), "compact".to_owned()];
    let matched = run_diagnostic(helper, &options).expect("compact helper answers diagnostic");
    assert_eq!(matched.identity_status, "match");
    assert!(matched.matches_expected());
}

#[test]
fn compact_inspect_object_post_fixture_reports_bounds_and_contact() {
    let mut client = McpClient::spawn_profile(
        Some("transport-inspect-object-post.json"),
        &["--profile", "compact"],
        None,
    );
    client.initialize();
    let result = client.call_tool("inspect_object", json!({"nodeId":"part-post"}));
    assert_eq!(result["isError"], false);
    assert_text_matches_structured(&result);
    let value = &result["structuredContent"];
    assert_eq!(value["kind"], "object");
    assert_eq!(value["revision"], 7);
    assert_eq!(value["object"]["bounds"]["height"].as_f64().unwrap(), 2.0);
    assert_eq!(value["object"]["bounds"]["top"].as_f64().unwrap(), 2.0);
    assert_eq!(value["object"]["bounds"]["bottom"].as_f64().unwrap(), 0.0);
    assert_eq!(value["contact"]["touchingIds"], json!(["part-cap"]));
    assert_eq!(value["contact"]["incomplete"]["any"], false);
    assert!(value["object"].get("vertices").is_none());
    assert!(value["contact"].get("vertices").is_none());
    client.finish();
}

#[test]
fn compact_inspect_object_fixture_script_records_exact_queries() {
    let mut client = McpClient::spawn_profile(
        Some("transport-inspect-object-query-mismatch.json"),
        &["--profile", "compact"],
        None,
    );
    client.initialize();
    let result = client.call_tool("inspect_object", json!({"nodeId":"part-post"}));
    assert_eq!(result["isError"], true);
    assert_eq!(result["structuredContent"]["code"], "incompatible");
    assert_text_matches_structured(&result);
    client.finish();
}

#[test]
fn compact_inspect_object_rotation_nested_group_and_empty_group() {
    let mut rotated = McpClient::spawn_profile(
        Some("transport-inspect-object-rotated.json"),
        &["--profile", "compact"],
        None,
    );
    rotated.initialize();
    let rotation = rotated.call_tool("inspect_object", json!({"nodeId":"part-rotated"}));
    assert_eq!(rotation["isError"], false);
    assert_eq!(
        rotation["structuredContent"]["object"]["world"]["trs"]["rotation"]["y"],
        json!(0.7071067811865476)
    );
    assert_eq!(
        rotation["structuredContent"]["object"]["bounds"]["worldSize"]["z"]
            .as_f64()
            .unwrap(),
        1.0
    );
    assert_eq!(rotation["structuredContent"]["contact"]["isIsolated"], true);
    rotated.finish();

    let mut nested = McpClient::spawn_profile(
        Some("transport-inspect-object-group.json"),
        &["--profile", "compact"],
        None,
    );
    nested.initialize();
    let group = nested.call_tool("inspect_object", json!({"nodeId":"group-mid"}));
    assert_eq!(group["isError"], false);
    assert_eq!(group["structuredContent"]["object"]["nodeKind"], "group");
    assert_eq!(
        group["structuredContent"]["object"]["parentGroupId"],
        "group-root"
    );
    assert_eq!(
        group["structuredContent"]["object"]["bounds"]["worldSize"]["y"]
            .as_f64()
            .unwrap(),
        2.0
    );
    assert_eq!(
        group["structuredContent"]["contact"]["scope"],
        json!({"groupId":"group-mid","includeDescendants":true})
    );
    nested.finish();

    let mut empty = McpClient::spawn_profile(
        Some("transport-inspect-object-empty-group.json"),
        &["--profile", "compact"],
        None,
    );
    empty.initialize();
    let empty_group = empty.call_tool("inspect_object", json!({"nodeId":"group-empty"}));
    assert_eq!(empty_group["isError"], false);
    assert_eq!(
        empty_group["structuredContent"]["object"]["bounds"],
        Value::Null
    );
    assert_eq!(
        empty_group["structuredContent"]["object"]["boundsState"],
        "empty-group"
    );
    assert_eq!(
        empty_group["structuredContent"]["contact"]["touchingIds"],
        json!([])
    );
    empty.finish();
}

#[test]
fn compact_inspect_object_truncation_isolation_and_selection() {
    let mut truncated = McpClient::spawn_profile(
        Some("transport-inspect-object-truncated.json"),
        &["--profile", "compact"],
        None,
    );
    truncated.initialize();
    let truncated_result = truncated.call_tool("inspect_object", json!({"nodeId":"part-post"}));
    assert_eq!(truncated_result["isError"], false);
    let contact = &truncated_result["structuredContent"]["contact"];
    assert_eq!(contact["incomplete"]["any"], true);
    assert_eq!(contact["incomplete"]["searchTruncated"], true);
    assert_eq!(contact["incomplete"]["searchIncompleteReason"], "pair-budget");
    assert_eq!(contact["incomplete"]["pairsPageTruncated"], true);
    assert_eq!(contact["incomplete"]["componentsTruncated"], true);
    assert_eq!(contact["incomplete"]["isolatedPartIdsTruncated"], true);
    assert_eq!(contact["componentsTruncated"], true);
    assert_eq!(contact["search"]["truncated"], true);
    assert_eq!(contact["nextCursor"], json!({"revision":7,"offset":64}));
    truncated.finish();

    let mut isolated = McpClient::spawn_profile(
        Some("transport-inspect-object-isolated.json"),
        &["--profile", "compact"],
        None,
    );
    isolated.initialize();
    let isolated_result = isolated.call_tool("inspect_object", json!({"nodeId":"part-isolated"}));
    assert_eq!(isolated_result["isError"], false);
    assert_eq!(
        isolated_result["structuredContent"]["contact"]["isIsolated"],
        true
    );
    assert_eq!(
        isolated_result["structuredContent"]["contact"]["isolatedPartIds"],
        json!(["part-isolated"])
    );
    isolated.finish();

    let mut selection = McpClient::spawn_profile(
        Some("transport-inspect-object-selection.json"),
        &["--profile", "compact"],
        None,
    );
    selection.initialize();
    let selected = selection.call_tool(
        "inspect_object",
        json!({"selection":true,"baseRevision":7}),
    );
    assert_eq!(selected["isError"], false);
    assert_text_matches_structured(&selected);
    let selected_value = &selected["structuredContent"];
    assert_eq!(selected_value["kind"], "selection");
    assert_eq!(selected_value["revision"], 7);
    assert_eq!(
        selected_value["selection"],
        json!({
            "partIds": ["part-sign"],
            "groupIds": ["group-storefront"],
            "faceIds": ["part-sign-face-front"]
        })
    );
    let selected_text = serde_json::to_string(selected_value).unwrap();
    assert!(!selected_text.contains("baseColor"));
    assert!(!selected_text.contains("textureId"));
    assert!(!selected_text.contains("\"parts\""));
    selection.finish();
}

#[test]
fn compact_inspect_object_revision_race_and_pin_mismatch_fail_stale() {
    let mut stale = McpClient::spawn_profile(
        Some("transport-inspect-object-stale.json"),
        &["--profile", "compact"],
        None,
    );
    stale.initialize();
    let raced = stale.call_tool("inspect_object", json!({"nodeId":"part-post"}));
    assert_eq!(raced["isError"], true);
    assert_eq!(raced["structuredContent"]["code"], "stale-revision");
    assert!(raced["structuredContent"].get("object").is_none());
    assert_text_matches_structured(&raced);
    stale.finish();

    let mut mismatch = McpClient::spawn_profile(
        Some("transport-inspect-object-post.json"),
        &["--profile", "compact"],
        None,
    );
    mismatch.initialize();
    let pinned = mismatch.call_tool(
        "inspect_object",
        json!({"nodeId":"part-post","baseRevision":6}),
    );
    assert_eq!(pinned["isError"], true);
    assert_eq!(pinned["structuredContent"]["code"], "stale-revision");
    mismatch.finish();
}

#[test]
fn compact_review_model_fixture_scenarios_report_actionable_findings() {
    // Correct assembly: text-only usable, measured dimensions and passing targets.
    let mut correct = McpClient::spawn_profile(
        Some("transport-review-model-correct.json"),
        &["--profile", "compact"],
        None,
    );
    correct.initialize();
    let result = correct.call_tool(
        "review_model",
        json!({
            "baseRevision": 7,
            "target": {
                "width": 2.0,
                "height": 2.3,
                "depth": 2.0,
                "absoluteTolerance": 0.02,
                "relativeTolerance": 0.0
            }
        }),
    );
    assert_eq!(result["isError"], false);
    let summary = bounded_review_summary(&result);
    assert_eq!(summary["coverage"]["spatial"], json!([3, 3]));
    assert_eq!(summary["coverage"]["contact"], "complete");
    assert_eq!(summary["incomplete"], json!([]));
    assert_eq!(summary["findings"], json!([]));
    assert!(!summary["next"].as_array().unwrap().is_empty());
    assert_eq!(result["content"].as_array().unwrap().len(), 1);
    assert_eq!(result["content"][0]["type"], "text");
    let value = &result["structuredContent"];
    assert_eq!(value["kind"], "model-review");
    assert_eq!(value["revision"], 7);
    assert_eq!(value["readOnly"], true);
    assert_eq!(value["facts"]["dimensions"]["height"], 2.3);
    assert_eq!(value["facts"]["targetComparison"]["status"], "pass");
    assert_eq!(value["heuristics"]["suspiciousGaps"], json!([]));
    assert_eq!(value["incomplete"]["any"], false);
    assert_eq!(value["preview"]["included"], false);
    assert!(value["suggestedActions"][0]
        .as_str()
        .unwrap()
        .contains("No flagged findings"));
    correct.finish();

    // Floating cap: heuristic near-gap + isolation, partial target comparison.
    let mut floating = McpClient::spawn_profile(
        Some("transport-review-model-floating.json"),
        &["--profile", "compact"],
        None,
    );
    floating.initialize();
    let floating_result = floating.call_tool(
        "review_model",
        json!({
            "baseRevision": 7,
            "target": {
                "width": 2.0,
                "height": 2.3,
                "depth": 2.0,
                "absoluteTolerance": 0.02,
                "relativeTolerance": 0.0
            }
        }),
    );
    assert_eq!(floating_result["isError"], false);
    let floating_summary = bounded_review_summary(&floating_result);
    assert_eq!(floating_summary["findings"][0]["code"], "target-fail");
    assert!(floating_summary["findings"]
        .as_array()
        .unwrap()
        .iter()
        .any(|finding| finding["code"] == "possible-isolation"
            && finding["certainty"] == "heuristic"));
    assert_eq!(floating_result["content"].as_array().unwrap().len(), 1);
    let floating_value = &floating_result["structuredContent"];
    assert_eq!(floating_value["facts"]["dimensions"]["height"], 2.34);
    assert_eq!(floating_value["facts"]["targetComparison"]["status"], "partial");
    let flags = floating_value["heuristics"]["suspiciousGaps"]
        .as_array()
        .unwrap();
    assert!(flags.iter().any(|flag| flag["kind"] == "near-gap"
        && flag["affectedIds"] == json!(["part-post", "part-cap"])));
    assert!(flags.iter().any(|flag| flag["kind"] == "isolated-part"
        && flag["affectedIds"] == json!(["part-cap"])));
    assert!(floating_value["suggestedActions"]
        .as_array()
        .unwrap()
        .iter()
        .any(|action| action.as_str().unwrap().contains("No automatic repair was applied")));
    floating.finish();

    // Intentional gap within tolerance: not flagged, measured gap kept.
    let mut intentional = McpClient::spawn_profile(
        Some("transport-review-model-intentional.json"),
        &["--profile", "compact"],
        None,
    );
    intentional.initialize();
    let intentional_result = intentional.call_tool(
        "review_model",
        json!({
            "baseRevision": 7,
            "gapTolerance": 0.02,
            "nearGap": 0.05,
            "target": { "height": 2.3, "absoluteTolerance": 0.02, "relativeTolerance": 0.0 }
        }),
    );
    assert_eq!(intentional_result["isError"], false);
    let intentional_value = &intentional_result["structuredContent"];
    assert_eq!(intentional_value["facts"]["gaps"]["tolerance"], 0.02);
    assert_eq!(
        intentional_value["heuristics"]["suspiciousGaps"],
        json!([])
    );
    assert_eq!(
        intentional_value["facts"]["targetComparison"]["status"],
        "pass"
    );
    intentional.finish();

    // Intersecting parts: confirmed measured intersection and next action.
    let mut overlap = McpClient::spawn_profile(
        Some("transport-review-model-overlap.json"),
        &["--profile", "compact"],
        None,
    );
    overlap.initialize();
    let overlap_result = overlap.call_tool("review_model", json!({"baseRevision": 7}));
    assert_eq!(overlap_result["isError"], false);
    let overlap_value = &overlap_result["structuredContent"];
    let confirmed = overlap_value["facts"]["intersections"]["confirmed"]
        .as_array()
        .unwrap();
    assert_eq!(confirmed.len(), 1);
    assert_eq!(confirmed[0]["pairId"], "part-post::part-cap");
    assert_eq!(confirmed[0]["triangleIntersections"], 4);
    assert!(overlap_value["suggestedActions"]
        .as_array()
        .unwrap()
        .iter()
        .any(|action| action
            .as_str()
            .unwrap()
            .contains("Confirmed triangle intersection")));
    overlap.finish();
}

#[test]
fn compact_review_model_optional_preview_matches_same_revision() {
    let mut client = McpClient::spawn_profile(
        Some("transport-review-model-correct.json"),
        &["--profile", "compact"],
        None,
    );
    client.initialize();
    let result = client.call_tool(
        "review_model",
        json!({"baseRevision": 7, "includePreview": true}),
    );
    assert_eq!(result["isError"], false);
    assert_eq!(result["content"].as_array().unwrap().len(), 2);
    assert_eq!(result["content"][0]["type"], "text");
    assert_eq!(result["content"][1]["type"], "image");
    assert_eq!(result["content"][1]["mimeType"], "image/png");
    let summary = bounded_review_summary(&result);
    assert_eq!(summary["coverage"]["spatial"], json!([3, 3]));
    assert!(!summary["next"].as_array().unwrap().is_empty());
    let preview = &result["structuredContent"]["preview"];
    assert_eq!(preview["included"], true);
    assert_eq!(preview["revision"], 7);
    assert_eq!(preview["views"], json!(["front", "side", "three-quarter"]));
    assert!(preview.get("png").is_none());
    client.finish();

    let mut full = McpClient::spawn_profile(Some("transport-review-model-correct.json"), &["--profile", "full"], None);
    full.initialize();
    let rejected = full.request(
        "tools/call",
        json!({ "name": "review_model", "arguments": { "baseRevision": 7 } }),
    );
    assert!(
        rejected["error"]["message"]
            .as_str()
            .is_some_and(|message| message.contains("unknown tool")),
        "review_model is compact-only: {rejected}"
    );
    full.finish();
}

#[test]
fn compact_review_model_mid_review_race_and_stale_pin_abort_stale() {
    let mut stale = McpClient::spawn_profile(
        Some("transport-review-model-stale.json"),
        &["--profile", "compact"],
        None,
    );
    stale.initialize();
    let raced = stale.call_tool("review_model", json!({"baseRevision": 7}));
    assert_eq!(raced["isError"], true);
    assert_eq!(raced["structuredContent"]["code"], "stale-revision");
    assert!(raced["structuredContent"].get("facts").is_none());
    assert_text_matches_structured(&raced);
    stale.finish();

    let mut mismatch = McpClient::spawn_profile(
        Some("transport-review-model-correct.json"),
        &["--profile", "compact"],
        None,
    );
    mismatch.initialize();
    let pinned = mismatch.call_tool("review_model", json!({"baseRevision": 6}));
    assert_eq!(pinned["isError"], true);
    assert_eq!(pinned["structuredContent"]["code"], "stale-revision");
    mismatch.finish();
}

#[test]
fn compact_review_model_visibility_hidden_and_restored_over_stdio_is_text_only() {
    let arguments = json!({
        "baseRevision": 7,
        "visibilityChecks": [{
            "cameraId": "front-camera",
            "targetIds": ["window"],
            "clipId": "idle",
            "frame": 0
        }]
    });
    let mut hidden = McpClient::spawn_profile(
        Some("transport-review-model-visibility-hidden.json"),
        &["--profile", "compact"],
        None,
    );
    hidden.initialize();
    let hidden_result = hidden.call_tool("review_model", arguments.clone());
    assert_eq!(hidden_result["isError"], false);
    assert_eq!(hidden_result["content"].as_array().unwrap().len(), 1);
    assert_eq!(hidden_result["content"][0]["type"], "text");
    let hidden_summary = bounded_review_summary(&hidden_result);
    assert_eq!(hidden_summary["coverage"]["visibility"], "complete");
    assert_eq!(hidden_summary["findings"][0]["code"], "target-occluded");
    assert_eq!(hidden_summary["findings"][0]["nodeId"], "window");
    assert_eq!(hidden_summary["findings"][0]["visiblePixels"], 0);
    assert_eq!(hidden_summary["findings"][0]["silhouettePixels"], 460);
    assert_eq!(hidden_summary["findings"][0]["next"]["tool"], "inspect_object");
    assert_eq!(hidden_summary["visibility"][0]["status"], "occluded");
    assert_eq!(hidden_summary["visibility"][0]["sample"], json!([256, 256]));
    assert!(hidden_summary["next"]
        .as_array()
        .unwrap()
        .iter()
        .any(|call| call["tool"] == "inspect_object"
            && call["arguments"]["nodeId"] == "window"));
    let hidden_value = &hidden_result["structuredContent"];
    assert_eq!(hidden_value["facts"]["visibility"]["requested"], true);
    let hidden_target = &hidden_value["facts"]["visibility"]["checks"][0]["targets"][0];
    assert_eq!(hidden_target["status"], "occluded");
    assert_eq!(hidden_target["reason"], "zero-visible-positive-silhouette");
    assert_eq!(hidden_target["visiblePixels"], 0);
    assert_eq!(hidden_target["silhouettePixels"], 460);
    hidden.finish();

    let mut restored = McpClient::spawn_profile(
        Some("transport-review-model-visibility-restored.json"),
        &["--profile", "compact"],
        None,
    );
    restored.initialize();
    let restored_result = restored.call_tool("review_model", arguments);
    assert_eq!(restored_result["isError"], false);
    assert_eq!(restored_result["content"].as_array().unwrap().len(), 1);
    let restored_summary = bounded_review_summary(&restored_result);
    assert_eq!(restored_summary["findings"], json!([]));
    assert_eq!(restored_summary["visibility"][0]["status"], "visible");
    assert_eq!(restored_summary["visibility"][0]["visiblePixels"], 460);
    assert_eq!(restored_summary["visibility"][0]["silhouettePixels"], 460);
    let restored_target =
        &restored_result["structuredContent"]["facts"]["visibility"]["checks"][0]["targets"][0];
    assert_eq!(restored_target["status"], "visible");
    assert_eq!(restored_target["visiblePixels"], 460);
    assert!(restored_target.get("next").is_none());

    for invalid in [
        json!({
            "baseRevision": 7,
            "visibilityChecks": [
                {"view": "front", "targetIds": ["window"]},
                {"view": "back", "targetIds": ["window"]},
                {"view": "left", "targetIds": ["window"]},
                {"view": "right", "targetIds": ["window"]}
            ]
        }),
        json!({
            "baseRevision": 7,
            "visibilityChecks": [{
                "view": "front",
                "clipId": "idle",
                "targetIds": ["window"]
            }]
        }),
    ] {
        let rejected = restored.call_tool("review_model", invalid);
        assert_eq!(rejected["isError"], true);
        assert_eq!(rejected["structuredContent"]["code"], "invalid-arguments");
        assert_eq!(rejected["structuredContent"]["details"]["path"], "visibilityChecks");
    }
    restored.finish();
}

#[test]
fn compact_review_model_composition_evidence_lists_worst_sampled_frames_within_bounded_text() {
    let mut client = McpClient::spawn_profile(
        Some("transport-review-model-composition.json"),
        &["--profile", "compact"],
        None,
    );
    client.initialize();
    let result = client.call_tool(
        "review_model",
        json!({
            "baseRevision": 7,
            "visibilityChecks": [{
                "view": "front",
                "targetIds": ["bow", "stern", "tiny", "glass", "offscreen"]
            }]
        }),
    );
    assert_eq!(result["isError"], false, "{result}");
    assert_eq!(result["content"].as_array().unwrap().len(), 1);
    assert_eq!(result["content"][0]["type"], "text");
    let text = result["content"][0]["text"].as_str().unwrap();
    assert!(text.len() <= 4096);
    let summary = bounded_review_summary(&result);
    assert_eq!(summary["coverage"]["visibility"], "complete");
    assert_eq!(summary["frameEvidence"]["sampledFrames"], 5);
    assert_eq!(summary["frameEvidence"]["byWeakestMargin"][0]["targetId"], "stern");
    assert_eq!(summary["frameEvidence"]["byWeakestMargin"][0]["digest"], "bbbbbbbbbbbbbbbb");
    assert_eq!(
        summary["frameEvidence"]["byWeakestMargin"][0]["id"],
        "view:front|clip:|frame:|target:stern"
    );
    assert_eq!(summary["frameEvidence"]["byWeakestMargin"][0]["minEdgeMargin"], 0.02);
    assert_eq!(summary["frameEvidence"]["byWeakestContrast"][0]["targetId"], "stern");
    assert_eq!(
        summary["frameEvidence"]["byWeakestContrast"][0]["meanAbsoluteDelta"],
        0.03
    );
    let limitations = summary["limitations"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|entry| entry.as_str())
        .collect::<Vec<_>>()
        .join(" ");
    assert!(limitations.contains("unsampled poses are never inferred"));
    assert!(limitations.contains("repeat calls at the same baseRevision and framing"));
    let visibility = &result["structuredContent"]["facts"]["visibility"];
    let bow = visibility["checks"][0]["targets"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["id"] == "bow")
        .unwrap();
    assert_eq!(bow["composition"]["occupiedBounds"]["minX"], 0.35);
    assert_eq!(bow["composition"]["edgeMargins"]["min"], 0.25);
    assert_eq!(bow["composition"]["visibleFraction"], 0.75);
    assert_eq!(bow["composition"]["contrast"]["status"], "measured");
    assert_eq!(bow["composition"]["silhouetteMaskDigest"], "aaaaaaaaaaaaaaaa");
    let tiny = visibility["checks"][0]["targets"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["id"] == "tiny")
        .unwrap();
    assert_eq!(tiny["composition"]["flags"], json!(["subpixel-mask"]));
    let frame_evidence = &visibility["frameEvidence"];
    assert_eq!(frame_evidence["byWeakestMargin"][0]["digest"], "bbbbbbbbbbbbbbbb");
    assert_eq!(frame_evidence["byWeakestContrast"][0]["meanAbsoluteDelta"], 0.03);
    assert!(frame_evidence["paging"]
        .as_str()
        .unwrap()
        .contains("keeping baseRevision and framing selectors fixed"));
    client.finish();
}

#[test]
fn compact_review_model_moving_camera_shot_reports_visibility_seam_coverage_and_crop_flags() {
    let mut client = McpClient::spawn_profile(
        Some("transport-review-model-moving-shot.json"),
        &["--profile", "compact"],
        None,
    );
    client.initialize();
    let result = client.call_tool(
        "review_model",
        json!({
            "baseRevision": 7,
            "visibilityChecks": [{
                "cameraId": "escort-cam",
                "clipId": "abyss",
                "frame": 12,
                "animated": true,
                "deliberateCrop": true,
                "targetIds": ["bow", "canopy"]
            }]
        }),
    );
    assert_eq!(result["isError"], false, "{result}");
    assert_eq!(result["content"].as_array().unwrap().len(), 1);
    let text = result["content"][0]["text"].as_str().unwrap();
    assert!(text.len() <= 4096);
    let summary = bounded_review_summary(&result);
    assert_eq!(summary["frameEvidence"]["sampledFrames"], 2);
    assert_eq!(summary["frameEvidence"]["coverage"]["complete"], false);
    assert_eq!(summary["frameEvidence"]["coverage"]["unsampledSampleCount"], 3);
    assert_eq!(
        summary["frameEvidence"]["categories"]["clipped"]["ids"][0],
        "camera:escort-cam:animated|clip:abyss|frame:12|target:bow"
    );
    assert_eq!(
        summary["frameEvidence"]["categories"]["transparent_foreground"]["ids"][0],
        "camera:escort-cam:animated|clip:abyss|frame:12|target:canopy"
    );
    assert_eq!(summary["seamEvidence"]["rows"][0]["seamKind"], "loop");
    assert_eq!(summary["seamEvidence"]["rows"][0]["sourceId"], "camera:escort-cam:animated");
    assert_eq!(
        summary["seamEvidence"]["rows"][0]["boundarySampleIds"]["boundary"],
        "camera:escort-cam:animated@frame:48"
    );
    assert_eq!(summary["seamEvidence"]["rows"][0]["boundaryOmitted"], true);
    let visibility = &result["structuredContent"]["facts"]["visibility"];
    let check = &visibility["checks"][0];
    assert_eq!(check["animated"], true);
    assert_eq!(check["deliberateCrop"], true);
    assert_eq!(check["maskEvidence"], "present");
    assert_eq!(check["cameraMatrices"]["viewMatrix"].as_array().unwrap().len(), 16);
    assert_eq!(check["cameraMatrices"]["fixedCamera"]["fovDegrees"], 50.0);
    let bow = check["targets"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["id"] == "bow")
        .unwrap();
    assert_eq!(bow["composition"]["flags"], json!(["clipped", "deliberate-crop"]));
    assert_eq!(bow["composition"]["clipping"]["edges"], json!(["left"]));
    let canopy = check["targets"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["id"] == "canopy")
        .unwrap();
    assert_eq!(canopy["composition"]["flags"], json!(["transparent-foreground"]));
    assert_eq!(canopy["composition"]["transparentForegroundPixels"], 200);
    let evidence = &visibility["frameEvidence"];
    assert_eq!(evidence["categories"]["clipped"]["count"], 1);
    assert_eq!(evidence["categories"]["deliberate_crop"]["count"], 1);
    assert_eq!(evidence["categories"]["clipped"]["omittedCount"], 0);
    assert_eq!(evidence["coverage"]["clips"][0]["clipId"], "abyss");
    assert_eq!(
        evidence["coverage"]["clips"][0]["unsampledUniqueFrames"],
        json!([0, 24, 36])
    );
    assert!(evidence["coverage"]["caveat"]
        .as_str()
        .unwrap()
        .contains("never inferred or claimed complete"));
    let seam = &visibility["seamEvidence"][0];
    assert_eq!(seam["available"], true);
    assert_eq!(seam["boundaryOmitted"], true);
    assert_eq!(seam["samples"]["boundary"]["sampleId"], "camera:escort-cam:animated@frame:48");
    assert_eq!(seam["issues"][0]["code"], "camera-position-jump");
    assert!(seam["caveat"]
        .as_str()
        .unwrap()
        .contains("unsampled frames are never inferred"));
    client.finish();
}

#[test]
fn compact_review_model_capture_baseline_returns_handle_and_scope_receipt_over_stdio() {
    let arguments = json!({
        "baseRevision": 7,
        "captureBaseline": true,
        "visibilityChecks": [{
            "cameraId": "front-camera",
            "targetIds": ["window"],
            "clipId": "idle",
            "frame": 0
        }]
    });
    let mut client = McpClient::spawn_profile(
        Some("transport-review-model-baseline.json"),
        &["--profile", "compact"],
        None,
    );
    client.initialize();
    let result = client.call_tool("review_model", arguments.clone());
    assert_eq!(result["isError"], false);
    assert_eq!(result["content"].as_array().unwrap().len(), 1);
    assert_eq!(result["content"][0]["type"], "text");
    let summary = bounded_review_summary(&result);
    let baseline_id = summary["baseline"]["baselineId"]
        .as_str()
        .expect("bounded review text carries the opaque baseline handle");
    assert!(baseline_id.starts_with("bl-"));
    assert_eq!(summary["baseline"]["captured"], true);
    assert_eq!(summary["baseline"]["views"], 1);
    assert_eq!(summary["baseline"]["targetIds"], json!(["window"]));
    assert_eq!(summary["baseline"]["counts"]["triangleCount"], 36);
    assert_eq!(summary["baseline"]["surface"]["mappedAreaFraction"], 0.25);
    assert_eq!(summary["baseline"]["surface"]["normalMappedAreaFraction"], 0.125);

    let value = &result["structuredContent"];
    assert_eq!(value["facts"]["visibility"]["requested"], true);
    let baseline = &value["baseline"];
    assert_eq!(baseline["requested"], true);
    assert_eq!(baseline["captured"], true);
    assert_eq!(baseline["baselineId"], baseline_id);
    assert_eq!(baseline["revision"], 7);
    assert_eq!(baseline["generation"], "project#1.1.session.0");
    assert_eq!(baseline["readOnly"], true);
    assert_eq!(baseline["scope"]["targetIds"], json!(["window"]));
    assert_eq!(baseline["targets"]["window"]["kind"], "part");
    assert_eq!(
        baseline["targets"]["window"]["memberPartIds"],
        json!(["window"])
    );
    assert_eq!(baseline["scope"]["surface"]["measuredArea"], 12.0);
    assert_eq!(baseline["scope"]["surface"]["mappedAreaFraction"], 0.25);
    assert_eq!(
        baseline["scope"]["surface"]["normalMappedAreaFraction"],
        0.125
    );
    assert_eq!(baseline["views"].as_array().unwrap().len(), 1);
    let view = &baseline["views"][0];
    assert_eq!(view["camera"]["cameraId"], "front-camera");
    assert_eq!(view["camera"]["clipId"], "idle");
    assert_eq!(view["camera"]["frame"], 0);
    assert_eq!(view["pose"]["clipId"], "idle");
    assert_eq!(view["pose"]["frame"], 0);
    assert_eq!(view["viewport"], json!({
        "width": 128,
        "height": 128,
        "sampleWidth": 128,
        "sampleHeight": 128,
    }));
    assert_eq!(view["cameraMatrices"]["viewMatrix"].as_array().unwrap().len(), 16);
    assert_eq!(view["cameraMatrices"]["projectionMatrix"].as_array().unwrap().len(), 16);
    assert_eq!(view["cameraMatrices"]["rasterProjection"], "orthographic");
    assert_eq!(view["masksStored"], true);
    assert_eq!(view["targets"]["window"]["status"], "occluded");
    assert_eq!(view["targets"]["window"]["masksStored"], true);
    assert!(view["targets"]["window"].get("masks").is_none());
    assert_eq!(baseline["cache"]["maxBaselines"], 4);
    assert_eq!(baseline["cache"]["ttlSeconds"], 1800);
    assert_eq!(baseline["cache"]["maxBytes"], 8 * 1024 * 1024);
    assert_eq!(baseline["cache"]["storedCount"], 1);

    for invalid in [
        json!({"baseRevision": 7, "captureBaseline": true}),
        json!({
            "baseRevision": 7,
            "captureBaseline": true,
            "visibilityChecks": [
                {"view": "front", "targetIds": ["window"], "frame": 0},
                {"view": "front", "targetIds": ["window"], "frame": 1},
                {"view": "front", "targetIds": ["window"], "frame": 2},
                {"view": "front", "targetIds": ["window"], "frame": 3}
            ]
        }),
        json!({"baseRevision": 7, "captureBaseline": "yes", "visibilityChecks": [
            {"view": "front", "targetIds": ["window"]}
        ]}),
    ] {
        let rejected = client.call_tool("review_model", invalid);
        assert_eq!(rejected["isError"], true);
        assert_eq!(rejected["structuredContent"]["code"], "invalid-arguments");
        assert_eq!(
            rejected["structuredContent"]["details"]["path"],
            "captureBaseline"
        );
        assert!(rejected["structuredContent"]["details"]["guidance"]
            .as_str()
            .unwrap()
            .contains("Capture a fresh baseline"));
    }
    client.finish();

    // Unsupported native measurements keep ordinary review available.
    let mut unsupported = McpClient::spawn_profile(
        Some("transport-review-model-baseline-unsupported.json"),
        &["--profile", "compact"],
        None,
    );
    unsupported.initialize();
    let degraded = unsupported.call_tool("review_model", arguments);
    assert_eq!(degraded["isError"], false);
    assert_eq!(degraded["content"].as_array().unwrap().len(), 1);
    let degraded_summary = bounded_review_summary(&degraded);
    assert_eq!(degraded_summary["baseline"]["captured"], false);
    assert_eq!(
        degraded_summary["baseline"]["reason"],
        "unsupported-measurement"
    );
    assert_eq!(degraded_summary["coverage"]["visibility"], "complete");
    let degraded_value = &degraded["structuredContent"];
    assert_eq!(degraded_value["facts"]["visibility"]["requested"], true);
    assert_eq!(degraded_value["baseline"]["requested"], true);
    assert_eq!(degraded_value["baseline"]["captured"], false);
    assert_eq!(
        degraded_value["baseline"]["reason"],
        "unsupported-measurement"
    );
    assert!(degraded_value["baseline"].get("baselineId").is_none());
    assert!(degraded_value["baseline"]["guidance"]
        .as_str()
        .unwrap()
        .contains("Capture a fresh baseline"));
    unsupported.finish();
}

#[test]
fn compact_review_model_compare_to_captured_baseline_over_stdio_is_bounded_and_read_only() {
    let mut client = McpClient::spawn_profile(
        Some("transport-review-model-compare.json"),
        &["--profile", "compact"],
        None,
    );
    client.initialize();
    let capture = client.call_tool(
        "review_model",
        json!({
            "baseRevision": 7,
            "captureBaseline": true,
            "visibilityChecks": [{
                "cameraId": "front-camera",
                "targetIds": ["window"]
            }]
        }),
    );
    assert_eq!(capture["isError"], false, "{capture}");
    let handle = capture["structuredContent"]["baseline"]["baselineId"]
        .as_str()
        .expect("captured baselineId")
        .to_owned();
    assert!(handle.starts_with("bl-"));

    let compared = client.call_tool(
        "review_model",
        json!({"baseRevision": 7, "compareTo": handle}),
    );
    assert_eq!(compared["isError"], false, "{compared}");
    assert_eq!(compared["content"].as_array().unwrap().len(), 1);
    assert_eq!(compared["content"][0]["type"], "text");
    let summary = bounded_review_summary(&compared);
    assert_eq!(summary["comparison"]["baselineId"], handle);
    assert_eq!(summary["comparison"]["views"]["total"], 1);
    assert_eq!(summary["comparison"]["views"]["compared"], 1);
    assert_eq!(summary["comparison"]["views"]["skipped"], 0);
    assert_eq!(summary["comparison"]["countsDelta"]["faceCount"], 0);
    assert_eq!(summary["comparison"]["countsDelta"]["triangleCount"], 0);
    assert_eq!(summary["comparison"]["surfaceDelta"]["mappedAreaFraction"], 0.0);
    assert_eq!(
        summary["comparison"]["surfaceDelta"]["normalMappedAreaFraction"],
        0.0
    );
    assert!(summary["comparison"]["note"]
        .as_str()
        .unwrap()
        .contains("never prove visual improvement"));
    assert_eq!(summary["coverage"]["comparison"], "partial");
    assert!(summary.get("omittedFindings").is_some());
    assert!(!summary["next"].as_array().unwrap().is_empty());

    let value = &compared["structuredContent"];
    assert_eq!(value["readOnly"], true);
    let comparison = &value["baselineComparison"];
    assert_eq!(comparison["kind"], "model-baseline-comparison");
    assert_eq!(comparison["requested"], true);
    assert_eq!(comparison["readOnly"], true);
    assert_eq!(comparison["baselineId"], handle);
    assert_eq!(comparison["baselineRevision"], 7);
    assert_eq!(comparison["currentRevision"], 7);
    let view = &comparison["views"][0];
    assert_eq!(view["status"], "compared");
    assert_eq!(view["cameraMatricesReused"], true);
    assert_eq!(view["targets"]["window"]["status"], "compared");
    assert_eq!(view["targets"]["window"]["visibility"]["change"], "none");
    assert!(comparison["caveats"].as_array().unwrap().iter().any(|caveat| {
        caveat.as_str().unwrap().contains("without auto-fitting")
    }));

    // Mixed options and invalid handles reject with fresh-capture guidance.
    for (arguments, path) in [
        (
            json!({
                "baseRevision": 7,
                "captureBaseline": true,
                "compareTo": handle,
                "visibilityChecks": [{
                    "cameraId": "front-camera",
                    "targetIds": ["window"]
                }]
            }),
            "compareTo",
        ),
        (json!({"baseRevision": 7, "compareTo": 17}), "compareTo"),
        (json!({"baseRevision": 7, "compareTo": ""}), "compareTo"),
    ] {
        let rejected = client.call_tool("review_model", arguments);
        assert_eq!(rejected["isError"], true);
        assert_eq!(rejected["structuredContent"]["code"], "invalid-arguments");
        assert_eq!(rejected["structuredContent"]["details"]["path"], path);
    }
    client.finish();
}

#[test]
fn compact_review_model_focus_and_detail_pairs_over_stdio_are_bounded_and_caveated() {
    let mut client = McpClient::spawn_profile(
        Some("transport-review-model-focus.json"),
        &["--profile", "compact"],
        None,
    );
    client.initialize();
    let result = client.call_tool(
        "review_model",
        json!({
            "baseRevision": 7,
            "focusIds": ["part-post"],
            "detailPairs": [{
                "detailId": "part-post",
                "supportId": "part-base"
            }]
        }),
    );
    assert_eq!(result["isError"], false, "{result}");
    assert_eq!(result["content"].as_array().unwrap().len(), 1);
    assert_eq!(result["content"][0]["type"], "text");
    let summary = bounded_review_summary(&result);
    assert_eq!(summary["revision"], 7);
    assert_eq!(summary["coverage"]["focus"]["ids"], 2);
    assert_eq!(summary["coverage"]["focus"]["spatialMeasured"], 2);
    assert_eq!(summary["coverage"]["focus"]["partial"], 0);
    assert_eq!(summary["focus"].as_array().unwrap().len(), 2);
    assert_eq!(summary["omittedFocus"], 0);
    let codes: Vec<&str> = summary["findings"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|finding| finding["code"].as_str())
        .collect();
    assert_eq!(codes, vec!["detail-overhang", "near-coplanar-pair"]);
    assert_eq!(summary["findings"][0]["evidence"], "measured");
    assert_eq!(summary["findings"][0]["defectClaim"], false);
    assert_eq!(summary["findings"][0]["overhang"]["max"], 0.25);
    assert_eq!(summary["findings"][0]["tolerance"], 0.001);
    assert_eq!(summary["findings"][1]["evidence"], "candidate");
    assert_eq!(summary["findings"][1]["warning"], true);
    assert_eq!(summary["findings"][1]["defectClaim"], false);
    assert_eq!(summary["findings"][1]["angleToleranceDegrees"], 5.0);
    let limitations = summary["limitations"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .collect::<Vec<_>>()
        .join(" ");
    assert!(limitations.contains("bounds alone never prove a defect"));
    assert!(!summary["next"].as_array().unwrap().is_empty());
    let structured = &result["structuredContent"];
    assert_eq!(structured["facts"]["focus"]["requested"], true);
    assert_eq!(
        structured["facts"]["focus"]["sampling"]["focusReadBeforeGeneral"],
        true
    );
    assert_eq!(
        structured["facts"]["geometry"]["surfaceEvidence"]["search"]["truncated"],
        false
    );
    assert_eq!(structured["readOnly"], true);
    assert!(result["content"]
        .as_array()
        .unwrap()
        .iter()
        .all(|block| block["type"] == "text"));
    client.finish();
}

#[test]
fn specialist_tools_are_opt_in_and_paths_preserve_unconfigured_catalogs() {
    // Unconfigured full and compact catalogs keep their exact tool lists,
    // fingerprints and instructions.
    let mut full = McpClient::spawn_profile(None, &["--profile", "full"], None);
    let init = full.initialize();
    let meta = &init["result"]["_meta"][modler_mcp::BUILD_IDENTITY_META_KEY];
    assert_eq!(meta["catalogProfile"], "full");
    assert_eq!(meta["catalogFingerprint"], modler_mcp::expected_catalog_fingerprint());
    let instructions = init["result"]["instructions"].as_str().unwrap();
    assert!(!instructions.contains("specialist_brief"));
    let listed = full.request("tools/list", json!({}));
    let names: Vec<_> = listed["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| tool["name"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(names, modler_mcp::CatalogProfile::Full.tool_names());
    assert!(!names.iter().any(|name| name.starts_with("specialist_")));
    let unknown = full.request(
        "tools/call",
        json!({ "name": "specialist_brief", "arguments": {} }),
    );
    assert!(unknown["error"]["message"]
        .as_str()
        .is_some_and(|message| message.contains("unknown tool")));
    full.finish();

    let mut compact = McpClient::spawn_profile(None, &["--profile", "compact"], None);
    compact.initialize();
    let listed = compact.request("tools/list", json!({}));
    let names: Vec<_> = listed["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| tool["name"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(names, modler_mcp::CatalogProfile::Compact.tool_names());
    assert!(!names.iter().any(|name| name.starts_with("specialist_")));
    compact.finish();

    // Opt-in full: base tools plus the four bounded specialist tools.
    let mut configured = McpClient::spawn_profile_with_specialist(
        None,
        &["--profile", "full"],
        None,
        "specialist-config.json",
    );
    let init = configured.initialize();
    let meta = &init["result"]["_meta"][modler_mcp::BUILD_IDENTITY_META_KEY];
    assert_eq!(meta["catalogFingerprint"], modler_mcp::expected_catalog_fingerprint());
    let instructions = init["result"]["instructions"].as_str().unwrap();
    for marker in ["specialist_brief", "specialist_handoff", "specialist_resume", "specialist_review", "data", "approvals"] {
        assert!(instructions.contains(marker), "configured instructions mention {marker}");
    }
    let listed = configured.request("tools/list", json!({}));
    let names: Vec<_> = listed["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| tool["name"].as_str().unwrap().to_owned())
        .collect();
    let mut expected = modler_mcp::CatalogProfile::Full.tool_names().to_vec();
    expected.extend(["specialist_brief", "specialist_handoff", "specialist_resume", "specialist_review"]);
    assert_eq!(names, expected);
    configured.finish();

    // Opt-in compact keeps the compact base plus the same four tools.
    let mut configured_compact = McpClient::spawn_profile_with_specialist(
        None,
        &["--profile", "compact"],
        None,
        "specialist-config.json",
    );
    configured_compact.initialize();
    let listed = configured_compact.request("tools/list", json!({}));
    let names: Vec<_> = listed["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| tool["name"].as_str().unwrap().to_owned())
        .collect();
    let mut expected = modler_mcp::CatalogProfile::Compact.tool_names().to_vec();
    expected.extend(["specialist_brief", "specialist_handoff", "specialist_resume", "specialist_review"]);
    assert_eq!(names, expected);
    configured_compact.finish();
}

#[test]
fn specialist_handoff_roundtrip_and_rejections_over_stdio() {
    let mut client = McpClient::spawn_profile_with_specialist(
        Some("transport-specialist-roundtrip.json"),
        &[],
        None,
        "specialist-config.json",
    );
    client.initialize();

    let brief = client.call_tool("specialist_brief", json!({}));
    assert_eq!(brief["isError"], false);
    assert_eq!(brief["structuredContent"]["dataOnly"], true);
    assert_eq!(
        brief["structuredContent"]["brief"]["approvedCheckpoints"][0]["id"],
        "brief-approved"
    );
    assert_text_matches_structured(&brief);

    let handoff_a = json!({
        "version": 1,
        "fromRole": "blockout",
        "nextRole": "geometry",
        "baseline": {
            "projectName": "Kiosk",
            "generation": "project#1.1.session.0",
            "revision": 7
        },
        "changes": [{
            "targetId": "part-window",
            "kind": "updated",
            "summary": "Placed the window opening."
        }],
        "outstandingFindings": [{
            "code": "window-visibility",
            "severity": "warning",
            "subjectId": "part-window",
            "summary": "Check front visibility before paint."
        }]
    });
    let accepted_a = client.call_tool("specialist_handoff", handoff_a);
    assert_eq!(accepted_a["isError"], false);
    assert_eq!(accepted_a["structuredContent"]["activeRole"], "geometry");
    assert_eq!(accepted_a["structuredContent"]["changes"][0]["targetId"], "part-window");
    assert_text_matches_structured(&accepted_a);

    let accepted_b = client.call_tool(
        "specialist_handoff",
        json!({
            "version": 1,
            "fromRole": "geometry",
            "nextRole": "surface",
            "baseline": {
                "projectName": "Kiosk",
                "generation": "project#1.1.session.0",
                "revision": 7
            },
            "changes": [{
                "targetId": "part-window",
                "kind": "preserved",
                "summary": "Kept approved window proportions."
            }],
            "outstandingFindings": []
        }),
    );
    assert_eq!(accepted_b["isError"], false);
    assert_eq!(accepted_b["structuredContent"]["activeRole"], "surface");

    let rejected = client.call_tool(
        "specialist_handoff",
        json!({
            "version": 1,
            "fromRole": "surface",
            "nextRole": "geometry",
            "baseline": {
                "projectName": "Kiosk",
                "generation": "project#1.1.session.0",
                "revision": 7
            },
            "changes": [],
            "outstandingFindings": [],
            "transcript": "secret-stdio-transcript"
        }),
    );
    assert_eq!(rejected["isError"], true);
    assert_eq!(rejected["structuredContent"]["code"], "invalid-arguments");
    assert!(!rejected.to_string().contains("secret-stdio-transcript"));
    assert_text_matches_structured(&rejected);

    let brief_after = client.call_tool("specialist_brief", json!({}));
    assert_eq!(
        brief_after["structuredContent"]["brief"]["approvedCheckpoints"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(brief_after["structuredContent"]["activeRole"], "surface");
    client.finish();

    let handoff_for = |transport: &str| {
        let mut client = McpClient::spawn_profile_with_specialist(
            Some(transport),
            &[],
            None,
            "specialist-config.json",
        );
        client.initialize();
        let result = client.call_tool(
            "specialist_handoff",
            json!({
                "version": 1,
                "fromRole": "blockout",
                "nextRole": "geometry",
                "baseline": {
                    "projectName": "Kiosk",
                    "generation": "project#1.1.session.0",
                    "revision": 7
                },
                "changes": [],
                "outstandingFindings": []
            }),
        );
        client.finish();
        result
    };

    let stale = handoff_for("transport-specialist-stale.json");
    assert_eq!(stale["isError"], true);
    assert_eq!(stale["structuredContent"]["code"], "stale-revision");
    assert_text_matches_structured(&stale);

    let replaced = handoff_for("transport-specialist-replaced.json");
    assert_eq!(replaced["isError"], true);
    assert_eq!(replaced["structuredContent"]["code"], "project-replaced");
    assert_text_matches_structured(&replaced);
}

#[test]
fn specialist_resume_reconciles_summary_and_scoped_reads_over_stdio() {
    let mut client = McpClient::spawn_profile_with_specialist(
        Some("transport-specialist-resume.json"),
        &[],
        None,
        "specialist-config.json",
    );
    client.initialize();
    let resumed = client.call_tool(
        "specialist_resume",
        json!({ "cachedIds": ["part-window", "group-kiosk"] }),
    );
    assert_eq!(resumed["isError"], false);
    assert_eq!(resumed["structuredContent"]["baselineExpired"], true);
    assert_eq!(resumed["structuredContent"]["reconciled"]["revision"], 8);
    assert_eq!(
        resumed["structuredContent"]["verifiedIds"],
        json!(["part-window", "group-kiosk"])
    );
    assert_eq!(
        resumed["structuredContent"]["scopedReads"][0]["nodeKind"],
        "part"
    );
    assert_eq!(
        resumed["structuredContent"]["scopedReads"][1]["nodeKind"],
        "group"
    );
    assert_text_matches_structured(&resumed);
    client.finish();

    let mut stale = McpClient::spawn_profile_with_specialist(
        Some("transport-specialist-stale-id.json"),
        &[],
        None,
        "specialist-config.json",
    );
    stale.initialize();
    let rejected = stale.call_tool(
        "specialist_resume",
        json!({ "cachedIds": ["part-window"] }),
    );
    assert_eq!(rejected["isError"], true);
    assert_eq!(rejected["structuredContent"]["code"], "stale-id");
    assert!(rejected["structuredContent"].get("verifiedIds").is_none());
    assert_text_matches_structured(&rejected);
    stale.finish();
}

fn role_expected_tools(role: &str) -> Vec<&'static str> {
    match role {
        "director" => vec![
            "inspect_scene",
            "render_scene",
            "export_scene",
            "save_project",
            "snapshot_project",
            "get_modeling_reference",
            "render_preview",
            "inspect_object",
            "review_model",
            "specialist_brief",
            "specialist_handoff",
            "specialist_resume",
            "specialist_review",
        ],
        "blockout" => vec![
            "inspect_scene",
            "apply_edits",
            "render_scene",
            "snapshot_project",
            "get_modeling_reference",
            "create_part",
            "repeat",
            "assemble",
            "render_preview",
            "inspect_object",
            "review_model",
            "specialist_brief",
            "specialist_handoff",
            "specialist_resume",
            "specialist_review",
        ],
        "geometry" => vec![
            "inspect_scene",
            "apply_edits",
            "render_scene",
            "snapshot_project",
            "get_modeling_reference",
            "create_part",
            "repeat",
            "assemble",
            "build_assembly",
            "render_preview",
            "inspect_object",
            "review_model",
            "specialist_brief",
            "specialist_handoff",
            "specialist_resume",
            "specialist_review",
        ],
        "surface" => vec![
            "inspect_scene",
            "apply_edits",
            "render_scene",
            "snapshot_project",
            "bake_surface_normals",
            "assign_normal_map",
            "get_modeling_reference",
            "style_parts",
            "render_preview",
            "inspect_object",
            "review_model",
            "specialist_brief",
            "specialist_handoff",
            "specialist_resume",
            "specialist_review",
        ],
        "animation" => vec![
            "inspect_scene",
            "apply_edits",
            "render_scene",
            "snapshot_project",
            "get_modeling_reference",
            "render_preview",
            "inspect_object",
            "review_model",
            "specialist_brief",
            "specialist_handoff",
            "specialist_resume",
            "specialist_review",
        ],
        "cinematographer" => vec![
            "inspect_scene",
            "apply_edits",
            "render_scene",
            "snapshot_project",
            "get_modeling_reference",
            "render_preview",
            "inspect_object",
            "review_model",
            "specialist_brief",
            "specialist_handoff",
            "specialist_resume",
            "specialist_review",
        ],
        "sequence-director" => vec![
            "inspect_scene",
            "render_scene",
            "snapshot_project",
            "get_modeling_reference",
            "render_preview",
            "inspect_object",
            "review_model",
            "specialist_brief",
            "specialist_handoff",
            "specialist_resume",
            "specialist_review",
        ],
        "reviewer" => vec![
            "inspect_scene",
            "render_scene",
            "snapshot_project",
            "get_modeling_reference",
            "render_preview",
            "inspect_object",
            "review_model",
            "specialist_brief",
            "specialist_handoff",
            "specialist_resume",
            "specialist_review",
        ],
        other => panic!("unknown role fixture {other}"),
    }
}

#[test]
fn specialist_role_compact_catalogs_and_offline_references_are_snapshotted() {
    // Every role runs entirely offline (detached transport; no fixture).
    let roles = [
        "director",
        "blockout",
        "geometry",
        "surface",
        "animation",
        "cinematographer",
        "sequence-director",
        "reviewer",
    ];
    let mut tools_bytes = std::collections::BTreeMap::new();
    let mut reference_bytes = std::collections::BTreeMap::new();
    for role in roles {
        let config = format!("specialist-config-role-{role}.json");
        let mut client = McpClient::spawn_profile_with_specialist(
            None,
            &["--profile", "compact"],
            None,
            &config,
        );
        let init = client.initialize();
        assert_eq!(
            init["result"]["_meta"][modler_mcp::BUILD_IDENTITY_META_KEY]["catalogProfile"],
            "compact"
        );
        assert_eq!(
            init["result"]["_meta"][modler_mcp::BUILD_IDENTITY_META_KEY]["catalogFingerprint"],
            modler_mcp::expected_catalog_fingerprint_for(modler_mcp::CatalogProfile::Compact)
        );
        let meta = &init["result"]["_meta"][modler_mcp::specialist::SPECIALIST_META_KEY];
        assert_eq!(meta["role"], role);
        assert_eq!(meta["roleConfigured"], true);
        assert_eq!(meta["catalogFiltered"], true);
        assert_eq!(meta["catalogProfile"], "compact");
        assert_eq!(
            meta["readOnly"],
            matches!(role, "reviewer" | "sequence-director")
        );
        assert_eq!(meta["exportAuthorized"], role == "director");
        assert_eq!(
            meta["exportAuthorization"],
            if role == "director" {
                json!("trusted-host-config")
            } else {
                Value::Null
            }
        );
        let expected_matrix_role = modler_mcp::specialist::role_capability(
            modler_mcp::specialist::SpecialistRole::parse(role).unwrap(),
        );
        assert_eq!(meta["allowedTools"], json!(expected_matrix_role.tools));
        assert_eq!(meta["allowedCommands"], json!(expected_matrix_role.commands));
        assert_eq!(
            meta["capabilityMatrix"].as_array().unwrap().len(),
            8,
            "capability matrix advertised"
        );
        let instructions = init["result"]["instructions"].as_str().unwrap();
        assert!(instructions.contains(role));
        assert!(instructions.contains("capability filter"));
        assert!(instructions.len() <= 4096);

        let listed = client.request("tools/list", json!({}));
        let tools = listed["result"]["tools"].as_array().unwrap();
        let names: Vec<&str> = tools
            .iter()
            .map(|tool| tool["name"].as_str().unwrap())
            .collect();
        assert_eq!(names, role_expected_tools(role), "{role} tools/list snapshot");
        if matches!(role, "reviewer" | "sequence-director") {
            for tool in tools {
                assert_eq!(
                    tool["annotations"]["readOnlyHint"], true,
                    "{role} tool {} must be read-only",
                    tool["name"]
                );
            }
        }
        let list_bytes = client.lines.last().expect("tools/list line").len();
        assert!(
            list_bytes > 0 && list_bytes < modler_mcp::COMPACT_TOOLS_LIST_WIRE_BYTES,
            "{role} role catalog must be smaller than the unfiltered compact catalog"
        );
        tools_bytes.insert(role, list_bytes);

        // Offline discovery: paged index, query recipe, examples, intent and
        // command guidance all work with no editor attached.
        let index = client.call_tool("get_modeling_reference", json!({ "topic": "index" }));
        reference_bytes.insert(format!("{role}:index"), client.lines.last().unwrap().len());
        assert_eq!(index["isError"], false, "{role} index");
        let index_value = &index["structuredContent"];
        assert_eq!(index_value["role"], role);
        assert_eq!(index_value["roleGuidance"], meta["roleGuidance"]);
        assert_eq!(
            index_value["total"].as_u64().unwrap() as usize,
            expected_matrix_role.commands.len()
        );
        for row in index_value["commands"].as_array().unwrap() {
            let name = row["name"].as_str().unwrap();
            assert!(
                expected_matrix_role.commands.contains(&name),
                "{role} index leaked {name}"
            );
        }
        assert!(
            serde_json::to_string(&index["structuredContent"]).unwrap().len() <= 16 * 1024
        );

        let query = client.call_tool(
            "get_modeling_reference",
            json!({ "topic": "query", "kind": "summary" }),
        );
        reference_bytes.insert(format!("{role}:query"), client.lines.last().unwrap().len());
        assert_eq!(query["isError"], false, "{role} query");
        assert_eq!(query["structuredContent"]["role"], role);

        let examples = client.call_tool("get_modeling_reference", json!({ "topic": "examples" }));
        reference_bytes.insert(format!("{role}:examples"), client.lines.last().unwrap().len());
        assert_eq!(examples["isError"], false, "{role} examples");
        assert_eq!(examples["structuredContent"]["role"], role);
        assert!(
            serde_json::to_string(&examples["structuredContent"]).unwrap().len() <= 16 * 1024,
            "{role} examples list bounded"
        );

        let intent = client.call_tool(
            "get_modeling_reference",
            json!({ "topic": "intent", "intent": "paint a face" }),
        );
        reference_bytes.insert(format!("{role}:intent"), client.lines.last().unwrap().len());
        assert_eq!(intent["isError"], false, "{role} intent");
        assert_eq!(intent["structuredContent"]["role"], role);

        let allowed_command = match role {
            "blockout" | "geometry" => Some("add-part"),
            "surface" => Some("fill-face"),
            "animation" => Some("animate-rotation"),
            "cinematographer" => Some("set-camera-key"),
            _ => None,
        };
        if let Some(command) = allowed_command {
            let detail = client.call_tool(
                "get_modeling_reference",
                json!({ "topic": "command", "name": command }),
            );
            reference_bytes.insert(format!("{role}:command"), client.lines.last().unwrap().len());
            assert_eq!(detail["isError"], false, "{role} command {command}");
            assert_eq!(detail["structuredContent"]["role"], role);
            assert_eq!(detail["structuredContent"]["name"], command);
        }
        let denied_command = if allowed_command.is_none() {
            "add-part"
        } else if role == "surface" {
            "delete-part"
        } else if role == "animation" {
            "add-part"
        } else if role == "cinematographer" {
            "set-key"
        } else {
            "fill-face"
        };
        let denied = client.call_tool(
            "get_modeling_reference",
            json!({ "topic": "command", "name": denied_command }),
        );
        reference_bytes.insert(format!("{role}:denied"), client.lines.last().unwrap().len());
        assert_eq!(denied["isError"], true, "{role} denied {denied_command}");
        assert_eq!(denied["structuredContent"]["code"], "role-not-allowed");
        assert_eq!(denied["structuredContent"]["role"], role);
        client.finish();
    }
    assert_eq!(tools_bytes.len(), 8);
    // Snapshot the measured role tools/list UTF-8 wire bytes.
    assert_eq!(tools_bytes["director"], 37197);
    assert_eq!(tools_bytes["blockout"], 53018);
    assert_eq!(tools_bytes["geometry"], 63785);
    assert_eq!(tools_bytes["surface"], 46494);
    assert_eq!(tools_bytes["animation"], 38811);
    assert_eq!(tools_bytes["cinematographer"], 38383);
    assert_eq!(tools_bytes["sequence-director"], 34677);
    assert_eq!(tools_bytes["reviewer"], 34677);
    // Snapshot the measured role reference JSON-RPC response wire bytes.
    for (key, bytes) in [
        ("director:index", 618),
        ("director:query", 5_416),
        ("director:examples", 1_506),
        ("director:intent", 4_034),
        ("director:denied", 965),
        ("blockout:index", 10_412),
        ("blockout:query", 5_412),
        ("blockout:examples", 7_240),
        ("blockout:intent", 7_488),
        ("blockout:command", 7_198),
        ("blockout:denied", 961),
        ("geometry:index", 10_186),
        ("geometry:query", 5_546),
        ("geometry:examples", 20_292),
        ("geometry:intent", 7_708),
        ("geometry:command", 7_950),
        ("geometry:denied", 1_095),
        ("surface:index", 11_284),
        ("surface:query", 5_384),
        ("surface:examples", 8_918),
        ("surface:intent", 3_984),
        ("surface:command", 5_314),
        ("surface:denied", 933),
        ("animation:index", 7_646),
        ("animation:query", 5_946),
        ("animation:examples", 3_440),
        ("animation:intent", 4_564),
        ("animation:command", 6_616),
        ("animation:denied", 1_495),
        ("cinematographer:index", 3_388),
        ("cinematographer:query", 5_556),
        ("cinematographer:examples", 1_646),
        ("cinematographer:intent", 4_174),
        ("cinematographer:command", 7_524),
        ("cinematographer:denied", 1_105),
        ("sequence-director:index", 752),
        ("sequence-director:query", 5_550),
        ("sequence-director:examples", 1_640),
        ("sequence-director:intent", 4_168),
        ("sequence-director:denied", 1_099),
        ("reviewer:index", 578),
        ("reviewer:query", 5_376),
        ("reviewer:examples", 1_466),
        ("reviewer:intent", 3_994),
        ("reviewer:denied", 925),
    ] {
        assert_eq!(reference_bytes.get(key), Some(&bytes), "reference bytes {key}");
    }
}

#[test]
fn specialist_reviewer_catalog_is_read_only_and_offline_discovery_works() {
    let mut client = McpClient::spawn_profile_with_specialist(
        None,
        &["--profile", "compact"],
        None,
        "specialist-config-role-reviewer.json",
    );
    client.initialize();
    let listed = client.request("tools/list", json!({}));
    let tools = listed["result"]["tools"].as_array().unwrap();
    assert_eq!(
        tools
            .iter()
            .map(|tool| tool["name"].as_str().unwrap())
            .collect::<Vec<_>>(),
        role_expected_tools("reviewer")
    );
    for tool in tools {
        assert_eq!(tool["annotations"]["readOnlyHint"], true, "{}", tool["name"]);
    }
    for forbidden in [
        "apply_edits",
        "export_scene",
        "save_project",
        "new_project",
        "open_project",
        "import_model",
        "insert_component",
        "bake_surface_normals",
        "assign_normal_map",
        "create_part",
        "repeat",
        "assemble",
        "style_parts",
        "build_assembly",
    ] {
        assert!(!tools.iter().any(|tool| tool["name"] == forbidden));
    }
    let brief = client.call_tool("specialist_brief", json!({}));
    assert_eq!(brief["isError"], false);
    assert_eq!(brief["structuredContent"]["activeRole"], "reviewer");
    let ref_index = client.call_tool("get_modeling_reference", json!({ "topic": "index" }));
    assert_eq!(ref_index["isError"], false);
    assert_eq!(ref_index["structuredContent"]["total"], 0);
    client.finish();

    // Reviewer can run the read-only review over a native fixture transport.
    let mut reviewer = McpClient::spawn_profile_with_specialist(
        Some("transport-review-model-correct.json"),
        &["--profile", "compact"],
        None,
        "specialist-config-role-reviewer.json",
    );
    reviewer.initialize();
    let reviewed = reviewer.call_tool("review_model", json!({ "baseRevision": 7 }));
    assert_eq!(reviewed["isError"], false);
    assert_eq!(reviewed["structuredContent"]["readOnly"], true);
    reviewer.finish();
}

#[test]
fn specialist_stale_review_result_over_stdio_is_discarded() {
    let mut client = McpClient::spawn_profile_with_specialist(
        Some("transport-specialist-stale.json"),
        &["--profile", "compact"],
        None,
        "specialist-config-role-reviewer.json",
    );
    client.initialize();
    let rejected = client.call_tool(
        "specialist_handoff",
        json!({
            "version": 1,
            "fromRole": "reviewer",
            "nextRole": "geometry",
            "baseline": {
                "projectName": "Kiosk",
                "generation": "project#1.1.session.0",
                "revision": 7
            },
            "changes": [],
            "outstandingFindings": []
        }),
    );
    assert_eq!(rejected["isError"], true);
    assert_eq!(rejected["structuredContent"]["code"], "stale-revision");
    assert_text_matches_structured(&rejected);
    let brief = client.call_tool("specialist_brief", json!({}));
    assert_eq!(brief["isError"], false);
    assert_eq!(brief["structuredContent"]["activeRole"], "reviewer");
    client.finish();
}

fn assert_text_only_result(result: &Value) {
    let content = result["content"].as_array().expect("tool result content");
    assert_eq!(content.len(), 1, "text-only client receives one text block");
    assert_eq!(content[0]["type"], "text");
}

#[test]
fn specialist_independent_review_routes_and_rechecks_over_stdio() {
    let evidence_occluded = fixture("specialist-review-evidence-occluded.json");
    let verdict_occluded = fixture("specialist-review-verdict-occluded.json");
    let evidence_restored = fixture("specialist-review-evidence-restored.json");
    let verdict_pass = fixture("specialist-review-verdict-pass.json");

    let mut reviewer = McpClient::spawn_profile_with_specialist(
        Some("transport-specialist-review.json"),
        &["--profile", "compact"],
        None,
        "specialist-config-kiosk-reviewer.json",
    );
    reviewer.initialize();
    let listed = reviewer.request("tools/list", json!({}));
    let tools = listed["result"]["tools"].as_array().unwrap();
    let review_tool = tools
        .iter()
        .find(|tool| tool["name"] == "specialist_review")
        .expect("specialist_review advertised");
    assert_eq!(review_tool["annotations"]["readOnlyHint"], true);
    assert_eq!(review_tool["annotations"]["destructiveHint"], false);

    let start = reviewer.call_tool(
        "specialist_review",
        json!({
            "version": 1,
            "action": "start",
            "baseline": {
                "projectName": "Inspection kiosk",
                "generation": "project#kiosk.session.0",
                "revision": 7
            },
            "evidence": evidence_occluded
        }),
    );
    assert_eq!(start["isError"], false, "{start}");
    assert_text_only_result(&start);
    let context = &start["structuredContent"];
    assert_eq!(context["kind"], "specialist_review_context");
    assert_eq!(context["freshContext"], true);
    assert_eq!(context["role"], "reviewer");
    assert_eq!(context["readOnly"], true);
    assert_eq!(context["authorSelfAssessmentIncluded"], false);
    assert_eq!(context["handoffTranscriptIncluded"], false);
    assert_eq!(context["evidenceStatus"]["status"], "complete");
    assert_eq!(context["evidenceStatus"]["textOnly"], true);
    assert_eq!(context["approvedViews"].as_array().unwrap().len(), 2);
    assert_eq!(context["allowedCommands"], json!([]));
    assert_eq!(context["allowedTools"], json!([
        "inspect_scene",
        "render_scene",
        "snapshot_project",
        "get_modeling_reference",
        "render_preview",
        "inspect_object",
        "review_model"
    ]));
    let context_id = context["contextId"].as_str().unwrap().to_owned();
    let recheck_views = context["recheckViews"].clone();

    let verdict = reviewer.call_tool(
        "specialist_review",
        json!({
            "version": 1,
            "action": "verdict",
            "contextId": context_id,
            "verdict": verdict_occluded
        }),
    );
    assert_eq!(verdict["isError"], false, "{verdict}");
    assert_text_only_result(&verdict);
    let value = &verdict["structuredContent"];
    assert_eq!(value["outcome"], "revision-required");
    assert_eq!(value["passed"], false);
    assert_eq!(value["complete"], true);
    assert_eq!(value["readOnly"], true);
    assert_eq!(value["approvalChanged"], false);
    assert_eq!(value["findings"][0]["code"], "window-occluded");
    assert_eq!(value["findings"][0]["severity"], "blocking");
    assert_eq!(value["findings"][0]["basis"], "measured");
    assert_eq!(value["findings"][0]["affectedIds"], json!(["window"]));
    assert_eq!(value["findings"][0]["camera"]["view"], "front");
    assert_eq!(value["findings"][0]["camera"]["clipId"], "idle");
    assert_eq!(value["findings"][0]["camera"]["frame"], 0);
    assert_eq!(value["findings"][0]["suggestedOwnerRole"], "geometry");
    assert!(value["findings"][0]["verificationCriterion"]
        .as_str()
        .unwrap()
        .contains("visibilityRatio"));
    assert_eq!(value["routing"][0]["action"], "revise");
    assert_eq!(value["routing"][0]["ownerRole"], "geometry");
    assert_eq!(value["routing"][0]["recheckViews"], recheck_views);
    assert_eq!(value["recheck"]["sameViews"], true);
    assert_eq!(value["recheck"]["views"], recheck_views);
    assert_eq!(value["approvedCheckpointIds"], json!(["brief-approved"]));
    assert_text_matches_structured(&verdict);

    // Reviewer can never write, save, import or export even through role
    // enforcement on unadvertised tool paths.
    for (tool, arguments) in [
        (
            "apply_edits",
            json!({
                "dslVersion": 1,
                "baseRevision": 7,
                "commands": [{ "type": "transform-part", "partId": "cover" }]
            }),
        ),
        ("save_project", json!({ "baseRevision": 7 })),
        ("export_scene", json!({ "baseRevision": 7 })),
        (
            "create_part",
            json!({
                "baseRevision": 7,
                "partId": "cover-2",
                "primitive": "box",
                "dimensions": { "x": 0.5, "y": 0.5, "z": 0.1 }
            }),
        ),
        ("new_project", json!({ "baseRevision": 7, "template": "blank" })),
    ] {
        let denied = reviewer.call_tool(tool, arguments);
        assert_eq!(denied["isError"], true, "{tool}: {denied}");
        assert_eq!(denied["structuredContent"]["code"], "role-not-allowed", "{tool}");
    }

    // Repair the obstruction in a separate authorized geometry session at
    // revision 7, producing revision 8 on its disposable fixture scene.
    let mut geometry = McpClient::spawn_profile_with_specialist(
        Some("transport-specialist-review-repair.json"),
        &["--profile", "compact"],
        None,
        "specialist-config-role-geometry.json",
    );
    geometry.initialize();
    let before = geometry.call_tool("inspect_scene", json!({ "query": { "kind": "summary" } }));
    assert_eq!(before["isError"], false, "{before}");
    assert_eq!(before["structuredContent"]["revision"], 7);
    let repaired = geometry.call_tool(
        "assemble",
        json!({
            "baseRevision": 7,
            "mode": "placement",
            "partId": "cover",
            "placement": { "relativeTo": "case", "face": "right", "gap": 0.02 }
        }),
    );
    assert_eq!(repaired["isError"], false, "{repaired}");
    assert_eq!(repaired["structuredContent"]["revision"], 8);
    let after = geometry.call_tool("inspect_scene", json!({ "query": { "kind": "summary" } }));
    assert_eq!(after["isError"], false, "{after}");
    assert_eq!(after["structuredContent"]["revision"], 8);
    geometry.finish();

    // Fresh reviewer context at revision 8 with the same approved views and a
    // new revision passes and keeps the exact same recheck view contract.
    let start_after = reviewer.call_tool(
        "specialist_review",
        json!({
            "version": 1,
            "action": "start",
            "baseline": {
                "projectName": "Inspection kiosk",
                "generation": "project#kiosk.session.0",
                "revision": 8
            },
            "evidence": evidence_restored
        }),
    );
    assert_eq!(start_after["isError"], false, "{start_after}");
    assert_text_only_result(&start_after);
    let context_after = &start_after["structuredContent"];
    assert_eq!(context_after["revision"], 8);
    assert_ne!(context_after["contextId"], context["contextId"]);
    assert_eq!(context_after["recheckViews"], recheck_views);
    let context_after_id = context_after["contextId"].as_str().unwrap().to_owned();
    let passed = reviewer.call_tool(
        "specialist_review",
        json!({
            "version": 1,
            "action": "verdict",
            "contextId": context_after_id,
            "verdict": verdict_pass
        }),
    );
    assert_eq!(passed["isError"], false, "{passed}");
    assert_text_only_result(&passed);
    let passed_value = &passed["structuredContent"];
    assert_eq!(passed_value["outcome"], "pass");
    assert_eq!(passed_value["passed"], true);
    assert_eq!(passed_value["complete"], true);
    assert_eq!(passed_value["routing"][0]["action"], "complete");
    assert_eq!(passed_value["recheck"]["views"], recheck_views);
    assert_eq!(passed_value["recheck"]["required"], false);
    assert_eq!(passed_value["approvalChanged"], false);
    assert_eq!(passed_value["approvedCheckpointIds"], json!(["brief-approved"]));
    reviewer.finish();
}

#[test]
fn specialist_review_incomplete_evidence_and_missing_images_never_succeed_over_stdio() {
    for (fixture_name, expected_missing) in [
        ("specialist-review-evidence-incomplete.json", json!([])),
        (
            "specialist-review-evidence-missing-images.json",
            json!(["three-quarter"]),
        ),
    ] {
        let evidence = fixture(fixture_name);
        let verdict_pass = fixture("specialist-review-verdict-pass.json");
        let mut reviewer = McpClient::spawn_profile_with_specialist(
            Some("transport-specialist-review.json"),
            &["--profile", "compact"],
            None,
            "specialist-config-kiosk-reviewer.json",
        );
        reviewer.initialize();
        let start = reviewer.call_tool(
            "specialist_review",
            json!({
                "version": 1,
                "action": "start",
                "baseline": {
                    "projectName": "Inspection kiosk",
                    "generation": "project#kiosk.session.0",
                    "revision": 7
                },
                "evidence": evidence
            }),
        );
        assert_eq!(start["isError"], false, "{fixture_name}: {start}");
        assert_text_only_result(&start);
        let context = &start["structuredContent"];
        assert_eq!(context["evidenceStatus"]["status"], "incomplete", "{fixture_name}");
        assert_eq!(context["evidenceStatus"]["complete"], false, "{fixture_name}");
        assert_eq!(
            context["evidenceStatus"]["missingImages"], expected_missing,
            "{fixture_name}"
        );
        assert!(
            !context["evidenceStatus"]["reasons"].as_array().unwrap().is_empty(),
            "{fixture_name}"
        );
        let context_id = context["contextId"].as_str().unwrap().to_owned();
        let verdict = reviewer.call_tool(
            "specialist_review",
            json!({
                "version": 1,
                "action": "verdict",
                "contextId": context_id,
                "verdict": verdict_pass
            }),
        );
        assert_eq!(verdict["isError"], false, "{fixture_name}: {verdict}");
        assert_text_only_result(&verdict);
        let value = &verdict["structuredContent"];
        assert_eq!(value["outcome"], "incomplete", "{fixture_name}");
        assert_eq!(value["passed"], false, "{fixture_name}");
        assert_eq!(value["complete"], false, "{fixture_name}");
        assert_eq!(value["routing"][0]["action"], "request-evidence", "{fixture_name}");
        assert_eq!(value["recheck"]["required"], true, "{fixture_name}");
        assert!(!verdict.to_string().contains("\"passed\":true"), "{fixture_name}");
        if fixture_name.contains("missing-images") {
            assert!(value["evidenceStatus"]["reasons"]
                .to_string()
                .contains("missing image: three-quarter"));
        }
        reviewer.finish();
    }
}

#[test]
fn specialist_review_rejects_bent_fields_without_echo_over_stdio() {
    let evidence = fixture("specialist-review-evidence-occluded.json");
    let mut reviewer = McpClient::spawn_profile_with_specialist(
        Some("transport-specialist-review.json"),
        &["--profile", "compact"],
        None,
        "specialist-config-kiosk-reviewer.json",
    );
    reviewer.initialize();
    for (field, marker) in [
        ("selfAssessment", "secret-self-assessment-value"),
        ("handoffTranscript", "secret-handoff-transcript-value"),
        ("transcript", "secret-transcript-value"),
        ("credentials", "secret-credentials-value"),
        ("approval", "secret-approval-value"),
    ] {
        let mut arguments = json!({
            "version": 1,
            "action": "start",
            "baseline": {
                "projectName": "Inspection kiosk",
                "generation": "project#kiosk.session.0",
                "revision": 7
            },
            "evidence": evidence
        });
        arguments[field] = json!(marker);
        let rejected = reviewer.call_tool("specialist_review", arguments);
        assert_eq!(rejected["isError"], true, "{field}");
        assert_eq!(rejected["structuredContent"]["code"], "invalid-arguments", "{field}");
        assert!(!rejected.to_string().contains(marker), "{field}: leaked marker");
        assert!(rejected.to_string().len() < 1024, "{field}: bounded error");
    }
    reviewer.finish();
}

#[test]
fn specialist_ownership_conflict_surfaces_typed_error_over_stdio() {
    let mut client = McpClient::spawn_profile_with_specialist(
        Some("transport-specialist-ownership-conflict.json"),
        &["--profile", "compact"],
        None,
        "specialist-config-role-blockout.json",
    );
    client.initialize();
    let rejected = client.call_tool(
        "apply_edits",
        json!({
            "dslVersion": 1,
            "baseRevision": 7,
            "commands": [{ "type": "add-part" }]
        }),
    );
    assert_eq!(rejected["isError"], true);
    assert_eq!(
        rejected["structuredContent"]["code"],
        "write-ownership-conflict"
    );
    assert!(!rejected.to_string().contains("secret-model"));
    assert_text_matches_structured(&rejected);
    // Reads still work through the same role-configured helper connection.
    let inspected = client.call_tool("inspect_scene", json!({}));
    assert_eq!(inspected["isError"], false);
    client.finish();
}

#[test]
fn specialist_director_export_authorization_and_artist_exclusions() {
    let mut director = McpClient::spawn_profile_with_specialist(
        Some("transport-export.json"),
        &["--profile", "compact"],
        None,
        "specialist-config-role-director.json",
    );
    let init = director.initialize();
    let meta = &init["result"]["_meta"][modler_mcp::specialist::SPECIALIST_META_KEY];
    assert_eq!(meta["role"], "director");
    assert_eq!(meta["exportAuthorized"], true);
    assert_eq!(meta["exportAuthorization"], "trusted-host-config");
    let listed = director.request("tools/list", json!({}));
    let names: Vec<&str> = listed["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| tool["name"].as_str().unwrap())
        .collect();
    assert_eq!(names, role_expected_tools("director"));
    assert!(names.contains(&"export_scene"));
    assert!(!names.contains(&"apply_edits"));
    assert!(!names.contains(&"create_part"));
    let exported = director.call_tool("export_scene", json!({ "baseRevision": 7 }));
    assert_eq!(exported["isError"], false);
    assert_eq!(exported["content"][0]["type"], "resource");
    director.finish();

    // Non-director roles neither advertise nor claim export authorization.
    for role in [
        "blockout",
        "geometry",
        "surface",
        "animation",
        "cinematographer",
        "reviewer",
    ] {
        let mut client = McpClient::spawn_profile_with_specialist(
            None,
            &["--profile", "compact"],
            None,
            &format!("specialist-config-role-{role}.json"),
        );
        let init = client.initialize();
        let meta = &init["result"]["_meta"][modler_mcp::specialist::SPECIALIST_META_KEY];
        assert_eq!(meta["exportAuthorized"], false, "{role}");
        assert!(meta["exportAuthorization"].is_null(), "{role}");
        let listed = client.request("tools/list", json!({}));
        assert!(
            !listed
                .to_string()
                .contains("\"export_scene\""),
            "{role} must not advertise export_scene"
        );
        client.finish();
    }
}

#[test]
fn specialist_cinematographer_authors_camera_move_previews_hands_off_routes_fresh_review_and_disables_to_legacy() {
    let mut camera = McpClient::spawn_profile_with_specialist(
        Some("transport-specialist-cinematographer.json"),
        &["--profile", "compact"],
        None,
        "specialist-config-role-cinematographer.json",
    );
    let init = camera.initialize();
    let meta = &init["result"]["_meta"][modler_mcp::specialist::SPECIALIST_META_KEY];
    assert_eq!(meta["role"], "cinematographer");
    assert_eq!(meta["roleConfigured"], true);
    assert_eq!(meta["catalogFiltered"], true);
    assert_eq!(meta["readOnly"], false);
    assert_eq!(meta["authoring"], true);
    assert_eq!(meta["exportAuthorized"], false);
    assert!(meta["exportAuthorization"].is_null());
    assert_eq!(meta["capabilityMatrix"].as_array().unwrap().len(), 8);
    assert_eq!(
        meta["allowedCommands"],
        json!([
            "bind-camera",
            "delete-camera-key",
            "detach-camera",
            "move-camera-key",
            "replace-camera-keys",
            "save-camera",
            "set-camera-key"
        ])
    );
    let instructions = init["result"]["instructions"].as_str().unwrap();
    assert!(instructions.contains("cinematographer"));
    assert!(instructions.contains("reviewer is read-only"));
    let listed = camera.request("tools/list", json!({}));
    let names: Vec<&str> = listed["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| tool["name"].as_str().unwrap())
        .collect();
    assert_eq!(names, role_expected_tools("cinematographer"));
    assert!(!names.contains(&"export_scene"));
    assert!(!names.contains(&"save_project"));
    assert!(!names.contains(&"style_parts"));

    let brief = camera.call_tool("specialist_brief", json!({}));
    assert_eq!(brief["isError"], false, "{brief}");
    let prompt = &brief["structuredContent"]["prompt"];
    assert_eq!(prompt["role"], "cinematographer");
    assert_eq!(prompt["roleConfigured"], true);
    assert_eq!(prompt["exportAuthorized"], false);
    assert_eq!(prompt["approvalChanged"], false);
    assert!(prompt["text"]
        .as_str()
        .unwrap()
        .contains("Cinematographer"));
    assert_text_matches_structured(&brief);

    // Read current revision, then apply the camera move fixture.
    let before = camera.call_tool("inspect_scene", json!({ "query": { "kind": "summary" } }));
    assert_eq!(before["isError"], false, "{before}");
    assert_eq!(before["structuredContent"]["revision"], 10);
    let mut batch = fixture("specialist-cinematographer-camera-batch.json");
    batch["baseRevision"] = json!(10);
    let applied = camera.call_tool("apply_edits", batch);
    assert_eq!(applied["isError"], false, "{applied}");
    assert_eq!(applied["structuredContent"]["revision"], 11);
    assert_eq!(
        applied["structuredContent"]["affected"]["cameraIds"],
        json!(["escort-cam"])
    );
    assert_text_matches_structured(&applied);

    // A model-key edit is denied atomically, including mixed and nested
    // batches; no geometry, material, lighting or file/save/export grant exists.
    let model_key = camera.call_tool(
        "apply_edits",
        json!({
            "dslVersion": 1,
            "baseRevision": 11,
            "commands": [{
                "type": "set-key",
                "clipId": "clip-escort",
                "nodeId": "part-window",
                "frame": 0,
                "position": { "x": 0, "y": 0, "z": 0 },
                "rotation": { "x": 0, "y": 0, "z": 0, "w": 1 }
            }]
        }),
    );
    assert_eq!(model_key["isError"], true, "{model_key}");
    assert_eq!(model_key["structuredContent"]["code"], "role-not-allowed");
    assert_eq!(model_key["structuredContent"]["path"], "commands[0].type");
    assert!(!model_key.to_string().contains("set-key"));

    let mixed = camera.call_tool(
        "apply_edits",
        json!({
            "dslVersion": 1,
            "baseRevision": 11,
            "commands": [
                {
                    "type": "set-camera-key",
                    "cameraId": "escort-cam",
                    "clipId": "clip-escort",
                    "frame": 0,
                    "eye": { "x": 0, "y": 2, "z": 10 },
                    "rotation": { "x": 0, "y": 0, "z": 0, "w": 1 },
                    "focus": 10,
                    "fovDegrees": 50
                },
                {
                    "type": "set-key",
                    "clipId": "clip-escort",
                    "nodeId": "part-window",
                    "frame": 0
                }
            ]
        }),
    );
    assert_eq!(mixed["isError"], true, "{mixed}");
    assert_eq!(mixed["structuredContent"]["code"], "role-not-allowed");
    assert_eq!(mixed["structuredContent"]["path"], "commands[1].type");

    let nested = camera.call_tool(
        "apply_edits",
        json!({
            "dslVersion": 1,
            "baseRevision": 11,
            "chunks": [{
                "commands": [{
                    "type": "save-camera",
                    "cameraId": "escort-cam",
                    "commands": [{ "type": "delete-part", "partId": "part-window" }]
                }]
            }]
        }),
    );
    assert_eq!(nested["isError"], true, "{nested}");
    assert_eq!(nested["structuredContent"]["code"], "role-not-allowed");
    assert_eq!(
        nested["structuredContent"]["path"],
        "chunks[0].commands[0].commands[0].type"
    );

    let lighting = camera.call_tool(
        "apply_edits",
        json!({
            "dslVersion": 1,
            "baseRevision": 11,
            "commands": [{
                "type": "set-presentation",
                "directional": {
                    "color": [255, 255, 255],
                    "intensity": 2,
                    "direction": { "x": 1, "y": 1, "z": 1 }
                }
            }]
        }),
    );
    assert_eq!(lighting["isError"], true, "{lighting}");
    assert_eq!(lighting["structuredContent"]["code"], "role-not-allowed");
    assert_eq!(lighting["structuredContent"]["path"], "commands[0].type");

    for (tool, arguments) in [
        ("save_project", json!({ "baseRevision": 11 })),
        ("export_scene", json!({ "baseRevision": 11 })),
        ("new_project", json!({ "baseRevision": 11, "template": "blank" })),
        ("open_project", json!({ "baseRevision": 11 })),
        ("import_model", json!({ "baseRevision": 11 })),
        ("insert_component", json!({ "baseRevision": 11 })),
    ] {
        let denied = camera.call_tool(tool, arguments);
        assert_eq!(denied["isError"], true, "{tool}: {denied}");
        assert_eq!(
            denied["structuredContent"]["code"], "role-not-allowed",
            "{tool}"
        );
        assert_eq!(denied["structuredContent"]["role"], "cinematographer");
        assert_text_matches_structured(&denied);
    }

    // Scoped camera/subject reads and a bounded shot preview still work.
    let camera_keys = camera.call_tool(
        "inspect_scene",
        json!({ "query": {
            "kind": "camera-keys",
            "cameraId": "escort-cam",
            "clipId": "clip-escort",
            "frame": 12
        } }),
    );
    assert_eq!(camera_keys["isError"], false, "{camera_keys}");
    let subjects = camera.call_tool(
        "inspect_scene",
        json!({ "query": { "kind": "spatial", "nodeId": "part-window", "clipId": "clip-escort", "frame": 0 } }),
    );
    assert_eq!(subjects["isError"], false, "{subjects}");
    let preview = camera.call_tool(
        "render_preview",
        json!({
            "baseRevision": 11,
            "width": 256,
            "height": 256,
            "columns": 2,
            "cells": [
                { "cameraId": "garden-view", "frame": 0 },
                { "cameraId": "escort-cam", "frame": 12, "animated": true }
            ],
            "clipId": "clip-escort",
            "fps": 12,
            "repeat": true
        }),
    );
    assert_eq!(preview["isError"], false, "{preview}");
    assert_eq!(preview["structuredContent"]["revision"], 11);
    assert_eq!(preview["structuredContent"]["clipId"], "clip-escort");
    assert_eq!(
        preview["structuredContent"]["coverage"]["matchedCellCount"],
        2
    );
    let preview_cells = preview["structuredContent"]["cells"]
        .as_array()
        .expect("shot plan cells are returned");
    assert_eq!(preview_cells.len(), 2);
    let identity = json!([
        1, 0, 0, 0,
        0, 1, 0, 0,
        0, 0, 1, 0,
        0, 0, 0, 1
    ]);
    assert_eq!(preview_cells[0]["viewMatrix"].as_array().unwrap().len(), 16);
    assert_eq!(
        preview_cells[1]["projectionMatrix"].as_array().unwrap().len(),
        16
    );
    assert_ne!(preview_cells[0]["viewMatrix"], identity);
    assert_ne!(preview_cells[1]["viewMatrix"], identity);
    assert_ne!(preview_cells[0]["viewMatrix"], preview_cells[1]["viewMatrix"]);
    assert_ne!(
        preview_cells[0]["projectionMatrix"],
        preview_cells[1]["projectionMatrix"]
    );

    // review_model enforces the same role matrix for candidate preview
    // batches before parsing or rendering, with no scene side effects.
    let review_candidate_denied = camera.call_tool(
        "review_model",
        json!({
            "baseRevision": 11,
            "candidates": [
                {
                    "id": "candidate-a",
                    "previewBatch": {
                        "dslVersion": 1,
                        "baseRevision": 11,
                        "commands": [{ "type": "add-part", "partId": "secret-part-id" }]
                    }
                },
                {
                    "id": "candidate-b",
                    "previewBatch": {
                        "dslVersion": 1,
                        "baseRevision": 11,
                        "commands": [{
                            "type": "set-camera-key",
                            "cameraId": "escort-cam",
                            "clipId": "clip-escort",
                            "frame": 0,
                            "eye": { "x": 1, "y": 2, "z": 10 },
                            "rotation": { "x": 0, "y": 0, "z": 0, "w": 1 },
                            "focus": 10,
                            "fovDegrees": 50
                        }]
                    }
                }
            ]
        }),
    );
    assert_eq!(review_candidate_denied["isError"], true, "{review_candidate_denied}");
    assert_eq!(
        review_candidate_denied["structuredContent"]["code"],
        "role-not-allowed"
    );
    assert_eq!(
        review_candidate_denied["structuredContent"]["path"],
        "candidates[0].previewBatch.commands[0].type"
    );
    assert!(!review_candidate_denied.to_string().contains("secret-part-id"));
    assert_text_matches_structured(&review_candidate_denied);

    // A stale handoff is rejected without advancing the active stage; the
    // live-revision handoff then routes a fresh reviewer context.
    let stale_handoff = camera.call_tool(
        "specialist_handoff",
        json!({
            "version": 1,
            "fromRole": "cinematographer",
            "nextRole": "reviewer",
            "baseline": {
                "projectName": "Kiosk",
                "generation": "project#1.1.session.0",
                "revision": 10
            },
            "changes": [],
            "outstandingFindings": []
        }),
    );
    assert_eq!(stale_handoff["isError"], true, "{stale_handoff}");
    assert_eq!(
        stale_handoff["structuredContent"]["code"],
        "stale-revision"
    );
    let after_stale = camera.call_tool("specialist_brief", json!({}));
    assert_eq!(after_stale["structuredContent"]["prompt"]["activeRole"], "cinematographer");
    let handoff = camera.call_tool(
        "specialist_handoff",
        json!({
            "version": 1,
            "fromRole": "cinematographer",
            "nextRole": "reviewer",
            "baseline": {
                "projectName": "Kiosk",
                "generation": "project#1.1.session.0",
                "revision": 11
            },
            "changes": [{
                "targetId": "escort-cam",
                "kind": "updated",
                "summary": "Authored the escort camera key lane; model, paint and model keys unchanged."
            }],
            "outstandingFindings": []
        }),
    );
    assert_eq!(handoff["isError"], false, "{handoff}");
    assert_eq!(handoff["structuredContent"]["fromRole"], "cinematographer");
    assert_eq!(handoff["structuredContent"]["nextRole"], "reviewer");
    assert_eq!(handoff["structuredContent"]["activeRole"], "reviewer");
    assert_eq!(handoff["structuredContent"]["approvalChanged"], false);
    assert_eq!(
        handoff["structuredContent"]["baseline"]["revision"],
        11
    );
    camera.finish();

    // A fresh reviewer helper rechecks the camera views independently and
    // routes the composition finding back to the cinematographer.
    let mut reviewer = McpClient::spawn_profile_with_specialist(
        Some("transport-specialist-cinematographer-review.json"),
        &["--profile", "compact"],
        None,
        "specialist-config-cinematographer-reviewer.json",
    );
    let review_init = reviewer.initialize();
    let review_meta =
        &review_init["result"]["_meta"][modler_mcp::specialist::SPECIALIST_META_KEY];
    assert_eq!(review_meta["role"], "reviewer");
    assert_eq!(review_meta["readOnly"], true);
    assert_eq!(review_meta["exportAuthorized"], false);
    let review_tools = reviewer.request("tools/list", json!({}));
    for tool in review_tools["result"]["tools"].as_array().unwrap() {
        assert_eq!(
            tool["annotations"]["readOnlyHint"], true,
            "reviewer tool {} must stay read-only",
            tool["name"]
        );
    }
    let evidence = fixture("specialist-cinematographer-review-evidence.json");
    let started = reviewer.call_tool(
        "specialist_review",
        json!({
            "version": 1,
            "action": "start",
            "baseline": {
                "projectName": "Kiosk",
                "generation": "project#1.1.session.0",
                "revision": 11
            },
            "evidence": evidence
        }),
    );
    assert_eq!(started["isError"], false, "{started}");
    assert_text_only_result(&started);
    let context = &started["structuredContent"];
    assert_eq!(context["role"], "reviewer");
    assert_eq!(context["readOnly"], true);
    assert_eq!(context["freshContext"], true);
    assert_eq!(context["evidenceStatus"]["status"], "complete");
    assert_eq!(context["recheckViews"][0]["camera"]["cameraId"], "escort-cam");
    assert_eq!(context["recheckViews"][0]["camera"]["clipId"], "clip-escort");
    assert_eq!(context["recheckViews"][0]["camera"]["frame"], 0);
    assert_eq!(context["recheckViews"][1]["camera"]["frame"], 24);
    let context_id = context["contextId"].as_str().unwrap().to_owned();
    let verdict = fixture("specialist-cinematographer-review-verdict.json");
    let reviewed = reviewer.call_tool(
        "specialist_review",
        json!({
            "version": 1,
            "action": "verdict",
            "contextId": context_id,
            "verdict": verdict
        }),
    );
    assert_eq!(reviewed["isError"], false, "{reviewed}");
    assert_text_only_result(&reviewed);
    let value = &reviewed["structuredContent"];
    assert_eq!(value["outcome"], "revision-required");
    assert_eq!(value["passed"], false);
    assert_eq!(value["findings"][0]["suggestedOwnerRole"], "cinematographer");
    assert_eq!(value["routing"][0]["action"], "revise");
    assert_eq!(value["routing"][0]["ownerRole"], "cinematographer");
    assert_eq!(value["routing"][0]["writesPerformed"], false);
    assert_eq!(value["routing"][0]["approvalChanged"], false);
    let denied = reviewer.call_tool("save_project", json!({ "baseRevision": 11 }));
    assert_eq!(denied["isError"], true, "{denied}");
    assert_eq!(denied["structuredContent"]["code"], "role-not-allowed");
    reviewer.finish();

    // Disabling the role (unconfigured helper) restores the exact legacy
    // compact catalog, instructions and absence of specialist metadata/tools.
    let mut legacy = McpClient::spawn_profile(None, &["--profile", "compact"], None);
    let legacy_init = legacy.initialize();
    let legacy_instructions = legacy_init["result"]["instructions"].as_str().unwrap();
    assert!(!legacy_instructions.contains("specialist_brief"));
    assert!(legacy_init["result"]["_meta"]
        .get(modler_mcp::specialist::SPECIALIST_META_KEY)
        .is_none());
    let legacy_listed = legacy.request("tools/list", json!({}));
    let legacy_names: Vec<&str> = legacy_listed["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| tool["name"].as_str().unwrap())
        .collect();
    assert_eq!(
        legacy_names,
        modler_mcp::CatalogProfile::Compact.tool_names()
    );
    let unknown = legacy.request(
        "tools/call",
        json!({ "name": "specialist_brief", "arguments": {} }),
    );
    assert!(unknown["error"]["message"]
        .as_str()
        .is_some_and(|message| message.contains("unknown tool")));
    legacy.finish();
}

#[test]
fn invalid_specialist_roles_fail_closed_without_path_or_value_leaks() {
    for fixture_name in [
        "specialist-config-invalid-role.json",
        "specialist-config-malformed-role.json",
    ] {
        let path = fixture_dir().join(fixture_name);
        for mode in ["env", "flag"] {
            let mut command = Command::new(env!("CARGO_BIN_EXE_modler-mcp"));
            command
                .env_remove("MODLER_MCP_FIXTURE_TRANSPORT")
                .env_remove("MODLER_MCP_PROFILE")
                .env_remove("MODLER_SPECIALIST_CONFIG")
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            if mode == "env" {
                command.env("MODLER_SPECIALIST_CONFIG", &path);
            } else {
                command.arg("--specialist-config").arg(&path);
            }
            if fixture_name.contains("malformed") {
                command.arg("--profile").arg("compact");
            }
            let output = command.output().unwrap();
            assert_eq!(output.status.code(), Some(2), "{fixture_name} {mode}");
            assert!(output.stdout.is_empty(), "{fixture_name} {mode}: no frames");
            let stderr = String::from_utf8_lossy(&output.stderr);
            assert!(
                stderr.contains("invalid specialist host configuration"),
                "{fixture_name} {mode}: {stderr}"
            );
            assert!(stderr.contains("invalid-host-config"), "{stderr}");
            assert!(!stderr.contains(fixture_name), "no path leak");
            assert!(!stderr.contains("wizard"), "no role value leak");
            assert!(!stderr.contains("specialist-config-role"), "no path leak");
        }
    }
}

#[test]
fn unconfigured_catalogs_and_configured_legacy_instructions_stay_byte_identical() {
    for (args, expected_bytes, expected_tools) in [
        (
            vec!["--profile", "full"],
            modler_mcp::FULL_TOOLS_LIST_WIRE_BYTES,
            modler_mcp::CatalogProfile::Full.tool_names().to_vec(),
        ),
        (
            vec!["--profile", "compact"],
            modler_mcp::COMPACT_TOOLS_LIST_WIRE_BYTES,
            modler_mcp::CatalogProfile::Compact.tool_names().to_vec(),
        ),
    ] {
        let mut client = McpClient::spawn_profile(None, &args, None);
        let init = client.initialize();
        assert!(init["result"]["_meta"]
            .get(modler_mcp::specialist::SPECIALIST_META_KEY)
            .is_none());
        let instructions = init["result"]["instructions"].as_str().unwrap();
        assert!(!instructions.contains("specialist_brief"));
        let listed = client.request("tools/list", json!({}));
        assert_eq!(
            listed["result"]["tools"]
                .as_array()
                .unwrap()
                .iter()
                .map(|tool| tool["name"].as_str().unwrap())
                .collect::<Vec<_>>(),
            expected_tools
        );
        assert_eq!(client.lines.last().unwrap().len(), expected_bytes);
        client.finish();
    }
    // Legacy specialist config (no role) keeps the base catalog plus four
    // tools and the exact legacy instructions; it advertises role metadata
    // with roleConfigured/catalogFiltered false.
    for (args, base_tools) in [
        (vec!["--profile", "full"], modler_mcp::CatalogProfile::Full.tool_names().to_vec()),
        (
            vec!["--profile", "compact"],
            modler_mcp::CatalogProfile::Compact.tool_names().to_vec(),
        ),
    ] {
        let mut client = McpClient::spawn_profile_with_specialist(
            None,
            &args,
            None,
            "specialist-config.json",
        );
        let init = client.initialize();
        let meta = &init["result"]["_meta"][modler_mcp::specialist::SPECIALIST_META_KEY];
        assert_eq!(meta["roleConfigured"], false);
        assert_eq!(meta["catalogFiltered"], false);
        let listed = client.request("tools/list", json!({}));
        let mut expected = base_tools;
        expected.extend([
            "specialist_brief",
            "specialist_handoff",
            "specialist_resume",
            "specialist_review",
        ]);
        assert_eq!(
            listed["result"]["tools"]
                .as_array()
                .unwrap()
                .iter()
                .map(|tool| tool["name"].as_str().unwrap())
                .collect::<Vec<_>>(),
            expected
        );
        client.finish();
    }
}

#[test]
fn invalid_specialist_host_config_fails_closed_before_protocol_frames() {
    let missing = fixture_dir().join("missing-specialist-config.json");
    for mode in ["env", "flag"] {
        let mut command = Command::new(env!("CARGO_BIN_EXE_modler-mcp"));
        command
            .env_remove("MODLER_MCP_FIXTURE_TRANSPORT")
            .env_remove("MODLER_MCP_PROFILE")
            .env_remove("MODLER_SPECIALIST_CONFIG")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if mode == "env" {
            command.env("MODLER_SPECIALIST_CONFIG", &missing);
        } else {
            command
                .arg("--specialist-config")
                .arg(&missing);
        }
        let output = command.output().unwrap();
        assert_eq!(output.status.code(), Some(2), "{mode}");
        assert!(output.stdout.is_empty(), "{mode}: no MCP frames before validation");
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(
            stderr.contains("invalid specialist host configuration"),
            "{mode}: {stderr}"
        );
        assert!(!stderr.contains("missing-specialist-config"), "{mode}: no path leak");
    }

    let invalid = fixture_dir().join("modeling-examples.invalid.json");
    let mut command = Command::new(env!("CARGO_BIN_EXE_modler-mcp"));
    command
        .env_remove("MODLER_MCP_FIXTURE_TRANSPORT")
        .env_remove("MODLER_MCP_PROFILE")
        .env("MODLER_SPECIALIST_CONFIG", &invalid)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let output = command.output().unwrap();
    assert_eq!(output.status.code(), Some(2));
    assert!(output.stdout.is_empty());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("invalid specialist host configuration"), "{stderr}");
    assert!(!stderr.contains("modeling-examples"), "no path leak: {stderr}");
}

fn assert_stdio_role_denied(result: &Value, path: Option<&str>, forbidden: Option<&str>) {
    assert_eq!(result["isError"], true, "{result}");
    let value = &result["structuredContent"];
    assert_eq!(value["code"], "role-not-allowed", "{value}");
    assert_eq!(value["ok"], false, "{value}");
    if let Some(path) = path {
        assert_eq!(value["path"], path, "{value}");
        assert_eq!(value["details"]["path"], path, "{value}");
    }
    let text = result["content"][0]["text"].as_str().unwrap();
    assert!(text.len() <= 1024, "bounded role error: {text}");
    assert_text_matches_structured(result);
    if let Some(secret) = forbidden {
        assert!(!text.contains(secret), "role error echoed caller text");
        assert!(!result.to_string().contains(secret), "role error leaked caller text");
    }
}

#[test]
fn specialist_role_enforcement_over_stdio_covers_batches_wrappers_and_unknowns() {
    let mut geometry = McpClient::spawn_profile_with_specialist(
        Some("transport-specialist-enforcement.json"),
        &["--profile", "compact"],
        None,
        "specialist-config-role-geometry.json",
    );
    geometry.initialize();

    let add = json!({
        "type": "add-part",
        "partId": "part-ok",
        "primitive": "box",
        "position": { "x": 0.0, "y": 0.0, "z": 0.0 }
    });
    let fill = json!({
        "type": "fill-face",
        "faceRef": { "partId": "part-ok", "name": "front" },
        "color": [10, 20, 30, 255]
    });
    let mixed = geometry.call_tool(
        "apply_edits",
        json!({
            "dslVersion": 1,
            "baseRevision": 7,
            "commands": [add.clone(), fill.clone()]
        }),
    );
    assert_stdio_role_denied(&mixed, Some("commands[1].type"), Some("fill-face"));

    let chunks = geometry.call_tool(
        "apply_edits",
        json!({
            "dslVersion": 1,
            "baseRevision": 7,
            "chunks": [
                { "commands": [add.clone()] },
                { "commands": [fill.clone()] }
            ]
        }),
    );
    assert_stdio_role_denied(
        &chunks,
        Some("chunks[1].commands[0].type"),
        Some("fill-face"),
    );

    let nested = geometry.call_tool(
        "apply_edits",
        json!({
            "dslVersion": 1,
            "baseRevision": 7,
            "commands": [{
                "type": "add-part",
                "primitive": "box",
                "partId": "part-ok",
                "commands": [fill.clone()]
            }]
        }),
    );
    assert_stdio_role_denied(
        &nested,
        Some("commands[0].commands[0].type"),
        Some("fill-face"),
    );

    let unknown_command = geometry.call_tool(
        "apply_edits",
        json!({
            "dslVersion": 1,
            "baseRevision": 7,
            "commands": [{ "type": "secret-command-id" }]
        }),
    );
    assert_stdio_role_denied(
        &unknown_command,
        Some("commands[0].type"),
        Some("secret-command-id"),
    );

    let wrapped_connect = geometry.call_tool(
        "assemble",
        json!({
            "baseRevision": 7,
            "mode": "connect",
            "partId": "strut-1",
            "primitive": "box",
            "from": { "x": 0.0, "y": 0.0, "z": 0.0 },
            "to": { "x": 1.0, "y": 0.0, "z": 0.0 },
            "size": 0.2
        }),
    );
    assert_eq!(wrapped_connect["isError"], false, "{wrapped_connect}");

    let blockout_connect = McpClient::spawn_profile_with_specialist(
        Some("transport-specialist-enforcement.json"),
        &["--profile", "compact"],
        None,
        "specialist-config-role-blockout.json",
    );
    let mut blockout_connect = blockout_connect;
    blockout_connect.initialize();
    let denied_connect = blockout_connect.call_tool(
        "assemble",
        json!({
            "baseRevision": 7,
            "mode": "connect",
            "partId": "strut-1",
            "primitive": "box",
            "from": { "x": 0.0, "y": 0.0, "z": 0.0 },
            "to": { "x": 1.0, "y": 0.0, "z": 0.0 },
            "size": 0.2
        }),
    );
    assert_stdio_role_denied(&denied_connect, Some("commands[0].type"), Some("connect-points"));
    blockout_connect.finish();

    let assembly = geometry.call_tool(
        "build_assembly",
        json!({
            "baseRevision": 7,
            "steps": [
                { "op": "group", "groupId": "group-a", "name": "Group A" },
                {
                    "op": "style",
                    "style": "material",
                    "partIds": ["part-a"],
                    "materialId": "mat-a",
                    "materialAction": "create",
                    "materialName": "Mat A",
                    "color": "#ffffff"
                }
            ]
        }),
    );
    assert_stdio_role_denied(&assembly, Some("steps[1].op"), Some("mat-a"));

    let preview_batch = geometry.call_tool(
        "render_scene",
        json!({
            "baseRevision": 7,
            "previewBatch": {
                "dslVersion": 1,
                "baseRevision": 7,
                "commands": [fill.clone()]
            }
        }),
    );
    assert_stdio_role_denied(
        &preview_batch,
        Some("previewBatch.commands[0].type"),
        Some("fill-face"),
    );

    let preflight = geometry.call_tool(
        "inspect_scene",
        json!({
            "query": {
                "kind": "edit-batch-preflight",
                "baseRevision": 7,
                "commands": [fill.clone()]
            }
        }),
    );
    assert_stdio_role_denied(
        &preflight,
        Some("query.commands[0].type"),
        Some("fill-face"),
    );

    let unknown_tool = geometry.call_tool("secret-tool-id", json!({ "secret": "value" }));
    assert_stdio_role_denied(&unknown_tool, None, Some("secret-tool-id"));

    let denied_export = geometry.call_tool("export_scene", json!({ "baseRevision": 7 }));
    assert_stdio_role_denied(&denied_export, None, None);

    let allowed_apply = geometry.call_tool(
        "apply_edits",
        json!({
            "dslVersion": 1,
            "baseRevision": 7,
            "commands": [add]
        }),
    );
    assert_eq!(allowed_apply["isError"], false, "{allowed_apply}");
    geometry.finish();
}

#[test]
fn specialist_role_enforcement_over_stdio_covers_reviewer_bake_and_director() {
    let mut reviewer = McpClient::spawn_profile_with_specialist(
        Some("transport-specialist-enforcement.json"),
        &["--profile", "compact"],
        None,
        "specialist-config-role-reviewer.json",
    );
    reviewer.initialize();
    for (tool, arguments) in [
        (
            "apply_edits",
            json!({
                "dslVersion": 1, "baseRevision": 7,
                "commands": [{ "type": "add-part", "primitive": "box", "partId": "secret-part-id" }]
            }),
        ),
        ("save_project", json!({ "baseRevision": 7 })),
        ("export_scene", json!({ "baseRevision": 7 })),
        ("import_model", json!({ "baseRevision": 7 })),
        ("new_project", json!({ "baseRevision": 7, "template": "blank" })),
        ("open_project", json!({ "baseRevision": 7 })),
        ("insert_component", json!({ "baseRevision": 7 })),
        (
            "bake_surface_normals",
            json!({ "action": "status", "jobId": "secret-job-id" }),
        ),
        (
            "assign_normal_map",
            json!({ "baseRevision": 7, "textureId": "secret-texture-id" }),
        ),
    ] {
        let result = reviewer.call_tool(tool, arguments);
        assert_stdio_role_denied(&result, None, Some("secret"));
    }
    let render = reviewer.call_tool(
        "render_scene",
        json!({ "baseRevision": 7, "bakeCandidateId": "candidate-1" }),
    );
    assert_eq!(render["isError"], false, "{render}");
    reviewer.finish();

    // Reviewer review preview is permitted and remains read-only.
    let mut reviewer_preview = McpClient::spawn_profile_with_specialist(
        Some("transport-review-model-correct.json"),
        &["--profile", "compact"],
        None,
        "specialist-config-role-reviewer.json",
    );
    reviewer_preview.initialize();
    let reviewed = reviewer_preview.call_tool(
        "review_model",
        json!({ "baseRevision": 7, "includePreview": true }),
    );
    assert_eq!(reviewed["isError"], false, "{reviewed}");
    assert_eq!(reviewed["structuredContent"]["readOnly"], true);
    assert!(reviewed["content"]
        .as_array()
        .unwrap()
        .iter()
        .any(|block| block["type"] == "image"));
    reviewer_preview.finish();

    // Surface bake read-only/status/start work, but removal is denied.
    let mut surface = McpClient::spawn_profile_with_specialist(
        Some("transport-specialist-enforcement.json"),
        &["--profile", "compact"],
        None,
        "specialist-config-role-surface.json",
    );
    surface.initialize();
    let baked = surface.call_tool(
        "bake_surface_normals",
        json!({
            "action": "start",
            "baseRevision": 7,
            "sourcePartIds": ["source"],
            "receiverPartIds": ["receiver"],
            "projectionDistance": 0.5,
            "posePolicy": "rigid-rest"
        }),
    );
    assert_eq!(baked["isError"], false, "{baked}");
    let status = surface.call_tool(
        "bake_surface_normals",
        json!({ "action": "status", "jobId": "bake-job-1" }),
    );
    assert_eq!(status["isError"], false, "{status}");
    let stale_job = surface.call_tool(
        "assign_normal_map",
        json!({ "baseRevision": 7, "textureId": "page" }),
    );
    assert_eq!(stale_job["isError"], false, "{stale_job}");
    let removal = surface.call_tool(
        "bake_surface_normals",
        json!({
            "action": "commit",
            "candidateId": "candidate-1",
            "baseRevision": 7,
            "removePartIds": ["secret-source-id"]
        }),
    );
    assert_stdio_role_denied(&removal, Some("removePartIds"), Some("secret-source-id"));
    surface.finish();

    let mut director = McpClient::spawn_profile_with_specialist(
        Some("transport-specialist-enforcement.json"),
        &["--profile", "compact"],
        None,
        "specialist-config-role-director.json",
    );
    director.initialize();
    let exported = director.call_tool("export_scene", json!({ "baseRevision": 7 }));
    assert_eq!(exported["isError"], false, "{exported}");
    let denied_bake = director.call_tool(
        "bake_surface_normals",
        json!({ "action": "status", "jobId": "bake-job-1" }),
    );
    assert_stdio_role_denied(&denied_bake, None, None);
    director.finish();
}

#[test]
fn specialist_role_enforcement_keeps_grant_errors_and_unconfigured_behavior_over_stdio() {
    let mut revoked = McpClient::spawn_profile_with_specialist(
        Some("transport-specialist-access-denied.json"),
        &["--profile", "compact"],
        None,
        "specialist-config-role-geometry.json",
    );
    revoked.initialize();
    let access_denied = revoked.call_tool(
        "inspect_scene",
        json!({ "query": { "kind": "summary" } }),
    );
    assert_eq!(access_denied["isError"], true, "{access_denied}");
    assert_eq!(
        access_denied["structuredContent"]["code"],
        "access-denied",
        "{access_denied}"
    );
    let project_replaced = revoked.call_tool(
        "apply_edits",
        json!({
            "dslVersion": 1,
            "baseRevision": 7,
            "commands": [{ "type": "add-part", "primitive": "box", "partId": "part-ok" }]
        }),
    );
    assert_eq!(project_replaced["isError"], true, "{project_replaced}");
    assert_eq!(
        project_replaced["structuredContent"]["code"],
        "project-replaced",
        "{project_replaced}"
    );
    revoked.finish();

    let mut unconfigured = McpClient::spawn_profile(
        Some("transport-specialist-enforcement.json"),
        &["--profile", "compact"],
        None,
    );
    unconfigured.initialize();
    let mixed = unconfigured.call_tool(
        "apply_edits",
        json!({
            "dslVersion": 1,
            "baseRevision": 7,
            "commands": [
                { "type": "add-part", "primitive": "box", "partId": "part-ok" },
                { "type": "fill-face", "faceRef": { "partId": "part-ok", "name": "front" }, "color": [1, 2, 3, 255] }
            ]
        }),
    );
    assert_eq!(mixed["isError"], false, "{mixed}");
    unconfigured.finish();

    // Guided legacy config without a role keeps usual tools/commands; only
    // an explicit top-level role opts into dispatch restrictions.
    let mut guided = McpClient::spawn_profile_with_specialist(
        Some("transport-specialist-enforcement.json"),
        &["--profile", "compact"],
        None,
        "specialist-config.json",
    );
    guided.initialize();
    let guided_mixed = guided.call_tool(
        "apply_edits",
        json!({
            "dslVersion": 1,
            "baseRevision": 7,
            "commands": [
                { "type": "add-part", "primitive": "box", "partId": "part-ok" },
                { "type": "fill-face", "faceRef": { "partId": "part-ok", "name": "front" }, "color": [1, 2, 3, 255] }
            ]
        }),
    );
    assert_eq!(guided_mixed["isError"], false, "{guided_mixed}");
    let guided_export = guided.call_tool("export_scene", json!({ "baseRevision": 7 }));
    assert_eq!(guided_export["isError"], false, "{guided_export}");
    guided.finish();
}

fn host_visible_content(result: &Value) -> String {
    let mut host = String::new();
    for block in result["content"].as_array().into_iter().flatten() {
        match block["type"].as_str() {
            Some("text") => {
                if let Some(text) = block["text"].as_str() {
                    host.push_str(text);
                }
            }
            Some("image") => {
                if let Some(data) = block["data"].as_str() {
                    host.push_str(data);
                }
            }
            _ => {}
        }
    }
    host
}

/// Apply the OpenCode-like 51,200-character retention cap to the ordered
/// host-visible content blocks (text first, optional base64 image after).
fn retained_host_content(result: &Value, markers: &[&str]) -> String {
    const OPENCODE_TEXT_CHAR_LIMIT: usize = 51_200;
    let host = host_visible_content(result);
    let retained: String = host.chars().take(OPENCODE_TEXT_CHAR_LIMIT).collect();
    let first_text = result["content"][0]["text"]
        .as_str()
        .expect("first content block is text");
    assert!(
        retained.starts_with(first_text),
        "host cap must retain the complete bounded text block"
    );
    for marker in markers {
        assert!(
            retained.contains(marker),
            "host-retained content missing {marker}"
        );
    }
    retained
}

#[test]
fn specialist_blockout_kiosk_prompt_and_handoff_demo_over_stdio() {
    // Deterministic fixture contract for the blockout kiosk demonstration
    // (lowpoly-modler-ej2.5): no live model run; the checked-in compact batch,
    // preview and handoff fixtures are replayed over packaged stdio.
    let mut client = McpClient::spawn_profile_with_specialist(
        Some("transport-specialist-kiosk-blockout.json"),
        &["--profile", "compact"],
        None,
        "specialist-config-role-blockout.json",
    );
    let init = client.initialize();
    let meta = &init["result"]["_meta"][modler_mcp::specialist::SPECIALIST_META_KEY];
    assert_eq!(meta["role"], "blockout");
    assert_eq!(meta["roleConfigured"], true);
    assert_eq!(meta["exportAuthorized"], false);

    let brief = client.call_tool("specialist_brief", json!({}));
    assert_eq!(brief["isError"], false, "{brief}");
    assert_text_matches_structured(&brief);
    let brief_value = &brief["structuredContent"];
    let brief_before = brief_value["brief"].clone();
    let prompt = &brief_value["prompt"];
    assert_eq!(prompt["role"], "blockout");
    assert_eq!(prompt["exportAuthorized"], false);
    assert_eq!(prompt["approvalChanged"], false);
    let prompt_text = prompt["text"].as_str().unwrap();
    assert!(prompt_text.len() <= modler_mcp::specialist::MAX_SPECIALIST_PROMPT_BYTES);
    assert_eq!(prompt["truncated"], false);
    for marker in [
        "neutral primitives",
        "grouping",
        "placement",
        "repeats",
        "render guidance",
        "scale",
        "silhouette",
        "negative-space",
    ] {
        assert!(prompt_text.contains(marker), "blockout prompt missing {marker}");
    }
    assert_eq!(prompt["sections"]["approvedViewCount"], 2);
    assert_eq!(
        prompt["sections"]["approvedViews"][0]["view"],
        "front"
    );
    assert_eq!(
        prompt["sections"]["approvedViews"][1]["view"],
        "three-quarter"
    );
    assert_eq!(
        prompt["sections"]["requiredFindingCodes"],
        json!(["scale", "silhouette", "negative-space"])
    );
    assert_eq!(
        prompt["allowedCommands"],
        json!(modler_mcp::specialist::role_capability(
            modler_mcp::specialist::SpecialistRole::Blockout
        )
        .commands)
    );

    // Summary first, then the deterministic neutral blockout batch pinned to
    // the inspected revision.
    let summary = client.call_tool(
        "inspect_scene",
        json!({ "query": { "kind": "summary" } }),
    );
    assert_eq!(summary["isError"], false, "{summary}");
    assert_eq!(summary["structuredContent"]["revision"], 7);

    let batch: Value = serde_json::from_str(include_str!(
        "../fixtures/specialist-kiosk-blockout-batch.json"
    ))
    .expect("blockout batch fixture parses");
    let commands = batch["commands"].as_array().unwrap();
    for command in commands {
        let kind = command["type"].as_str().unwrap();
        assert!(
            modler_mcp::specialist::role_allows_command(
                modler_mcp::specialist::SpecialistRole::Blockout,
                kind,
            ),
            "blockout batch uses role-allowed command {kind}"
        );
        assert!(command.get("baseColor").is_none(), "neutral blockout has no paint");
        assert!(command.get("color").is_none(), "neutral blockout has no paint");
        assert!(command.get("materialId").is_none(), "neutral blockout has no material");
    }
    let group = commands
        .iter()
        .find(|command| command["type"] == "create-group")
        .expect("blockout creates a group");
    assert_eq!(group["groupId"], "group-kiosk");
    for command in commands.iter().filter(|command| command["type"] == "add-part") {
        assert_eq!(command["parentGroupId"], "group-kiosk");
        assert_eq!(command["primitive"], "box");
    }
    let dimensions_for = |part_id: &str| {
        commands
            .iter()
            .find(|command| {
                command["type"] == "set-dimensions" && command["partId"] == part_id
            })
            .expect("dimensions fixture row")["dimensions"]
            .clone()
    };
    let case = dimensions_for("case");
    let window = dimensions_for("part-window");
    let case_width = case["x"].as_f64().unwrap();
    let case_height = case["y"].as_f64().unwrap();
    let window_width = window["x"].as_f64().unwrap();
    let window_height = window["y"].as_f64().unwrap();
    assert!(
        window_width >= case_width * 0.30 && window_width <= case_width * 0.50,
        "window reads as a large front feature"
    );
    assert!(
        window_height >= case_height * 0.35 && window_height <= case_height * 0.60,
        "window height reads against the case"
    );
    assert!(window["z"].as_f64().unwrap() < case_width * 0.1);
    assert!(
        commands.iter().any(|command| {
            command["type"] == "linear-array"
                && command["partId"] == "vent-slat"
                && command["count"].as_u64().unwrap() >= 2
        }),
        "side vents use a repeat"
    );
    assert_eq!(
        brief_value["brief"]["stableIds"],
        json!(["part-window", "group-kiosk"])
    );

    let applied = client.call_tool("apply_edits", batch);
    assert_eq!(applied["isError"], false, "{applied}");
    assert_eq!(applied["structuredContent"]["revision"], 8);
    let affected = applied["structuredContent"]["affected"]["partIds"]
        .as_array()
        .unwrap();
    for id in ["part-window", "base", "case", "vent-slat"] {
        assert!(affected.iter().any(|value| value == id), "missing affected {id}");
    }

    // At least two approved views of the neutral blockout.
    let preview = client.call_tool(
        "render_preview",
        json!({
            "baseRevision": 8,
            "views": ["front", "three-quarter"]
        }),
    );
    assert_eq!(preview["isError"], false, "{preview}");
    assert_eq!(
        preview["structuredContent"]["views"],
        json!(["front", "three-quarter"])
    );
    assert_eq!(preview["structuredContent"]["cells"].as_array().unwrap().len(), 2);
    assert_eq!(preview["structuredContent"]["revision"], 8);

    // No paint, destructive edits or unsolicited delivery: all denied by the
    // trusted-config role capability matrix before reaching the transport.
    for (tool, arguments) in [
        ("export_scene", json!({ "baseRevision": 8 })),
        ("save_project", json!({ "baseRevision": 8 })),
        (
            "apply_edits",
            json!({
                "dslVersion": 1,
                "baseRevision": 8,
                "commands": [{
                    "type": "fill-face",
                    "faceId": "face-top",
                    "color": [1, 2, 3, 255]
                }]
            }),
        ),
        (
            "apply_edits",
            json!({
                "dslVersion": 1,
                "baseRevision": 8,
                "commands": [{ "type": "delete-part", "partId": "part-window" }]
            }),
        ),
    ] {
        let denied = client.call_tool(tool, arguments);
        assert_eq!(denied["isError"], true, "{tool} {denied}");
        assert_eq!(
            denied["structuredContent"]["code"], "role-not-allowed",
            "{tool} {denied}"
        );
    }

    // Record scale, silhouette and negative-space findings in the handoff.
    let handoff: Value = serde_json::from_str(include_str!(
        "../fixtures/specialist-kiosk-blockout-handoff.json"
    ))
    .expect("handoff fixture parses");
    let accepted = client.call_tool("specialist_handoff", handoff);
    assert_eq!(accepted["isError"], false, "{accepted}");
    assert_text_matches_structured(&accepted);
    let handoff_value = &accepted["structuredContent"];
    assert_eq!(handoff_value["fromRole"], "blockout");
    assert_eq!(handoff_value["nextRole"], "geometry");
    assert_eq!(handoff_value["activeRole"], "geometry");
    assert_eq!(handoff_value["approvalChanged"], false);
    let codes: Vec<&str> = handoff_value["outstandingFindings"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|finding| finding["code"].as_str())
        .collect();
    for code in ["scale", "silhouette", "negative-space"] {
        assert!(codes.contains(&code), "handoff findings missing {code}");
    }
    assert_eq!(handoff_value["changes"][1]["targetId"], "part-window");

    // The host brief, approvals and configured role permissions are preserved
    // after the prompt, batch, render and handoff round-trip.
    let brief_after = client.call_tool("specialist_brief", json!({}));
    assert_eq!(brief_after["isError"], false, "{brief_after}");
    let after = &brief_after["structuredContent"];
    assert_eq!(after["brief"], brief_before);
    assert_eq!(after["prompt"]["role"], "blockout");
    assert_eq!(after["prompt"]["activeRole"], "geometry");
    assert_eq!(after["prompt"]["allowedCommands"], prompt["allowedCommands"]);
    assert_eq!(after["prompt"]["approvalChanged"], false);
    assert_eq!(
        after["prompt"]["sections"]["approvalRules"]["approvedCheckpointIds"],
        json!(["brief-approved"])
    );
    client.finish();
}

#[test]
fn specialist_geometry_kiosk_form_development_guards_topology_and_hands_off_surface_over_stdio() {
    // Deterministic fixture contract for the geometry form-development
    // demonstration (lowpoly-modler-ej2.7): no live model run; the checked-in
    // kiosk geometry batch, preview, blocked/unsupported weld-preview and
    // surface handoff fixtures are replayed over packaged compact stdio.
    let mut client = McpClient::spawn_profile_with_specialist(
        Some("transport-specialist-kiosk-geometry.json"),
        &["--profile", "compact"],
        None,
        "specialist-config-role-geometry.json",
    );
    let init = client.initialize();
    let meta = &init["result"]["_meta"][modler_mcp::specialist::SPECIALIST_META_KEY];
    assert_eq!(meta["role"], "geometry");
    assert_eq!(meta["roleConfigured"], true);
    assert_eq!(meta["exportAuthorized"], false);

    let brief = client.call_tool("specialist_brief", json!({}));
    assert_eq!(brief["isError"], false, "{brief}");
    assert_text_matches_structured(&brief);
    let brief_value = &brief["structuredContent"];
    let brief_before = brief_value["brief"].clone();
    let prompt = &brief_value["prompt"];
    assert_eq!(prompt["role"], "geometry");
    assert_eq!(prompt["exportAuthorized"], false);
    assert_eq!(prompt["approvalChanged"], false);
    assert_eq!(
        prompt["allowedTools"],
        json!(modler_mcp::specialist::role_capability(
            modler_mcp::specialist::SpecialistRole::Geometry
        )
        .tools)
    );
    assert_eq!(
        prompt["allowedCommands"],
        json!(modler_mcp::specialist::role_capability(
            modler_mcp::specialist::SpecialistRole::Geometry
        )
        .commands)
    );
    let prompt_text = prompt["text"].as_str().unwrap();
    assert!(prompt_text.len() <= modler_mcp::specialist::MAX_SPECIALIST_PROMPT_BYTES);
    assert_eq!(prompt["truncated"], false, "geometry prompt must stay complete");
    for marker in [
        "Geometry",
        "loft",
        "sweep",
        "taper",
        "bevel",
        "smoothing",
        "assembly",
        "procedural detail",
        "approved silhouette",
        "Attachment constraints",
        "weld-preview",
        "worker-unavailable",
        "blocked",
        "silently strip relief",
        "surface damage",
        "tapered-enclosure",
        "lofted-shell",
        "swept-trim",
        "trusted-host-config",
    ] {
        assert!(prompt_text.contains(marker), "geometry prompt missing {marker}");
    }
    assert!(prompt["sections"]["briefData"].get("palette").is_none());
    assert_eq!(
        prompt["sections"]["briefData"]["paletteReservedForSurface"],
        true
    );
    let order: Vec<&str> = prompt["sections"]["formDevelopment"]["order"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert_eq!(
        order,
        [
            "primary-silhouette",
            "shaped-transitions",
            "assembly",
            "procedural-detail"
        ]
    );
    assert_eq!(
        prompt["sections"]["formDevelopment"]["recipes"][0]["name"],
        "tapered-enclosure"
    );
    assert_eq!(
        prompt["sections"]["silhouettePreservation"]["protectedLandmarks"][0]["id"],
        "part-window"
    );
    assert_eq!(
        prompt["sections"]["silhouettePreservation"]["approvedViews"][0]["view"],
        "front"
    );
    assert_eq!(
        prompt["sections"]["topologyImpact"]["checkFirst"],
        true
    );
    assert!(prompt["sections"]["topologyImpact"]["weldPreview"]
        .as_str()
        .unwrap()
        .contains("weld-preview"));
    assert!(prompt["sections"]["topologyImpact"]["unsupported"]
        .as_str()
        .unwrap()
        .contains("worker-unavailable"));
    assert_eq!(prompt["sections"]["surfaceHandoff"]["ownerRole"], "surface");
    assert_eq!(
        prompt["sections"]["surfaceHandoff"]["findingCodes"],
        json!([
            "silhouette",
            "attachment-constraint",
            "topology-impact",
            "surface-handoff"
        ])
    );

    // Summary first, then render both approved views before the geometry edit.
    let summary = client.call_tool(
        "inspect_scene",
        json!({ "query": { "kind": "summary" } }),
    );
    assert_eq!(summary["isError"], false, "{summary}");
    assert_eq!(summary["structuredContent"]["revision"], 8);
    let before_preview = client.call_tool(
        "render_preview",
        json!({
            "baseRevision": 8,
            "views": ["front", "three-quarter"]
        }),
    );
    assert_eq!(before_preview["isError"], false, "{before_preview}");
    assert_eq!(before_preview["structuredContent"]["revision"], 8);
    assert_eq!(
        before_preview["structuredContent"]["views"],
        json!(["front", "three-quarter"])
    );
    assert_eq!(
        before_preview["structuredContent"]["cells"].as_array().unwrap().len(),
        2
    );

    // Deterministic geometry form-development batch: shaped transition (taper,
    // bevel, sweep, smoothing), assembly grouping and procedural detail, all
    // role-allowed with no paint/material/color commands.
    let batch: Value = serde_json::from_str(include_str!(
        "../fixtures/specialist-kiosk-geometry-batch.json"
    ))
    .expect("geometry batch fixture parses");
    let commands = batch["commands"].as_array().unwrap();
    let mut kinds: Vec<&str> = Vec::new();
    for command in commands {
        let kind = command["type"].as_str().unwrap();
        kinds.push(kind);
        assert!(
            modler_mcp::specialist::role_allows_command(
                modler_mcp::specialist::SpecialistRole::Geometry,
                kind,
            ),
            "geometry batch uses role-allowed command {kind}"
        );
        assert!(command.get("baseColor").is_none(), "neutral geometry has no paint");
        assert!(command.get("color").is_none(), "neutral geometry has no paint");
        assert!(command.get("materialId").is_none(), "neutral geometry has no material");
    }
    for required in [
        "taper-part",
        "bevel-edge",
        "sweep-profile",
        "smooth-part",
        "group-parts",
        "detail-preset",
    ] {
        assert!(
            kinds.contains(&required),
            "geometry batch must develop forms with {required}"
        );
    }
    assert!(
        commands
            .iter()
            .any(|command| command["type"] == "taper-part" && command["partId"] == "crown-shoulder"),
        "shaped transition fixture uses a tapered shoulder"
    );
    assert!(commands.iter().any(|command| {
        command["type"] == "detail-preset"
            && command["preset"] == "access-cover"
            && command["faceIds"] == json!(["case-face-left"])
    }));
    let applied = client.call_tool("apply_edits", batch);
    assert_eq!(applied["isError"], false, "{applied}");
    assert_eq!(applied["structuredContent"]["revision"], 9);
    let affected = applied["structuredContent"]["affected"]["partIds"]
        .as_array()
        .unwrap();
    for id in ["crown-shoulder", "crown-cap", "canopy-trim"] {
        assert!(affected.iter().any(|value| value == id), "missing affected {id}");
    }

    // Same approved views after the edit: protected window remains readable.
    let after_preview = client.call_tool(
        "render_preview",
        json!({
            "baseRevision": 9,
            "views": ["front", "three-quarter"]
        }),
    );
    assert_eq!(after_preview["isError"], false, "{after_preview}");
    assert_eq!(after_preview["structuredContent"]["revision"], 9);
    assert_eq!(
        after_preview["structuredContent"]["views"],
        json!(["front", "three-quarter"])
    );
    assert_eq!(
        after_preview["structuredContent"]["cells"].as_array().unwrap().len(),
        2
    );
    let after_summary = client.call_tool(
        "inspect_scene",
        json!({ "query": { "kind": "summary" } }),
    );
    assert_eq!(after_summary["isError"], false, "{after_summary}");
    assert_eq!(after_summary["structuredContent"]["revision"], 9);

    // Topology edit impact first: a blocked weld preview reports relief/UV
    // risk with no impact predictions and no applied write.
    let blocked_weld = client.call_tool(
        "inspect_scene",
        json!({
            "query": {
                "kind": "weld-preview",
                "baseRevision": 9,
                "command": {
                    "type": "weld-parts",
                    "partIds": ["canopy-trim", "crown-shoulder"],
                    "destinationId": "crown-shoulder"
                }
            }
        }),
    );
    assert_eq!(blocked_weld["isError"], false, "{blocked_weld}");
    let blocked = &blocked_weld["structuredContent"];
    assert_eq!(blocked["status"], "blocked");
    assert_eq!(blocked["code"], "invalid-batch");
    assert!(blocked.get("impact").is_none(), "blocked preview publishes no impact");
    assert_eq!(
        blocked["blockers"][0]["code"],
        "paint-allocation-failed"
    );
    assert!(blocked["blockers"][0]["message"]
        .as_str()
        .unwrap()
        .contains("normal map"));

    // Unsupported weld preview on the synchronous transport fails honestly
    // with worker-unavailable and predicts nothing.
    let unsupported_weld = client.call_tool(
        "inspect_scene",
        json!({
            "query": {
                "kind": "weld-preview",
                "baseRevision": 9,
                "command": {
                    "type": "weld-parts",
                    "partIds": ["crown-cap", "crown-shoulder"],
                    "destinationId": "crown-shoulder"
                }
            }
        }),
    );
    assert_eq!(unsupported_weld["isError"], true, "{unsupported_weld}");
    assert_eq!(
        unsupported_weld["structuredContent"]["code"],
        "worker-unavailable"
    );
    assert!(unsupported_weld["structuredContent"].get("impact").is_none());

    // No unsafe edit was committed: the revision and summary are unchanged
    // after both preview failures.
    let unchanged = client.call_tool(
        "inspect_scene",
        json!({ "query": { "kind": "summary" } }),
    );
    assert_eq!(unchanged["isError"], false, "{unchanged}");
    assert_eq!(unchanged["structuredContent"]["revision"], 9);

    // No paint or delivery authority: denied by the trusted-config matrix.
    for (tool, arguments) in [
        ("export_scene", json!({ "baseRevision": 9 })),
        ("save_project", json!({ "baseRevision": 9 })),
        ("style_parts", json!({
            "baseRevision": 9,
            "style": "color",
            "partIds": ["canopy-trim"],
            "color": "#c8963c"
        })),
        (
            "apply_edits",
            json!({
                "dslVersion": 1,
                "baseRevision": 9,
                "commands": [{
                    "type": "fill-face",
                    "faceId": "case-face-front",
                    "color": [1, 2, 3, 255]
                }]
            }),
        ),
    ] {
        let denied = client.call_tool(tool, arguments);
        assert_eq!(denied["isError"], true, "{tool} {denied}");
        assert_eq!(
            denied["structuredContent"]["code"], "role-not-allowed",
            "{tool} {denied}"
        );
    }

    // Explicit surface handoff records preserved silhouette/attachments,
    // topology impact and required surface work.
    let handoff: Value = serde_json::from_str(include_str!(
        "../fixtures/specialist-kiosk-geometry-handoff.json"
    ))
    .expect("geometry handoff fixture parses");
    let accepted = client.call_tool("specialist_handoff", handoff);
    assert_eq!(accepted["isError"], false, "{accepted}");
    assert_text_matches_structured(&accepted);
    let handoff_value = &accepted["structuredContent"];
    assert_eq!(handoff_value["fromRole"], "geometry");
    assert_eq!(handoff_value["nextRole"], "surface");
    assert_eq!(handoff_value["activeRole"], "surface");
    assert_eq!(handoff_value["approvalChanged"], false);
    let findings: Vec<&str> = handoff_value["outstandingFindings"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|finding| finding["code"].as_str())
        .collect();
    for code in [
        "silhouette",
        "attachment-constraint",
        "topology-impact",
        "surface-handoff",
    ] {
        assert!(findings.contains(&code), "handoff findings missing {code}");
    }
    assert_eq!(handoff_value["changes"][3]["targetId"], "part-window");
    assert_eq!(handoff_value["changes"][3]["kind"], "preserved");

    // Host brief, approvals and configured geometry permissions stay fixed
    // across the prompt, geometry batch, weld previews and handoff.
    let brief_after = client.call_tool("specialist_brief", json!({}));
    assert_eq!(brief_after["isError"], false, "{brief_after}");
    let after = &brief_after["structuredContent"];
    assert_eq!(after["brief"], brief_before);
    assert_eq!(after["prompt"]["role"], "geometry");
    assert_eq!(after["prompt"]["activeRole"], "surface");
    assert_eq!(after["prompt"]["allowedCommands"], prompt["allowedCommands"]);
    assert_eq!(after["prompt"]["allowedTools"], prompt["allowedTools"]);
    assert_eq!(after["prompt"]["approvalChanged"], false);
    assert_eq!(
        after["prompt"]["sections"]["approvalRules"]["approvedCheckpointIds"],
        json!(["brief-approved"])
    );
    client.finish();
}

#[test]
fn specialist_surface_kiosk_paints_unmapped_faces_and_guards_keys_and_bakes_over_stdio() {
    // Deterministic fixture contract for the surface palette, selective
    // mapping, panel painting and normal-bake guidance (lowpoly-modler-ej2.8):
    // no live model run; the checked-in kiosk surface batch, previews,
    // handoff and keyed-bake rejection fixtures are replayed over packaged
    // compact stdio.
    let mut client = McpClient::spawn_profile_with_specialist(
        Some("transport-specialist-kiosk-surface.json"),
        &["--profile", "compact"],
        None,
        "specialist-config-role-surface.json",
    );
    let init = client.initialize();
    let meta = &init["result"]["_meta"][modler_mcp::specialist::SPECIALIST_META_KEY];
    assert_eq!(meta["role"], "surface");
    assert_eq!(meta["roleConfigured"], true);
    assert_eq!(meta["exportAuthorized"], false);

    let brief = client.call_tool("specialist_brief", json!({}));
    assert_eq!(brief["isError"], false, "{brief}");
    assert_text_matches_structured(&brief);
    // Measured configured surface prompt/catalog byte snapshot.
    let brief_line_bytes = client.lines.last().expect("brief response line").len();
    let brief_value = &brief["structuredContent"];
    let brief_before = brief_value["brief"].clone();
    let prompt = &brief_value["prompt"];
    assert_eq!(prompt["role"], "surface");
    assert_eq!(prompt["roleConfigured"], true);
    assert_eq!(prompt["activeRole"], "surface");
    assert_eq!(prompt["exportAuthorized"], false);
    assert_eq!(prompt["approvalChanged"], false);
    assert_eq!(brief_line_bytes, 34_156);
    assert_eq!(prompt["textBytes"], 3_546);
    assert_eq!(serde_json::to_string(prompt).unwrap().len(), 15_535);
    assert_eq!(serde_json::to_string(&prompt["sections"]).unwrap().len(), 10_504);
    assert_eq!(
        prompt["allowedTools"],
        json!(modler_mcp::specialist::role_capability(
            modler_mcp::specialist::SpecialistRole::Surface
        )
        .tools)
    );
    assert_eq!(
        prompt["allowedCommands"],
        json!(modler_mcp::specialist::role_capability(
            modler_mcp::specialist::SpecialistRole::Surface
        )
        .commands)
    );
    let prompt_text = prompt["text"].as_str().unwrap();
    assert!(prompt_text.len() <= modler_mcp::specialist::MAX_SPECIALIST_PROMPT_BYTES);
    assert_eq!(prompt["truncated"], false, "surface prompt must stay complete");
    for marker in [
        "Surface",
        "palette",
        "named materials",
        "selective mapping",
        "panel painting",
        "make-face-paintable",
        "Normal bake",
        "posePolicy",
        "rigid-rest",
        "keyed",
        "never delete clips or source geometry",
        "removePartIds",
        "delegate geometric detail and topology changes",
        "approved fixed views",
        "palette and markings",
        "trusted-host-config",
    ] {
        assert!(prompt_text.contains(marker), "surface prompt missing {marker}");
    }
    for forbidden in [
        "delete-part",
        "delete-group",
        "delete-clip",
        "weld-parts",
        "animate-rotation",
        "export_scene",
        "build_assembly",
        "create_part",
        "assemble",
        "repeat",
    ] {
        assert!(
            !prompt_text.contains(forbidden),
            "surface prompt text leaked disallowed identifier {forbidden}"
        );
    }
    assert_eq!(prompt["sections"]["briefData"]["palette"][0]["id"], "case");
    assert_eq!(prompt["sections"]["briefData"]["palette"][1]["color"], "#c8963c");
    assert_eq!(prompt["sections"]["paletteMaterials"]["palette"][0]["color"], "#556070");
    assert_eq!(
        prompt["sections"]["paletteMaterials"]["source"],
        modler_mcp::specialist::SPECIALIST_PERMISSION_SOURCE
    );
    assert_eq!(
        prompt["sections"]["paletteMaterials"]["approvalChanged"],
        false
    );
    let order: Vec<&str> = prompt["sections"]["paintingRecipes"]["order"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert_eq!(
        order,
        [
            "palette-materials",
            "selective-mapping",
            "panel-painting",
            "relief-finish"
        ]
    );
    let recipes: Vec<&str> = prompt["sections"]["paintingRecipes"]["recipes"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|recipe| recipe["name"].as_str())
        .collect();
    assert_eq!(
        recipes,
        modler_mcp::specialist::SPECIALIST_SURFACE_RECIPES
    );
    for stage in prompt["sections"]["paintingRecipes"]["stages"]
        .as_array()
        .unwrap()
    {
        for command in stage["commands"].as_array().unwrap() {
            let command = command.as_str().unwrap();
            assert!(
                modler_mcp::specialist::role_allows_command(
                    modler_mcp::specialist::SpecialistRole::Surface,
                    command,
                ),
                "surface painting stage leaked command {command}"
            );
        }
    }
    assert!(prompt["sections"]["normalBakeDiagnostics"]["keyedConflict"]
        .as_str()
        .unwrap()
        .contains("never delete clips"));
    assert!(prompt["sections"]["normalBakeDiagnostics"]["posePolicy"]
        .as_str()
        .unwrap()
        .contains("rigid-rest"));
    assert!(prompt["sections"]["normalBakeDiagnostics"]["noRemoval"]
        .as_str()
        .unwrap()
        .contains("removePartIds"));
    assert_eq!(
        prompt["sections"]["appearanceChecks"]["approvedViews"][0]["view"],
        "front"
    );
    assert!(prompt["sections"]["appearanceChecks"]["paletteAndMarkings"]
        .as_str()
        .unwrap()
        .contains("fixed view"));
    assert_eq!(prompt["sections"]["geometryHandoff"]["ownerRole"], "geometry");
    assert_eq!(
        prompt["sections"]["geometryHandoff"]["findingCodes"],
        json!(modler_mcp::specialist::SPECIALIST_SURFACE_FINDING_CODES)
    );
    assert!(prompt["sections"].get("formDevelopment").is_none());

    // Summary first, then render both approved views before the surface edit.
    let summary = client.call_tool(
        "inspect_scene",
        json!({ "query": { "kind": "summary" } }),
    );
    assert_eq!(summary["isError"], false, "{summary}");
    assert_eq!(summary["structuredContent"]["revision"], 9);
    let before_preview = client.call_tool(
        "render_preview",
        json!({
            "baseRevision": 9,
            "views": ["front", "three-quarter"]
        }),
    );
    assert_eq!(before_preview["isError"], false, "{before_preview}");
    assert_eq!(before_preview["structuredContent"]["revision"], 9);
    assert_eq!(
        before_preview["structuredContent"]["views"],
        json!(["front", "three-quarter"])
    );

    // Deterministic surface batch: named palette materials, selective mapping
    // of two previously unmapped faces and matching panel markings, all
    // role-allowed with no geometry, clip or animation commands.
    let batch: Value = serde_json::from_str(include_str!(
        "../fixtures/specialist-kiosk-surface-batch.json"
    ))
    .expect("surface batch fixture parses");
    let commands = batch["commands"].as_array().unwrap();
    let mut kinds: Vec<&str> = Vec::new();
    for command in commands {
        let kind = command["type"].as_str().unwrap();
        kinds.push(kind);
        assert!(
            modler_mcp::specialist::role_allows_command(
                modler_mcp::specialist::SpecialistRole::Surface,
                kind,
            ),
            "surface batch uses role-allowed command {kind}"
        );
        for forbidden in [
            "delete-part",
            "delete-group",
            "delete-clip",
            "weld-parts",
            "bevel-edge",
            "add-part",
            "animate-rotation",
        ] {
            assert_ne!(kind, forbidden, "surface batch must not use {forbidden}");
        }
    }
    for required in [
        "create-material",
        "assign-material",
        "make-face-paintable",
        "paint-pattern",
        "paint-stripes",
    ] {
        assert!(
            kinds.contains(&required),
            "surface batch must include {required}"
        );
    }
    assert!(commands.iter().any(|command| {
        command["type"] == "make-face-paintable"
            && command["faceId"] == "part-window-face-front"
    }));
    let applied = client.call_tool("apply_edits", batch);
    assert_eq!(applied["isError"], false, "{applied}");
    assert_eq!(applied["structuredContent"]["revision"], 10);
    assert_eq!(
        applied["structuredContent"]["affected"]["faceIds"],
        json!(["part-window-face-front", "case-face-front"])
    );

    // Same approved fixed views after the surface edit.
    let after_preview = client.call_tool(
        "render_preview",
        json!({
            "baseRevision": 10,
            "views": ["front", "three-quarter"]
        }),
    );
    assert_eq!(after_preview["isError"], false, "{after_preview}");
    assert_eq!(after_preview["structuredContent"]["revision"], 10);
    assert_eq!(
        after_preview["structuredContent"]["views"],
        json!(["front", "three-quarter"])
    );
    let after_summary = client.call_tool(
        "inspect_scene",
        json!({ "query": { "kind": "summary" } }),
    );
    assert_eq!(after_summary["isError"], false, "{after_summary}");
    assert_eq!(after_summary["structuredContent"]["revision"], 10);
    assert_eq!(after_summary["structuredContent"]["totals"]["clipCount"], 1);
    assert_eq!(after_summary["structuredContent"]["totals"]["materialCount"], 2);

    // Keyed strict normal bake rejects honestly; surface reports the conflict
    // instead of touching clips or source geometry, and removal is denied.
    let keyed_bake = client.call_tool(
        "bake_surface_normals",
        json!({
            "action": "start",
            "baseRevision": 10,
            "sourcePartIds": ["case"],
            "receiverPartIds": ["part-window"],
            "projectionDistance": 0.5,
            "posePolicy": "strict"
        }),
    );
    assert_eq!(keyed_bake["isError"], true, "{keyed_bake}");
    assert_eq!(keyed_bake["structuredContent"]["code"], "keyed");
    assert!(keyed_bake["structuredContent"]["message"]
        .as_str()
        .unwrap()
        .contains("never") || keyed_bake["structuredContent"]["message"]
        .as_str()
        .unwrap()
        .contains("rigid-rest"));
    let removal = client.call_tool(
        "bake_surface_normals",
        json!({
            "action": "commit",
            "candidateId": "candidate-1",
            "baseRevision": 10,
            "removePartIds": ["case"]
        }),
    );
    assert_eq!(removal["isError"], true, "{removal}");
    assert_eq!(removal["structuredContent"]["code"], "role-not-allowed");
    assert_eq!(removal["structuredContent"]["path"], "removePartIds");

    // No geometry deletion, animation edit or delivery authority: denied by
    // the trusted-config matrix.
    for (tool, arguments) in [
        ("export_scene", json!({ "baseRevision": 10 })),
        ("save_project", json!({ "baseRevision": 10 })),
        (
            "apply_edits",
            json!({
                "dslVersion": 1,
                "baseRevision": 10,
                "commands": [{ "type": "delete-part", "partId": "case" }]
            }),
        ),
        (
            "apply_edits",
            json!({
                "dslVersion": 1,
                "baseRevision": 10,
                "commands": [{ "type": "delete-clip", "clipId": "clip-kiosk" }]
            }),
        ),
        (
            "apply_edits",
            json!({
                "dslVersion": 1,
                "baseRevision": 10,
                "commands": [{
                    "type": "animate-rotation",
                    "clipId": "clip-kiosk",
                    "nodeIds": ["group-kiosk"],
                    "ticks": 1,
                    "startFrame": 0,
                    "endFrame": 12
                }]
            }),
        ),
    ] {
        let denied = client.call_tool(tool, arguments);
        assert_eq!(denied["isError"], true, "{tool} {denied}");
        assert_eq!(
            denied["structuredContent"]["code"], "role-not-allowed",
            "{tool} {denied}"
        );
    }

    // Surface hands geometric detail/topology work back to geometry explicitly
    // and records preserved silhouette/transforms/keys, palette/markings and
    // the keyed normal-bake conflict.
    let handoff: Value = serde_json::from_str(include_str!(
        "../fixtures/specialist-kiosk-surface-handoff.json"
    ))
    .expect("surface handoff fixture parses");
    let accepted = client.call_tool("specialist_handoff", handoff);
    assert_eq!(accepted["isError"], false, "{accepted}");
    assert_text_matches_structured(&accepted);
    let handoff_value = &accepted["structuredContent"];
    assert_eq!(handoff_value["fromRole"], "surface");
    assert_eq!(handoff_value["nextRole"], "geometry");
    assert_eq!(handoff_value["activeRole"], "geometry");
    assert_eq!(handoff_value["approvalChanged"], false);
    let findings: Vec<&str> = handoff_value["outstandingFindings"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|finding| finding["code"].as_str())
        .collect();
    for code in modler_mcp::specialist::SPECIALIST_SURFACE_FINDING_CODES {
        assert!(findings.contains(&code), "handoff findings missing {code}");
    }
    assert_eq!(handoff_value["changes"][3]["targetId"], "part-window");
    assert_eq!(handoff_value["changes"][3]["kind"], "preserved");

    // Host brief, approvals and configured surface permissions stay fixed
    // across the prompt, paint batch, keyed bake rejection and handoff.
    let brief_after = client.call_tool("specialist_brief", json!({}));
    assert_eq!(brief_after["isError"], false, "{brief_after}");
    let after = &brief_after["structuredContent"];
    assert_eq!(after["brief"], brief_before);
    assert_eq!(after["prompt"]["role"], "surface");
    assert_eq!(after["prompt"]["activeRole"], "geometry");
    assert_eq!(after["prompt"]["allowedCommands"], prompt["allowedCommands"]);
    assert_eq!(after["prompt"]["allowedTools"], prompt["allowedTools"]);
    assert_eq!(after["prompt"]["approvalChanged"], false);
    assert_eq!(
        after["prompt"]["sections"]["approvalRules"]["approvedCheckpointIds"],
        json!(["brief-approved"])
    );
    assert!(after["prompt"]["sections"]
        .get("geometryHandoff")
        .is_some());
    client.finish();
}

#[test]
fn kiosk_review_correction_loop_runs_over_compact_stdio() {
    let mut client = McpClient::spawn_profile(
        Some("transport-kiosk-review-loop.json"),
        &["--profile", "compact"],
        None,
    );
    let initialized = client.initialize();
    let instructions = initialized["result"]["instructions"]
        .as_str()
        .expect("compact initialize carries server instructions");
    for marker in [
        "important features",
        "captureBaseline before major changes",
        "small view set",
        "correct one supported issue",
        "remeasure",
        "simple edits",
        "weld-preview",
        "separate explicit authorization",
    ] {
        assert!(
            instructions.contains(marker),
            "compact initialize guide missing targeted loop marker {marker}"
        );
    }
    assert!(instructions.len() <= 1400);

    let listed = client.request("tools/list", json!({}));
    let names: Vec<_> = listed["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| tool["name"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(names, modler_mcp::CatalogProfile::Compact.tool_names());
    assert_eq!(
        names.len(),
        modler_mcp::CatalogProfile::Compact.tool_names().len()
    );

    // 1. Summary first at revision 0.
    let summary = client.call_tool(
        "inspect_scene",
        json!({ "query": { "kind": "summary" } }),
    );
    assert_eq!(summary["isError"], false);
    assert_eq!(summary["structuredContent"]["revision"], 0);
    let mut revision = summary["structuredContent"]["revision"].as_u64().unwrap();

    // 2. Batched creation: build_assembly, create_part, repeat, style_parts.
    let built = client.call_tool(
        "build_assembly",
        json!({
            "baseRevision": revision,
            "palette": { "case": "#556070", "trim": "#2d3138" },
            "steps": [
                { "op": "group", "groupId": "kiosk", "name": "Kiosk" },
                {
                    "op": "create_part",
                    "partId": "base",
                    "parentGroupId": "kiosk",
                    "primitive": "box",
                    "dimensions": { "x": 2, "y": 0.2, "z": 1 },
                    "position": { "x": 0, "y": 0.1, "z": 0 },
                    "colorRef": "case"
                },
                {
                    "op": "create_part",
                    "partId": "case",
                    "parentGroupId": "kiosk",
                    "primitive": "box",
                    "dimensions": { "x": 1.8, "y": 1, "z": 0.8 },
                    "placement": { "relativeTo": "base", "face": "top" },
                    "colorRef": "case"
                },
                {
                    "op": "style",
                    "style": "material",
                    "materialAction": "create",
                    "materialId": "mat-trim",
                    "materialName": "Trim",
                    "color": "#2d3138",
                    "partIds": ["case"]
                }
            ]
        }),
    );
    assert_eq!(built["isError"], false, "{built}");
    assert_eq!(built["structuredContent"]["revision"], 1);
    assert_eq!(built["structuredContent"]["assembly"]["steps"], 4);
    assert_eq!(built["structuredContent"]["assembly"]["commands"], 10);
    revision = 1;

    for (tool, arguments, expected_revision) in [
        (
            "create_part",
            json!({
                "baseRevision": revision,
                "partId": "window",
                "parentGroupId": "kiosk",
                "primitive": "box",
                "dimensions": { "x": 0.6, "y": 0.45, "z": 0.06 },
                "position": { "x": 0, "y": 0.775, "z": 0.43 },
                "color": "#bfe3f2"
            }),
            2u64,
        ),
        (
            "create_part",
            json!({
                "baseRevision": revision + 1,
                "partId": "indicator",
                "parentGroupId": "kiosk",
                "primitive": "box",
                "dimensions": { "x": 0.15, "y": 0.15, "z": 0.15 },
                "position": { "x": 0.55, "y": 1.08, "z": 0.08 },
                "color": "#f2a63c"
            }),
            3u64,
        ),
        (
            "create_part",
            json!({
                "baseRevision": revision + 2,
                "partId": "vent-slat",
                "parentGroupId": "kiosk",
                "primitive": "box",
                "dimensions": { "x": 0.05, "y": 0.4, "z": 0.4 },
                "position": { "x": 0.925, "y": 0.6, "z": 0 },
                "color": "#2d3138"
            }),
            4u64,
        ),
        (
            "repeat",
            json!({
                "baseRevision": revision + 3,
                "kind": "linear",
                "partId": "vent-slat",
                "count": 3,
                "offset": { "x": 0.05, "y": 0, "z": 0 },
                "idPrefix": "vents"
            }),
            5u64,
        ),
        (
            "style_parts",
            json!({
                "baseRevision": revision + 4,
                "style": "stripes",
                "faceIds": ["case-face-front"],
                "palette": ["#556070", "#2d3138"],
                "period": 0.5
            }),
            6u64,
        ),
    ] {
        let result = client.call_tool(tool, arguments);
        assert_eq!(result["isError"], false, "{tool} {result}");
        assert_eq!(result["structuredContent"]["revision"], expected_revision);
        revision = expected_revision;
    }
    assert_eq!(revision, 6);

    // 3. Capture a fixed-framing baseline at two views/poses before the cover
    // blocks the window.
    let capture = client.call_tool(
        "review_model",
        json!({
            "baseRevision": revision,
            "captureBaseline": true,
            "visibilityChecks": [
                { "view": "front", "targetIds": ["window", "indicator"], "clipId": "idle", "frame": 0 },
                { "view": "three-quarter", "targetIds": ["window", "indicator"], "clipId": "idle", "frame": 0 }
            ]
        }),
    );
    assert_eq!(capture["isError"], false, "{capture}");
    let capture_summary = bounded_review_summary(&capture);
    let baseline_id = capture_summary["baseline"]["baselineId"]
        .as_str()
        .expect("captureBaseline returns an opaque baselineId")
        .to_owned();
    assert!(baseline_id.starts_with("bl-"));
    assert_eq!(capture_summary["baseline"]["captured"], true);
    assert_eq!(capture_summary["baseline"]["views"], 2);
    assert_eq!(
        capture_summary["baseline"]["targetIds"],
        json!(["window", "indicator"])
    );
    let capture_text = capture["content"][0]["text"].as_str().unwrap();
    retained_host_content(
        &capture,
        &["\"baseline\"", "\"baselineId\"", "\"coverage\"", "\"next\""],
    );
    assert!(capture_text.len() <= 4096);

    // 4. Add a cover that blocks the front window.
    let cover = client.call_tool(
        "create_part",
        json!({
            "baseRevision": revision,
            "partId": "cover",
            "parentGroupId": "kiosk",
            "primitive": "box",
            "dimensions": { "x": 0.8, "y": 0.55, "z": 0.06 },
            "position": { "x": 0, "y": 0.775, "z": 0.49 },
            "color": "#2d3138"
        }),
    );
    assert_eq!(cover["isError"], false, "{cover}");
    assert_eq!(cover["structuredContent"]["revision"], 7);
    revision = 7;

    // 5. Visual inspection with visibilityChecks, focusIds, detailPairs and
    // same-revision preview image.
    let review = client.call_tool(
        "review_model",
        json!({
            "baseRevision": revision,
            "includePreview": true,
            "visibilityChecks": [
                { "view": "front", "targetIds": ["window", "indicator"], "clipId": "idle", "frame": 0 },
                { "view": "three-quarter", "targetIds": ["window", "indicator"], "clipId": "idle", "frame": 0 }
            ],
            "focusIds": ["window", "cover"],
            "detailPairs": [{ "detailId": "window", "supportId": "case" }]
        }),
    );
    assert_eq!(review["isError"], false, "{review}");
    assert_eq!(review["content"].as_array().unwrap().len(), 2);
    assert_eq!(review["content"][0]["type"], "text");
    assert_eq!(review["content"][1]["type"], "image");
    assert_eq!(review["content"][1]["mimeType"], "image/png");
    let review_summary = bounded_review_summary(&review);
    assert_eq!(review_summary["coverage"]["visibility"], "complete");
    assert_eq!(review_summary["coverage"]["focus"]["ids"], 3);
    assert_eq!(review_summary["coverage"]["focus"]["spatialMeasured"], 3);
    let findings = review_summary["findings"].as_array().unwrap();
    assert!(findings.iter().any(|finding| {
        finding["code"] == "target-occluded"
            && finding["nodeId"] == "window"
            && finding["view"] == "front"
            && finding["visiblePixels"] == 0
            && finding["silhouettePixels"] == 460
    }));
    assert!(review_summary["next"]
        .as_array()
        .unwrap()
        .iter()
        .any(|call| call["tool"] == "inspect_object"
            && call["arguments"]["nodeId"] == "window"));
    retained_host_content(
        &review,
        &["\"coverage\"", "\"findings\"", "\"visibility\"", "\"next\""],
    );

    // 6. Consequence preview for a destructive weld: read-only, no apply.
    let weld_preview = client.call_tool(
        "inspect_scene",
        json!({
            "query": {
                "kind": "weld-preview",
                "baseRevision": revision,
                "command": {
                    "type": "weld-parts",
                    "partIds": ["cover", "case"],
                    "destinationId": "case"
                }
            }
        }),
    );
    assert_eq!(weld_preview["isError"], false, "{weld_preview}");
    assert_eq!(weld_preview["structuredContent"]["status"], "ready");
    assert_eq!(
        weld_preview["structuredContent"]["impact"]["removedPartIds"],
        json!(["cover"])
    );
    assert_eq!(
        weld_preview["structuredContent"]["impact"]["animation"]["preservedClipCount"],
        1
    );

    // 7. Explicit, separate authorized correction: move the cover aside. The
    // preview granted no authority; this is its own revision-pinned call.
    let corrected = client.call_tool(
        "assemble",
        json!({
            "baseRevision": revision,
            "mode": "placement",
            "partId": "cover",
            "placement": { "relativeTo": "case", "face": "right", "gap": 0.02 }
        }),
    );
    assert_eq!(corrected["isError"], false, "{corrected}");
    assert_eq!(corrected["structuredContent"]["revision"], 8);
    revision = 8;

    // Verify clip/paint counts survived the correction.
    let verified = client.call_tool(
        "inspect_scene",
        json!({ "query": { "kind": "summary" } }),
    );
    assert_eq!(verified["isError"], false);
    assert_eq!(verified["structuredContent"]["revision"], revision);
    assert_eq!(verified["structuredContent"]["totals"]["clipCount"], 1);
    assert_eq!(verified["structuredContent"]["totals"]["partCount"], 8);
    assert_eq!(
        verified["structuredContent"]["totals"]["paintableFaceCount"],
        4
    );

    // 8. Re-measure against the captured baseline: paint and animation pose
    // retained, views compared, no skipped deltas.
    let compared = client.call_tool(
        "review_model",
        json!({ "baseRevision": revision, "compareTo": baseline_id }),
    );
    assert_eq!(compared["isError"], false, "{compared}");
    assert_eq!(compared["content"].as_array().unwrap().len(), 1);
    assert_eq!(compared["content"][0]["type"], "text");
    let compared_summary = bounded_review_summary(&compared);
    assert_eq!(compared_summary["comparison"]["baselineId"], baseline_id);
    assert_eq!(compared_summary["comparison"]["views"]["total"], 2);
    assert_eq!(compared_summary["comparison"]["views"]["compared"], 2);
    assert_eq!(compared_summary["comparison"]["views"]["skipped"], 0);
    assert_eq!(compared_summary["coverage"]["comparison"], "complete");
    assert_eq!(
        compared_summary["comparison"]["countsDelta"]["mappedFaceCount"],
        0
    );
    assert_eq!(
        compared_summary["comparison"]["surfaceDelta"]["mappedAreaFraction"],
        0.0
    );
    assert_eq!(
        compared_summary["comparison"]["surfaceDelta"]["normalMappedAreaFraction"],
        0.0
    );
    assert_eq!(compared_summary["comparison"]["visibility"]["loss"], 0);
    assert_eq!(compared_summary["comparison"]["visibility"]["gain"], 0);
    assert_eq!(compared_summary["comparison"]["appearance"]["changed"], 0);
    assert_eq!(
        compared_summary["comparison"]["appearance"]["lightingConfounded"],
        false
    );
    assert!(compared_summary["comparison"]["note"]
        .as_str()
        .unwrap()
        .contains("never prove visual improvement"));
    let comparison = &compared["structuredContent"]["baselineComparison"];
    assert_eq!(comparison["status"], "complete");
    assert_eq!(comparison["baselineRevision"], 6);
    assert_eq!(comparison["currentRevision"], 8);
    assert_eq!(comparison["views"].as_array().unwrap().len(), 2);
    for view in comparison["views"].as_array().unwrap() {
        assert_eq!(view["status"], "compared");
        assert_eq!(view["cameraMatricesReused"], true);
        assert_eq!(view["poseStatus"], "same");
        assert_eq!(
            view["pose"],
            json!({ "clipId": "idle", "frame": 0, "rest": false })
        );
        assert_eq!(
            view["targets"]["window"]["visibility"]["change"],
            "none"
        );
        assert_eq!(
            view["targets"]["window"]["surface"]["delta"]["mappedAreaFraction"],
            0.0
        );
        assert_eq!(
            view["targets"]["window"]["appearance"]["status"],
            "unchanged"
        );
    }
    retained_host_content(
        &compared,
        &["\"coverage\"", "\"comparison\"", "\"countsDelta\"", "\"next\""],
    );

    // 9. Same two views after the correction, plus path-free delivery.
    let preview = client.call_tool(
        "render_preview",
        json!({ "baseRevision": revision, "views": ["front", "three-quarter"] }),
    );
    assert_eq!(preview["isError"], false, "{preview}");
    assert_eq!(preview["content"][0]["type"], "image");
    assert_eq!(preview["structuredContent"]["revision"], revision);
    assert_eq!(
        preview["structuredContent"]["views"],
        json!(["front", "three-quarter"])
    );

    let snapshot = client.call_tool("snapshot_project", json!({ "baseRevision": revision }));
    assert_eq!(snapshot["isError"], false, "{snapshot}");
    assert_eq!(snapshot["structuredContent"]["revision"], revision);
    assert_eq!(snapshot["structuredContent"]["mediaType"], "application/zip");
    assert_eq!(
        snapshot["structuredContent"]["filename"],
        "Inspection kiosk.lowpoly"
    );
    assert!(!compact(&snapshot).contains("/Users/"));
    client.finish();
}

#[test]
fn kiosk_interrupted_attempt_recovers_by_inspection_without_replay() {
    let mut client = McpClient::spawn_profile(
        Some("transport-kiosk-interrupted.json"),
        &["--profile", "compact"],
        None,
    );
    client.initialize();
    let summary = client.call_tool(
        "inspect_scene",
        json!({ "query": { "kind": "summary" } }),
    );
    assert_eq!(summary["structuredContent"]["revision"], 0);

    // Unknown outcome: the first create_part may have committed. The helper
    // must not retry; the caller inspects before deciding.
    let unknown = client.call_tool(
        "create_part",
        json!({
            "baseRevision": 0,
            "partId": "base",
            "primitive": "box",
            "dimensions": { "x": 2, "y": 0.2, "z": 1 },
            "position": { "x": 0, "y": 0.1, "z": 0 }
        }),
    );
    assert_eq!(unknown["isError"], true, "{unknown}");
    assert_eq!(unknown["structuredContent"]["code"], "edit-outcome-unknown");
    assert!(unknown["structuredContent"]["guidance"]
        .as_str()
        .unwrap()
        .contains("do not replay"));
    assert!(!compact(&unknown).contains("secret-token-xyz"));
    assert!(!compact(&unknown).contains("/Users/"));

    // Recovery inspection proves the interrupted edit committed at revision 1.
    let recovered = client.call_tool(
        "inspect_scene",
        json!({ "query": { "kind": "summary" } }),
    );
    assert_eq!(recovered["isError"], false);
    assert_eq!(recovered["structuredContent"]["revision"], 1);
    assert_eq!(recovered["structuredContent"]["totals"]["partCount"], 1);

    // A stale revision-pinned retry rejects unchanged; reinspection recovers.
    let stale = client.call_tool(
        "create_part",
        json!({
            "baseRevision": 0,
            "partId": "cover",
            "primitive": "box",
            "dimensions": { "x": 0.8, "y": 0.55, "z": 0.06 },
            "position": { "x": 0, "y": 0.775, "z": 0.49 }
        }),
    );
    assert_eq!(stale["isError"], true, "{stale}");
    assert_eq!(stale["structuredContent"]["code"], "stale-revision");
    assert_eq!(stale["structuredContent"]["revision"], 1);
    assert_eq!(stale["structuredContent"]["reference"], "inspect_scene {\"query\":{\"kind\":\"summary\"}}");

    let reinspected = client.call_tool(
        "inspect_scene",
        json!({ "query": { "kind": "summary" } }),
    );
    assert_eq!(reinspected["structuredContent"]["revision"], 1);

    // A cancelled destructive preview publishes no predictions and no apply.
    let cancelled = client.call_tool(
        "inspect_scene",
        json!({
            "query": {
                "kind": "weld-preview",
                "baseRevision": 1,
                "command": {
                    "type": "weld-parts",
                    "partIds": ["base", "case"],
                    "destinationId": "base"
                }
            }
        }),
    );
    assert_eq!(cancelled["isError"], false, "{cancelled}");
    assert_eq!(cancelled["structuredContent"]["status"], "blocked");
    assert_eq!(cancelled["structuredContent"]["code"], "invalid-batch");
    assert_eq!(
        cancelled["structuredContent"]["blockers"][0]["code"],
        "weld-cancelled"
    );
    assert!(cancelled["structuredContent"].get("impact").is_none());

    // Recompute the correction against the freshly inspected revision.
    let corrected = client.call_tool(
        "create_part",
        json!({
            "baseRevision": 1,
            "partId": "cover",
            "primitive": "box",
            "dimensions": { "x": 0.8, "y": 0.55, "z": 0.06 },
            "position": { "x": 0, "y": 0.775, "z": 0.49 }
        }),
    );
    assert_eq!(corrected["isError"], false, "{corrected}");
    assert_eq!(corrected["structuredContent"]["revision"], 2);
    let final_summary = client.call_tool(
        "inspect_scene",
        json!({ "query": { "kind": "summary" } }),
    );
    assert_eq!(final_summary["structuredContent"]["revision"], 2);
    assert_eq!(final_summary["structuredContent"]["totals"]["partCount"], 2);
    client.finish();
}

#[test]
fn review_model_incomplete_checks_and_missing_image_support_no_visual_claim() {
    let mut client = McpClient::spawn_profile(
        Some("transport-kiosk-review-incomplete.json"),
        &["--profile", "compact"],
        None,
    );
    client.initialize();
    let result = client.call_tool("review_model", json!({ "baseRevision": 7 }));
    assert_eq!(result["isError"], false, "{result}");
    // No includePreview request means no image block: text only.
    assert_eq!(result["content"].as_array().unwrap().len(), 1);
    assert_eq!(result["content"][0]["type"], "text");
    let summary = bounded_review_summary(&result);
    assert_eq!(summary["coverage"]["spatialComplete"], false);
    assert_eq!(summary["coverage"]["spatial"], json!([3, 40]));
    assert!(!summary["incomplete"].as_array().unwrap().is_empty());
    let limitations = summary["limitations"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .collect::<Vec<_>>()
        .join(" ");
    assert!(limitations.contains("spatial coverage partial"));
    assert!(limitations.contains("no edits or repairs were applied"));
    assert_eq!(result["structuredContent"]["preview"]["included"], false);
    assert!(result["structuredContent"]["suggestedActions"]
        .as_array()
        .unwrap()
        .iter()
        .any(|action| action
            .as_str()
            .unwrap()
            .contains("incomplete or truncated")));
    let text = result["content"][0]["text"].as_str().unwrap();
    assert!(!text.contains("visual improvement verified"));
    assert!(!text.contains("all checks complete"));
    client.finish();
}

#[test]
fn kiosk_loop_profiles_keep_full_and_compact_contracts() {
    for (args, expected_tools, expected_profile) in [
        (
            vec!["--profile", "full"],
            modler_mcp::CatalogProfile::Full.tool_names().to_vec(),
            "full",
        ),
        (
            vec!["--profile", "compact"],
            modler_mcp::CatalogProfile::Compact.tool_names().to_vec(),
            "compact",
        ),
    ] {
        let mut client = McpClient::spawn_profile(None, &args, None);
        let init = client.initialize();
        let meta = &init["result"]["_meta"][modler_mcp::BUILD_IDENTITY_META_KEY];
        assert_eq!(meta["catalogProfile"], expected_profile);
        assert_eq!(
            meta["catalogFingerprint"],
            modler_mcp::expected_catalog_fingerprint_for(match expected_profile {
                "full" => modler_mcp::CatalogProfile::Full,
                _ => modler_mcp::CatalogProfile::Compact,
            })
        );
        let instructions = init["result"]["instructions"].as_str().unwrap();
        assert!(!instructions.contains("specialist_brief"));
        if expected_profile == "compact" {
            for marker in [
                "important features",
                "captureBaseline before major changes",
                "weld-preview",
                "separate explicit authorization",
            ] {
                assert!(instructions.contains(marker), "compact guide missing {marker}");
            }
        } else {
            assert!(!instructions.contains("create_part"));
            assert!(instructions.contains("Never replay"));
        }
        let listed = client.request("tools/list", json!({}));
        let names: Vec<_> = listed["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|tool| tool["name"].as_str().unwrap().to_owned())
            .collect();
        assert_eq!(names, expected_tools);
        assert_eq!(names.len(), if expected_profile == "compact" { 22 } else { 14 });
        client.finish();
    }
}

#[test]
fn ordinary_session_completes_brief_without_handoffs_or_stage_guidance_over_stdio() {
    // Ordinary unconfigured compact session: no specialist tools, metadata,
    // handoffs or stage prompts; one direct brief through inspect -> edit -> render.
    let mut client = McpClient::spawn_profile(
        Some("transport-specialist-kiosk-blockout.json"),
        &["--profile", "compact"],
        None,
    );
    let init = client.initialize();
    assert!(
        init["result"]["_meta"]
            .get(modler_mcp::specialist::SPECIALIST_META_KEY)
            .is_none(),
        "ordinary session publishes no specialist metadata"
    );
    let instructions = init["result"]["instructions"].as_str().unwrap();
    assert!(!instructions.contains("specialist_brief"));
    assert!(!instructions.contains("staged"));
    let listed = client.request("tools/list", json!({}));
    let names: Vec<&str> = listed["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| tool["name"].as_str().unwrap())
        .collect();
    assert_eq!(names, modler_mcp::CatalogProfile::Compact.tool_names());
    assert!(!names.iter().any(|name| name.starts_with("specialist_")));

    let summary = client.call_tool(
        "inspect_scene",
        json!({ "query": { "kind": "summary" } }),
    );
    assert_eq!(summary["isError"], false, "{summary}");
    assert_eq!(summary["structuredContent"]["revision"], 7);
    let batch: Value = fixture("specialist-kiosk-blockout-batch.json");
    let applied = client.call_tool("apply_edits", batch);
    assert_eq!(applied["isError"], false, "{applied}");
    assert_eq!(applied["structuredContent"]["revision"], 8);
    let preview = client.call_tool(
        "render_preview",
        json!({ "baseRevision": 8, "views": ["front", "three-quarter"] }),
    );
    assert_eq!(preview["isError"], false, "{preview}");
    assert_eq!(preview["structuredContent"]["revision"], 8);
    assert_eq!(
        preview["structuredContent"]["views"],
        json!(["front", "three-quarter"])
    );
    let unknown = client.request(
        "tools/call",
        json!({ "name": "specialist_brief", "arguments": {} }),
    );
    assert!(unknown["error"]["message"]
        .as_str()
        .is_some_and(|message| message.contains("unknown tool")));
    client.finish();
}

#[test]
fn guided_single_context_completes_brief_across_stages_without_losing_tool_access_over_stdio() {
    // Deterministic fixture contract for staged single-context guidance
    // (lowpoly-modler-ej2.10, benchmark arm B): one compact helper without a
    // configured role completes the brief across blockout, geometry, surface,
    // reviewer and a corrective geometry pass with the same full compact tool
    // catalog throughout. No live model run is claimed.
    let mut client = McpClient::spawn_profile_with_specialist(
        Some("transport-specialist-kiosk-guided.json"),
        &["--profile", "compact"],
        None,
        "specialist-config-guided-single-context.json",
    );
    let init = client.initialize();
    assert_eq!(
        init["result"]["_meta"][modler_mcp::BUILD_IDENTITY_META_KEY]["catalogProfile"],
        "compact"
    );
    assert_eq!(
        init["result"]["_meta"][modler_mcp::BUILD_IDENTITY_META_KEY]["catalogFingerprint"],
        modler_mcp::expected_catalog_fingerprint_for(modler_mcp::CatalogProfile::Compact)
    );
    let meta = &init["result"]["_meta"][modler_mcp::specialist::SPECIALIST_META_KEY];
    assert_eq!(meta["role"], "blockout");
    assert_eq!(meta["roleConfigured"], false);
    assert_eq!(meta["catalogFiltered"], false);
    let instructions = init["result"]["instructions"].as_str().unwrap();
    assert!(instructions.contains("specialist_brief"));
    assert!(!instructions.contains("capability filter"));
    assert!(!instructions.contains("Role blockout capability filter"));

    let listed = client.request("tools/list", json!({}));
    let initial_list_bytes = client.lines.last().expect("guided tools/list line").len();
    let initial_names: Vec<&str> = listed["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| tool["name"].as_str().unwrap())
        .collect();
    let mut expected_names: Vec<&str> = modler_mcp::CatalogProfile::Compact.tool_names().to_vec();
    expected_names.extend([
        "specialist_brief",
        "specialist_handoff",
        "specialist_resume",
        "specialist_review",
    ]);
    assert_eq!(initial_names, expected_names);
    for wrapper in [
        "apply_edits",
        "create_part",
        "repeat",
        "assemble",
        "style_parts",
        "build_assembly",
        "render_preview",
        "inspect_object",
        "review_model",
        "bake_surface_normals",
        "assign_normal_map",
        "export_scene",
    ] {
        assert!(initial_names.contains(&wrapper), "guided catalog keeps {wrapper}");
    }

    let brief = client.call_tool("specialist_brief", json!({}));
    assert_eq!(brief["isError"], false, "{brief}");
    assert_text_matches_structured(&brief);
    let initial_brief_line_bytes = client.lines.last().expect("guided brief line").len();
    let brief_value = &brief["structuredContent"];
    let brief_before = brief_value["brief"].clone();
    let prompt = &brief_value["prompt"];
    assert_eq!(prompt["workflow"], "staged-single-context");
    assert_eq!(prompt["roleConfigured"], false);
    assert_eq!(prompt["guidanceOnly"], true);
    assert_eq!(prompt["toolAccessUnchanged"], true);
    assert_eq!(prompt["permissionsRestricted"], false);
    assert_eq!(prompt["activeRole"], "blockout");
    assert_eq!(
        prompt["stageSequence"],
        json!(["blockout", "geometry", "surface", "reviewer"])
    );
    assert_eq!(prompt["stageIndex"], 0);
    assert_eq!(prompt["nextStage"], "geometry");
    let initial_prompt_text_bytes = prompt["textBytes"].as_u64().unwrap();
    let initial_prompt_json_bytes = serde_json::to_string(prompt).unwrap().len();
    let initial_sections_bytes =
        serde_json::to_string(&prompt["sections"]).unwrap().len();
    assert_eq!(initial_list_bytes, 78_974);
    assert_eq!(initial_brief_line_bytes, 25_412);
    assert_eq!(initial_prompt_text_bytes, 2_657);
    assert_eq!(initial_prompt_json_bytes, 11_263);
    assert_eq!(initial_sections_bytes, 6_072);
    assert!(prompt["text"].as_str().unwrap().len() <= modler_mcp::specialist::MAX_SPECIALIST_PROMPT_BYTES);
    assert_eq!(prompt["truncated"], false);
    assert_eq!(prompt["approvalChanged"], false);
    assert_eq!(
        prompt["sections"]["approvalRules"]["approvedCheckpointIds"],
        json!(["brief-approved"])
    );
    assert_eq!(
        prompt["sections"]["stageGuidance"]["guidanceOnly"],
        true
    );

    // Summary first, deterministic blockout batch, approved views.
    let summary = client.call_tool(
        "inspect_scene",
        json!({ "query": { "kind": "summary" } }),
    );
    assert_eq!(summary["isError"], false, "{summary}");
    assert_eq!(summary["structuredContent"]["revision"], 7);
    let blockout_batch: Value = fixture("specialist-kiosk-blockout-batch.json");
    let blockout = client.call_tool("apply_edits", blockout_batch);
    assert_eq!(blockout["isError"], false, "{blockout}");
    assert_eq!(blockout["structuredContent"]["revision"], 8);
    let blockout_preview = client.call_tool(
        "render_preview",
        json!({ "baseRevision": 8, "views": ["front", "three-quarter"] }),
    );
    assert_eq!(blockout_preview["isError"], false, "{blockout_preview}");
    assert_eq!(blockout_preview["structuredContent"]["revision"], 8);

    let handoff = client.call_tool(
        "specialist_handoff",
        fixture("specialist-kiosk-blockout-handoff.json"),
    );
    assert_eq!(handoff["isError"], false, "{handoff}");
    let handoff_value = &handoff["structuredContent"];
    assert_eq!(handoff_value["activeRole"], "geometry");
    assert_eq!(handoff_value["workflow"], "staged-single-context");
    assert_eq!(handoff_value["guidanceOnly"], true);
    assert_eq!(handoff_value["permissionsRestricted"], false);
    assert_eq!(handoff_value["toolAccessUnchanged"], true);
    assert_eq!(handoff_value["stageIndex"], 1);
    assert_eq!(handoff_value["nextStage"], "surface");
    assert_eq!(handoff_value["approvalChanged"], false);
    let geometry_brief = client.call_tool("specialist_brief", json!({}));
    let geometry_prompt = &geometry_brief["structuredContent"]["prompt"];
    assert_eq!(geometry_prompt["role"], "geometry");
    assert_eq!(geometry_prompt["activeRole"], "geometry");
    assert_eq!(geometry_prompt["roleConfigured"], false);
    assert_eq!(geometry_prompt["nextStage"], "surface");
    assert!(geometry_prompt["sections"].get("formDevelopment").is_some());
    assert_eq!(geometry_prompt["truncated"], false);
    assert_eq!(geometry_prompt["textBytes"], 4_055);

    // Geometry stage with its own executable batch and approved views.
    let geometry_batch: Value = fixture("specialist-kiosk-geometry-batch.json");
    let geometry = client.call_tool("apply_edits", geometry_batch);
    assert_eq!(geometry["isError"], false, "{geometry}");
    assert_eq!(geometry["structuredContent"]["revision"], 9);
    let geometry_preview = client.call_tool(
        "render_preview",
        json!({ "baseRevision": 9, "views": ["front", "three-quarter"] }),
    );
    assert_eq!(geometry_preview["isError"], false, "{geometry_preview}");
    assert_eq!(geometry_preview["structuredContent"]["revision"], 9);
    let geometry_handoff = client.call_tool(
        "specialist_handoff",
        fixture("specialist-kiosk-geometry-handoff.json"),
    );
    assert_eq!(geometry_handoff["isError"], false, "{geometry_handoff}");
    assert_eq!(geometry_handoff["structuredContent"]["activeRole"], "surface");
    assert_eq!(geometry_handoff["structuredContent"]["stageIndex"], 2);
    assert_eq!(geometry_handoff["structuredContent"]["nextStage"], "reviewer");
    let surface_brief = client.call_tool("specialist_brief", json!({}));
    let surface_prompt = &surface_brief["structuredContent"]["prompt"];
    assert_eq!(surface_prompt["role"], "surface");
    assert_eq!(surface_prompt["activeRole"], "surface");
    assert_eq!(surface_prompt["roleConfigured"], false);
    assert!(surface_prompt["sections"].get("paintingRecipes").is_some());
    assert_eq!(surface_prompt["truncated"], false);
    assert!(surface_prompt["textBytes"].as_u64().unwrap() <= 4096);
    assert_eq!(surface_prompt["textBytes"], 4_040);

    // Surface stage; same tool catalog remains available.
    let surface_batch: Value = fixture("specialist-kiosk-surface-batch.json");
    let surface = client.call_tool("apply_edits", surface_batch);
    assert_eq!(surface["isError"], false, "{surface}");
    assert_eq!(surface["structuredContent"]["revision"], 10);
    let surface_preview = client.call_tool(
        "render_preview",
        json!({ "baseRevision": 10, "views": ["front", "three-quarter"] }),
    );
    assert_eq!(surface_preview["isError"], false, "{surface_preview}");
    assert_eq!(surface_preview["structuredContent"]["revision"], 10);
    let surface_handoff = client.call_tool(
        "specialist_handoff",
        fixture("specialist-kiosk-guided-review-handoff.json"),
    );
    assert_eq!(surface_handoff["isError"], false, "{surface_handoff}");
    assert_eq!(surface_handoff["structuredContent"]["activeRole"], "reviewer");
    assert_eq!(surface_handoff["structuredContent"]["stageIndex"], 3);
    assert!(surface_handoff["structuredContent"]["nextStage"].is_null());
    let reviewer_brief = client.call_tool("specialist_brief", json!({}));
    let reviewer_prompt = &reviewer_brief["structuredContent"]["prompt"];
    assert_eq!(reviewer_prompt["role"], "reviewer");
    assert_eq!(reviewer_prompt["nextStage"], Value::Null);
    assert_eq!(reviewer_prompt["roleConfigured"], false);
    assert!(!reviewer_prompt["sections"]
        .to_string()
        .contains("export_scene"));
    assert_eq!(reviewer_prompt["truncated"], false);
    assert_eq!(reviewer_prompt["textBytes"], 2_068);

    // Corrective pass: reviewer routes back to geometry, then back to review,
    // then completes. Stage prompts follow the active stage with unchanged tools.
    let corrective_handoff = client.call_tool(
        "specialist_handoff",
        fixture("specialist-kiosk-guided-corrective-handoff.json"),
    );
    assert_eq!(corrective_handoff["isError"], false, "{corrective_handoff}");
    assert_eq!(corrective_handoff["structuredContent"]["activeRole"], "geometry");
    assert_eq!(corrective_handoff["structuredContent"]["stageIndex"], 1);
    assert_eq!(corrective_handoff["structuredContent"]["nextStage"], "surface");
    let corrective_brief = client.call_tool("specialist_brief", json!({}));
    let corrective_prompt = &corrective_brief["structuredContent"]["prompt"];
    assert_eq!(corrective_prompt["role"], "geometry");
    assert_eq!(corrective_prompt["activeRole"], "geometry");
    assert_eq!(corrective_prompt["guidanceOnly"], true);
    assert_eq!(corrective_prompt["toolAccessUnchanged"], true);
    assert!(corrective_prompt["sections"].get("topologyImpact").is_some());
    let geometry_review_handoff = client.call_tool(
        "specialist_handoff",
        fixture("specialist-kiosk-guided-geometry-review-handoff.json"),
    );
    assert_eq!(
        geometry_review_handoff["isError"], false,
        "{geometry_review_handoff}"
    );
    assert_eq!(
        geometry_review_handoff["structuredContent"]["activeRole"],
        "reviewer"
    );
    let complete_handoff = client.call_tool(
        "specialist_handoff",
        fixture("specialist-kiosk-guided-complete-handoff.json"),
    );
    assert_eq!(complete_handoff["isError"], false, "{complete_handoff}");
    assert_eq!(complete_handoff["structuredContent"]["activeRole"], "director");
    let complete_brief = client.call_tool("specialist_brief", json!({}));
    let complete_prompt = &complete_brief["structuredContent"]["prompt"];
    assert_eq!(complete_prompt["role"], "director");
    assert_eq!(complete_prompt["activeRole"], "director");
    assert_eq!(complete_prompt["nextStage"], Value::Null);
    assert_eq!(complete_prompt["guidanceOnly"], true);
    assert_eq!(complete_prompt["approvalChanged"], false);
    assert_eq!(complete_brief["structuredContent"]["brief"], brief_before);
    assert_eq!(
        complete_prompt["sections"]["approvalRules"]["approvedCheckpointIds"],
        json!(["brief-approved"])
    );

    // Tool access never narrowed across stages: tools/list is unchanged.
    let listed_after = client.request("tools/list", json!({}));
    let after_names: Vec<&str> = listed_after["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| tool["name"].as_str().unwrap())
        .collect();
    assert_eq!(after_names, initial_names);
    assert_eq!(listed_after["result"], listed["result"]);
    // Offline reference discovery still works across the same context.
    let reference = client.call_tool(
        "get_modeling_reference",
        json!({ "topic": "command", "name": "fill-face" }),
    );
    assert_eq!(reference["isError"], false, "{reference}");
    client.finish();

    // Role filtering remains separate and opt-in via trusted configuration.
    let mut role = McpClient::spawn_profile_with_specialist(
        None,
        &["--profile", "compact"],
        None,
        "specialist-config-role-blockout.json",
    );
    let role_init = role.initialize();
    assert_eq!(
        role_init["result"]["_meta"][modler_mcp::specialist::SPECIALIST_META_KEY]["roleConfigured"],
        true
    );
    assert_eq!(
        role_init["result"]["_meta"][modler_mcp::specialist::SPECIALIST_META_KEY]["catalogFiltered"],
        true
    );
    let role_listed = role.request("tools/list", json!({}));
    let role_names: Vec<&str> = role_listed["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| tool["name"].as_str().unwrap())
        .collect();
    assert_eq!(role_names, role_expected_tools("blockout"));
    assert!(!role_names.contains(&"export_scene"));
    assert!(!role_names.contains(&"style_parts"));
    let role_brief = role.call_tool("specialist_brief", json!({}));
    let role_prompt = &role_brief["structuredContent"]["prompt"];
    assert_eq!(role_prompt["roleConfigured"], true);
    assert!(role_prompt.get("workflow").is_none());
    assert!(role_prompt.get("guidanceOnly").is_none());
    let denied = role.call_tool(
        "apply_edits",
        json!({
            "dslVersion": 1,
            "baseRevision": 7,
            "commands": [{
                "type": "fill-face",
                "faceId": "face-top",
                "color": [1, 2, 3, 255]
            }]
        }),
    );
    assert_eq!(denied["isError"], true, "{denied}");
    assert_eq!(denied["structuredContent"]["code"], "role-not-allowed");
    role.finish();
}

#[test]
fn guided_motion_brief_adds_animation_stage_while_static_brief_stays_unchanged_over_stdio() {
    // Deterministic guided-brief evidence (no live model run): a motion
    // request gets an animation stage in the same single-context guidance;
    // the static kiosk brief keeps no animation stage or guidance.
    let mut motion = McpClient::spawn_profile_with_specialist(
        None,
        &["--profile", "compact"],
        None,
        "specialist-config-guided-motion.json",
    );
    motion.initialize();
    let motion_brief = motion.call_tool("specialist_brief", json!({}));
    assert_eq!(motion_brief["isError"], false, "{motion_brief}");
    assert_text_matches_structured(&motion_brief);
    let motion_prompt = &motion_brief["structuredContent"]["prompt"];
    assert_eq!(motion_prompt["workflow"], "staged-single-context");
    assert_eq!(motion_prompt["roleConfigured"], false);
    assert_eq!(motion_prompt["guidanceOnly"], true);
    assert_eq!(motion_prompt["toolAccessUnchanged"], true);
    assert_eq!(motion_prompt["approvalChanged"], false);
    assert_eq!(
        motion_prompt["stageSequence"],
        json!(["blockout", "geometry", "surface", "animation", "reviewer"])
    );
    assert_eq!(motion_prompt["stageIndex"], 0);
    assert_eq!(motion_prompt["nextStage"], "geometry");
    let motion_plan: Vec<&str> = motion_prompt["sections"]["plan"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|entry| entry["role"].as_str())
        .collect();
    assert_eq!(
        motion_plan,
        ["blockout", "geometry", "surface", "animation", "reviewer"]
    );
    let motion_text = motion_prompt["text"].as_str().unwrap();
    assert!(motion_text.contains("blockout -> geometry -> surface -> animation -> reviewer"));
    assert!(motion_prompt["truncated"].as_bool() == Some(false));
    assert!(motion_text.len() <= modler_mcp::specialist::MAX_SPECIALIST_PROMPT_BYTES);
    assert_eq!(motion_prompt["textBytes"], 2_721);
    motion.finish();

    let mut still = McpClient::spawn_profile_with_specialist(
        None,
        &["--profile", "compact"],
        None,
        "specialist-config-guided-single-context.json",
    );
    still.initialize();
    let still_brief = still.call_tool("specialist_brief", json!({}));
    assert_eq!(still_brief["isError"], false, "{still_brief}");
    assert_text_matches_structured(&still_brief);
    let still_prompt = &still_brief["structuredContent"]["prompt"];
    assert_eq!(
        still_prompt["stageSequence"],
        json!(["blockout", "geometry", "surface", "reviewer"])
    );
    assert_eq!(still_prompt["textBytes"], 2_657);
    assert_eq!(still_prompt["truncated"], false);
    let still_text = still_prompt["text"].as_str().unwrap();
    assert!(!still_text.contains("surface -> animation"));
    assert!(!still_text.contains("next recommended stage: animation"));
    assert!(!still_prompt["sections"]
        .to_string()
        .contains("pivotInspection"));
    still.finish();
}

#[test]
fn specialist_animation_kiosk_loops_indicator_samples_poses_and_requests_geometry_over_stdio() {
    // Deterministic fixture contract for the animation specialist
    // (lowpoly-modler-ej2.9): no live model run; the checked-in kiosk
    // animation batch, sampled poses, previews, obstruction flag and geometry
    // handoff are replayed over packaged compact stdio with trusted role
    // configuration.
    let mut client = McpClient::spawn_profile_with_specialist(
        Some("transport-specialist-kiosk-animation.json"),
        &["--profile", "compact"],
        None,
        "specialist-config-role-animation-motion.json",
    );
    let init = client.initialize();
    let meta = &init["result"]["_meta"][modler_mcp::specialist::SPECIALIST_META_KEY];
    assert_eq!(meta["role"], "animation");
    assert_eq!(meta["roleConfigured"], true);
    assert_eq!(meta["catalogFiltered"], true);
    assert_eq!(meta["exportAuthorized"], false);
    assert_eq!(meta["readOnly"], false);
    assert_eq!(
        meta["roleGuidance"],
        modler_mcp::specialist::role_guidance(
            modler_mcp::specialist::SpecialistRole::Animation
        )
    );

    let brief = client.call_tool("specialist_brief", json!({}));
    assert_eq!(brief["isError"], false, "{brief}");
    assert_text_matches_structured(&brief);
    let brief_line_bytes = client.lines.last().expect("brief response line").len();
    let brief_value = &brief["structuredContent"];
    let brief_before = brief_value["brief"].clone();
    let prompt = &brief_value["prompt"];
    assert_eq!(prompt["kind"], "specialist_prompt");
    assert_eq!(prompt["role"], "animation");
    assert_eq!(prompt["roleConfigured"], true);
    assert_eq!(prompt["activeRole"], "animation");
    assert_eq!(prompt["exportAuthorized"], false);
    assert_eq!(prompt["permissionSource"], "trusted-host-config");
    assert_eq!(prompt["approvalSource"], "trusted-host-config");
    assert_eq!(prompt["approvalChanged"], false);
    // Measured configured animation prompt byte snapshot.
    assert_eq!(brief_line_bytes, 32_301);
    assert_eq!(prompt["textBytes"], 3_332);
    assert_eq!(serde_json::to_string(prompt).unwrap().len(), 14_574);
    assert_eq!(serde_json::to_string(&prompt["sections"]).unwrap().len(), 10_056);
    assert_eq!(prompt["truncated"], false);
    assert_eq!(
        prompt["allowedTools"],
        json!(modler_mcp::specialist::role_capability(
            modler_mcp::specialist::SpecialistRole::Animation
        )
        .tools)
    );
    assert_eq!(
        prompt["allowedCommands"],
        json!(modler_mcp::specialist::role_capability(
            modler_mcp::specialist::SpecialistRole::Animation
        )
        .commands)
    );
    let prompt_text = prompt["text"].as_str().unwrap();
    assert!(prompt_text.len() <= modler_mcp::specialist::MAX_SPECIALIST_PROMPT_BYTES);
    for marker in [
        "Animation",
        "pivot",
        "set-pivot",
        "keyed target",
        "create-clip",
        "update-clip",
        "set-key",
        "loop",
        "close-loop",
        "integer turns/cycles",
        "Sampled pose review",
        "clipId+frame",
        "visiblePixelTargets",
        "obstruction",
        "specialist_handoff",
        "geometry",
        "approved fixed views",
        "trusted-host-config",
        "brief-approved",
    ] {
        assert!(prompt_text.contains(marker), "animation prompt missing {marker}");
    }
    for forbidden in [
        "add-part",
        "delete-part",
        "delete-group",
        "weld-parts",
        "bevel-edge",
        "taper-part",
        "fill-face",
        "create-material",
        "style_parts",
        "export_scene",
        "save_project",
        "build_assembly",
        "create_part",
        "assemble",
        // The repeat *tool* must not leak; the allowed repeat-node-tracks
        // *command* legitimately contains the substring, so match the
        // comma/period-delimited tool name in the rendered lists.
        "repeat,",
        "repeat.",
    ] {
        assert!(
            !prompt_text.contains(forbidden),
            "animation prompt text leaked disallowed identifier {forbidden}"
        );
    }
    let case_checkpoint_ids = prompt["sections"]["approvalRules"]["approvedCheckpointIds"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .collect::<Vec<_>>();
    assert_eq!(case_checkpoint_ids, ["brief-approved"]);
    assert!(prompt["sections"]["pivotInspection"]["setPivot"]
        .as_str()
        .unwrap()
        .contains("set-pivot"));
    assert_eq!(prompt["sections"]["animationRecipes"]["order"], json!([
        "pivot-inspection",
        "clip-setup",
        "keying",
        "motion-bake",
        "shared-rigs",
        "skin-authoring"
    ]));
    let recipes: Vec<&str> = prompt["sections"]["animationRecipes"]["recipes"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|recipe| recipe["name"].as_str())
        .collect();
    assert_eq!(
        recipes,
        modler_mcp::specialist::SPECIALIST_ANIMATION_RECIPES
    );
    for stage in prompt["sections"]["animationRecipes"]["stages"]
        .as_array()
        .unwrap()
    {
        for command in stage["commands"].as_array().unwrap() {
            let command = command.as_str().unwrap();
            assert!(
                modler_mcp::specialist::role_allows_command(
                    modler_mcp::specialist::SpecialistRole::Animation,
                    command,
                ),
                "animation recipe stage leaked command {command}"
            );
        }
    }
    assert!(prompt["sections"]["loopClosure"]["endpointCheck"]
        .as_str()
        .unwrap()
        .contains("integer turns/cycles"));
    assert!(prompt["sections"]["loopClosure"]["closeLoop"]
        .as_str()
        .unwrap()
        .contains("close-loop"));
    assert_eq!(
        prompt["sections"]["sampledPoseReview"]["approvedViews"][0]["view"],
        "front"
    );
    assert!(prompt["sections"]["sampledPoseReview"]["obstruction"]
        .as_str()
        .unwrap()
        .contains("obstruction"));
    assert_eq!(
        prompt["sections"]["geometryHandoff"]["ownerRole"],
        "geometry"
    );
    assert_eq!(
        prompt["sections"]["geometryHandoff"]["findingCodes"],
        json!(modler_mcp::specialist::SPECIALIST_ANIMATION_FINDING_CODES)
    );
    assert!(prompt["sections"].get("paintingRecipes").is_none());
    assert!(prompt["sections"].get("formDevelopment").is_none());

    // Summary first at revision 10, then inspect the looping indicator at its
    // start, intermediate and end sampled poses.
    let summary = client.call_tool(
        "inspect_scene",
        json!({ "query": { "kind": "summary" } }),
    );
    assert_eq!(summary["isError"], false, "{summary}");
    assert_eq!(summary["structuredContent"]["revision"], 10);
    assert_eq!(summary["structuredContent"]["totals"]["clipCount"], 1);
    let start_pose = client.call_tool(
        "inspect_scene",
        json!({
            "query": {
                "kind": "spatial",
                "nodeId": "part-indicator",
                "clipId": "clip-indicator",
                "frame": 0
            }
        }),
    );
    let mid_pose = client.call_tool(
        "inspect_scene",
        json!({
            "query": {
                "kind": "spatial",
                "nodeId": "part-indicator",
                "clipId": "clip-indicator",
                "frame": 12
            }
        }),
    );
    let end_pose = client.call_tool(
        "inspect_scene",
        json!({
            "query": {
                "kind": "spatial",
                "nodeId": "part-indicator",
                "clipId": "clip-indicator",
                "frame": 24
            }
        }),
    );
    for pose in [&start_pose, &mid_pose, &end_pose] {
        assert_eq!(pose["isError"], false, "{pose}");
        assert_eq!(pose["structuredContent"]["clipId"], "clip-indicator");
        assert_eq!(pose["structuredContent"]["nodeId"], "part-indicator");
    }
    assert_eq!(start_pose["structuredContent"]["frame"], 0);
    assert_eq!(mid_pose["structuredContent"]["frame"], 12);
    assert_eq!(end_pose["structuredContent"]["frame"], 24);
    assert_eq!(
        start_pose["structuredContent"]["worldPivot"],
        end_pose["structuredContent"]["worldPivot"]
    );
    assert_eq!(
        start_pose["structuredContent"]["bounds"]["world"],
        end_pose["structuredContent"]["bounds"]["world"]
    );
    assert_ne!(
        start_pose["structuredContent"]["bounds"]["world"],
        mid_pose["structuredContent"]["bounds"]["world"]
    );
    assert_eq!(
        start_pose["structuredContent"]["worldTrs"]["rotation"],
        end_pose["structuredContent"]["worldTrs"]["rotation"]
    );
    assert_ne!(
        start_pose["structuredContent"]["worldTrs"]["rotation"],
        mid_pose["structuredContent"]["worldTrs"]["rotation"]
    );
    assert!(
        mid_pose["structuredContent"]["bounds"]["world"]["min"]["y"]
            .as_f64()
            .unwrap()
            < start_pose["structuredContent"]["bounds"]["world"]["min"]["y"]
                .as_f64()
                .unwrap()
    );

    let before_preview = client.call_tool(
        "render_preview",
        json!({
            "baseRevision": 10,
            "views": ["front", "three-quarter"]
        }),
    );
    assert_eq!(before_preview["isError"], false, "{before_preview}");
    assert_eq!(before_preview["structuredContent"]["revision"], 10);

    // Deterministic animation batch: pivot inspection first, clip/keying,
    // loop closure via close-loop; only animation matrix commands.
    let batch: Value = serde_json::from_str(include_str!(
        "../fixtures/specialist-kiosk-animation-batch.json"
    ))
    .expect("animation batch fixture parses");
    let commands = batch["commands"].as_array().unwrap();
    let mut kinds: Vec<&str> = Vec::new();
    for command in commands {
        let kind = command["type"].as_str().unwrap();
        kinds.push(kind);
        assert!(
            modler_mcp::specialist::role_allows_command(
                modler_mcp::specialist::SpecialistRole::Animation,
                kind,
            ),
            "animation batch uses role-allowed command {kind}"
        );
        for forbidden in [
            "add-part",
            "delete-part",
            "delete-group",
            "weld-parts",
            "bevel-edge",
            "fill-face",
            "create-material",
            "paint-pattern",
            "style_parts",
        ] {
            assert_ne!(kind, forbidden, "animation batch must not use {forbidden}");
        }
    }
    for required in ["set-pivot", "create-clip", "set-key", "close-loop"] {
        assert!(
            kinds.contains(&required),
            "animation batch must include {required}"
        );
    }
    let applied = client.call_tool("apply_edits", batch);
    assert_eq!(applied["isError"], false, "{applied}");
    assert_eq!(applied["structuredContent"]["revision"], 11);
    assert_eq!(
        applied["structuredContent"]["affected"]["clipIds"],
        json!(["clip-indicator"])
    );
    assert_eq!(
        applied["structuredContent"]["affected"]["partIds"],
        json!(["part-indicator"])
    );

    let after_preview = client.call_tool(
        "render_preview",
        json!({
            "baseRevision": 11,
            "views": ["front", "three-quarter"]
        }),
    );
    assert_eq!(after_preview["isError"], false, "{after_preview}");
    assert_eq!(after_preview["structuredContent"]["revision"], 11);

    // Sampled frame 12 exposes the indicator crossing the protected window:
    // visibility drops and the finding flags the obstruction for geometry.
    let sampled_frame = client.call_tool(
        "render_scene",
        json!({
            "baseRevision": 11,
            "view": "front",
            "width": 256,
            "height": 256,
            "clipId": "clip-indicator",
            "frame": 12,
            "visiblePixelTargets": ["part-window"]
        }),
    );
    assert_eq!(sampled_frame["isError"], false, "{sampled_frame}");
    assert_eq!(sampled_frame["structuredContent"]["revision"], 11);
    let visibility = &sampled_frame["structuredContent"]["visiblePixels"]["visibility"]
        ["part-window"];
    assert_eq!(visibility["visiblePixels"], 118);
    assert_eq!(visibility["silhouettePixels"], 430);
    assert!(visibility["visibilityRatio"].as_f64().unwrap() < 1.0);

    // Animation cannot reshape geometry or change paint, save or export:
    // the trusted-config role matrix denies them with bounded errors.
    for (tool, arguments, path) in [
        (
            "export_scene",
            json!({ "baseRevision": 11 }),
            None,
        ),
        (
            "save_project",
            json!({ "baseRevision": 11 }),
            None,
        ),
        (
            "apply_edits",
            json!({
                "dslVersion": 1,
                "baseRevision": 11,
                "commands": [{ "type": "add-part", "primitive": "box", "position": { "x": 0, "y": 0, "z": 0 } }]
            }),
            Some("commands[0].type"),
        ),
        (
            "apply_edits",
            json!({
                "dslVersion": 1,
                "baseRevision": 11,
                "commands": [{ "type": "delete-part", "partId": "part-window" }]
            }),
            Some("commands[0].type"),
        ),
        (
            "apply_edits",
            json!({
                "dslVersion": 1,
                "baseRevision": 11,
                "commands": [{ "type": "fill-face", "faceId": "case-face-front", "color": [1, 2, 3, 255] }]
            }),
            Some("commands[0].type"),
        ),
        (
            "apply_edits",
            json!({
                "dslVersion": 1,
                "baseRevision": 11,
                "commands": [{ "type": "weld-parts", "partIds": ["case", "part-window"], "destinationId": "case" }]
            }),
            Some("commands[0].type"),
        ),
    ] {
        let denied = client.call_tool(tool, arguments);
        assert_eq!(denied["isError"], true, "{tool} {denied}");
        assert_eq!(
            denied["structuredContent"]["code"], "role-not-allowed",
            "{tool} {denied}"
        );
        assert_eq!(denied["structuredContent"]["role"], "animation");
        if let Some(path) = path {
            assert_eq!(denied["structuredContent"]["path"], path);
        }
        assert!(!denied.to_string().contains("fill-face"));
        assert!(!denied.to_string().contains("part-window"));
    }

    // Animation hands structural clearance/mount edits to geometry explicitly
    // and records pivot, keying, loop closure and sampled obstruction findings.
    let handoff: Value = serde_json::from_str(include_str!(
        "../fixtures/specialist-kiosk-animation-handoff.json"
    ))
    .expect("animation handoff fixture parses");
    let accepted = client.call_tool("specialist_handoff", handoff);
    assert_eq!(accepted["isError"], false, "{accepted}");
    assert_text_matches_structured(&accepted);
    let handoff_value = &accepted["structuredContent"];
    assert_eq!(handoff_value["fromRole"], "animation");
    assert_eq!(handoff_value["nextRole"], "geometry");
    assert_eq!(handoff_value["activeRole"], "geometry");
    assert_eq!(handoff_value["approvalChanged"], false);
    assert_eq!(handoff_value["baseline"]["revision"], 11);
    let findings: Vec<&str> = handoff_value["outstandingFindings"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|finding| finding["code"].as_str())
        .collect();
    for code in modler_mcp::specialist::SPECIALIST_ANIMATION_FINDING_CODES {
        assert!(findings.contains(&code), "handoff findings missing {code}");
    }
    let obstruction = handoff_value["outstandingFindings"]
        .as_array()
        .unwrap()
        .iter()
        .find(|finding| finding["code"] == "sampled-pose")
        .expect("sampled-pose finding present");
    assert_eq!(obstruction["severity"], "warning");
    assert_eq!(obstruction["subjectId"], "part-window");
    assert!(obstruction["summary"]
        .as_str()
        .unwrap()
        .contains("frame 12"));
    let geometry_request = handoff_value["outstandingFindings"]
        .as_array()
        .unwrap()
        .iter()
        .find(|finding| finding["code"] == "geometry-handoff")
        .expect("geometry-handoff finding present");
    assert_eq!(geometry_request["severity"], "warning");
    assert!(geometry_request["summary"]
        .as_str()
        .unwrap()
        .contains("geometry"));

    // Host brief, approvals and configured animation permissions stay fixed.
    let brief_after = client.call_tool("specialist_brief", json!({}));
    assert_eq!(brief_after["isError"], false, "{brief_after}");
    let after = &brief_after["structuredContent"];
    assert_eq!(after["brief"], brief_before);
    assert_eq!(after["prompt"]["role"], "animation");
    assert_eq!(after["prompt"]["activeRole"], "geometry");
    assert_eq!(after["prompt"]["allowedCommands"], prompt["allowedCommands"]);
    assert_eq!(after["prompt"]["allowedTools"], prompt["allowedTools"]);
    assert_eq!(after["prompt"]["approvalChanged"], false);
    assert_eq!(
        after["prompt"]["sections"]["approvalRules"]["approvedCheckpointIds"],
        json!(["brief-approved"])
    );
    assert!(after["prompt"]["sections"].get("geometryHandoff").is_some());
    client.finish();
}

#[test]
fn specialist_mode_c_sequence_uses_fresh_role_contexts_and_bounded_review_over_stdio() {
    // Deterministic fixture contract for mode C isolated specialists
    // (lowpoly-modler-ej2.11): no live model run. Each role runs in a fresh
    // helper process with its own explicit top-level role configuration; the
    // reviewer is read-only and independent in fresh processes; reviewer
    // findings are routed to the geometry owner and rechecked with the same
    // approved views after sequential geometry and surface work.
    let evidence_blockout = fixture("specialist-mode-c-review-evidence-blockout.json");
    let verdict_revise = fixture("specialist-mode-c-review-verdict-revise.json");
    let evidence_final = fixture("specialist-mode-c-review-evidence-final.json");
    let verdict_pass = fixture("specialist-mode-c-review-verdict-pass.json");
    let expected_recheck_views = json!([
        { "id": "front", "camera": { "view": "front", "pose": "rest" } },
        { "id": "three-quarter", "camera": { "view": "three-quarter", "pose": "rest" } }
    ]);

    // 1. Director reads the host brief plan and hands off to blockout.
    let mut director = McpClient::spawn_profile_with_specialist(
        Some("transport-specialist-mode-c-director.json"),
        &["--profile", "compact"],
        None,
        "specialist-config-role-director.json",
    );
    let init = director.initialize();
    let meta = &init["result"]["_meta"][modler_mcp::specialist::SPECIALIST_META_KEY];
    assert_eq!(meta["role"], "director");
    assert_eq!(meta["roleConfigured"], true);
    let brief = director.call_tool("specialist_brief", json!({}));
    assert_eq!(brief["isError"], false, "{brief}");
    let prompt = &brief["structuredContent"]["prompt"];
    assert_eq!(prompt["role"], "director");
    let plan_roles: Vec<&str> = prompt["sections"]["plan"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|entry| entry["role"].as_str())
        .collect();
    assert_eq!(
        plan_roles,
        ["director", "blockout", "geometry", "surface", "reviewer"]
    );
    assert_eq!(prompt["approvalChanged"], false);
    let director_handoff = director.call_tool(
        "specialist_handoff",
        json!({
            "version": 1,
            "fromRole": "director",
            "nextRole": "blockout",
            "baseline": {
                "projectName": "Kiosk",
                "generation": "project#1.1.session.0",
                "revision": 7
            },
            "changes": [],
            "outstandingFindings": []
        }),
    );
    assert_eq!(director_handoff["isError"], false, "{director_handoff}");
    assert_eq!(
        director_handoff["structuredContent"]["activeRole"],
        "blockout"
    );
    director.finish();

    // 2. Fresh blockout writer context: inspect, neutral batch, approved
    // views, handoff to geometry.
    let mut blockout = McpClient::spawn_profile_with_specialist(
        Some("transport-specialist-kiosk-blockout.json"),
        &["--profile", "compact"],
        None,
        "specialist-config-role-blockout.json",
    );
    let init = blockout.initialize();
    assert_eq!(
        init["result"]["_meta"][modler_mcp::specialist::SPECIALIST_META_KEY]["role"],
        "blockout"
    );
    let brief = blockout.call_tool("specialist_brief", json!({}));
    assert_eq!(brief["isError"], false, "{brief}");
    let summary = blockout.call_tool("inspect_scene", json!({ "query": { "kind": "summary" } }));
    assert_eq!(summary["structuredContent"]["revision"], 7);
    let blockout_batch: Value = serde_json::from_str(include_str!(
        "../fixtures/specialist-kiosk-blockout-batch.json"
    ))
    .unwrap();
    let applied = blockout.call_tool("apply_edits", blockout_batch);
    assert_eq!(applied["isError"], false, "{applied}");
    assert_eq!(applied["structuredContent"]["revision"], 8);
    let preview = blockout.call_tool(
        "render_preview",
        json!({ "baseRevision": 8, "views": ["front", "three-quarter"] }),
    );
    assert_eq!(preview["isError"], false, "{preview}");
    assert_eq!(preview["structuredContent"]["revision"], 8);
    let blockout_handoff: Value = serde_json::from_str(include_str!(
        "../fixtures/specialist-kiosk-blockout-handoff.json"
    ))
    .unwrap();
    let accepted = blockout.call_tool("specialist_handoff", blockout_handoff);
    assert_eq!(accepted["isError"], false, "{accepted}");
    assert_eq!(accepted["structuredContent"]["activeRole"], "geometry");
    blockout.finish();

    // 3. Fresh independent read-only reviewer context at revision 8. It sees
    // only the host brief, approved views and bounded evidence; it detects
    // the measured silhouette defect and routes it to geometry.
    let mut reviewer_first = McpClient::spawn_profile_with_specialist(
        Some("transport-specialist-mode-c-reviewer-first.json"),
        &["--profile", "compact"],
        None,
        "specialist-config-role-reviewer.json",
    );
    let init = reviewer_first.initialize();
    let review_meta =
        &init["result"]["_meta"][modler_mcp::specialist::SPECIALIST_META_KEY];
    assert_eq!(review_meta["role"], "reviewer");
    assert_eq!(review_meta["readOnly"], true);
    assert_eq!(review_meta["allowedCommands"], json!([]));
    let review_brief = reviewer_first.call_tool("specialist_brief", json!({}));
    assert_eq!(review_brief["isError"], false, "{review_brief}");
    let start = reviewer_first.call_tool(
        "specialist_review",
        json!({
            "version": 1,
            "action": "start",
            "baseline": {
                "projectName": "Kiosk",
                "generation": "project#1.1.session.0",
                "revision": 8
            },
            "evidence": evidence_blockout
        }),
    );
    assert_eq!(start["isError"], false, "{start}");
    assert_text_only_result(&start);
    let context = &start["structuredContent"];
    assert_eq!(context["freshContext"], true);
    assert_eq!(context["role"], "reviewer");
    assert_eq!(context["readOnly"], true);
    assert_eq!(context["authorSelfAssessmentIncluded"], false);
    assert_eq!(context["handoffTranscriptIncluded"], false);
    assert_eq!(context["evidenceStatus"]["status"], "complete");
    assert_eq!(context["recheckViews"], expected_recheck_views);
    let context_first_id = context["contextId"].as_str().unwrap().to_owned();
    let first_verdict = reviewer_first.call_tool(
        "specialist_review",
        json!({
            "version": 1,
            "action": "verdict",
            "contextId": context_first_id,
            "verdict": verdict_revise
        }),
    );
    assert_eq!(first_verdict["isError"], false, "{first_verdict}");
    assert_text_only_result(&first_verdict);
    let verdict = &first_verdict["structuredContent"];
    assert_eq!(verdict["outcome"], "revision-required");
    assert_eq!(verdict["passed"], false);
    assert_eq!(verdict["findings"][0]["suggestedOwnerRole"], "geometry");
    assert_eq!(verdict["routing"][0]["action"], "revise");
    assert_eq!(verdict["routing"][0]["ownerRole"], "geometry");
    assert_eq!(verdict["routing"][0]["recheckViews"], expected_recheck_views);
    assert_eq!(verdict["approvalChanged"], false);
    // Reviewer still cannot write even through unadvertised paths.
    let denied = reviewer_first.call_tool(
        "apply_edits",
        json!({
            "dslVersion": 1,
            "baseRevision": 8,
            "commands": [{ "type": "delete-part", "partId": "part-window" }]
        }),
    );
    assert_eq!(denied["isError"], true);
    assert_eq!(denied["structuredContent"]["code"], "role-not-allowed");
    reviewer_first.finish();

    // 4. Sequential geometry writer context repairs the routed finding at
    // revision 8 -> 9 and hands off to surface.
    let mut geometry = McpClient::spawn_profile_with_specialist(
        Some("transport-specialist-mode-c-geometry.json"),
        &["--profile", "compact"],
        None,
        "specialist-config-role-geometry.json",
    );
    let init = geometry.initialize();
    assert_eq!(
        init["result"]["_meta"][modler_mcp::specialist::SPECIALIST_META_KEY]["role"],
        "geometry"
    );
    let brief = geometry.call_tool("specialist_brief", json!({}));
    assert_eq!(brief["isError"], false, "{brief}");
    let summary = geometry.call_tool("inspect_scene", json!({ "query": { "kind": "summary" } }));
    assert_eq!(summary["structuredContent"]["revision"], 8);
    let geometry_batch: Value = serde_json::from_str(include_str!(
        "../fixtures/specialist-kiosk-geometry-batch.json"
    ))
    .unwrap();
    let applied = geometry.call_tool("apply_edits", geometry_batch);
    assert_eq!(applied["isError"], false, "{applied}");
    assert_eq!(applied["structuredContent"]["revision"], 9);
    let preview = geometry.call_tool(
        "render_preview",
        json!({ "baseRevision": 9, "views": ["front", "three-quarter"] }),
    );
    assert_eq!(preview["isError"], false, "{preview}");
    assert_eq!(preview["structuredContent"]["revision"], 9);
    let geometry_handoff: Value = serde_json::from_str(include_str!(
        "../fixtures/specialist-kiosk-geometry-handoff.json"
    ))
    .unwrap();
    let accepted = geometry.call_tool("specialist_handoff", geometry_handoff);
    assert_eq!(accepted["isError"], false, "{accepted}");
    assert_eq!(accepted["structuredContent"]["activeRole"], "surface");
    geometry.finish();

    // 5. Sequential surface writer context paints and maps at revision
    // 9 -> 10; it receives no geometry write lease and cannot delete parts.
    let mut surface = McpClient::spawn_profile_with_specialist(
        Some("transport-specialist-mode-c-surface.json"),
        &["--profile", "compact"],
        None,
        "specialist-config-role-surface.json",
    );
    let init = surface.initialize();
    assert_eq!(
        init["result"]["_meta"][modler_mcp::specialist::SPECIALIST_META_KEY]["role"],
        "surface"
    );
    let brief = surface.call_tool("specialist_brief", json!({}));
    assert_eq!(brief["isError"], false, "{brief}");
    let summary = surface.call_tool("inspect_scene", json!({ "query": { "kind": "summary" } }));
    assert_eq!(summary["structuredContent"]["revision"], 9);
    let surface_batch: Value = serde_json::from_str(include_str!(
        "../fixtures/specialist-kiosk-surface-batch.json"
    ))
    .unwrap();
    let applied = surface.call_tool("apply_edits", surface_batch);
    assert_eq!(applied["isError"], false, "{applied}");
    assert_eq!(applied["structuredContent"]["revision"], 10);
    let preview = surface.call_tool(
        "render_preview",
        json!({ "baseRevision": 10, "views": ["front", "three-quarter"] }),
    );
    assert_eq!(preview["isError"], false, "{preview}");
    assert_eq!(preview["structuredContent"]["revision"], 10);
    let surface_handoff: Value = serde_json::from_str(include_str!(
        "../fixtures/specialist-kiosk-surface-handoff.json"
    ))
    .unwrap();
    let accepted = surface.call_tool("specialist_handoff", surface_handoff);
    assert_eq!(accepted["isError"], false, "{accepted}");
    surface.finish();

    // 6. Fresh reviewer process at revision 10: same approved views and
    // recheck contract, complete evidence, pass with no user approval claim.
    let mut reviewer_final = McpClient::spawn_profile_with_specialist(
        Some("transport-specialist-mode-c-reviewer-final.json"),
        &["--profile", "compact"],
        None,
        "specialist-config-role-reviewer.json",
    );
    let init = reviewer_final.initialize();
    assert_eq!(
        init["result"]["_meta"][modler_mcp::specialist::SPECIALIST_META_KEY]["readOnly"],
        true
    );
    let review_brief = reviewer_final.call_tool("specialist_brief", json!({}));
    assert_eq!(review_brief["isError"], false, "{review_brief}");
    let start = reviewer_final.call_tool(
        "specialist_review",
        json!({
            "version": 1,
            "action": "start",
            "baseline": {
                "projectName": "Kiosk",
                "generation": "project#1.1.session.0",
                "revision": 10
            },
            "evidence": evidence_final
        }),
    );
    assert_eq!(start["isError"], false, "{start}");
    assert_text_only_result(&start);
    let context_final = &start["structuredContent"];
    assert_eq!(context_final["freshContext"], true);
    assert_eq!(context_final["revision"], 10);
    assert_eq!(context_final["recheckViews"], expected_recheck_views);
    assert_ne!(
        context_final["contextId"].as_str().unwrap(),
        context_first_id
    );
    let passed = reviewer_final.call_tool(
        "specialist_review",
        json!({
            "version": 1,
            "action": "verdict",
            "contextId": context_final["contextId"].as_str().unwrap(),
            "verdict": verdict_pass
        }),
    );
    assert_eq!(passed["isError"], false, "{passed}");
    assert_text_only_result(&passed);
    let passed_value = &passed["structuredContent"];
    assert_eq!(passed_value["outcome"], "pass");
    assert_eq!(passed_value["passed"], true);
    assert_eq!(passed_value["complete"], true);
    assert_eq!(passed_value["routing"][0]["action"], "complete");
    assert_eq!(passed_value["routing"][0]["approvalChanged"], false);
    assert_eq!(passed_value["recheck"]["sameViews"], true);
    assert_eq!(passed_value["recheck"]["views"], expected_recheck_views);
    assert_eq!(
        passed_value["approvedCheckpointIds"],
        json!(["brief-approved"])
    );
    assert_eq!(passed_value["approvalChanged"], false);
    reviewer_final.finish();
}
