//! Local MCP helper/host capability diagnostic (lowpoly-modler-aa8.1).
//!
//! This is deliberately **not** an MCP tool: it adds no `tools/list` entry
//! and never touches host configuration. It launches one selected helper
//! binary over stdio, speaks the `initialize` + `tools/list` handshake, and
//! reports drift between what the helper advertises and what this crate
//! expects. An optional host-reported tool list can be compared in a
//! strictly separate report section; the two sections are never conflated,
//! so a host that only surfaces four tools is reported as missing tools
//! *from the host list*, not as a helper defect.
//!
//! Bounds: stdout is byte-capped ([`MAX_STDOUT_BYTES`] by default) and
//! record-capped, one overall wall-clock deadline ([`DiagnoseOptions::timeout`],
//! 10s by default) covers the whole run, and the child is always reaped
//! (graceful stdin close on success, kill + wait on error/timeout).
//!
//! Fingerprint: FNV-1a 64-bit over the canonical JSON reserialization of
//! the advertised `apply_edits` `inputSchema` (object keys sorted
//! recursively, compact separators). This crate has no SHA-2 dependency;
//! FNV-1a is only a drift fingerprint, not a security hash. The expected
//! fingerprint is computed the same way from the embedded
//! `schema/apply-edits.generated.json` (`inputSchema` member), the same
//! schema [`crate::load_catalog`]-equivalent catalog advertises.

use std::collections::BTreeSet;
use std::io::{BufRead, BufReader, Write};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::{json, Map, Value};

use crate::{APPLY_EDITS, APPLY_EDITS_GENERATED_SCHEMA, EXPECTED_TOOL_NAMES, MCP_PROTOCOL_VERSION};

/// Default overall wall-clock deadline for one diagnostic run.
pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(10);
/// Default cap on helper stdout bytes read during the handshake.
pub const MAX_STDOUT_BYTES: usize = 1 << 20;
/// Default cap on JSON-RPC lines read during the handshake.
pub const MAX_RECORDS: usize = 512;
/// Maximum `tools/list` pages followed via `nextCursor`.
pub const MAX_PAGES: usize = 8;
/// Bound for diagnostic snippets copied from helper output.
const MAX_SNIPPET: usize = 200;
/// Grace period for the child to exit after stdin closes on success.
const REAP_GRACE: Duration = Duration::from_millis(500);

/// Options for [`run_diagnostic`]. All bounds are injectable for tests.
#[derive(Debug, Clone)]
pub struct DiagnoseOptions {
    /// Overall deadline covering spawn through the final `tools/list` page.
    pub timeout: Duration,
    /// Cap on total helper stdout bytes consumed.
    pub max_stdout_bytes: usize,
    /// Cap on stdout lines consumed.
    pub max_records: usize,
    /// Extra argv passed to the helper (`--helper-arg` repetitions).
    pub helper_args: Vec<String>,
    /// Optional host-reported tool names, compared in a separate section.
    pub host_tools: Option<Vec<String>>,
}

impl Default for DiagnoseOptions {
    fn default() -> Self {
        Self {
            timeout: DEFAULT_TIMEOUT,
            max_stdout_bytes: MAX_STDOUT_BYTES,
            max_records: MAX_RECORDS,
            helper_args: Vec::new(),
            host_tools: None,
        }
    }
}

