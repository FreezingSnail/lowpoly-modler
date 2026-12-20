//! Resolve the bundled stdio MCP command for the trusted app window.
//!
//! The helper is packaged next to the app executable by Tauri's `externalBin`
//! sidecar mechanism. Resolution therefore starts at the running executable
//! and checks its sibling, never the repository, the current directory, an
//! ambient `PATH` entry or a guessed `/Applications` location. Development
//! builds use the same sibling rule once `desktop:dev` has staged the debug
//! helper in Cargo's target directory.

use std::path::Path;
#[cfg(test)]
use std::path::PathBuf;

use modler_mcp::specialist::{self, SpecialistRole};
use modler_mcp::CatalogProfile;
use serde::Serialize;

/// Sidecar file name produced by Tauri from `binaries/modler-mcp-<triple>`.
pub const MCP_EXECUTABLE_NAME: &str = "modler-mcp";

/// MCP server entry name used by the in-app ACP session.
pub const ACP_SERVER_NAME: &str = "lowpoly-modler";

/// Environment variable that carries the one-use ACP attachment ticket.
pub const ACP_ATTACH_TICKET_ENV: &str = "MODLER_MCP_ATTACH_TICKET";

/// Environment variable selecting the sidecar catalog profile when no
/// `--profile` flag is supplied (`full` default or `compact`).
pub const MCP_CATALOG_PROFILE_ENV: &str = "MODLER_MCP_PROFILE";

/// Explicit argv for the in-app ACP session's compact catalog selection.
pub const COMPACT_PROFILE_ARGS: [&str; 2] = ["--profile", "compact"];

/// Verified helper default for the external full catalog selection: empty argv.
pub const FULL_PROFILE_DEFAULT_ARGS: [&str; 0] = [];

/// Explicit argv accepted by the helper for the full catalog selection.
pub const EXPLICIT_FULL_PROFILE_ARGS: [&str; 2] = ["--profile", "full"];

/// Closed workflow mode names surfaced by the setup capability summary.
pub const CAPABILITY_MODE_STANDARD: &str = "standard";
pub const CAPABILITY_MODE_GUIDED: &str = "staged-single-context";
pub const CAPABILITY_MODE_ROLE_FILTERED: &str = "role-filtered";
pub const CAPABILITY_MODE_ISOLATED: &str = "isolated-specialists";

/// Trusted configuration state for the setup capability summary.
pub const CAPABILITY_CONFIG_UNCONFIGURED: &str = "unconfigured";
pub const CAPABILITY_CONFIG_CONFIGURED: &str = "configured";
pub const CAPABILITY_CONFIG_INVALID: &str = "invalid";

/// Enforcement and writer-ownership labels surfaced before workers edit.
pub const ENFORCEMENT_NONE: &str = "none";
pub const ENFORCEMENT_GUIDANCE_ONLY: &str = "guidance-only";
pub const ENFORCEMENT_ROLE: &str = "role-enforced";
pub const ENFORCEMENT_HOST_ORCHESTRATED: &str = "host-orchestrated";
pub const WRITER_SINGLE_NATIVE_GRANT: &str = "single-native-grant";
pub const WRITER_ONE_DELEGATED: &str = "one-delegated-writer";
pub const WRITER_NO_AUTHORING_ROLE: &str = "no-authoring-writer";
pub const WRITER_HOST_COORDINATED: &str = "host-coordinated-one-writer";

/// One bounded role row of the capability matrix. No filesystem path or
/// credential is ever included.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpRoleCapability {
    pub role: String,
    pub read_only: bool,
    pub authoring: bool,
    pub export_authorized: bool,
    pub allowed_tools: Vec<String>,
    pub allowed_command_count: usize,
    pub authoring_paths: Vec<String>,
    pub role_guidance: String,
}

/// Static bounded configuration error (never echoes paths, values or data).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpCapabilityError {
    pub code: String,
    pub message: String,
}

/// Verified diagnostic identity for one catalog profile and startup argv.
/// Bounded static labels only; never contains filesystem paths or credentials.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpCatalogIdentity {
    pub catalog_profile: String,
    pub base_tool_count: usize,
    pub catalog_fingerprint: String,
    pub profile_args: Vec<String>,
}

/// Return the verified helper argv selecting one catalog profile. Full keeps
/// the released empty default argv; compact adds explicit `--profile compact`.
pub fn profile_args(profile: CatalogProfile) -> Vec<String> {
    match profile {
        CatalogProfile::Full => Vec::new(),
        CatalogProfile::Compact => COMPACT_PROFILE_ARGS
            .iter()
            .map(|arg| (*arg).to_owned())
            .collect(),
    }
}

/// Static expected diagnostic identities for both catalog profiles.
pub fn catalog_identities() -> Vec<McpCatalogIdentity> {
    [CatalogProfile::Full, CatalogProfile::Compact]
        .iter()
        .map(|profile| McpCatalogIdentity {
            catalog_profile: profile.as_str().to_owned(),
            base_tool_count: profile.tool_names().len(),
            catalog_fingerprint: catalog_fingerprint_for(*profile),
            profile_args: profile_args(*profile),
        })
        .collect()
}

