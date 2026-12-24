//! Opt-in specialist workflow binding for Modler ACP sessions.
//!
//! The trusted host configuration is loaded only from local app/host state
//! (an explicit trusted path or `MODLER_ACP_SPECIALIST_CONFIG`). Prompt text,
//! briefs, handoffs, stage names and agent metadata never grant a role or
//! change permissions; they can only update bounded display status.

use std::path::{Path, PathBuf};

use serde::Serialize;
use serde_json::{Map, Value};

use super::AcpError;

/// Bounded ACP `_meta` extension key used for specialist status updates.
pub const SPECIALIST_META_KEY: &str = "modler/specialist";
/// Trusted config file name in the app config directory.
pub const SPECIALIST_CONFIG_FILENAME: &str = "specialist-config.json";
/// Trusted host environment variable selecting an explicit config path.
pub const ACP_SPECIALIST_CONFIG_ENV: &str = "MODLER_ACP_SPECIALIST_CONFIG";

/// Closed workflow mode names surfaced in ACP status/UI.
pub const MODE_GUIDED_SINGLE_CONTEXT: &str = "staged-single-context";
pub const MODE_ROLE_FILTERED: &str = "role-filtered";
pub const MODE_ISOLATED_SPECIALISTS: &str = "isolated-specialists";
const WORKFLOW_ISOLATED_SPECIALISTS: &str = "isolated-specialists";

/// Closed specialist roles (matches the helper capability matrix).
pub const SPECIALIST_ROLES: [&str; 8] = [
    "director",
    "blockout",
    "geometry",
    "surface",
    "animation",
    "cinematographer",
    "sequence-director",
    "reviewer",
];
const FINDING_SEVERITIES: [&str; 3] = ["info", "warning", "blocking"];
const MAX_TOKEN_BYTES: usize = 64;
const MAX_SPECIALIST_FINDINGS: usize = 16;
const MAX_FINDING_IDS: usize = 8;
const MAX_REVISION: u64 = 9_007_199_254_740_991;

const FORBIDDEN_KEYS: [&str; 12] = [
    "credentials",
    "credential",
    "tokens",
    "token",
    "transcript",
    "transcripts",
    "handoffTranscript",
    "authorSelfAssessment",
    "selfAssessment",
    "hostTools",
    "unrestrictedHostTools",
    "executables",
];

/// One bounded review finding surfaced in ACP events/UI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpReviewFinding {
    pub code: String,
    pub severity: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner_role: Option<String>,
    pub affected_ids: Vec<String>,
}

/// Bounded specialist status surfaced in snapshots, events and the UI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpSpecialistStatus {
    pub mode: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    pub role_configured: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_role: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stage: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision: Option<u64>,
    pub findings: Vec<AcpReviewFinding>,
    pub cancelled: bool,
    pub resume_available: bool,
}

/// Trusted host binding loaded once per ACP manager.
#[derive(Debug, Clone)]
pub struct AcpSpecialistHost {
    config_path: Option<PathBuf>,
    requires_orchestrator: bool,
    initial: AcpSpecialistStatus,
}

impl AcpSpecialistHost {
    pub fn load(path: &Path) -> Result<Self, AcpError> {
        let bytes = read_bounded(path)?;
        let value: Value = serde_json::from_slice(&bytes).map_err(|_| invalid_config())?;
        let object = value.as_object().ok_or_else(invalid_config)?;
        if object.get("version").and_then(Value::as_u64) != Some(1) {
            return Err(invalid_config());
        }
        reject_forbidden_keys(object)?;

        if let Some(workflow) = object.get("workflow") {
            if workflow.as_str() != Some(WORKFLOW_ISOLATED_SPECIALISTS) {
                return Err(invalid_config());
            }
            const MODE_C_KEYS: [&str; 10] = [
                "version",
                "workflow",
                "models",
                "budget",
                "stages",
                "reviewAfter",
                "maxReviewRounds",
                "maxRetriesPerFinding",
                "contextTimeoutMs",
                "delegation",
            ];
            if object.keys().any(|key| !MODE_C_KEYS.contains(&key.as_str())) {
                return Err(invalid_config());
            }
            return Ok(Self {
                config_path: None,
                requires_orchestrator: true,
                initial: AcpSpecialistStatus {
                    mode: MODE_ISOLATED_SPECIALISTS.to_owned(),
                    role: None,
                    role_configured: false,
                    active_role: None,
                    stage: None,
                    revision: None,
                    findings: Vec::new(),
                    cancelled: false,
                    resume_available: false,
                },
            });
        }

        // Guided/role configs must be accepted by the same strict helper
        // contract used at helper startup; no local reimplementation drifts.
        let host = modler_mcp::specialist::SpecialistHost::from_file(path)
            .map_err(|_| invalid_config())?;
        let configured = host.configured_role();
        let brief = host.brief();
        let role = configured.map(|role| role.as_str().to_owned());
        let stage = brief.stage.as_str().to_owned();
        let mode = if configured.is_some() {
            MODE_ROLE_FILTERED
        } else {
            MODE_GUIDED_SINGLE_CONTEXT
        };
        let active_role = role.clone().unwrap_or_else(|| stage.clone());
        Ok(Self {
            config_path: Some(path.to_path_buf()),
            requires_orchestrator: false,
            initial: AcpSpecialistStatus {
                mode: mode.to_owned(),
                role,
                role_configured: configured.is_some(),
                active_role: Some(active_role),
                stage: Some(stage),
                revision: Some(brief.baseline.revision),
                findings: Vec::new(),
                cancelled: false,
                resume_available: false,
            },
        })
    }

