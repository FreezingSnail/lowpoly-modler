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
    expected_schema_fingerprint, format_human, run_diagnostic, DiagnoseError, DiagnoseOptions,
};
use modler_mcp::{active_profile, expected_catalog_fingerprint};
use serde_json::Value;

fn checkout_schema_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("schema")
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

/// A staged desktop sidecar for this host. `MODLER_MCP_STAGED_HELPER` wins;
/// otherwise the Tauri input directory is checked. `None` means the live
/// stdio leg cannot run in this environment.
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
        // Legacy fixtures exercise the full catalog.
        catalog_profile: modler_mcp::CatalogProfile::Full,
        helper_args: vec!["--profile".to_owned(), "full".to_owned()],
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
    let identity = report
        .helper_build_identity
        .as_ref()
        .expect("real helper publishes build identity");
    assert_eq!(identity.profile, active_profile());
    assert_eq!(identity.catalog_fingerprint, expected_catalog_fingerprint());
    assert_eq!(
        report.expected_catalog_fingerprint,
        expected_catalog_fingerprint()
    );
    assert_eq!(report.identity_status, "match");
    assert!(report.identity_diagnostic.is_none());
    assert_eq!(
        report.advertised_tools, report.expected_tools,
        "helper advertises exactly the expected thirteen tools"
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
    assert_eq!(report.expected_source, "embedded");
    assert_eq!(report.catalog_pages, 1, "the real helper does not paginate");
    assert!(report.expected_capabilities.command_count > 0);
    assert_eq!(
        report.expected_capabilities.command_count,
        report.expected_capabilities.command_types.len()
    );
    assert!(report.capability_mismatches.is_empty());
    assert!(!report.capability_mismatches_truncated);
    assert!(
        report.remediation.is_none(),
        "a current helper needs no restage"
    );
    let capabilities = report
        .advertised_capabilities
        .as_ref()
        .expect("advertised apply_edits schema present");
    assert!(capabilities.command_count > 0);
    assert!(
        capabilities
            .shape_values
            .iter()
            .any(|value| value == "annular-sector"),
        "annular-sector is discoverable from the advertised schema"
    );
    for command in [
        "loft-profile",
        "lathe-profile",
        "sweep-profile",
        "extrude-profile",
    ] {
        assert!(
            capabilities
                .part_id_commands
                .iter()
                .any(|candidate| candidate == command),
            "{command} must expose the optional partId field"
        );
    }
}

#[test]
fn default_real_helper_matches_compact_expected_contract() {
    let mut opts = with_timeout(DiagnoseOptions::default(), Duration::from_secs(10));
    let report = run_diagnostic(&real_helper(), &opts).expect("compact helper answers");
    assert_eq!(report.expected_catalog_profile, "compact");
    assert_eq!(
        report.expected_catalog_fingerprint,
        modler_mcp::expected_catalog_fingerprint_for(modler_mcp::CatalogProfile::Compact)
    );
    let identity = report
        .helper_build_identity
        .as_ref()
        .expect("compact helper publishes identity");
    assert_eq!(identity.catalog_profile, "compact");
    assert_eq!(identity.catalog_fingerprint, report.expected_catalog_fingerprint);
    assert_eq!(report.identity_status, "match");
    assert!(report.identity_diagnostic.is_none());
    assert_eq!(report.advertised_tools, report.expected_tools);
    assert_eq!(report.schema_status, "match");
    assert!(report.matches_expected());
    assert!(report.capability_mismatches.is_empty());
    assert_eq!(report.expected_capabilities.command_count, 161);
    assert_eq!(
        report.expected_capabilities.command_types,
        report.advertised_capabilities.as_ref().unwrap().command_types
    );

    // Checkout schema directory selects compact-tools.schema.json.
    opts.expected_schema_dir = Some(checkout_schema_dir());
    let checkout = run_diagnostic(&real_helper(), &opts).expect("compact checkout diagnostic");
    assert_eq!(checkout.expected_source, "checkout");
    assert!(checkout.matches_expected());
    let human = format_human(&checkout);
    assert!(human.contains("expected catalog profile: compact"));
    assert!(human.contains("catalog compact"));
}