fn catalog_fingerprint_for(profile: CatalogProfile) -> String {
    modler_mcp::expected_catalog_fingerprint_for(profile)
}

/// Read-only capability summary for one helper/session setup. This is derived
/// from the existing specialist capability matrix and ACP trust checks; it
/// exposes only bounded static labels, tools and roles (never config paths,
/// credentials, tokens, transcripts or model text).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpCapabilities {
    pub catalog_profile: String,
    pub base_tool_count: usize,
    pub catalog_fingerprint: String,
    pub catalog_identities: Vec<McpCatalogIdentity>,
    pub advertised_tools: Vec<String>,
    pub specialist_tools: Vec<String>,
    pub mode: String,
    pub configuration: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    pub role_configured: bool,
    pub read_only: bool,
    pub enforcement: String,
    pub review_available: bool,
    pub writer_ownership: String,
    pub requires_host_orchestration: bool,
    pub single_session_launchable: bool,
    pub absent_roles: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub config_error: Option<McpCapabilityError>,
    pub capability_matrix: Vec<McpRoleCapability>,
}

fn capability_matrix() -> Vec<McpRoleCapability> {
    specialist::role_capabilities()
        .iter()
        .map(|capability| McpRoleCapability {
            role: capability.role.as_str().to_owned(),
            read_only: capability.read_only,
            authoring: capability.authoring,
            export_authorized: capability.export_authorized,
            allowed_tools: capability
                .tools
                .iter()
                .map(|name| (*name).to_owned())
                .collect(),
            allowed_command_count: capability.commands.len(),
            authoring_paths: capability
                .authoring_paths
                .iter()
                .map(|name| (*name).to_owned())
                .collect(),
            role_guidance: specialist::role_guidance(capability.role).to_owned(),
        })
        .collect()
}

fn all_role_names() -> Vec<String> {
    SpecialistRole::all()
        .iter()
        .map(|role| role.as_str().to_owned())
        .collect()
}

fn specialist_tool_names() -> Vec<String> {
    specialist::SPECIALIST_TOOL_NAMES
        .iter()
        .map(|name| (*name).to_owned())
        .collect()
}

fn base_tool_names(profile: CatalogProfile) -> Vec<String> {
    profile
        .tool_names()
        .iter()
        .map(|name| (*name).to_owned())
        .collect()
}

fn role_advertised_tools(profile: CatalogProfile, role: SpecialistRole) -> Vec<String> {
    let capability = specialist::role_capability(role);
    let mut names: Vec<String> = match profile {
        CatalogProfile::Compact => profile
            .tool_names()
            .iter()
            .filter(|name| capability.tools.contains(name))
            .map(|name| (*name).to_owned())
            .collect(),
        // Full-profile role sessions keep the released 13-tool base catalog
        // unfiltered; compact discovery is the role-narrowed view.
        CatalogProfile::Full => base_tool_names(profile),
    };
    names.extend(specialist_tool_names());
    names
}

impl McpCapabilities {
    /// Ordinary unconfigured full/compact helper setup.
    pub fn standard(profile: CatalogProfile) -> Self {
        Self {
            catalog_profile: profile.as_str().to_owned(),
            base_tool_count: profile.tool_names().len(),
            catalog_fingerprint: catalog_fingerprint_for(profile),
            catalog_identities: catalog_identities(),
            advertised_tools: base_tool_names(profile),
            specialist_tools: Vec::new(),
            mode: CAPABILITY_MODE_STANDARD.to_owned(),
            configuration: CAPABILITY_CONFIG_UNCONFIGURED.to_owned(),
            role: None,
            role_configured: false,
            read_only: false,
            enforcement: ENFORCEMENT_NONE.to_owned(),
            review_available: false,
            writer_ownership: WRITER_SINGLE_NATIVE_GRANT.to_owned(),
            requires_host_orchestration: false,
            single_session_launchable: true,
            absent_roles: all_role_names(),
            config_error: None,
            capability_matrix: capability_matrix(),
        }
    }

    /// Guided single-context (mode B): trusted brief, no top-level role.
    pub fn guided(profile: CatalogProfile) -> Self {
        let mut advertised = base_tool_names(profile);
        let specialist_tools = specialist_tool_names();
        advertised.extend(specialist_tools.iter().cloned());
        Self {
            catalog_profile: profile.as_str().to_owned(),
            base_tool_count: profile.tool_names().len(),
            catalog_fingerprint: catalog_fingerprint_for(profile),
            catalog_identities: catalog_identities(),
            advertised_tools: advertised,
            specialist_tools,
            mode: CAPABILITY_MODE_GUIDED.to_owned(),
            configuration: CAPABILITY_CONFIG_CONFIGURED.to_owned(),
            role: None,
            role_configured: false,
            read_only: false,
            enforcement: ENFORCEMENT_GUIDANCE_ONLY.to_owned(),
            review_available: true,
            writer_ownership: WRITER_SINGLE_NATIVE_GRANT.to_owned(),
            requires_host_orchestration: false,
            single_session_launchable: true,
            absent_roles: all_role_names(),
            config_error: None,
            capability_matrix: capability_matrix(),
        }
    }

