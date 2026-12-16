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
    let development = cfg!(debug_assertions);
    match std::env::current_exe() {
        Ok(executable) => resolve_from_current_exe(&executable, development),
        Err(error) => McpSetupResult::unavailable(
            "mcp-executable-unknown",
            format!("The running app executable could not be resolved: {error}"),
            development,
        ),
    }
}

/// Return the setup command used by an in-app ACP session. It selects the
/// compact catalog explicitly with `--profile compact`; the external setup
/// panel keeps the full default (`mcp_setup_command`).
pub fn mcp_setup_compact_command() -> McpSetupResult {
    let development = cfg!(debug_assertions);
    match std::env::current_exe() {
        Ok(executable) => resolve_from_current_exe_with_args(
            &executable,
            development,
            COMPACT_PROFILE_ARGS.iter().map(|arg| (*arg).to_owned()).collect(),
        ),
        Err(error) => McpSetupResult::unavailable(
            "mcp-executable-unknown",
            format!("The running app executable could not be resolved: {error}"),
            development,
        ),
    }
}

/// Resolve the sidecar from an app executable path with the full default argv.
///
/// This is split from the Tauri command so tests can exercise paths with
/// spaces and missing helpers without changing the running process.
pub fn resolve_from_current_exe(executable: &Path, development: bool) -> McpSetupResult {
    resolve_from_current_exe_with_args(executable, development, Vec::new())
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
}
