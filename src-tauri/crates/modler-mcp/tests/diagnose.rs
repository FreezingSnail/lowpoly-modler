//! Diagnostic tests (lowpoly-modler-aa8.1): real helper + fake stdio fixtures.
//!
//! Fake helpers are checked-in `/bin/sh` scripts under
//! `tests/fixtures-diagnose/` speaking minimal line-delimited JSON-RPC,
//! mirroring the stdio.rs independent-process approach. All timeouts are
//! scaled down through `DiagnoseOptions` so failure cases stay fast.

use std::path::PathBuf;
use std::process::Command;
use std::time::{Duration, Instant};

use modler_mcp::diagnose::{
    expected_schema_fingerprint, run_diagnostic, DiagnoseError, DiagnoseOptions,
};
use serde_json::Value;

fn fixture(name: &str) -> PathBuf {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests")
        .join("fixtures-diagnose")
        .join(name);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut perms = std::fs::metadata(&path).unwrap().permissions();
        perms.set_mode(perms.mode() | 0o111);
        std::fs::set_permissions(&path, perms).unwrap();
    }
    path
}

fn fast_opts() -> DiagnoseOptions {
    DiagnoseOptions {
        timeout: Duration::from_millis(400),
        ..Default::default()
    }
}

fn with_timeout(mut opts: DiagnoseOptions, timeout: Duration) -> DiagnoseOptions {
    opts.timeout = timeout;
    opts
}

fn real_helper() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_modler-mcp"))
}

#[test]
fn full_real_helper_matches_expected_capabilities() {
    let report = run_diagnostic(
        &real_helper(),
        &with_timeout(fast_opts(), Duration::from_secs(10)),
    )
    .expect("real helper answers the diagnostic handshake");
    assert_eq!(report.server_name.as_deref(), Some("lowpoly-modler"));
    assert!(report.server_version.is_some(), "server version reported");
    assert_eq!(
        report.advertised_tools, report.expected_tools,
        "helper advertises exactly the expected eleven tools"
    );
    assert!(report.missing_tools.is_empty());
    assert!(report.extra_tools.is_empty());
    assert_eq!(report.schema_status, "match");
    assert_eq!(
        report.advertised_schema_fingerprint.as_deref(),
        Some(expected_schema_fingerprint().as_str())
    );
    assert!(report.matches_expected());
    assert!(report.host.is_none(), "no host list provided");
}

#[test]
fn four_tool_fixture_reports_missing_save_snapshot_and_new() {
    let report = run_diagnostic(&fixture("four-tools.sh"), &fast_opts()).unwrap();
    assert_eq!(report.server_name.as_deref(), Some("fake-helper"));
    assert_eq!(
        report.missing_tools,
        ["get_modeling_reference", "import_model", "insert_component", "new_project", "open_project", "save_project", "snapshot_project"],
        "missing expected capabilities are named"
    );
    assert!(report.extra_tools.is_empty());
    assert!(
        report.advertised_schema_fingerprint.is_some(),
        "apply_edits advertised, so its schema fingerprint is present"
    );
    assert_eq!(report.schema_status, "drift", "placeholder schema diverges");
    assert!(!report.matches_expected());
}

#[test]
fn stale_schema_fixture_is_drift_without_missing_tools() {
    let report = run_diagnostic(&fixture("stale-schema.sh"), &fast_opts()).unwrap();
    assert!(
        report.missing_tools.is_empty(),
        "all eleven tools advertised: {:#?}",
        report.missing_tools
    );
    assert_eq!(report.schema_status, "drift");
    assert_eq!(
        report.expected_schema_fingerprint,
        expected_schema_fingerprint()
    );
    assert_ne!(
        report.advertised_schema_fingerprint,
        Some(expected_schema_fingerprint())
    );
    assert!(!report.matches_expected());
}

#[test]
fn missing_apply_edits_reports_missing_schema() {
    let report = run_diagnostic(&fixture("missing-apply.sh"), &fast_opts()).unwrap();
    assert_eq!(report.missing_tools, ["apply_edits"]);
    assert_eq!(report.schema_status, "missing-apply_edits");
    assert!(report.advertised_schema_fingerprint.is_none());
    assert!(!report.matches_expected());
}