    /// Explicit trusted-config role-filtered session.
    pub fn role_filtered(profile: CatalogProfile, role: SpecialistRole) -> Self {
        let capability = specialist::role_capability(role);
        let writer_ownership = if capability.read_only {
            WRITER_NO_AUTHORING_ROLE
        } else if capability.authoring {
            WRITER_ONE_DELEGATED
        } else {
            WRITER_NO_AUTHORING_ROLE
        };
        Self {
            catalog_profile: profile.as_str().to_owned(),
            base_tool_count: profile.tool_names().len(),
            catalog_fingerprint: catalog_fingerprint_for(profile),
            catalog_identities: catalog_identities(),
            advertised_tools: role_advertised_tools(profile, role),
            specialist_tools: specialist_tool_names(),
            mode: CAPABILITY_MODE_ROLE_FILTERED.to_owned(),
            configuration: CAPABILITY_CONFIG_CONFIGURED.to_owned(),
            role: Some(role.as_str().to_owned()),
            role_configured: true,
            read_only: capability.read_only,
            enforcement: ENFORCEMENT_ROLE.to_owned(),
            review_available: true,
            writer_ownership: writer_ownership.to_owned(),
            requires_host_orchestration: false,
            single_session_launchable: true,
            absent_roles: SpecialistRole::all()
                .iter()
                .filter(|candidate| **candidate != role)
                .map(|candidate| candidate.as_str().to_owned())
                .collect(),
            config_error: None,
            capability_matrix: capability_matrix(),
        }
    }

    /// Isolated specialist host orchestration (mode C). A single ACP/helper
    /// session is never launched with this configuration.
    pub fn isolated(profile: CatalogProfile) -> Self {
        Self {
            catalog_profile: profile.as_str().to_owned(),
            base_tool_count: profile.tool_names().len(),
            catalog_fingerprint: catalog_fingerprint_for(profile),
            catalog_identities: catalog_identities(),
            advertised_tools: Vec::new(),
            specialist_tools: specialist_tool_names(),
            mode: CAPABILITY_MODE_ISOLATED.to_owned(),
            configuration: CAPABILITY_CONFIG_CONFIGURED.to_owned(),
            role: None,
            role_configured: false,
            read_only: false,
            enforcement: ENFORCEMENT_HOST_ORCHESTRATED.to_owned(),
            review_available: true,
            writer_ownership: WRITER_HOST_COORDINATED.to_owned(),
            requires_host_orchestration: true,
            single_session_launchable: false,
            absent_roles: Vec::new(),
            config_error: None,
            capability_matrix: capability_matrix(),
        }
    }

    /// Invalid trusted configuration fails closed before any session launches.
    pub fn invalid(profile: CatalogProfile, code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            catalog_profile: profile.as_str().to_owned(),
            base_tool_count: profile.tool_names().len(),
            catalog_fingerprint: catalog_fingerprint_for(profile),
            catalog_identities: catalog_identities(),
            advertised_tools: Vec::new(),
            specialist_tools: Vec::new(),
            mode: CAPABILITY_MODE_STANDARD.to_owned(),
            configuration: CAPABILITY_CONFIG_INVALID.to_owned(),
            role: None,
            role_configured: false,
            read_only: false,
            enforcement: ENFORCEMENT_NONE.to_owned(),
            review_available: false,
            writer_ownership: WRITER_SINGLE_NATIVE_GRANT.to_owned(),
            requires_host_orchestration: false,
            single_session_launchable: false,
            absent_roles: all_role_names(),
            config_error: Some(McpCapabilityError {
                code: code.into(),
                message: message.into(),
            }),
            capability_matrix: capability_matrix(),
        }
    }
}

/// Read-only capability summary for the external OpenCode setup command
/// (`mcp_setup_command`): the full default catalog, unconfigured standard mode.
#[tauri::command]
pub fn mcp_setup_capabilities() -> McpCapabilities {
    McpCapabilities::standard(CatalogProfile::Full)
}

/// Result handed to the frontend for OpenCode configuration.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum McpSetupResult {
    /// A verified sibling executable and the argv array to launch it.
    #[serde(rename_all = "camelCase")]
    Ready {
        executable: String,
        args: Vec<String>,
        development: bool,
    },
    /// No packaged helper is available in this build state.
    #[serde(rename_all = "camelCase")]
    Unavailable {
        code: String,
        message: String,
        development: bool,
    },
}

impl McpSetupResult {
    fn unavailable(code: &str, message: impl Into<String>, development: bool) -> Self {
        Self::Unavailable {
            code: code.to_owned(),
            message: message.into(),
            development,
        }
    }
}

