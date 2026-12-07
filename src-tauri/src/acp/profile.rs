//! Local agent profiles and their persisted executable selection.
//!
//! A profile is trusted host configuration: a local id, display name, exact
//! executable path and argument vector. Nothing received from a prompt, a
//! remote event or the agent may change it. The profile store persists only
//! the selected absolute executable; credentials stay with the harness.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::AcpError;

/// The only profile shipped in this ticket.
pub const OPENCODE_PROFILE_ID: &str = "opencode";

/// A trusted local launch profile.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentProfile {
    pub id: String,
    pub display_name: String,
    /// Absolute path to the exact executable. Never a shell command.
    pub executable: PathBuf,
    /// Argument vector passed verbatim to the executable.
    pub args: Vec<String>,
}

impl AgentProfile {
    pub fn opencode(executable: PathBuf) -> Self {
        Self {
            id: OPENCODE_PROFILE_ID.to_owned(),
            display_name: "OpenCode".to_owned(),
            executable,
            args: vec!["acp".to_owned()],
        }
    }
}

/// A profile as shown to the editor.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentProfileView {
    pub id: String,
    pub display_name: String,
    pub executable: String,
    pub args: Vec<String>,
    pub available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub problem: Option<String>,
}

impl AgentProfileView {
    fn from_profile(profile: &AgentProfile) -> Self {
        match validate_executable(&profile.executable) {
            Ok(()) => Self {
                id: profile.id.clone(),
                display_name: profile.display_name.clone(),
                executable: profile.executable.to_string_lossy().into_owned(),
                args: profile.args.clone(),
                available: true,
                problem: None,
            },
            Err(message) => Self {
                id: profile.id.clone(),
                display_name: profile.display_name.clone(),
                executable: profile.executable.to_string_lossy().into_owned(),
                args: profile.args.clone(),
                available: false,
                problem: Some(message),
            },
        }
    }
}

/// Validate that a launch path is an absolute executable file.
///
/// The check is deliberately stricter than `Command::new`: the GUI has no
/// interactive `PATH`, so a bare command name is not an acceptable profile.
pub fn validate_executable(path: &Path) -> Result<(), String> {
    if !path.is_absolute() {
        return Err(format!(
            "{} is not an absolute executable path.",
            path.display()
        ));
    }
    let metadata = std::fs::metadata(path).map_err(|error| {
        format!(
            "{} was not found or cannot be read: {error}",
            path.display()
        )
    })?;
    if !metadata.is_file() {
        return Err(format!("{} is not a regular file.", path.display()));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if metadata.permissions().mode() & 0o111 == 0 {
            return Err(format!("{} is not executable.", path.display()));
        }
    }
    Ok(())
}

/// Persisted profile configuration. This file contains no credentials.
#[derive(Debug, Default, Deserialize, Serialize)]
struct ProfileStore {
    #[serde(default)]
    profiles: BTreeMap<String, StoredProfile>,
}

#[derive(Debug, Default, Deserialize, Serialize)]
struct StoredProfile {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    executable: Option<String>,
}

/// Configured profiles plus the file that persists executable choices.
#[derive(Debug, Clone)]
pub struct ProfileConfig {
    profiles: Vec<AgentProfile>,
    path: Option<PathBuf>,
}

impl ProfileConfig {
    /// Load the default OpenCode profile from `config_dir/profiles.json`.
    pub fn load_default(config_dir: &Path) -> Self {
        let path = config_dir.join("profiles.json");
        let mut profiles = vec![AgentProfile::opencode(default_opencode_candidate())];
        if let Ok(store) = read_store(&path) {
            if let Some(stored) = store.profiles.get(OPENCODE_PROFILE_ID) {
                if let Some(executable) = stored.executable.as_deref() {
                    profiles[0].executable = PathBuf::from(executable);
                }
            }
        }
        Self {
            profiles,
            path: Some(path),
        }
    }

    /// Explicit profiles for tests and for the app to inject at startup.
    pub fn explicit(profiles: Vec<AgentProfile>) -> Self {
        Self {
            profiles,
            path: None,
        }
    }

    pub fn list(&self) -> Vec<AgentProfileView> {
        self.profiles
            .iter()
            .map(AgentProfileView::from_profile)
            .collect()
    }

    pub fn get(&self, id: &str) -> Result<AgentProfile, AcpError> {
        let profile = self
            .profiles
            .iter()
            .find(|profile| profile.id == id)
            .ok_or_else(|| {
                AcpError::new("unknown_profile", format!("Unknown agent profile {id}."))
            })?;
        validate_executable(&profile.executable).map_err(|message| {
            AcpError::new(
                "missing_executable",
                format!(
                    "{} is not ready to launch. Select its executable. {message}",
                    profile.display_name
                ),
            )
        })?;
        Ok(profile.clone())
    }