#[test]
fn compact_specialist_role_helpers_match_role_catalogs_and_report_extra_tools() {
    let fixture = |name: &str| {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("fixtures")
            .join(name)
    };
    let role_opts = |role: &str| {
        let mut opts = with_timeout(fast_opts(), Duration::from_secs(10));
        opts.catalog_profile = modler_mcp::CatalogProfile::Compact;
        opts.helper_args = vec![
            "--profile".to_owned(),
            "compact".to_owned(),
            "--specialist-config".to_owned(),
            fixture(&format!("specialist-config-role-{role}.json"))
                .display()
                .to_string(),
        ];
        opts
    };

    let geometry = run_diagnostic(&real_helper(), &role_opts("geometry"))
        .expect("geometry role helper answers");
    assert!(geometry.matches_expected(), "{geometry:#?}");
    assert_eq!(geometry.identity_status, "match");
    assert_eq!(geometry.schema_status, "match");
    assert_eq!(geometry.expected_tools.len(), 12);
    assert_eq!(geometry.advertised_tools.len(), 16);
    assert!(geometry.missing_tools.is_empty());
    assert_eq!(
        geometry.extra_tools,
        [
            "specialist_brief",
            "specialist_handoff",
            "specialist_resume",
            "specialist_review"
        ]
    );
    assert_eq!(geometry.expected_capabilities.command_count, 77);
    assert_eq!(
        geometry
            .advertised_capabilities
            .as_ref()
            .unwrap()
            .command_count,
        77
    );
    let specialist = geometry.specialist.as_ref().expect("role metadata");
    assert_eq!(specialist.role, "geometry");
    assert!(specialist.role_configured);
    assert!(specialist.catalog_filtered);
    assert_eq!(specialist.allowed_commands.len(), 77);
    assert_eq!(specialist.capability_matrix.len(), 8);
    let human = format_human(&geometry);
    assert!(human.contains("specialist role: geometry"));
    assert!(human.contains("export authorized: false"));

    let reviewer = run_diagnostic(&real_helper(), &role_opts("reviewer"))
        .expect("reviewer role helper answers");
    assert!(reviewer.matches_expected(), "{reviewer:#?}");
    assert_eq!(reviewer.schema_status, "not-applicable");
    assert_eq!(reviewer.expected_tools.len(), 7);
    assert_eq!(reviewer.advertised_tools.len(), 11);
    assert!(reviewer.missing_tools.is_empty());
    assert_eq!(reviewer.extra_tools.len(), 4);
    assert!(reviewer.advertised_capabilities.is_none());
    assert_eq!(reviewer.expected_capabilities.command_count, 0);
    let specialist = reviewer.specialist.as_ref().expect("reviewer metadata");
    assert!(specialist.read_only);
    assert!(!specialist.export_authorized);
    assert_eq!(specialist.allowed_commands.len(), 0);

    let director = run_diagnostic(&real_helper(), &role_opts("director"))
        .expect("director role helper answers");
    assert!(director.matches_expected(), "{director:#?}");
    assert_eq!(director.schema_status, "not-applicable");
    assert_eq!(director.expected_tools.len(), 9);
    assert_eq!(director.advertised_tools.len(), 13);
    let specialist = director.specialist.as_ref().expect("director metadata");
    assert!(specialist.export_authorized);
    assert_eq!(
        specialist.export_authorization.as_deref(),
        Some("trusted-host-config")
    );

    let camera = run_diagnostic(&real_helper(), &role_opts("cinematographer"))
        .expect("cinematographer role helper answers");
    assert!(camera.matches_expected(), "{camera:#?}");
    assert_eq!(camera.schema_status, "match");
    assert_eq!(camera.expected_tools.len(), 8);
    assert_eq!(camera.advertised_tools.len(), 12);
    assert_eq!(camera.extra_tools.len(), 4);
    let specialist = camera.specialist.as_ref().expect("cinematographer metadata");
    assert_eq!(specialist.role, "cinematographer");
    assert!(!specialist.read_only);
    assert!(!specialist.export_authorized);
    assert_eq!(specialist.allowed_commands.len(), 7);
}