/// Return the setup command for the current process (full catalog default,
/// unchanged argv).
#[tauri::command]
pub fn mcp_setup_command() -> McpSetupResult {
    mcp_setup_command_for_profile(CatalogProfile::Full)
}

/// Return the setup command for an explicit external full or compact catalog
/// selection. Full preserves the released empty default argv (`--profile full`
/// is also accepted by the helper); compact uses verified `--profile compact`.
pub fn mcp_setup_command_for_profile(profile: CatalogProfile) -> McpSetupResult {
    let development = cfg!(debug_assertions);
    match std::env::current_exe() {
        Ok(executable) => resolve_from_current_exe_for_profile(
            &executable,
            development,
            profile,
        ),
        Err(error) => McpSetupResult::unavailable(
            "mcp-executable-unknown",
            format!("The running app executable could not be resolved: {error}"),
            development,
        ),
    }
}

/// Return the setup command used by an in-app ACP session. It selects the
/// compact catalog explicitly with `--profile compact`; the external setup
/// panel keeps the full default (empty argv) unless the user selects compact.
pub fn mcp_setup_compact_command() -> McpSetupResult {
    mcp_setup_command_for_profile(CatalogProfile::Compact)
}

/// Resolve the sidecar from an app executable path with the verified argv for
/// one catalog profile, preserving the full default empty argv.
pub fn resolve_from_current_exe_for_profile(
    executable: &Path,
    development: bool,
    profile: CatalogProfile,
) -> McpSetupResult {
    resolve_from_current_exe_with_args(executable, development, profile_args(profile))
}

/// Resolve the sidecar from an app executable path with explicit argv while
/// keeping any specialist flags in place.
pub fn resolve_from_current_exe_with_profile_args(
    executable: &Path,
    development: bool,
    profile: CatalogProfile,
    existing_args: &[String],
) -> McpSetupResult {
    let mut args: Vec<String> = existing_args.to_vec();
    args = merge_profile_args(args, profile);
    resolve_from_current_exe_with_args(executable, development, args)
}

/// Preserve every existing specialist flag/value while replacing any existing
/// catalog profile flag with the verified argv for the selected profile.
pub fn merge_profile_args(existing: Vec<String>, profile: CatalogProfile) -> Vec<String> {
    let mut preserved = Vec::new();
    let mut index = 0;
    while index < existing.len() {
        let arg = &existing[index];
        if arg == "--profile" {
            index += 2;
            continue;
        }
        if arg.starts_with("--profile=") {
            index += 1;
            continue;
        }
        preserved.push(arg.clone());
        if arg == "--specialist-config" && index + 1 < existing.len() {
            preserved.push(existing[index + 1].clone());
            index += 2;
            continue;
        }
        index += 1;
    }
    preserved.extend(profile_args(profile));
    preserved
}

/// Resolve the sidecar from an app executable path with the full default argv.
///
/// This is split from the Tauri command so tests can exercise paths with
/// spaces and missing helpers without changing the running process.
pub fn resolve_from_current_exe(executable: &Path, development: bool) -> McpSetupResult {
    resolve_from_current_exe_for_profile(executable, development, CatalogProfile::Full)
}

fn resolve_from_current_exe_with_args(
    executable: &Path,
    development: bool,
    args: Vec<String>,
) -> McpSetupResult {
    let Some(directory) = executable.parent() else {
        return McpSetupResult::unavailable(
            "mcp-sidecar-missing",
            "The running app executable has no parent directory.",
            development,
        );
    };
    let candidate = directory.join(MCP_EXECUTABLE_NAME);
    match verify_executable(&candidate) {
        Ok(()) => McpSetupResult::Ready {
            executable: candidate.to_string_lossy().into_owned(),
            args,
            development,
        },
        Err(message) => McpSetupResult::unavailable("mcp-sidecar-missing", message, development),
    }
}