/// One diagnostic failure. `kind` is the stable machine-readable label.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DiagnoseError {
    /// Helper could not be spawned (missing, not executable, ...).
    Spawn(String),
    /// Overall deadline elapsed before the handshake completed.
    Timeout { stage: &'static str },
    /// Non-JSON (or empty) stdout where a JSON-RPC frame was required.
    BadHandshake {
        stage: &'static str,
        message: String,
    },
    /// stdout byte/record cap exceeded; the child was killed.
    TooLarge {
        stage: &'static str,
        message: String,
    },
    /// Helper stdout reached EOF before the expected result arrived.
    Disconnected { stage: &'static str },
    /// JSON-RPC `error` response to a diagnostic request.
    RpcError {
        stage: &'static str,
        message: String,
    },
    /// Result parsed as JSON but lacked the required shape/fields.
    BadShape {
        stage: &'static str,
        message: String,
    },
}

impl DiagnoseError {
    pub fn kind(&self) -> &'static str {
        match self {
            Self::Spawn(_) => "spawn-failed",
            Self::Timeout { .. } => "timeout",
            Self::BadHandshake { .. } => "bad-handshake",
            Self::TooLarge { .. } => "output-too-large",
            Self::Disconnected { .. } => "disconnected",
            Self::RpcError { .. } => "rpc-error",
            Self::BadShape { .. } => "bad-result-shape",
        }
    }
}

impl std::fmt::Display for DiagnoseError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Spawn(m) => write!(f, "spawn failed: {m}"),
            Self::Timeout { stage } => write!(f, "timeout during {stage}"),
            Self::BadHandshake { stage, message } => {
                write!(f, "bad handshake during {stage}: {message}")
            }
            Self::TooLarge { stage, message } => {
                write!(f, "helper output too large during {stage}: {message}")
            }
            Self::Disconnected { stage } => write!(f, "helper disconnected during {stage}"),
            Self::RpcError { stage, message } => {
                write!(f, "JSON-RPC error during {stage}: {message}")
            }
            Self::BadShape { stage, message } => {
                write!(f, "unexpected result shape during {stage}: {message}")
            }
        }
    }
}

impl std::error::Error for DiagnoseError {}

/// Host-reported comparison, kept strictly separate from helper findings.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostComparison {
    pub provided_tools: Vec<String>,
    /// Expected capabilities absent from the host-reported list.
    pub missing_from_host: Vec<String>,
    /// Host-reported names this crate does not expect (informational).
    pub extra_in_host: Vec<String>,
}

/// Machine-readable diagnostic report (`--json` output shape).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticReport {
    /// Helper path as invoked.
    pub helper: String,
    /// `serverInfo.name` from the initialize result, if present.
    pub server_name: Option<String>,
    /// `serverInfo.version` from the initialize result, if present.
    pub server_version: Option<String>,
    /// `protocolVersion` from the initialize result, if present.
    pub protocol_version: Option<String>,
    /// Tool names the helper advertises via `tools/list`, sorted.
    pub advertised_tools: Vec<String>,
    /// Expected tool names from this crate's single-source list, sorted.
    pub expected_tools: Vec<String>,
    /// Expected tools the helper does **not** advertise.
    pub missing_tools: Vec<String>,
    /// Advertised tools this crate does not expect (informational).
    pub extra_tools: Vec<String>,
    /// `match` | `drift` | `missing-apply_edits`.
    pub schema_status: String,
    /// FNV-1a fingerprint of the advertised `apply_edits` inputSchema.
    pub advertised_schema_fingerprint: Option<String>,
    /// FNV-1a fingerprint of the embedded expected inputSchema.
    pub expected_schema_fingerprint: String,
    /// Host-reported comparison; `None` when no host list was provided.
    pub host: Option<HostComparison>,
}

impl DiagnosticReport {
    /// Helper-side verdict: no missing tools and no schema drift.
    /// The host section never affects this verdict.
    pub fn matches_expected(&self) -> bool {
        self.missing_tools.is_empty() && self.schema_status == "match"
    }
}

/// Canonical JSON: object keys sorted recursively, compact separators.
pub fn canonical_json(value: &Value) -> String {
    match value {
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let mut out = String::from("{");
            for (i, key) in keys.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&serde_json::to_string(key).unwrap());
                out.push(':');
                out.push_str(&canonical_json(&map[*key]));
            }
            out.push('}');
            out
        }
        Value::Array(items) => {
            let mut out = String::from("[");
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&canonical_json(item));
            }
            out.push(']');
            out
        }
        other => other.to_string(),
    }
}