#[test]
fn specialist_role_helpers_stay_consistent_for_every_role_with_enforcement() {
    let fixture = |name: &str| {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("fixtures")
            .join(name)
    };
    let roles = [
        ("director", 9usize, "not-applicable", false, true),
        ("blockout", 11, "match", false, false),
        ("geometry", 12, "match", false, false),
        ("surface", 11, "match", false, false),
        ("animation", 8, "match", false, false),
        ("cinematographer", 8, "match", false, false),
        ("reviewer", 7, "not-applicable", true, false),
    ];
    for (role, base_tools, schema_status, read_only, export_authorized) in roles {
        let mut opts = with_timeout(fast_opts(), Duration::from_secs(10));
        opts.catalog_profile = modler_mcp::CatalogProfile::Compact;
        opts.helper_args = vec![
            "--profile".to_owned(),
            "compact".to_owned(),
            "--specialist-config".to_owned(),
            fixture(&format!("specialist-config-role-{role}.json"))
                .display()
                .to_string(),
        ];
        let report = run_diagnostic(&real_helper(), &opts)
            .unwrap_or_else(|error| panic!("{role} role helper failed: {error}"));
        assert!(report.matches_expected(), "{role}: {report:#?}");
        assert_eq!(report.expected_tools.len(), base_tools, "{role}");
        assert_eq!(report.advertised_tools.len(), base_tools + 4, "{role}");
        assert_eq!(report.extra_tools.len(), 4, "{role}");
        assert_eq!(report.schema_status, schema_status, "{role}");
        let specialist = report.specialist.as_ref().expect("role metadata");
        assert_eq!(specialist.role, role);
        assert!(specialist.role_configured);
        assert_eq!(specialist.read_only, read_only, "{role}");
        assert_eq!(specialist.export_authorized, export_authorized, "{role}");
        assert_eq!(specialist.capability_matrix.len(), 8, "{role}");
    }
}

#[test]
fn full_specialist_role_and_legacy_specialist_diagnostics_keep_base_catalogs() {
    let fixture = |name: &str| {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("fixtures")
            .join(name)
    };
    let mut opts = with_timeout(fast_opts(), Duration::from_secs(10));
    opts.helper_args = vec![
        "--profile".to_owned(),
        "full".to_owned(),
        "--specialist-config".to_owned(),
        fixture("specialist-config-role-geometry.json")
            .display()
            .to_string(),
    ];
    let role_full = run_diagnostic(&real_helper(), &opts).expect("full role helper answers");
    assert!(role_full.matches_expected(), "{role_full:#?}");
    assert_eq!(role_full.expected_tools.len(), 14);
    assert_eq!(role_full.advertised_tools.len(), 18);
    assert_eq!(role_full.extra_tools.len(), 4);
    assert_eq!(role_full.schema_status, "match");
    assert_eq!(role_full.expected_capabilities.command_count, 161);
    let specialist = role_full.specialist.as_ref().unwrap();
    assert_eq!(specialist.role, "geometry");
    assert!(!specialist.catalog_filtered);

    let mut compact = with_timeout(fast_opts(), Duration::from_secs(10));
    compact.catalog_profile = modler_mcp::CatalogProfile::Compact;
    compact.helper_args = vec![
        "--profile".to_owned(),
        "compact".to_owned(),
        "--specialist-config".to_owned(),
        fixture("specialist-config.json").display().to_string(),
    ];
    let legacy = run_diagnostic(&real_helper(), &compact).expect("legacy helper answers");
    assert!(legacy.matches_expected(), "{legacy:#?}");
    assert_eq!(legacy.expected_tools.len(), 22);
    assert_eq!(legacy.advertised_tools.len(), 26);
    assert_eq!(legacy.extra_tools.len(), 4);
    let specialist = legacy.specialist.as_ref().unwrap();
    assert_eq!(specialist.role, "blockout");
    assert!(!specialist.role_configured);
    assert!(!specialist.catalog_filtered);
}