#[test]
fn bad_handshake_is_a_bounded_failure() {
    let error = run_diagnostic(&fixture("bad-handshake.sh"), &fast_opts()).unwrap_err();
    assert_eq!(error.kind(), "bad-handshake");
    assert!(matches!(error, DiagnoseError::BadHandshake { .. }));
    assert!(
        error.to_string().len() < 400,
        "message stays bounded: {error}"
    );
}

#[test]
fn unresponsive_helper_times_out_and_is_reaped() {
    let started = Instant::now();
    let error = run_diagnostic(&fixture("sleeper.sh"), &fast_opts()).unwrap_err();
    assert_eq!(error.kind(), "timeout");
    assert!(
        started.elapsed() < Duration::from_secs(5),
        "timeout path returns promptly (child killed, not left sleeping)"
    );
}

#[test]
fn stdout_flood_is_capped_and_child_killed() {
    let started = Instant::now();
    let opts = DiagnoseOptions {
        timeout: Duration::from_secs(10),
        max_stdout_bytes: 4096,
        ..Default::default()
    };
    let error = run_diagnostic(&fixture("flood.sh"), &opts).unwrap_err();
    assert_eq!(error.kind(), "output-too-large");
    assert!(
        started.elapsed() < Duration::from_secs(5),
        "flood is stopped by the byte cap, not by waiting"
    );
}

#[test]
fn disconnected_helper_fails_after_initialize() {
    let error = run_diagnostic(&fixture("disconnect.sh"), &fast_opts()).unwrap_err();
    assert_eq!(error.kind(), "disconnected");
}

#[test]
fn missing_helper_binary_is_spawn_failure() {
    let missing = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures-diagnose/nope.sh");
    let error = run_diagnostic(&missing, &fast_opts()).unwrap_err();
    assert_eq!(error.kind(), "spawn-failed");
}

#[test]
fn host_list_missing_tools_are_reported_separately_from_helper() {
    let mut opts = with_timeout(fast_opts(), Duration::from_secs(10));
    opts.host_tools = Some(
        [
            "inspect_scene",
            "apply_edits",
            "render_scene",
            "export_scene",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect(),
    );
    let report = run_diagnostic(&real_helper(), &opts).unwrap();
    assert!(
        report.matches_expected(),
        "helper itself is complete: {:#?}",
        report.missing_tools
    );
    assert!(
        report.missing_tools.is_empty(),
        "defect must not be attributed to helper"
    );
    let host = report.host.expect("host section present");
    assert_eq!(
        host.missing_from_host,
        ["get_modeling_reference", "import_model", "insert_component", "new_project", "open_project", "save_project", "snapshot_project"]
    );
    assert!(host.extra_in_host.is_empty());
}

#[test]
fn cli_binary_exit_codes_and_json_shape() {
    let diagnose = env!("CARGO_BIN_EXE_modler-mcp-diagnose");

    // Complete helper + four-name host list: exit 0, host-only missing.
    let out = Command::new(diagnose)
        .args([
            "--json",
            "--timeout-secs",
            "10",
            "--host-tools",
            "inspect_scene,apply_edits,render_scene,export_scene",
            "--helper",
        ])
        .arg(&real_helper())
        .output()
        .unwrap();
    assert_eq!(
        out.status.code(),
        Some(0),
        "stderr: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let report: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(report["schemaStatus"], "match");
    assert_eq!(
        report["host"]["missingFromHost"],
        serde_json::json!(["get_modeling_reference", "import_model", "insert_component", "new_project", "open_project", "save_project", "snapshot_project"])
    );
    assert_eq!(report["missingTools"], serde_json::json!([]));

    // Four-tool fixture helper: drift, exit 1.
    let out = Command::new(diagnose)
        .args(["--json"])
        .arg(fixture("four-tools.sh"))
        .output()
        .unwrap();
    assert_eq!(
        out.status.code(),
        Some(1),
        "stderr: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let report: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(
        report["missingTools"],
        serde_json::json!(["get_modeling_reference", "import_model", "insert_component", "new_project", "open_project", "save_project", "snapshot_project"])
    );
    assert_eq!(report["host"], Value::Null);

    // Unavailable helper: diagnostic failure, exit 2.
    let out = Command::new(diagnose)
        .args(["--json", "/nonexistent/modler-mcp"])
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(2));
    let failure: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(failure["ok"], false);
    assert_eq!(failure["errorKind"], "spawn-failed");
}