/// FNV-1a 64-bit fingerprint of a schema value's canonical JSON,
/// rendered as 16 lowercase hex characters.
pub fn schema_fingerprint(value: &Value) -> String {
    let bytes = canonical_json(value);
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in bytes.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{hash:016x}")
}

/// The embedded expected `apply_edits` inputSchema: the `inputSchema`
/// member of `schema/apply-edits.generated.json`, which the generator
/// splices verbatim into the advertised scene-tools catalog.
pub fn expected_apply_edits_schema() -> Value {
    let generated: Value = serde_json::from_str(APPLY_EDITS_GENERATED_SCHEMA)
        .expect("checked-in generated apply_edits schema must parse");
    generated["inputSchema"].clone()
}

/// Fingerprint of [`expected_apply_edits_schema`].
pub fn expected_schema_fingerprint() -> String {
    schema_fingerprint(&expected_apply_edits_schema())
}

fn bounded(text: &str) -> String {
    let mut snippet: String = text.chars().take(MAX_SNIPPET).collect();
    if text.chars().count() > MAX_SNIPPET {
        snippet.push('…');
    }
    snippet
}

fn set_diff(expected: &BTreeSet<String>, actual: &BTreeSet<String>) -> Vec<String> {
    expected.difference(actual).cloned().collect()
}

/// Spawn `helper`, run initialize + tools/list, and build the report.
/// The child is always reaped before this returns (success or failure).
pub fn run_diagnostic(
    helper: &Path,
    opts: &DiagnoseOptions,
) -> Result<DiagnosticReport, DiagnoseError> {
    let deadline = Instant::now() + opts.timeout;
    let mut command = Command::new(helper);
    command
        .args(&opts.helper_args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let mut child = command
        .spawn()
        .map_err(|e| DiagnoseError::Spawn(bounded(&format!("{}: {e}", helper.display()))))?;

    let mut result = run_handshake(&mut child, opts, deadline);
    if let Ok(report) = &mut result {
        report.helper = helper.display().to_string();
    }
    // Always reap: success closes stdin gracefully first; every failure
    // path (timeout, flood, disconnect, bad shape) kills then waits, so
    // no zombie or runaway helper survives the diagnostic.
    let graceful = result.is_ok();
    reap(&mut child, graceful);
    result
}

fn reap(child: &mut Child, graceful: bool) {
    if graceful {
        drop(child.stdin.take());
        let until = Instant::now() + REAP_GRACE;
        loop {
            match child.try_wait() {
                Ok(Some(_)) => return,
                Ok(None) if Instant::now() < until => {
                    std::thread::sleep(Duration::from_millis(10));
                }
                _ => break,
            }
        }
    }
    let _ = child.kill();
    let _ = child.wait();
}

struct LineReader {
    rx: mpsc::Receiver<String>,
    bytes_seen: usize,
    records_seen: usize,
    max_bytes: usize,
    max_records: usize,
}

impl LineReader {
    fn next_line(
        &mut self,
        stage: &'static str,
        deadline: Instant,
    ) -> Result<String, DiagnoseError> {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(DiagnoseError::Timeout { stage });
        }
        match self.rx.recv_timeout(remaining) {
            Ok(line) => {
                self.bytes_seen += line.len();
                self.records_seen += 1;
                if self.bytes_seen > self.max_bytes {
                    return Err(DiagnoseError::TooLarge {
                        stage,
                        message: format!("stdout exceeded {} byte cap", self.max_bytes),
                    });
                }
                if self.records_seen > self.max_records {
                    return Err(DiagnoseError::TooLarge {
                        stage,
                        message: format!("stdout exceeded {} record cap", self.max_records),
                    });
                }
                Ok(line)
            }
            Err(mpsc::RecvTimeoutError::Timeout) => Err(DiagnoseError::Timeout { stage }),
            Err(mpsc::RecvTimeoutError::Disconnected) => Err(DiagnoseError::Disconnected { stage }),
        }
    }

    /// Read frames until the response carrying `id` arrives. Notifications
    /// (no matching id) are skipped; blank lines are tolerated but counted.
    fn wait_for_id(
        &mut self,
        id: u64,
        stage: &'static str,
        deadline: Instant,
    ) -> Result<Value, DiagnoseError> {
        loop {
            let line = self.next_line(stage, deadline)?;
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let value: Value =
                serde_json::from_str(trimmed).map_err(|e| DiagnoseError::BadHandshake {
                    stage,
                    message: format!("non-JSON stdout: {:?} ({e})", bounded(trimmed)),
                })?;
            if value.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
                return Err(DiagnoseError::BadHandshake {
                    stage,
                    message: format!("stdout frame is not JSON-RPC 2.0: {:?}", bounded(trimmed)),
                });
            }
            if value.get("id") != Some(&json!(id)) {
                continue;
            }
            if let Some(error) = value.get("error") {
                let message = error
                    .get("message")
                    .and_then(Value::as_str)
                    .map(bounded)
                    .unwrap_or_else(|| bounded(&error.to_string()));
                return Err(DiagnoseError::RpcError { stage, message });
            }
            return value
                .get("result")
                .cloned()
                .ok_or_else(|| DiagnoseError::BadShape {
                    stage,
                    message: "response has neither result nor error".to_owned(),
                });
        }
    }
}