#[test]
fn wrong_catalog_profile_is_drift_with_profile_and_fingerprint_mismatches() {
    let mut opts = with_timeout(fast_opts(), Duration::from_secs(10));
    opts.catalog_profile = modler_mcp::CatalogProfile::Compact;
    // The fixture options explicitly launch full.
    let report = run_diagnostic(&real_helper(), &opts).expect("full helper answers");
    assert_eq!(report.expected_catalog_profile, "compact");
    let identity = report
        .helper_build_identity
        .as_ref()
        .expect("full helper publishes identity");
    assert_eq!(identity.catalog_profile, "full");
    assert_eq!(report.identity_status, "drift");
    assert!(report
        .identity_diagnostic
        .as_deref()
        .unwrap()
        .contains("catalog profile"));
    assert!(!report.matches_expected());
    assert!(report
        .capability_mismatches
        .iter()
        .any(|mismatch| mismatch.kind == "catalog-profile"));
    assert!(report
        .capability_mismatches
        .iter()
        .any(|mismatch| mismatch.kind == "catalog-fingerprint"));
}

#[test]
fn checkout_schema_dir_is_the_comparison_source() {
    let opts = DiagnoseOptions {
        expected_schema_dir: Some(checkout_schema_dir()),
        ..with_timeout(fast_opts(), Duration::from_secs(10))
    };
    let report = run_diagnostic(&real_helper(), &opts).expect("current helper matches checkout");
    assert_eq!(report.expected_source, "checkout");
    assert!(report.matches_expected());
    assert!(report.capability_mismatches.is_empty());
}

#[test]
fn staged_helper_matches_checkout_contract() {
    let Some(staged) = staged_helper() else {
        eprintln!(
            "NOT RUN staged helper smoke test: no sidecar for this host; \
             run `npm run desktop:stage-mcp` to create src-tauri/binaries/modler-mcp-<triple>"
        );
        return;
    };
    let opts = DiagnoseOptions {
        expected_schema_dir: Some(checkout_schema_dir()),
        ..with_timeout(fast_opts(), Duration::from_secs(20))
    };
    let report = run_diagnostic(&staged, &opts).expect("staged helper answers the handshake");
    assert_eq!(report.helper, staged.display().to_string());
    assert_eq!(report.server_name.as_deref(), Some("lowpoly-modler"));
    assert_eq!(report.expected_source, "checkout");
    if !report.matches_expected() {
        // A concurrent checkout change can leave an older sidecar behind.
        // The live leg still verifies that the diagnostic identifies it
        // precisely and names the matching recovery, rather than treating
        // an equal command count as compatible.
        assert!(
            !report.capability_mismatches.is_empty() || !report.missing_tools.is_empty(),
            "drift must be described, not just asserted: {:#?}",
            report
        );
        let remediation = report
            .remediation
            .as_ref()
            .expect("stale helper names restage/restart");
        assert!(remediation.restage_command.contains("desktop:stage-mcp"));
        assert!(remediation.restart_instruction.contains("opencode reload"));
        eprintln!(
            "stale staged helper detected (run `{}`); precise mismatches: {:#?}",
            remediation.restage_command, report.capability_mismatches
        );
        return;
    }
    assert!(
        report.remediation.is_none(),
        "a restaged helper needs no restage instructions"
    );
    let capabilities = report
        .advertised_capabilities
        .as_ref()
        .expect("staged helper advertises apply_edits");
    assert!(capabilities
        .shape_values
        .iter()
        .any(|value| value == "annular-sector"));
    for command in [
        "loft-profile",
        "lathe-profile",
        "sweep-profile",
        "extrude-profile",
    ] {
        assert!(capabilities
            .part_id_commands
            .iter()
            .any(|candidate| candidate == command));
    }
}

#[test]
fn paginated_helper_catalog_is_followed_across_pages() {
    let report = run_diagnostic(&fixture("paginated.sh"), &fast_opts()).unwrap();
    assert_eq!(
        report.catalog_pages, 2,
        "the diagnostic must follow tools/list nextCursor"
    );
    assert_eq!(
        report.advertised_tools, report.expected_tools,
        "capabilities split across pages are all discovered"
    );
    assert!(report.missing_tools.is_empty());
    assert!(report.extra_tools.is_empty());
    assert_eq!(report.schema_status, "drift");
    assert!(!report.capability_mismatches.is_empty());
    let remediation = report.remediation.expect("drift names recovery steps");
    assert!(remediation.restage_command.contains("desktop:stage-mcp"));
    assert!(remediation.restart_instruction.contains("opencode reload"));
}