    /// Persist an absolute executable choice for a profile.
    pub fn choose_executable(
        &mut self,
        id: &str,
        executable: &Path,
    ) -> Result<AgentProfileView, AcpError> {
        if !executable.is_absolute() {
            return Err(AcpError::new(
                "invalid_executable",
                format!("{} is not an absolute path.", executable.display()),
            ));
        }
        validate_executable(executable)
            .map_err(|message| AcpError::new("invalid_executable", message))?;
        let index = self
            .profiles
            .iter()
            .position(|profile| profile.id == id)
            .ok_or_else(|| {
                AcpError::new("unknown_profile", format!("Unknown agent profile {id}."))
            })?;
        self.profiles[index].executable = executable.to_path_buf();
        let view = AgentProfileView::from_profile(&self.profiles[index]);
        self.save()?;
        Ok(view)
    }

    fn save(&self) -> Result<(), AcpError> {
        let Some(path) = &self.path else {
            return Ok(());
        };
        let mut store = ProfileStore::default();
        for profile in &self.profiles {
            store.profiles.insert(
                profile.id.clone(),
                StoredProfile {
                    executable: Some(profile.executable.to_string_lossy().into_owned()),
                },
            );
        }
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|error| {
                AcpError::new(
                    "config_write_failed",
                    format!("Could not create the agent profile directory: {error}"),
                )
            })?;
        }
        let bytes = serde_json::to_vec_pretty(&store).map_err(|error| {
            AcpError::new(
                "config_write_failed",
                format!("Could not encode the agent profile configuration: {error}"),
            )
        })?;
        let temporary = path.with_extension("json.tmp");
        std::fs::write(&temporary, bytes).map_err(|error| {
            AcpError::new(
                "config_write_failed",
                format!("Could not write the agent profile configuration: {error}"),
            )
        })?;
        std::fs::rename(&temporary, path).map_err(|error| {
            AcpError::new(
                "config_write_failed",
                format!("Could not replace the agent profile configuration: {error}"),
            )
        })?;
        Ok(())
    }
}

fn read_store(path: &Path) -> Result<ProfileStore, String> {
    let bytes = std::fs::read(path).map_err(|error| error.to_string())?;
    serde_json::from_slice(&bytes).map_err(|error| error.to_string())
}

/// First existing absolute OpenCode candidate for a GUI install.
///
/// The list is fixed and local. It is not an ambient `PATH` walk, so a
/// malicious process cannot redirect the launch by changing the environment.
fn default_opencode_candidate() -> PathBuf {
    let mut candidates = vec![
        PathBuf::from("/opt/homebrew/bin/opencode"),
        PathBuf::from("/usr/local/bin/opencode"),
        PathBuf::from("/usr/bin/opencode"),
    ];
    if let Some(home) = std::env::var_os("HOME") {
        let home = PathBuf::from(home);
        candidates.push(home.join(".opencode/bin/opencode"));
        candidates.push(home.join(".local/bin/opencode"));
    }
    candidates
        .iter()
        .find(|candidate| validate_executable(candidate).is_ok())
        .cloned()
        .unwrap_or_else(|| candidates[0].clone())
}

#[cfg(test)]
mod tests {
    use super::*;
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
                .join("acp-profile-tests")
                .join(id);
            std::fs::create_dir_all(&path).unwrap();
            Self(path)
        }

        fn executable(&self, name: &str, mode: u32) -> PathBuf {
            let path = self.0.join(name);
            std::fs::write(&path, b"#!/bin/sh\nexit 0\n").unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&path, std::fs::Permissions::from_mode(mode)).unwrap();
            }
            path
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn rejects_relative_and_non_executable_paths() {
        let dir = TestDir::new("reject");
        let relative = PathBuf::from("opencode");
        assert!(validate_executable(&relative).is_err());

        let plain = dir.executable("plain", 0o644);
        assert!(validate_executable(&plain)
            .unwrap_err()
            .contains("not executable"));
    }

    #[test]
    fn persists_absolute_choice_only() {
        let dir = TestDir::new("persist");
        let executable = dir.executable("opencode", 0o755);
        let mut config = ProfileConfig {
            profiles: vec![AgentProfile::opencode(dir.0.join("missing"))],
            path: Some(dir.0.join("config/profiles.json")),
        };
        let view = config
            .choose_executable(OPENCODE_PROFILE_ID, &executable)
            .unwrap();
        assert!(view.available);
        assert!(config.path.is_some());

        let reloaded = ProfileConfig::load_default(&dir.0.join("config"));
        assert_eq!(
            reloaded.get(OPENCODE_PROFILE_ID).unwrap().executable,
            executable
        );
    }

    #[test]
    fn missing_profile_is_an_actionable_error() {
        let config = ProfileConfig::explicit(vec![AgentProfile::opencode(PathBuf::from(
            "/definitely/not/opencode",
        ))]);
        let error = config.get(OPENCODE_PROFILE_ID).unwrap_err();
        assert_eq!(error.code, "missing_executable");
        assert!(error.message.contains("OpenCode"));
    }
}