    pub fn initial_status(&self) -> &AcpSpecialistStatus {
        &self.initial
    }

    pub fn requires_orchestrator(&self) -> bool {
        self.requires_orchestrator
    }

    /// Extra helper argv appended only when a guided/role config is bound.
    /// Unconfigured sessions append nothing and keep their exact argv.
    pub fn mcp_args(&self) -> Vec<String> {
        match &self.config_path {
            Some(path) => vec![
                "--specialist-config".to_owned(),
                path.to_string_lossy().into_owned(),
            ],
            None => Vec::new(),
        }
    }
}

impl AcpSpecialistStatus {
    /// Merge one bounded agent-supplied status update. Never changes trusted
    /// mode, configured role, role_configured or any permission boundary.
    pub fn merge_update(&mut self, value: &Value) -> bool {
        let Some(update) = value.as_object() else {
            return false;
        };
        let mut next = self.clone();
        let mut touched = false;

        if let Some(stage) = update.get("stage") {
            match stage.as_str() {
                Some(stage) if SPECIALIST_ROLES.contains(&stage) => {
                    next.stage = Some(stage.to_owned());
                    if !next.role_configured {
                        next.active_role = Some(stage.to_owned());
                    }
                    touched = true;
                }
                _ => return false,
            }
        }
        if let Some(active) = update.get("activeRole") {
            match active.as_str() {
                Some(active) if SPECIALIST_ROLES.contains(&active) => {
                    if !next.role_configured {
                        next.active_role = Some(active.to_owned());
                    }
                    touched = true;
                }
                _ => return false,
            }
        }
        if let Some(revision) = update.get("revision") {
            match revision.as_u64() {
                Some(revision) if revision <= MAX_REVISION => {
                    next.revision = Some(revision);
                    touched = true;
                }
                _ => return false,
            }
        }
        if let Some(cancelled) = update.get("cancelled") {
            match cancelled.as_bool() {
                Some(cancelled) => {
                    next.cancelled = cancelled;
                    touched = true;
                }
                None => return false,
            }
        }
        if let Some(resume) = update.get("resumeAvailable") {
            match resume.as_bool() {
                Some(resume) => {
                    next.resume_available = resume;
                    touched = true;
                }
                None => return false,
            }
        }
        if let Some(findings) = update.get("findings") {
            match parse_findings(findings) {
                Some(findings) => {
                    next.findings = findings;
                    touched = true;
                }
                None => return false,
            }
        }
        if next != *self && touched {
            *self = next;
            true
        } else {
            false
        }
    }

    pub fn mark_cancelled(&mut self) -> bool {
        if self.cancelled && self.resume_available {
            return false;
        }
        self.cancelled = true;
        self.resume_available = true;
        true
    }

    pub fn mark_resumed(&mut self) -> bool {
        if !self.cancelled && !self.resume_available {
            return false;
        }
        self.cancelled = false;
        self.resume_available = false;
        true
    }
}

fn parse_findings(value: &Value) -> Option<Vec<AcpReviewFinding>> {
    let rows = value.as_array()?;
    if rows.len() > MAX_SPECIALIST_FINDINGS {
        return None;
    }
    let mut findings = Vec::with_capacity(rows.len());
    for row in rows {
        let object = row.as_object()?;
        let code = valid_token(object.get("code")?.as_str()?)?;
        let severity = object.get("severity")?.as_str()?;
        if !FINDING_SEVERITIES.contains(&severity) {
            return None;
        }
        let owner_role = match object.get("ownerRole") {
            None | Some(Value::Null) => None,
            Some(value) => {
                let role = value.as_str()?;
                if !SPECIALIST_ROLES.contains(&role) {
                    return None;
                }
                Some(role.to_owned())
            }
        };
        let affected_ids = match object.get("affectedIds") {
            None | Some(Value::Null) => Vec::new(),
            Some(Value::Array(items)) => {
                if items.len() > MAX_FINDING_IDS {
                    return None;
                }
                let mut ids = Vec::with_capacity(items.len());
                for item in items {
                    ids.push(valid_token(item.as_str()?)?.to_owned());
                }
                ids
            }
            Some(_) => return None,
        };
        findings.push(AcpReviewFinding {
            code: code.to_owned(),
            severity: severity.to_owned(),
            owner_role,
            affected_ids,
        });
    }
    Some(findings)
}