#[test]
fn four_tool_fixture_reports_missing_save_snapshot_and_new() {
    let report = run_diagnostic(&fixture("four-tools.sh"), &fast_opts()).unwrap();
    assert_eq!(report.server_name.as_deref(), Some("fake-helper"));
    assert_eq!(
        report.missing_tools,
        [
            "assign_normal_map",
            "bake_surface_normals",
            "camera_view",
            "get_modeling_reference",
            "import_model",
            "insert_component",
            "new_project",
            "open_project",
            "save_project",
            "snapshot_project"
        ],
        "missing expected capabilities are named"
    );
    assert!(report.extra_tools.is_empty());
    assert!(
        report.advertised_schema_fingerprint.is_some(),
        "apply_edits advertised, so its schema fingerprint is present"
    );
    assert_eq!(report.schema_status, "drift", "placeholder schema diverges");
    assert!(!report.matches_expected());
    let remediation = report
        .remediation
        .as_ref()
        .expect("stale fixture names recovery steps");
    assert_eq!(
        remediation.restage_command,
        "npm run desktop:stage-mcp -- --profile debug"
    );
    assert!(remediation.restart_instruction.contains("opencode reload"));
    assert!(remediation.restart_instruction.contains("fresh session"));
    let human = format_human(&report);
    assert!(human.contains("DRIFT detected"));
    assert!(human.contains("rebuild/restage helper:"));
    assert!(human.contains("reload/restart host:"));
    assert!(human.contains("opencode reload"));
    assert!(human.contains("assign_normal_map"));
    assert!(human.contains("bake_surface_normals"));
    assert!(human.contains("get_modeling_reference"));
}