fn verify_executable(path: &Path) -> Result<(), String> {
    let metadata = std::fs::metadata(path).map_err(|error| {
        format!(
            "The bundled MCP helper was not found next to the app executable at {}: {error}",
            path.display()
        )
    })?;
    if !metadata.is_file() {
        return Err(format!(
            "The bundled MCP helper at {} is not a regular file.",
            path.display()
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if metadata.permissions().mode() & 0o111 == 0 {
            return Err(format!(
                "The bundled MCP helper at {} is not executable.",
                path.display()
            ));
        }
    }
    Ok(())
}

/// Test-only helper so unit tests can build realistic sibling paths.
#[cfg(test)]
fn fixture_executable(dir: &Path) -> PathBuf {
    dir.join("Lowpoly Modler")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::PermissionsExt;
    use std::sync::atomic::{AtomicU64, Ordering};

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
                .join("mcp-setup-tests")
                .join(id);
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }

        fn write(&self, name: &str, mode: u32) -> PathBuf {
            let path = self.0.join(name);
            fs::write(&path, b"#!/bin/sh\nexit 0\n").unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(mode)).unwrap();
            path
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn resolves_space_preserving_sibling_with_empty_args() {
        let dir = TestDir::new("path with spaces");
        let app = fixture_executable(&dir.0);
        fs::write(&app, b"app").unwrap();
        dir.write(MCP_EXECUTABLE_NAME, 0o755);

        let result = resolve_from_current_exe(&app, false);
        let McpSetupResult::Ready {
            executable,
            args,
            development,
        } = result
        else {
            panic!("expected a ready setup command");
        };
        assert_eq!(
            executable,
            dir.0.join(MCP_EXECUTABLE_NAME).to_string_lossy()
        );
        assert!(
            executable.contains("path with spaces"),
            "the executable stays one path string: {executable}"
        );
        assert!(args.is_empty(), "the helper takes no arguments");
        assert!(!development);
    }

    #[test]
    fn compact_profile_adds_explicit_flag_args() {
        let dir = TestDir::new("compact args");
        let app = fixture_executable(&dir.0);
        fs::write(&app, b"app").unwrap();
        dir.write(MCP_EXECUTABLE_NAME, 0o755);

        let result = resolve_from_current_exe_with_args(
            &app,
            false,
            COMPACT_PROFILE_ARGS.iter().map(|arg| (*arg).to_owned()).collect(),
        );
        let McpSetupResult::Ready {
            executable, args, ..
        } = result
        else {
            panic!("expected a ready compact setup command");
        };
        assert_eq!(
            executable,
            dir.0.join(MCP_EXECUTABLE_NAME).to_string_lossy()
        );
        assert_eq!(args, vec!["--profile".to_owned(), "compact".to_owned()]);
        assert_eq!(COMPACT_PROFILE_ARGS, ["--profile", "compact"]);
        assert_eq!(MCP_CATALOG_PROFILE_ENV, "MODLER_MCP_PROFILE");
    }

    #[test]
    fn explicit_full_and_compact_examples_preserve_defaults_and_named_argv() {
        let dir = TestDir::new("external profile examples");
        let app = fixture_executable(&dir.0);
        fs::write(&app, b"app").unwrap();
        dir.write(MCP_EXECUTABLE_NAME, 0o755);

        let full = resolve_from_current_exe_for_profile(&app, false, CatalogProfile::Full);
        let McpSetupResult::Ready {
            executable,
            args,
            development,
        } = full
        else {
            panic!("expected a ready full setup command");
        };
        assert_eq!(
            executable,
            dir.0.join(MCP_EXECUTABLE_NAME).to_string_lossy()
        );
        assert!(executable.contains("external profile examples"));
        assert!(args.is_empty(), "full external default keeps empty argv");
        assert_eq!(args, profile_args(CatalogProfile::Full));
        assert_eq!(FULL_PROFILE_DEFAULT_ARGS.len(), 0);
        assert!(!development);

        let compact =
            resolve_from_current_exe_for_profile(&app, false, CatalogProfile::Compact);
        let McpSetupResult::Ready {
            executable: compact_executable,
            args: compact_args,
            ..
        } = compact
        else {
            panic!("expected a ready compact setup command");
        };
        assert_eq!(compact_executable, executable);
        assert_eq!(
            compact_args,
            vec!["--profile".to_owned(), "compact".to_owned()]
        );
        assert_eq!(compact_args, profile_args(CatalogProfile::Compact));
        assert_eq!(EXPLICIT_FULL_PROFILE_ARGS, ["--profile", "full"]);
    }

    #[test]
    fn profile_merging_preserves_specialist_flags_and_replaces_profile_flag() {
        let existing = vec![
            "--specialist-config".to_owned(),
            "/trusted/role config with spaces.json".to_owned(),
            "--profile=compact".to_owned(),
            "--profile".to_owned(),
            "full".to_owned(),
            "--flag with space".to_owned(),
        ];
        let compact = merge_profile_args(existing.clone(), CatalogProfile::Compact);
        assert_eq!(
            compact,
            vec![
                "--specialist-config".to_owned(),
                "/trusted/role config with spaces.json".to_owned(),
                "--flag with space".to_owned(),
                "--profile".to_owned(),
                "compact".to_owned(),
            ]
        );
        let full = merge_profile_args(existing, CatalogProfile::Full);
        assert_eq!(
            full,
            vec![
                "--specialist-config".to_owned(),
                "/trusted/role config with spaces.json".to_owned(),
                "--flag with space".to_owned(),
            ]
        );
        assert_eq!(
            merge_profile_args(
                vec!["--specialist-config=/trusted/guided config.json".to_owned()],
                CatalogProfile::Compact
            ),
            vec![
                "--specialist-config=/trusted/guided config.json".to_owned(),
                "--profile".to_owned(),
                "compact".to_owned(),
            ]
        );
    }

    #[test]
    fn catalog_identities_match_named_profiles_tools_and_fingerprints() {
        let identities = catalog_identities();
        assert_eq!(identities.len(), 2);
        let full = &identities[0];
        let compact = &identities[1];
        assert_eq!(full.catalog_profile, "full");
        assert_eq!(full.base_tool_count, 13);
        assert_eq!(
            full.catalog_fingerprint,
            modler_mcp::expected_catalog_fingerprint_for(CatalogProfile::Full)
        );
        assert!(full.profile_args.is_empty());
        assert_eq!(compact.catalog_profile, "compact");
        assert_eq!(compact.base_tool_count, 21);
        assert_eq!(
            compact.catalog_fingerprint,
            modler_mcp::expected_catalog_fingerprint_for(CatalogProfile::Compact)
        );
        assert_eq!(
            compact.profile_args,
            vec!["--profile".to_owned(), "compact".to_owned()]
        );
        assert_ne!(full.catalog_fingerprint, compact.catalog_fingerprint);

        let full_caps = McpCapabilities::standard(CatalogProfile::Full);
        let compact_caps = McpCapabilities::standard(CatalogProfile::Compact);
        assert_eq!(full_caps.catalog_fingerprint, full.catalog_fingerprint);
        assert_eq!(compact_caps.catalog_fingerprint, compact.catalog_fingerprint);
        assert_eq!(full_caps.catalog_identities, identities);
        assert_eq!(compact_caps.catalog_identities, identities);

        // A helper launched with the wrong profile reports a distinct
        // catalogProfile and catalogFingerprint diagnostic identity.
        let wrong_identity =
            modler_mcp::embedded_build_identity_for(CatalogProfile::Full);
        let expected_compact =
            modler_mcp::embedded_build_identity_for(CatalogProfile::Compact);
        assert_ne!(wrong_identity.catalog_profile, "compact");
        assert_ne!(
            wrong_identity.catalog_fingerprint,
            expected_compact.catalog_fingerprint
        );
    }

    #[test]
    fn serializes_a_ready_command_as_status_and_argv() {
        let dir = TestDir::new("serialized");
        let app = fixture_executable(&dir.0);
        fs::write(&app, b"app").unwrap();
        dir.write(MCP_EXECUTABLE_NAME, 0o755);

        let value = serde_json::to_value(resolve_from_current_exe(&app, false)).unwrap();
        assert_eq!(value["status"], "ready");
        assert_eq!(value["args"], serde_json::json!([]));
        assert_eq!(value["development"], false);
        assert!(value["executable"]
            .as_str()
            .unwrap()
            .ends_with("/modler-mcp"));
    }

    #[test]
    fn reports_development_state_without_a_helper() {
        let dir = TestDir::new("dev missing");
        let app = fixture_executable(&dir.0);
        fs::write(&app, b"app").unwrap();

        let result = resolve_from_current_exe(&app, true);
        let McpSetupResult::Unavailable {
            code,
            message,
            development,
        } = result
        else {
            panic!("expected an unavailable result");
        };
        assert_eq!(code, "mcp-sidecar-missing");
        assert!(message.contains(MCP_EXECUTABLE_NAME));
        assert!(development);
    }

    #[test]
    fn rejects_non_executable_sibling() {
        let dir = TestDir::new("not executable");
        let app = fixture_executable(&dir.0);
        fs::write(&app, b"app").unwrap();
        dir.write(MCP_EXECUTABLE_NAME, 0o644);

        let result = resolve_from_current_exe(&app, false);
        let McpSetupResult::Unavailable { code, message, .. } = result else {
            panic!("expected an unavailable result");
        };
        assert_eq!(code, "mcp-sidecar-missing");
        assert!(message.contains("not executable"));
    }

    #[test]
    fn rejects_directory_in_place_of_helper() {
        let dir = TestDir::new("directory");
        let app = fixture_executable(&dir.0);
        fs::write(&app, b"app").unwrap();
        fs::create_dir(dir.0.join(MCP_EXECUTABLE_NAME)).unwrap();

        let result = resolve_from_current_exe(&app, false);
        assert!(matches!(result, McpSetupResult::Unavailable { .. }));
    }

    #[test]
    fn setup_capability_command_reports_standard_full_defaults() {
        let capabilities = mcp_setup_capabilities();
        assert_eq!(capabilities.catalog_profile, "full");
        assert_eq!(capabilities.base_tool_count, 13);
        assert_eq!(
            capabilities.catalog_fingerprint,
            modler_mcp::expected_catalog_fingerprint_for(CatalogProfile::Full)
        );
        assert_eq!(capabilities.catalog_identities.len(), 2);
        assert_eq!(
            capabilities.advertised_tools,
            modler_mcp::CatalogProfile::Full
                .tool_names()
                .iter()
                .map(|name| (*name).to_owned())
                .collect::<Vec<_>>()
        );
        assert!(capabilities.advertised_tools.contains(&"inspect_scene".to_owned()));
        assert_eq!(capabilities.mode, CAPABILITY_MODE_STANDARD);
        assert_eq!(capabilities.configuration, CAPABILITY_CONFIG_UNCONFIGURED);
        assert!(!capabilities.role_configured);
        assert!(capabilities.role.is_none());
        assert_eq!(capabilities.enforcement, ENFORCEMENT_NONE);
        assert!(!capabilities.review_available);
        assert_eq!(capabilities.writer_ownership, WRITER_SINGLE_NATIVE_GRANT);
        assert!(!capabilities.requires_host_orchestration);
        assert!(capabilities.single_session_launchable);
        assert_eq!(
            capabilities.absent_roles,
            vec![
                "director",
                "blockout",
                "geometry",
                "surface",
                "animation",
                "cinematographer",
                "reviewer"
            ]
        );
        assert!(capabilities.specialist_tools.is_empty());
        assert_eq!(capabilities.capability_matrix.len(), 7);
        assert!(capabilities.config_error.is_none());
    }

    #[test]
    fn compact_standard_matrix_preserves_21_base_tools() {
        let capabilities = McpCapabilities::standard(CatalogProfile::Compact);
        assert_eq!(capabilities.catalog_profile, "compact");
        assert_eq!(capabilities.base_tool_count, 21);
        assert_eq!(
            capabilities.catalog_fingerprint,
            modler_mcp::expected_catalog_fingerprint_for(CatalogProfile::Compact)
        );
        assert_eq!(capabilities.advertised_tools.len(), 21);
        assert!(capabilities.advertised_tools.contains(&"review_model".to_owned()));
        assert!(capabilities.specialist_tools.is_empty());
        assert_eq!(capabilities.mode, CAPABILITY_MODE_STANDARD);
        assert_eq!(capabilities.writer_ownership, WRITER_SINGLE_NATIVE_GRANT);
        assert!(!capabilities.review_available);
    }

    #[test]
    fn guided_capabilities_expose_review_and_guidance_only() {
        let capabilities = McpCapabilities::guided(CatalogProfile::Compact);
        assert_eq!(capabilities.mode, CAPABILITY_MODE_GUIDED);
        assert_eq!(capabilities.configuration, CAPABILITY_CONFIG_CONFIGURED);
        assert!(!capabilities.role_configured);
        assert!(capabilities.role.is_none());
        assert_eq!(capabilities.enforcement, ENFORCEMENT_GUIDANCE_ONLY);
        assert!(capabilities.review_available);
        assert_eq!(capabilities.writer_ownership, WRITER_SINGLE_NATIVE_GRANT);
        assert!(capabilities.single_session_launchable);
        assert_eq!(capabilities.advertised_tools.len(), 21 + 4);
        assert_eq!(capabilities.specialist_tools.len(), 4);
        for name in [
            "specialist_brief",
            "specialist_handoff",
            "specialist_resume",
            "specialist_review",
        ] {
            assert!(capabilities.specialist_tools.contains(&name.to_owned()));
        }
        assert_eq!(capabilities.absent_roles.len(), 7);
    }

    #[test]
    fn restricted_role_capabilities_narrow_compact_and_keep_writer_ownership() {
        let animation =
            McpCapabilities::role_filtered(CatalogProfile::Compact, SpecialistRole::Animation);
        assert_eq!(animation.mode, CAPABILITY_MODE_ROLE_FILTERED);
        assert_eq!(animation.role.as_deref(), Some("animation"));
        assert!(animation.role_configured);
        assert_eq!(animation.enforcement, ENFORCEMENT_ROLE);
        assert!(animation.review_available);
        assert!(!animation.read_only);
        assert_eq!(animation.writer_ownership, WRITER_ONE_DELEGATED);
        assert_eq!(
            animation.advertised_tools,
            specialist::advertised_tools_for_role(
                SpecialistRole::Animation,
                CatalogProfile::Compact
            )
        );
        assert!(!animation.advertised_tools.contains(&"style_parts".to_owned()));
        assert!(animation.advertised_tools.contains(&"specialist_review".to_owned()));
        assert!(animation.absent_roles.contains(&"geometry".to_owned()));
        assert!(!animation.absent_roles.contains(&"animation".to_owned()));

        let reviewer =
            McpCapabilities::role_filtered(CatalogProfile::Full, SpecialistRole::Reviewer);
        assert!(reviewer.read_only);
        assert_eq!(reviewer.writer_ownership, WRITER_NO_AUTHORING_ROLE);
        assert_eq!(reviewer.base_tool_count, 13);
        assert_eq!(reviewer.advertised_tools.len(), 13 + 4);
        assert_eq!(reviewer.role.as_deref(), Some("reviewer"));

        let camera = McpCapabilities::role_filtered(
            CatalogProfile::Compact,
            SpecialistRole::Cinematographer,
        );
        assert_eq!(camera.mode, CAPABILITY_MODE_ROLE_FILTERED);
        assert_eq!(camera.role.as_deref(), Some("cinematographer"));
        assert!(camera.role_configured);
        assert_eq!(camera.enforcement, ENFORCEMENT_ROLE);
        assert!(!camera.read_only);
        assert_eq!(camera.writer_ownership, WRITER_ONE_DELEGATED);
        assert!(camera.review_available);
        assert_eq!(
            camera.advertised_tools,
            specialist::advertised_tools_for_role(
                SpecialistRole::Cinematographer,
                CatalogProfile::Compact
            )
        );
        assert!(camera.advertised_tools.contains(&"apply_edits".to_owned()));
        assert!(camera.advertised_tools.contains(&"render_preview".to_owned()));
        assert!(!camera.advertised_tools.contains(&"export_scene".to_owned()));
        assert!(!camera.advertised_tools.contains(&"save_project".to_owned()));
        assert!(!camera.advertised_tools.contains(&"style_parts".to_owned()));
        assert!(camera.absent_roles.contains(&"animation".to_owned()));
        assert!(!camera.absent_roles.contains(&"cinematographer".to_owned()));
        let row = camera
            .capability_matrix
            .iter()
            .find(|row| row.role == "cinematographer")
            .expect("cinematographer matrix row");
        assert_eq!(row.allowed_command_count, 7);
        assert!(!row.export_authorized);
        assert!(row.authoring);
    }

    #[test]
    fn isolated_capabilities_require_host_orchestration_and_refuse_single_launch() {
        let capabilities = McpCapabilities::isolated(CatalogProfile::Compact);
        assert_eq!(capabilities.mode, CAPABILITY_MODE_ISOLATED);
        assert_eq!(capabilities.configuration, CAPABILITY_CONFIG_CONFIGURED);
        assert_eq!(
            capabilities.enforcement,
            ENFORCEMENT_HOST_ORCHESTRATED
        );
        assert!(capabilities.review_available);
        assert_eq!(
            capabilities.writer_ownership,
            WRITER_HOST_COORDINATED
        );
        assert!(capabilities.requires_host_orchestration);
        assert!(!capabilities.single_session_launchable);
        assert!(capabilities.advertised_tools.is_empty());
        assert_eq!(capabilities.specialist_tools.len(), 4);
        assert!(capabilities.absent_roles.is_empty());
        assert_eq!(capabilities.catalog_profile, "compact");
    }

    #[test]
    fn invalid_config_capabilities_fail_closed_without_echoing_data() {
        let capabilities = McpCapabilities::invalid(
            CatalogProfile::Compact,
            "invalid_specialist_config",
            "The trusted specialist configuration is missing, invalid or contains unsupported fields.",
        );
        assert_eq!(capabilities.configuration, CAPABILITY_CONFIG_INVALID);
        assert_eq!(capabilities.mode, CAPABILITY_MODE_STANDARD);
        assert_eq!(capabilities.enforcement, ENFORCEMENT_NONE);
        assert!(!capabilities.single_session_launchable);
        assert!(!capabilities.review_available);
        assert!(capabilities.advertised_tools.is_empty());
        assert_eq!(capabilities.absent_roles.len(), 7);
        let error = capabilities.config_error.as_ref().expect("config error");
        assert_eq!(error.code, "invalid_specialist_config");
        let serialized = serde_json::to_string(&capabilities).unwrap();
        for forbidden in [
            "credentials",
            "token",
            "secret",
            "specialist-config.json",
            "/Users/",
            "/private/",
            "api_key",
            "authorization\":\"Bearer",
        ] {
            assert!(
                !serialized.to_ascii_lowercase().contains(&forbidden.to_ascii_lowercase()),
                "capabilities leaked {forbidden}: {serialized}"
            );
        }
    }

    #[test]
    fn capabilities_serialize_without_paths_credentials_or_config_values() {
        let dir = TestDir::new("cap summary");
        let app = fixture_executable(&dir.0);
        fs::write(&app, b"app").unwrap();
        dir.write(MCP_EXECUTABLE_NAME, 0o755);
        let setup = resolve_from_current_exe(&app, false);
        let McpSetupResult::Ready { executable, .. } = setup else {
            panic!("expected ready setup");
        };
        assert!(executable.contains("cap summary"));
        for capabilities in [
            mcp_setup_capabilities(),
            McpCapabilities::standard(CatalogProfile::Compact),
            McpCapabilities::guided(CatalogProfile::Compact),
            McpCapabilities::role_filtered(CatalogProfile::Compact, SpecialistRole::Geometry),
            McpCapabilities::isolated(CatalogProfile::Compact),
        ] {
            let serialized = serde_json::to_string(&capabilities).unwrap();
            assert!(!serialized.contains(&dir.0.to_string_lossy().to_string()));
            assert!(!serialized.contains("specialist-config.json"));
            assert!(!serialized.to_ascii_lowercase().contains("credentials"));
            assert!(!serialized.to_ascii_lowercase().contains("transcript"));
            assert!(!serialized.contains("api_key"));
            for row in &capabilities.capability_matrix {
                assert!(!row.allowed_tools.is_empty());
                assert!(!row.role_guidance.is_empty());
            }
        }
    }
}