fn run_handshake(
    child: &mut Child,
    opts: &DiagnoseOptions,
    deadline: Instant,
) -> Result<DiagnosticReport, DiagnoseError> {
    let mut stdin = child.stdin.take().expect("stdin piped");
    let stdout = child.stdout.take().expect("stdout piped");
    // Bounded channel: a flooding helper can neither fill memory nor race
    // ahead of the caps enforced in LineReader.
    let (tx, rx) = mpsc::sync_channel::<String>(64);
    std::thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        loop {
            let mut line = String::new();
            match reader.read_line(&mut line) {
                Ok(0) | Err(_) => break,
                Ok(_) => {
                    if tx.send(line).is_err() {
                        break;
                    }
                }
            }
        }
    });
    let mut lines = LineReader {
        rx,
        bytes_seen: 0,
        records_seen: 0,
        max_bytes: opts.max_stdout_bytes,
        max_records: opts.max_records,
    };

    let write_frame = |stdin: &mut dyn Write, value: &Value| -> Result<(), DiagnoseError> {
        let mut text = serde_json::to_string(value).expect("diagnostic request serializes");
        text.push('\n');
        stdin
            .write_all(text.as_bytes())
            .and_then(|()| stdin.flush())
            .map_err(|_| DiagnoseError::Disconnected { stage: "write" })
    };

    // --- initialize (id 1) ---
    write_frame(
        &mut stdin,
        &json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": MCP_PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": {
                    "name": "modler-mcp-diagnose",
                    "version": env!("CARGO_PKG_VERSION"),
                },
            },
        }),
    )?;
    let init = lines.wait_for_id(1, "initialize", deadline)?;
    let server_info = init
        .get("serverInfo")
        .ok_or_else(|| DiagnoseError::BadShape {
            stage: "initialize",
            message: "result.serverInfo is missing".to_owned(),
        })?;
    let server_name = server_info
        .get("name")
        .and_then(Value::as_str)
        .ok_or_else(|| DiagnoseError::BadShape {
            stage: "initialize",
            message: "result.serverInfo.name is not a string".to_owned(),
        })?
        .to_owned();
    let server_version = server_info
        .get("version")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let protocol_version = init
        .get("protocolVersion")
        .and_then(Value::as_str)
        .map(str::to_owned);

    write_frame(
        &mut stdin,
        &json!({
            "jsonrpc": "2.0",
            "method": "notifications/initialized",
            "params": {},
        }),
    )?;

    // --- tools/list (id 2, cursor pages bounded) ---
    let mut advertised: BTreeSet<String> = BTreeSet::new();
    let mut advertised_apply_schema: Option<Value> = None;
    let mut cursor: Option<String> = None;
    for page in 0..MAX_PAGES {
        let mut params = Map::new();
        if let Some(cursor) = &cursor {
            params.insert("cursor".to_owned(), json!(cursor));
        }
        write_frame(
            &mut stdin,
            &json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/list",
                "params": Value::Object(params),
            }),
        )?;
        let listed = lines.wait_for_id(2, "tools/list", deadline)?;
        let tools = listed
            .get("tools")
            .and_then(Value::as_array)
            .ok_or_else(|| DiagnoseError::BadShape {
                stage: "tools/list",
                message: "result.tools is not an array".to_owned(),
            })?;
        for tool in tools {
            let name = tool
                .get("name")
                .and_then(Value::as_str)
                .ok_or_else(|| DiagnoseError::BadShape {
                    stage: "tools/list",
                    message: "tool entry without a string name".to_owned(),
                })?
                .to_owned();
            if name == APPLY_EDITS && advertised_apply_schema.is_none() {
                advertised_apply_schema = tool.get("inputSchema").cloned();
            }
            advertised.insert(name);
        }
        match listed.get("nextCursor").and_then(Value::as_str) {
            Some(next) if !next.is_empty() => {
                if page + 1 >= MAX_PAGES {
                    return Err(DiagnoseError::BadShape {
                        stage: "tools/list",
                        message: format!("nextCursor still present after {MAX_PAGES} pages"),
                    });
                }
                cursor = Some(next.to_owned());
            }
            _ => break,
        }
    }

    // Stdin stays open for reap()'s graceful close; report from here.
    drop(stdin);
    let expected: BTreeSet<String> = EXPECTED_TOOL_NAMES.iter().map(|s| s.to_string()).collect();
    let expected_fp = expected_schema_fingerprint();
    let (schema_status, advertised_fp) = match &advertised_apply_schema {
        // Tool advertised but carried no inputSchema object: drift, not missing.
        Some(schema) => {
            let fp = schema_fingerprint(schema);
            let status = if fp == expected_fp { "match" } else { "drift" };
            (status.to_owned(), Some(fp))
        }
        None if advertised.contains(APPLY_EDITS) => ("drift".to_owned(), None),
        None => ("missing-apply_edits".to_owned(), None),
    };
    let host = opts.host_tools.as_ref().map(|provided| {
        let provided_set: BTreeSet<String> = provided.iter().cloned().collect();
        HostComparison {
            provided_tools: provided_set.iter().cloned().collect(),
            missing_from_host: set_diff(&expected, &provided_set),
            extra_in_host: set_diff(&provided_set, &expected),
        }
    });

    Ok(DiagnosticReport {
        helper: String::new(),
        server_name: Some(server_name),
        server_version,
        protocol_version,
        advertised_tools: advertised.iter().cloned().collect(),
        expected_tools: expected.iter().cloned().collect(),
        missing_tools: set_diff(&expected, &advertised),
        extra_tools: set_diff(&advertised, &expected),
        schema_status,
        advertised_schema_fingerprint: advertised_fp,
        expected_schema_fingerprint: expected_fp,
        host,
    })
}