#[test]
fn stale_schema_fixture_is_drift_without_missing_tools() {
    let report = run_diagnostic(&fixture("stale-schema.sh"), &fast_opts()).unwrap();
    assert!(
        report.missing_tools.is_empty(),
        "all fourteen tools advertised: {:#?}",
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
fn same_package_version_helpers_with_changed_schemas_are_distinguished() {
    let first = run_diagnostic(&fixture("identity-a.sh"), &fast_opts()).unwrap();
    let second = run_diagnostic(&fixture("identity-b.sh"), &fast_opts()).unwrap();
    assert_eq!(first.server_version.as_deref(), Some("0.1.0"));
    assert_eq!(second.server_version.as_deref(), Some("0.1.0"));
    let first_identity = first.helper_build_identity.as_ref().expect("identity a");
    let second_identity = second.helper_build_identity.as_ref().expect("identity b");
    assert_ne!(first_identity.build_id, second_identity.build_id);
    assert_ne!(
        first_identity.catalog_fingerprint,
        second_identity.catalog_fingerprint
    );
    assert_ne!(
        first.advertised_schema_fingerprint, second.advertised_schema_fingerprint,
        "constraint-only schema change changes the advertised fingerprint"
    );
    for report in [&first, &second] {
        assert_eq!(report.identity_status, "drift");
        assert!(report
            .identity_diagnostic
            .as_deref()
            .unwrap()
            .contains("catalog fingerprint"));
        assert!(!report.matches_expected());
        assert!(
            report
                .capability_mismatches
                .iter()
                .any(|mismatch| mismatch.kind == "catalog-fingerprint"),
            "identity drift is surfaced even when capability lists are long"
        );
        let human = format_human(report);
        assert!(human.contains("build identity: drift"));
        assert!(human.contains("helper catalog fingerprint:"));
    }
}

#[test]
fn legacy_helper_without_identity_metadata_has_clear_diagnostic() {
    let report = run_diagnostic(&fixture("legacy-identity-omitted.sh"), &fast_opts()).unwrap();
    assert_eq!(report.server_version.as_deref(), Some("0.1.0"));
    assert!(report.helper_build_identity.is_none());
    assert_eq!(report.identity_status, "missing");
    let diagnostic = report
        .identity_diagnostic
        .as_deref()
        .expect("legacy omission is explained");
    assert!(diagnostic.contains("initialize metadata omitted build identity"));
    let human = format_human(&report);
    assert!(human.contains("helper build: (not published)"));
    assert!(human.contains("build identity: missing"));
    assert!(human.contains("build identity diagnostic:"));
    assert!(!diagnostic.contains('/'), "diagnostic must not leak paths");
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
        [
            "assign_normal_map",
            "bake_surface_normals",
            "camera_view",
            "get_modeling_reference",
            "import_model",
            "insert_component",
            "new_project",
            "open_project",
            "save_project",
            "snapshot_project"
        ]
    );
    assert!(host.extra_in_host.is_empty());
}

#[test]
fn cli_binary_exit_codes_and_json_shape() {
    let diagnose = env!("CARGO_BIN_EXE_modler-mcp-diagnose");

    // Complete helper + four-name host list: exit 0, host-only missing.
    let out = Command::new(diagnose)
        .args(["--json", "--catalog-profile", "full"])
        .args(["--helper-arg", "--profile", "--helper-arg", "full"])
        .args(["--timeout-secs", "10", "--expected-schema-dir"])
        .arg(checkout_schema_dir())
        .args([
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
    assert_eq!(report["compatible"], true);
    assert_eq!(report["expectedSource"], "checkout");
    assert_eq!(report["identityStatus"], "match");
    assert_eq!(
        report["expectedCatalogFingerprint"],
        serde_json::json!(expected_catalog_fingerprint())
    );
    assert_eq!(
        report["helperBuildIdentity"]["catalogFingerprint"],
        serde_json::json!(expected_catalog_fingerprint())
    );
    assert_eq!(report["remediation"], Value::Null);
    assert!(
        report["expectedCapabilities"]["commandCount"]
            .as_u64()
            .unwrap()
            > 0
    );
    assert_eq!(
        report["expectedCapabilities"]["commandCount"],
        report["expectedCapabilities"]["commandTypes"]
            .as_array()
            .unwrap()
            .len() as u64
    );
    assert_eq!(
        report["host"]["missingFromHost"],
        serde_json::json!([
            "assign_normal_map",
            "bake_surface_normals",
            "camera_view",
            "get_modeling_reference",
            "import_model",
            "insert_component",
            "new_project",
            "open_project",
            "save_project",
            "snapshot_project"
        ])
    );
    assert_eq!(report["missingTools"], serde_json::json!([]));

    // Compact profile: the CLI passes the flag to the helper and selects the
    // compact expected contract.
    let out = Command::new(diagnose)
        .args([
            "--json",
            "--timeout-secs",
            "10",
            "--catalog-profile",
            "compact",
            "--helper-arg",
            "--profile",
            "--helper-arg",
            "compact",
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
    let compact_report: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(compact_report["expectedCatalogProfile"], "compact");
    assert_eq!(compact_report["schemaStatus"], "match");
    assert_eq!(compact_report["identityStatus"], "match");
    assert_eq!(compact_report["compatible"], true);
    assert_eq!(
        compact_report["expectedCatalogFingerprint"],
        serde_json::json!(modler_mcp::expected_catalog_fingerprint_for(
            modler_mcp::CatalogProfile::Compact
        ))
    );
    assert_eq!(
        compact_report["helperBuildIdentity"]["catalogProfile"],
        "compact"
    );

    // Four-tool fixture helper: drift, exit 1, with precise mismatches and
    // matching restage/restart instructions.
    let out = Command::new(diagnose)
        .args(["--json", "--catalog-profile", "full"])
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
        serde_json::json!([
            "assign_normal_map",
            "bake_surface_normals",
            "camera_view",
            "get_modeling_reference",
            "import_model",
            "insert_component",
            "new_project",
            "open_project",
            "save_project",
            "snapshot_project"
        ])
    );
    assert_eq!(report["compatible"], false);
    assert_eq!(
        report["capabilityMismatchesTruncated"],
        serde_json::json!(true),
        "121 missing commands exceed the bounded mismatch list"
    );
    assert_eq!(
        report["remediation"]["restageCommand"],
        "npm run desktop:stage-mcp -- --profile debug"
    );
    assert!(report["remediation"]["restartInstruction"]
        .as_str()
        .unwrap()
        .contains("opencode reload"));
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