fn valid_token(value: &str) -> Option<&str> {
    if value.is_empty()
        || value.len() > MAX_TOKEN_BYTES
        || !value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    {
        return None;
    }
    Some(value)
}

fn read_bounded(path: &Path) -> Result<Vec<u8>, AcpError> {
    let metadata = std::fs::metadata(path).map_err(|_| invalid_config())?;
    if !metadata.is_file() || metadata.len() > 64 * 1024 {
        return Err(invalid_config());
    }
    std::fs::read(path).map_err(|_| invalid_config())
}

fn reject_forbidden_keys(object: &Map<String, Value>) -> Result<(), AcpError> {
    fn scan(value: &Value) -> bool {
        match value {
            Value::Object(map) => map
                .iter()
                .any(|(key, nested)| FORBIDDEN_KEYS.contains(&key.as_str()) || scan(nested)),
            Value::Array(items) => items.iter().any(scan),
            _ => false,
        }
    }
    if scan(&Value::Object(object.clone())) {
        return Err(invalid_config());
    }
    Ok(())
}

fn invalid_config() -> AcpError {
    AcpError::new(
        "invalid_specialist_config",
        "The trusted specialist configuration is missing, invalid or contains unsupported fields.",
    )
}

/// Resolve the trusted host specialist configuration for the app. Missing
/// file means ordinary (unconfigured) behavior.
pub fn app_specialist_config_path(config_dir: &Path) -> Option<PathBuf> {
    if let Some(path) = std::env::var_os(ACP_SPECIALIST_CONFIG_ENV) {
        if !path.is_empty() {
            return Some(PathBuf::from(path));
        }
    }
    let candidate = config_dir.join(SPECIALIST_CONFIG_FILENAME);
    candidate.is_file().then_some(candidate)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static COUNTER: AtomicU64 = AtomicU64::new(0);

    fn temp_file(label: &str, content: &str) -> PathBuf {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join("acp-specialist-tests")
            .join(format!(
                "{}-{}-{}",
                std::process::id(),
                COUNTER.fetch_add(1, Ordering::SeqCst),
                label
            ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("specialist-config.json");
        std::fs::write(&path, content).unwrap();
        path
    }

    fn fixture(name: &str) -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("crates")
            .join("modler-mcp")
            .join("fixtures")
            .join(name)
    }

    #[test]
    fn loads_guided_and_role_configs_strictly() {
        let guided = AcpSpecialistHost::load(&fixture(
            "specialist-config-guided-motion.json",
        ))
        .unwrap();
        assert_eq!(guided.initial_status().mode, MODE_GUIDED_SINGLE_CONTEXT);
        assert!(!guided.initial_status().role_configured);
        assert!(guided.initial_status().role.is_none());
        assert_eq!(guided.initial_status().revision, Some(7));
        assert_eq!(guided.mcp_args().len(), 2);

        let role = AcpSpecialistHost::load(&fixture(
            "specialist-config-role-animation-motion.json",
        ))
        .unwrap();
        assert_eq!(role.initial_status().mode, MODE_ROLE_FILTERED);
        assert!(role.initial_status().role_configured);
        assert_eq!(role.initial_status().role.as_deref(), Some("animation"));
        assert_eq!(role.initial_status().active_role.as_deref(), Some("animation"));
        assert_eq!(role.initial_status().revision, Some(10));

        let camera = AcpSpecialistHost::load(&fixture(
            "specialist-config-role-cinematographer.json",
        ))
        .unwrap();
        assert_eq!(camera.initial_status().mode, MODE_ROLE_FILTERED);
        assert!(camera.initial_status().role_configured);
        assert_eq!(
            camera.initial_status().role.as_deref(),
            Some("cinematographer")
        );
        assert_eq!(
            camera.initial_status().active_role.as_deref(),
            Some("cinematographer")
        );
        assert_eq!(camera.mcp_args().len(), 2);

        let sequence = AcpSpecialistHost::load(&fixture(
            "specialist-config-role-sequence-director.json",
        ))
        .unwrap();
        assert_eq!(sequence.initial_status().mode, MODE_ROLE_FILTERED);
        assert!(sequence.initial_status().role_configured);
        assert_eq!(
            sequence.initial_status().role.as_deref(),
            Some("sequence-director")
        );
        assert_eq!(
            sequence.initial_status().active_role.as_deref(),
            Some("sequence-director")
        );
        assert_eq!(sequence.initial_status().revision, Some(10));
        assert_eq!(sequence.mcp_args().len(), 2);
    }

    #[test]
    fn rejects_malformed_unknown_role_and_forbidden_config() {
        let cases = [
            ("not-json", "{not-json"),
            ("wrong-version", r#"{"version":2}"#),
            ("unknown-role", r#"{"version":1,"role":"artist","brief":{}}"#),
            (
                "credentials",
                r#"{"version":1,"brief":{},"credentials":{"token":"secret"}}"#,
            ),
        ];
        for (label, content) in cases {
            let path = temp_file(label, content);
            let error = AcpSpecialistHost::load(&path).unwrap_err();
            assert_eq!(error.code, "invalid_specialist_config", "{label}");
            assert!(!error.message.contains("secret"), "{label}");
            assert!(!error.message.contains(label), "{label}");
        }
    }

    #[test]
    fn metadata_updates_never_change_trusted_role_mode_or_permissions() {
        let host = AcpSpecialistHost::load(&fixture(
            "specialist-config-guided-motion.json",
        ))
        .unwrap();
        let mut status = host.initial_status().clone();
        assert!(status.merge_update(&serde_json::json!({
            "mode": "role-filtered",
            "role": "animation",
            "roleConfigured": true,
            "activeRole": "animation",
            "stage": "animation",
            "revision": 10,
            "findings": [{
                "code": "sampled-pose",
                "severity": "warning",
                "ownerRole": "geometry",
                "affectedIds": ["part-window"],
                "summary": "/secret/path and token"
            }],
            "cancelled": true,
            "resumeAvailable": true
        })));
        assert_eq!(status.mode, MODE_GUIDED_SINGLE_CONTEXT);
        assert!(status.role.is_none());
        assert!(!status.role_configured);
        assert_eq!(status.active_role.as_deref(), Some("animation"));
        assert_eq!(status.stage.as_deref(), Some("animation"));
        assert_eq!(status.revision, Some(10));
        assert_eq!(status.findings.len(), 1);
        assert_eq!(status.findings[0].owner_role.as_deref(), Some("geometry"));
        let serialized = serde_json::to_string(&status).unwrap();
        assert!(!serialized.contains("secret"));
        assert!(!serialized.contains("token"));

        let role_host = AcpSpecialistHost::load(&fixture(
            "specialist-config-role-animation-motion.json",
        ))
        .unwrap();
        let mut fixed = role_host.initial_status().clone();
        assert!(fixed.merge_update(&serde_json::json!({
            "role": "director",
            "activeRole": "director",
            "stage": "reviewer",
            "revision": 11
        })));
        assert_eq!(fixed.role.as_deref(), Some("animation"));
        assert!(fixed.role_configured);
        assert_eq!(fixed.active_role.as_deref(), Some("animation"));
        assert_eq!(fixed.stage.as_deref(), Some("reviewer"));
        assert_eq!(fixed.revision, Some(11));
    }

    #[test]
    fn sequence_director_status_updates_stay_bounded_and_never_grant_role() {
        assert!(SPECIALIST_ROLES.contains(&"sequence-director"));
        let host = AcpSpecialistHost::load(&fixture(
            "specialist-config-role-sequence-director.json",
        ))
        .unwrap();
        let mut status = host.initial_status().clone();
        // Display-only stage/finding updates accept the planning role, and
        // findings may route timing work to it; trusted role stays fixed.
        assert!(status.merge_update(&serde_json::json!({
            "role": "director",
            "roleConfigured": false,
            "activeRole": "director",
            "stage": "sequence-director",
            "revision": 11,
            "findings": [{
                "code": "delayed-awakening",
                "severity": "warning",
                "ownerRole": "sequence-director",
                "affectedIds": ["clip-escort"]
            }]
        })));
        assert_eq!(status.role.as_deref(), Some("sequence-director"));
        assert!(status.role_configured);
        assert_eq!(status.active_role.as_deref(), Some("sequence-director"));
        assert_eq!(status.stage.as_deref(), Some("sequence-director"));
        assert_eq!(status.revision, Some(11));
        assert_eq!(status.findings.len(), 1);
        assert_eq!(
            status.findings[0].owner_role.as_deref(),
            Some("sequence-director")
        );
        // Unknown roles fail closed and leave status untouched.
        let before = status.clone();
        assert!(!status.merge_update(&serde_json::json!({
            "stage": "sequence-directox",
            "findings": [{
                "code": "delayed-awakening",
                "severity": "warning",
                "ownerRole": "wizard",
                "affectedIds": ["clip-escort"]
            }]
        })));
        assert_eq!(status, before);
    }
}