/// Human-readable rendering; host findings stay in their own section.
pub fn format_human(report: &DiagnosticReport) -> String {
    let list = |names: &[String]| {
        if names.is_empty() {
            "(none)".to_owned()
        } else {
            names.join(", ")
        }
    };
    let mut out = String::new();
    out.push_str(&format!("helper: {}\n", report.helper));
    out.push_str(&format!(
        "server: {} {}\n",
        report.server_name.as_deref().unwrap_or("(unknown)"),
        report
            .server_version
            .as_deref()
            .unwrap_or("(unknown version)")
    ));
    if let Some(version) = &report.protocol_version {
        out.push_str(&format!("protocol: {version}\n"));
    }
    out.push_str(&format!(
        "advertised tools ({}): {}\n",
        report.advertised_tools.len(),
        list(&report.advertised_tools)
    ));
    out.push_str(&format!(
        "expected tools ({}): {}\n",
        report.expected_tools.len(),
        list(&report.expected_tools)
    ));
    out.push_str(&format!(
        "missing from helper: {}\n",
        list(&report.missing_tools)
    ));
    out.push_str(&format!("extra in helper: {}\n", list(&report.extra_tools)));
    out.push_str(&format!("apply_edits schema: {}\n", report.schema_status));
    out.push_str(&format!(
        "apply_edits schema fingerprint (advertised): {}\n",
        report
            .advertised_schema_fingerprint
            .as_deref()
            .unwrap_or("(none)")
    ));
    out.push_str(&format!(
        "apply_edits schema fingerprint (expected):   {}\n",
        report.expected_schema_fingerprint
    ));
    out.push_str(&format!(
        "verdict: {}\n",
        if report.matches_expected() {
            "helper matches expected capabilities"
        } else {
            "DRIFT detected in helper capabilities"
        }
    ));
    match &report.host {
        Some(host) => {
            out.push_str("\nhost-reported tools (provided separately; not helper-advertised):\n");
            out.push_str(&format!("  provided: {}\n", list(&host.provided_tools)));
            out.push_str(&format!(
                "  missing from host list: {}\n",
                list(&host.missing_from_host)
            ));
            out.push_str(&format!(
                "  extra in host list: {}\n",
                list(&host.extra_in_host)
            ));
            if !host.missing_from_host.is_empty() {
                out.push_str(&format!(
                    "  note: {} missing from the host list only; this is not a helper defect.\n",
                    list(&host.missing_from_host)
                ));
            }
        }
        None => {
            out.push_str("\nhost-reported tools: not provided\n");
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fingerprint_ignores_key_order_but_not_mutation() {
        let a = json!({"b": 1, "a": {"d": [1, 2], "c": true}});
        let b = json!({"a": {"c": true, "d": [1, 2]}, "b": 1});
        assert_eq!(schema_fingerprint(&a), schema_fingerprint(&b));
        let mutated = json!({"a": {"c": true, "d": [1, 3]}, "b": 1});
        assert_ne!(schema_fingerprint(&a), schema_fingerprint(&mutated));
    }

    #[test]
    fn expected_schema_is_the_generated_input_schema() {
        let schema = expected_apply_edits_schema();
        assert_eq!(schema["type"], "object");
        assert!(schema["properties"].is_object());
        assert_eq!(schema["properties"]["dslVersion"]["const"], 1);
    }

    #[test]
    fn expected_tools_match_crate_constants() {
        assert_eq!(EXPECTED_TOOL_NAMES.len(), 11);
        assert!(EXPECTED_TOOL_NAMES.contains(&"get_modeling_reference"));
        assert!(EXPECTED_TOOL_NAMES.contains(&"save_project"));
        assert!(EXPECTED_TOOL_NAMES.contains(&"snapshot_project"));
        assert!(EXPECTED_TOOL_NAMES.contains(&"new_project"));
        assert!(EXPECTED_TOOL_NAMES.contains(&"open_project"));
        assert!(EXPECTED_TOOL_NAMES.contains(&"import_model"));
        assert!(EXPECTED_TOOL_NAMES.contains(&"insert_component"));
        let sorted: Vec<_> = EXPECTED_TOOL_NAMES
            .iter()
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect();
        assert_eq!(*sorted.first().unwrap(), &"apply_edits");
    }
}
