//! Local MCP helper/host capability diagnostic (lowpoly-modler-aa8.1,
//! extended in lowpoly-modler-k0u.1).
//!
//! This is deliberately **not** an MCP tool: it adds no `tools/list` entry
//! and never touches host configuration. It launches one selected helper
//! binary over stdio, speaks the `initialize` + paginated `tools/list`
//! handshake, and reports drift between what the helper advertises and what
//! the intended build artifact expects. An optional host-reported tool list
//! can be compared in a strictly separate report section; the two sections
//! are never conflated, so a host that only surfaces four tools is reported
//! as missing tools *from the host list*, not as a helper defect.
//!
//! The expected contract comes from the checked-in schema artifacts
//! (`schema/scene-tools.schema.json` for tool names and
//! `schema/apply-edits.generated.json` for the batch envelope) embedded at
//! build time. [`DiagnoseOptions::expected_schema_dir`] overrides the source
//! with the files in a checkout directory, so a diagnostic binary built
//! earlier cannot report a stale helper as current by comparing it with its
//! own stale copy.
//!
//! Capability comparison is by schema and fields, never by a fixed command
//! count: a helper that advertises the same number of commands but omits a
//! command, a field (such as the optional `partId` on `loft-profile`) or a
//! `create-shape` value (such as `annular-sector`) is reported with the
//! precise mismatch, plus the matching restage and restart instructions.
//!
//! Bounds: stdout is byte-capped ([`MAX_STDOUT_BYTES`] by default) and
//! record-capped, one overall wall-clock deadline ([`DiagnoseOptions::timeout`],
//! 10s by default) covers the whole run, the page chain is capped
//! ([`MAX_PAGES`]) and the child is always reaped (graceful stdin close on
//! success, kill + wait on error/timeout).
//!
//! Fingerprint: FNV-1a 64-bit over the canonical JSON reserialization of
//! the advertised `apply_edits` `inputSchema` (object keys sorted
//! recursively, compact separators). This crate has no SHA-2 dependency;
//! FNV-1a is only a drift fingerprint, not a security hash. The expected
//! fingerprint is computed the same way from the expected contract's
//! `apply_edits` `inputSchema`.

use std::collections::{BTreeMap, BTreeSet};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::{json, Map, Value};

use crate::specialist::{self, SpecialistRole, SPECIALIST_META_KEY};
use crate::{
    BuildIdentity, CatalogProfile, APPLY_EDITS, APPLY_EDITS_GENERATED_SCHEMA,
    BUILD_IDENTITY_META_KEY, DEFAULT_CATALOG_PROFILE, MCP_PROTOCOL_VERSION,
};

/// Default overall wall-clock deadline for one diagnostic run.
pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(10);
/// Default cap on helper stdout bytes read during the handshake.
pub const MAX_STDOUT_BYTES: usize = 1 << 20;
/// Default cap on JSON-RPC lines read during the handshake.
pub const MAX_RECORDS: usize = 512;
/// Maximum `tools/list` pages followed via `nextCursor`.
pub const MAX_PAGES: usize = 8;
/// Maximum capability mismatches listed before truncating.
pub const MAX_MISMATCHES: usize = 32;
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
    /// Optional checkout schema directory (`scene-tools.schema.json`,
    /// `compact-tools.schema.json` plus `apply-edits.generated.json`).
    /// `None` uses the build-time embedded artifacts.
    pub expected_schema_dir: Option<PathBuf>,
    /// Catalog profile the helper is expected to serve (`compact` default or
    /// `full`). Set from the helper argv/env by callers such as
    /// `verify-configured-mcp.mjs`.
    pub catalog_profile: CatalogProfile,
}

impl Default for DiagnoseOptions {
    fn default() -> Self {
        Self {
            timeout: DEFAULT_TIMEOUT,
            max_stdout_bytes: MAX_STDOUT_BYTES,
            max_records: MAX_RECORDS,
            helper_args: Vec::new(),
            host_tools: None,
            expected_schema_dir: None,
            catalog_profile: DEFAULT_CATALOG_PROFILE,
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
    /// The expected build artifact could not be loaded or is inconsistent.
    ExpectedContract {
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
            Self::ExpectedContract { .. } => "expected-contract-invalid",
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
            Self::ExpectedContract { stage, message } => {
                write!(f, "invalid expected contract during {stage}: {message}")
            }
        }
    }
}

impl std::error::Error for DiagnoseError {}

/// One schema-derived capability mismatch between the expected artifact and
/// the helper advertisement. `kind` is stable and machine-readable.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CapabilityMismatch {
    /// `missing-command` | `extra-command` | `missing-field` | `extra-field`
    /// | `missing-shape-value` | `extra-shape-value` | `schema-path`.
    pub kind: String,
    /// Command type, tool name or JSON path the mismatch applies to.
    pub target: String,
    /// Field or shape value, when the mismatch is narrower than the target.
    pub field: Option<String>,
    /// What the expected build artifact has.
    pub expected: String,
    /// What the helper advertised.
    pub actual: String,
}

impl CapabilityMismatch {
    fn describe(&self) -> String {
        let mut out = format!("{} {}", self.kind, self.target);
        if let Some(field) = &self.field {
            out.push('.');
            out.push_str(field);
        }
        out.push_str(&format!(
            ": expected {}, advertised {}",
            self.expected, self.actual
        ));
        out
    }
}

/// Capabilities derived from one `apply_edits` input schema.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogCapabilities {
    /// Number of command variants in `properties.commands.items`.
    pub command_count: usize,
    /// Sorted command type discriminators (kebab-case).
    pub command_types: Vec<String>,
    /// Commands whose definition carries the optional `partId` field.
    pub part_id_commands: Vec<String>,
    /// `create-shape` `shape` enum values, sorted.
    pub shape_values: Vec<String>,
}

/// Matching recovery steps when the helper differs from the build artifact.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Remediation {
    /// Rebuild and copy the helper the host actually launches.
    pub restage_command: String,
    /// Reload the host so it re-reads `tools/list` from the new helper.
    pub restart_instruction: String,
}

/// The intended build artifact this diagnostic compares against.
#[derive(Debug, Clone)]
pub struct ExpectedContract {
    pub tool_names: Vec<String>,
    pub apply_edits_schema: Value,
    /// Canonical FNV-1a fingerprint of the full advertised tool catalog.
    pub catalog_fingerprint: String,
    /// `embedded` or `checkout`.
    pub source: String,
    /// Catalog profile this contract was loaded for.
    pub catalog_profile: CatalogProfile,
}

impl ExpectedContract {
    /// Compile-time embedded checked-in artifacts for one catalog profile.
    pub fn embedded(catalog_profile: CatalogProfile) -> Self {
        let catalog = crate::embedded_catalog_for(catalog_profile);
        let apply_edits_schema = catalog
            .get("tools")
            .and_then(Value::as_array)
            .and_then(|tools| tools.iter().find(|tool| tool["name"] == APPLY_EDITS))
            .and_then(|tool| tool.get("inputSchema"))
            .cloned()
            .expect("embedded catalog must advertise apply_edits inputSchema");
        if catalog_profile == CatalogProfile::Full {
            let generated: Value = serde_json::from_str(APPLY_EDITS_GENERATED_SCHEMA)
                .expect("checked-in generated apply_edits schema must parse");
            let generated_schema = generated
                .get("inputSchema")
                .cloned()
                .expect("embedded generated apply_edits schema must have an inputSchema");
            if canonical_json(&generated_schema) != canonical_json(&apply_edits_schema) {
                panic!(
                    "embedded full catalog apply_edits schema is stale against generated artifact"
                );
            }
        }
        let catalog_fingerprint = schema_fingerprint(&catalog);
        Self {
            tool_names: catalog_tool_names(&catalog)
                .expect("embedded scene tool catalog must list tool names"),
            apply_edits_schema,
            catalog_fingerprint,
            source: "embedded".to_owned(),
            catalog_profile,
        }
    }

    /// Read the checkout schema JSONs instead of the embedded copies for one
    /// selected catalog profile.
    pub fn from_checkout_dir(
        dir: &Path,
        catalog_profile: CatalogProfile,
    ) -> Result<Self, DiagnoseError> {
        let catalog_name = match catalog_profile {
            CatalogProfile::Full => "scene-tools.schema.json",
            CatalogProfile::Compact => "compact-tools.schema.json",
        };
        let mut catalog = read_json_file(dir, catalog_name)?;
        // The checked-in catalog contains the opt-in generated-component tool.
        // Match the effective server catalog when local artifact staging is
        // not configured, so diagnostics do not report a stale helper.
        if !crate::generated_artifact::is_configured() {
            if let Some(tools) = catalog.get_mut("tools").and_then(Value::as_array_mut) {
                tools.retain(|tool| {
                    tool.get("name").and_then(Value::as_str)
                        != Some(crate::APPLY_GENERATED_COMPONENT)
                });
            }
        }
        let tool_names =
            catalog_tool_names(&catalog).map_err(|message| DiagnoseError::ExpectedContract {
                stage: catalog_name,
                message,
            })?;
        if catalog_profile == CatalogProfile::Full {
            let generated = read_json_file(dir, "apply-edits.generated.json")?;
            let generated_schema = generated.get("inputSchema").cloned().ok_or_else(|| {
                DiagnoseError::ExpectedContract {
                    stage: "apply-edits.generated.json",
                    message: "inputSchema member is missing".to_owned(),
                }
            })?;
            let published = catalog
                .get("tools")
                .and_then(Value::as_array)
                .and_then(|tools| tools.iter().find(|tool| tool["name"] == APPLY_EDITS))
                .and_then(|tool| tool.get("inputSchema"))
                .cloned()
                .ok_or_else(|| DiagnoseError::ExpectedContract {
                    stage: catalog_name,
                    message: "apply_edits inputSchema member is missing".to_owned(),
                })?;
            if canonical_json(&published) != canonical_json(&generated_schema) {
                return Err(DiagnoseError::ExpectedContract {
                    stage: "checkout schema",
                    message: "scene-tools.schema.json apply_edits.inputSchema is stale against \
                              apply-edits.generated.json; run `npm run mcp:schema:check`"
                        .to_owned(),
                });
            }
        }
        let apply_edits_schema = catalog
            .get("tools")
            .and_then(Value::as_array)
            .and_then(|tools| tools.iter().find(|tool| tool["name"] == APPLY_EDITS))
            .and_then(|tool| tool.get("inputSchema"))
            .cloned()
            .ok_or_else(|| DiagnoseError::ExpectedContract {
                stage: catalog_name,
                message: "apply_edits inputSchema member is missing".to_owned(),
            })?;
        let catalog_fingerprint = schema_fingerprint(&catalog);
        Ok(Self {
            tool_names,
            apply_edits_schema,
            catalog_fingerprint,
            source: "checkout".to_owned(),
            catalog_profile,
        })
    }
}

fn read_json_file(dir: &Path, name: &str) -> Result<Value, DiagnoseError> {
    let path = dir.join(name);
    let text = std::fs::read_to_string(&path).map_err(|error| DiagnoseError::ExpectedContract {
        stage: "checkout schema",
        message: bounded(&format!("could not read {name}: {error}")),
    })?;
    serde_json::from_str(&text).map_err(|error| DiagnoseError::ExpectedContract {
        stage: "checkout schema",
        message: bounded(&format!("{name} is not valid JSON: {error}")),
    })
}

fn catalog_tool_names(catalog: &Value) -> Result<Vec<String>, String> {
    let tools = catalog
        .get("tools")
        .and_then(Value::as_array)
        .ok_or_else(|| "tools array is missing".to_owned())?;
    let mut names = Vec::with_capacity(tools.len());
    for tool in tools {
        let name = tool
            .get("name")
            .and_then(Value::as_str)
            .ok_or_else(|| "tool entry without a string name".to_owned())?;
        names.push(name.to_owned());
    }
    Ok(names)
}

/// One validated role entry of the advertised specialist capability matrix.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpecialistRoleMatrix {
    pub role: String,
    pub read_only: bool,
    pub authoring: bool,
    pub export_authorized: bool,
    pub export_authorization: Option<String>,
    pub allowed_tools: Vec<String>,
    pub allowed_commands: Vec<String>,
    pub authoring_paths: Vec<String>,
    pub role_guidance: String,
}

/// Validated bounded specialist metadata advertised in initialize `_meta`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpecialistReport {
    pub version: u32,
    pub role: String,
    pub role_configured: bool,
    pub active_role: String,
    pub catalog_profile: String,
    pub catalog_filtered: bool,
    pub read_only: bool,
    pub authoring: bool,
    pub export_authorized: bool,
    pub export_authorization: Option<String>,
    pub allowed_tools: Vec<String>,
    pub allowed_commands: Vec<String>,
    pub specialist_tools: Vec<String>,
    pub authoring_paths: Vec<String>,
    pub role_guidance: String,
    pub capability_matrix: Vec<SpecialistRoleMatrix>,
}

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
    /// Validated build identity from initialize `_meta`, when published.
    pub helper_build_identity: Option<BuildIdentity>,
    /// Expected canonical catalog fingerprint from the intended build artifact.
    pub expected_catalog_fingerprint: String,
    /// Expected catalog profile (`full` or `compact`).
    pub expected_catalog_profile: String,
    /// `match` | `drift` | `missing` | `malformed`.
    pub identity_status: String,
    /// Static or validated identity explanation when identity is not a match.
    pub identity_diagnostic: Option<String>,
    /// Tool names the helper advertises via `tools/list`, sorted.
    pub advertised_tools: Vec<String>,
    /// Expected tool names from the intended build artifact, sorted.
    pub expected_tools: Vec<String>,
    /// Expected tools the helper does **not** advertise.
    pub missing_tools: Vec<String>,
    /// Advertised tools this crate does not expect (informational).
    pub extra_tools: Vec<String>,
    /// `match` | `drift` | `missing-apply_edits`.
    pub schema_status: String,
    /// FNV-1a fingerprint of the advertised `apply_edits` inputSchema.
    pub advertised_schema_fingerprint: Option<String>,
    /// FNV-1a fingerprint of the expected inputSchema.
    pub expected_schema_fingerprint: String,
    /// `tools/list` pages followed (1 when the helper does not paginate).
    pub catalog_pages: usize,
    /// `embedded` or `checkout`, naming the expected contract source.
    pub expected_source: String,
    /// Schema-derived capabilities the helper advertised.
    pub advertised_capabilities: Option<CatalogCapabilities>,
    /// Schema-derived capabilities of the intended build artifact.
    pub expected_capabilities: CatalogCapabilities,
    /// Precise capability mismatches (empty when capabilities align).
    pub capability_mismatches: Vec<CapabilityMismatch>,
    /// True when `capability_mismatches` was capped at [`MAX_MISMATCHES`].
    pub capability_mismatches_truncated: bool,
    /// Helper-side verdict, independent of the host section.
    pub compatible: bool,
    /// Restage/restart steps present whenever the helper verdict is `false`.
    pub remediation: Option<Remediation>,
    /// Host-reported comparison; `None` when no host list was provided.
    pub host: Option<HostComparison>,
    /// Validated opt-in specialist role/capability metadata, when published.
    pub specialist: Option<SpecialistReport>,
}

impl DiagnosticReport {
    /// Helper-side verdict: no missing tools, no schema drift and no
    /// capability mismatch. The host section never affects this verdict.
    pub fn matches_expected(&self) -> bool {
        self.compatible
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

/// Follow one level (bounded) of `#/$defs/...` references.
fn resolve_definition<'a>(root: &'a Value, entry: &'a Value) -> Option<&'a Value> {
    let mut current = entry;
    let mut steps = 0;
    while let Some(reference) = current.get("$ref").and_then(Value::as_str) {
        let name = reference.strip_prefix("#/$defs/")?;
        current = root.get("$defs")?.get(name)?;
        steps += 1;
        if steps > 8 {
            return None;
        }
    }
    Some(current)
}

/// Command type discriminator -> (`$defs` name, resolved definition).
///
/// Commands whose `$defs` entry is a `oneOf`/`anyOf` of space variants (for
/// example `draw-face-shape`) contribute the union of their variant fields
/// under the single shared command type.
fn command_definitions(schema: &Value) -> BTreeMap<String, (String, Value)> {
    let mut commands = BTreeMap::new();
    let Some(items) = schema
        .get("properties")
        .and_then(|properties| properties.get("commands"))
        .and_then(|commands| commands.get("items"))
    else {
        return commands;
    };
    // Compact catalogs advertise one inline object with a command-type enum
    // instead of `$ref` variants. Keep capability names comparable without
    // consulting `$defs`.
    if let Some(names) = items
        .get("properties")
        .and_then(|properties| properties.get("type"))
        .and_then(|discriminator| discriminator.get("enum"))
        .and_then(Value::as_array)
    {
        for name in names.iter().filter_map(Value::as_str) {
            commands.insert(
                name.to_owned(),
                (
                    String::new(),
                    json!({
                        "type": "object",
                        "properties": { "type": { "const": name } }
                    }),
                ),
            );
        }
        return commands;
    }
    let Some(variants) = items
        .get("oneOf")
        .or_else(|| items.get("anyOf"))
        .and_then(Value::as_array)
    else {
        return commands;
    };
    for variant in variants {
        collect_command_definition(schema, variant, &mut commands);
    }
    commands
}

fn collect_command_definition(
    schema: &Value,
    entry: &Value,
    commands: &mut BTreeMap<String, (String, Value)>,
) {
    let def_name = entry
        .get("$ref")
        .and_then(Value::as_str)
        .and_then(|reference| reference.strip_prefix("#/$defs/"))
        .unwrap_or("")
        .to_owned();
    let Some(definition) = resolve_definition(schema, entry) else {
        return;
    };
    if let Some(command_type) = definition
        .get("properties")
        .and_then(|properties| properties.get("type"))
        .and_then(|discriminator| discriminator.get("const"))
        .and_then(Value::as_str)
    {
        let merged = commands
            .entry(command_type.to_owned())
            .or_insert_with(|| (def_name.clone(), definition.clone()));
        if merged.0.is_empty() {
            merged.0 = def_name.clone();
        }
        if let (Some(existing), Some(additional)) = (
            merged
                .1
                .get_mut("properties")
                .and_then(Value::as_object_mut),
            definition.get("properties").and_then(Value::as_object),
        ) {
            for (name, value) in additional {
                existing
                    .entry(name.clone())
                    .or_insert_with(|| value.clone());
            }
        }
        return;
    }
    if let Some(nested) = definition
        .get("oneOf")
        .or_else(|| definition.get("anyOf"))
        .and_then(Value::as_array)
    {
        for item in nested {
            collect_command_definition(schema, item, commands);
        }
    }
}

fn property_names(definition: &Value) -> BTreeSet<String> {
    definition
        .get("properties")
        .and_then(Value::as_object)
        .map(|properties| properties.keys().cloned().collect())
        .unwrap_or_default()
}

/// Capabilities named by the task's acceptance checks, derived from schema
/// shape rather than a fixed command count.
pub fn extract_capabilities(schema: &Value) -> CatalogCapabilities {
    let commands = command_definitions(schema);
    let mut part_id_commands = Vec::new();
    for (command_type, (_, definition)) in &commands {
        if definition
            .get("properties")
            .map(|properties| properties.get("partId").is_some())
            .unwrap_or(false)
        {
            part_id_commands.push(command_type.clone());
        }
    }
    let mut shape_values: Vec<String> = commands
        .get("create-shape")
        .and_then(|(_, definition)| definition.get("properties"))
        .and_then(|properties| properties.get("shape"))
        .and_then(|shape| shape.get("enum"))
        .and_then(Value::as_array)
        .map(|values| {
            values
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    shape_values.sort();
    CatalogCapabilities {
        command_count: commands.len(),
        command_types: commands.keys().cloned().collect(),
        part_id_commands,
        shape_values,
    }
}

/// Compare schema-derived capabilities. `bool` is true when the list was
/// capped at [`MAX_MISMATCHES`]. Equal counts never suppress a mismatch:
/// commands and fields are compared by name, not cardinality.
pub fn compare_capabilities(
    expected: &Value,
    advertised: &Value,
) -> (Vec<CapabilityMismatch>, bool) {
    let expected_commands = command_definitions(expected);
    let advertised_commands = command_definitions(advertised);
    let expected_names: BTreeSet<&String> = expected_commands.keys().collect();
    let advertised_names: BTreeSet<&String> = advertised_commands.keys().collect();
    let mut mismatches = Vec::new();

    for command_type in expected_names.difference(&advertised_names) {
        mismatches.push(CapabilityMismatch {
            kind: "missing-command".to_owned(),
            target: (*command_type).clone(),
            field: None,
            expected: "present".to_owned(),
            actual: "absent".to_owned(),
        });
    }
    for command_type in advertised_names.difference(&expected_names) {
        mismatches.push(CapabilityMismatch {
            kind: "extra-command".to_owned(),
            target: (*command_type).clone(),
            field: None,
            expected: "absent".to_owned(),
            actual: "present".to_owned(),
        });
    }
    for command_type in expected_names.intersection(&advertised_names) {
        let expected_fields = property_names(&expected_commands[*command_type].1);
        let advertised_fields = property_names(&advertised_commands[*command_type].1);
        for field in expected_fields.difference(&advertised_fields) {
            mismatches.push(CapabilityMismatch {
                kind: "missing-field".to_owned(),
                target: (*command_type).clone(),
                field: Some(field.clone()),
                expected: "present".to_owned(),
                actual: "absent".to_owned(),
            });
        }
        for field in advertised_fields.difference(&expected_fields) {
            mismatches.push(CapabilityMismatch {
                kind: "extra-field".to_owned(),
                target: (*command_type).clone(),
                field: Some(field.clone()),
                expected: "absent".to_owned(),
                actual: "present".to_owned(),
            });
        }
    }

    let expected_shapes: BTreeSet<String> = extract_capabilities(expected)
        .shape_values
        .into_iter()
        .collect();
    let advertised_shapes: BTreeSet<String> = extract_capabilities(advertised)
        .shape_values
        .into_iter()
        .collect();
    for value in expected_shapes.difference(&advertised_shapes) {
        mismatches.push(CapabilityMismatch {
            kind: "missing-shape-value".to_owned(),
            target: "create-shape".to_owned(),
            field: Some("shape".to_owned()),
            expected: value.clone(),
            actual: "absent".to_owned(),
        });
    }
    for value in advertised_shapes.difference(&expected_shapes) {
        mismatches.push(CapabilityMismatch {
            kind: "extra-shape-value".to_owned(),
            target: "create-shape".to_owned(),
            field: Some("shape".to_owned()),
            expected: "absent".to_owned(),
            actual: value.clone(),
        });
    }

    let truncated = mismatches.len() > MAX_MISMATCHES;
    mismatches.truncate(MAX_MISMATCHES);
    (mismatches, truncated)
}

/// First differing JSON path (deterministic key order), used as a precise
/// pointer when capabilities align but a constraint still differs.
fn first_difference(
    expected: &Value,
    advertised: &Value,
    path: &str,
) -> Option<(String, Value, Value)> {
    match (expected, advertised) {
        (Value::Object(expected_map), Value::Object(advertised_map)) => {
            let keys: BTreeSet<&String> =
                expected_map.keys().chain(advertised_map.keys()).collect();
            for key in keys {
                let next = format!("{path}.{key}");
                match (expected_map.get(key), advertised_map.get(key)) {
                    (Some(expected_value), Some(advertised_value)) => {
                        if expected_value != advertised_value {
                            if let Some(found) =
                                first_difference(expected_value, advertised_value, &next)
                            {
                                return Some(found);
                            }
                        }
                    }
                    (Some(expected_value), None) => {
                        return Some((
                            next,
                            expected_value.clone(),
                            Value::String("(absent)".to_owned()),
                        ));
                    }
                    (None, Some(advertised_value)) => {
                        return Some((
                            next,
                            Value::String("(absent)".to_owned()),
                            advertised_value.clone(),
                        ));
                    }
                    (None, None) => {}
                }
            }
            None
        }
        (Value::Array(expected_items), Value::Array(advertised_items)) => {
            if expected_items.len() != advertised_items.len() {
                return Some((
                    format!("{path}.length"),
                    json!(expected_items.len()),
                    json!(advertised_items.len()),
                ));
            }
            for (index, (expected_item, advertised_item)) in expected_items
                .iter()
                .zip(advertised_items.iter())
                .enumerate()
            {
                if expected_item != advertised_item {
                    if let Some(found) = first_difference(
                        expected_item,
                        advertised_item,
                        &format!("{path}[{index}]"),
                    ) {
                        return Some(found);
                    }
                }
            }
            None
        }
        _ if expected != advertised => {
            Some((path.to_owned(), expected.clone(), advertised.clone()))
        }
        _ => None,
    }
}

fn bounded(text: &str) -> String {
    let mut snippet: String = text.chars().take(MAX_SNIPPET).collect();
    if text.chars().count() > MAX_SNIPPET {
        snippet.push('…');
    }
    snippet
}

fn bounded_value(value: &Value) -> String {
    bounded(&canonical_json(value))
}

fn set_diff(expected: &BTreeSet<String>, actual: &BTreeSet<String>) -> Vec<String> {
    expected.difference(actual).cloned().collect()
}

/// Restage/rebuild and restart guidance for a helper whose catalog differs
/// from the intended build artifact. A helper inside an app bundle needs the
/// bundled app rebuilt, not just the Tauri sidecar input staged.
pub fn remediation_for(helper: &Path) -> Remediation {
    let display = helper.to_string_lossy();
    let profile = if display.contains("release") {
        "release"
    } else {
        "debug"
    };
    let packaged = display.contains(".app/Contents/MacOS/") || display.contains("/bundle/macos/");
    let restage_command = if packaged {
        "npm run desktop:build".to_owned()
    } else {
        format!("npm run desktop:stage-mcp -- --profile {profile}")
    };
    Remediation {
        restage_command,
        restart_instruction: "restart the desktop app (reinstall the rebuilt app bundle \
                              when the configured helper lives in a copied app), or run \
                              `opencode reload` (or `opencode service restart`) in OpenCode, \
                              then start a fresh session so the host re-reads tools/list; \
                              keep the same helper path"
            .to_owned(),
    }
}

#[derive(Debug)]
enum IdentityObservation {
    Present(BuildIdentity),
    Missing,
    Malformed,
}

fn valid_hex16(value: &Value) -> Option<String> {
    let text = value.as_str()?;
    let valid = text.len() == 16
        && text
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte));
    valid.then(|| text.to_owned())
}

fn valid_profile(value: &Value) -> Option<String> {
    let text = value.as_str()?;
    matches!(text, "debug" | "release").then(|| text.to_owned())
}

fn valid_catalog_profile(value: &Value) -> Option<String> {
    let text = value.as_str()?;
    CatalogProfile::parse(text).map(|profile| profile.as_str().to_owned())
}

/// Read identity from initialize metadata without echoing arbitrary helper
/// strings: only bounded, validated tokens are retained.
fn observe_build_identity(init: &Value) -> IdentityObservation {
    let Some(meta) = init.get("_meta").and_then(Value::as_object) else {
        return IdentityObservation::Missing;
    };
    let Some(raw) = meta.get(BUILD_IDENTITY_META_KEY) else {
        return IdentityObservation::Missing;
    };
    let Some(object) = raw.as_object() else {
        return IdentityObservation::Malformed;
    };
    let Some(build_id) = object.get("buildId").and_then(valid_hex16) else {
        return IdentityObservation::Malformed;
    };
    let Some(profile) = object.get("profile").and_then(valid_profile) else {
        return IdentityObservation::Malformed;
    };
    let Some(catalog_fingerprint) = object.get("catalogFingerprint").and_then(valid_hex16) else {
        return IdentityObservation::Malformed;
    };
    // Older helpers omit catalogProfile; treat them as full for legacy
    // compatibility, while compact helpers must publish the field.
    let catalog_profile = match object.get("catalogProfile") {
        None => crate::legacy_catalog_profile_string(),
        Some(value) => match valid_catalog_profile(value) {
            Some(profile) => profile,
            None => return IdentityObservation::Malformed,
        },
    };
    IdentityObservation::Present(BuildIdentity {
        build_id,
        profile,
        catalog_fingerprint,
        catalog_profile,
    })
}

enum SpecialistObservation {
    Missing,
    Present(SpecialistReport),
    Malformed,
}

fn parse_bounded_string_list(value: &Value, max_items: usize) -> Option<Vec<String>> {
    let items = value.as_array()?;
    if items.len() > max_items {
        return None;
    }
    let mut seen = BTreeSet::new();
    let mut parsed = Vec::with_capacity(items.len());
    for item in items {
        let text = item.as_str()?;
        if text.is_empty()
            || text.len() > 128
            || text.chars().any(|ch| ch.is_control())
            || !seen.insert(text.to_owned())
        {
            return None;
        }
        parsed.push(text.to_owned());
    }
    Some(parsed)
}

fn expected_role_matrix(capability: &specialist::RoleCapability) -> SpecialistRoleMatrix {
    SpecialistRoleMatrix {
        role: capability.role.as_str().to_owned(),
        read_only: capability.read_only,
        authoring: capability.authoring,
        export_authorized: capability.export_authorized,
        export_authorization: capability
            .export_authorized
            .then(|| specialist::SPECIALIST_EXPORT_AUTHORIZATION.to_owned()),
        allowed_tools: capability
            .tools
            .iter()
            .map(|name| (*name).to_owned())
            .collect(),
        allowed_commands: capability
            .commands
            .iter()
            .map(|name| (*name).to_owned())
            .collect(),
        authoring_paths: capability
            .authoring_paths
            .iter()
            .map(|name| (*name).to_owned())
            .collect(),
        role_guidance: specialist::role_guidance(capability.role).to_owned(),
    }
}

fn parse_role_matrix(value: &Value) -> Option<SpecialistRoleMatrix> {
    let object = value.as_object()?;
    if object.len() != 9 {
        return None;
    }
    let role_text = object.get("role")?.as_str()?;
    let role = SpecialistRole::parse(role_text)?;
    let capability = specialist::role_capability(role);
    let parsed = SpecialistRoleMatrix {
        role: role_text.to_owned(),
        read_only: object.get("readOnly")?.as_bool()?,
        authoring: object.get("authoring")?.as_bool()?,
        export_authorized: object.get("exportAuthorized")?.as_bool()?,
        export_authorization: match object.get("exportAuthorization")? {
            Value::Null => None,
            Value::String(text) if text == specialist::SPECIALIST_EXPORT_AUTHORIZATION => {
                Some(text.clone())
            }
            _ => return None,
        },
        allowed_tools: parse_bounded_string_list(object.get("allowedTools")?, 64)?,
        allowed_commands: parse_bounded_string_list(object.get("allowedCommands")?, 200)?,
        authoring_paths: parse_bounded_string_list(object.get("authoringPaths")?, 32)?,
        role_guidance: object.get("roleGuidance")?.as_str()?.to_owned(),
    };
    (parsed == expected_role_matrix(capability)).then_some(parsed)
}

/// Read the opt-in specialist metadata without echoing arbitrary helper
/// strings: only exact bounded values matching the crate capability matrix
/// are retained.
fn observe_specialist_metadata(init: &Value, profile: CatalogProfile) -> SpecialistObservation {
    let Some(meta) = init.get("_meta").and_then(Value::as_object) else {
        return SpecialistObservation::Missing;
    };
    let Some(raw) = meta.get(SPECIALIST_META_KEY) else {
        return SpecialistObservation::Missing;
    };
    let Some(object) = raw.as_object() else {
        return SpecialistObservation::Malformed;
    };
    if object.len() != 16 {
        return SpecialistObservation::Malformed;
    }
    let Some(version) = object.get("version").and_then(Value::as_u64) else {
        return SpecialistObservation::Malformed;
    };
    if version != u64::from(specialist::SPECIALIST_CONFIG_VERSION) {
        return SpecialistObservation::Malformed;
    }
    let Some(role_text) = object.get("role").and_then(Value::as_str) else {
        return SpecialistObservation::Malformed;
    };
    let Some(role) = SpecialistRole::parse(role_text) else {
        return SpecialistObservation::Malformed;
    };
    let Some(active_role_text) = object.get("activeRole").and_then(Value::as_str) else {
        return SpecialistObservation::Malformed;
    };
    if SpecialistRole::parse(active_role_text).is_none() {
        return SpecialistObservation::Malformed;
    }
    let Some(role_configured) = object.get("roleConfigured").and_then(Value::as_bool) else {
        return SpecialistObservation::Malformed;
    };
    let Some(catalog_profile_text) = object.get("catalogProfile").and_then(Value::as_str) else {
        return SpecialistObservation::Malformed;
    };
    let Some(catalog_profile) = CatalogProfile::parse(catalog_profile_text) else {
        return SpecialistObservation::Malformed;
    };
    if catalog_profile != profile {
        return SpecialistObservation::Malformed;
    }
    let Some(catalog_filtered) = object.get("catalogFiltered").and_then(Value::as_bool) else {
        return SpecialistObservation::Malformed;
    };
    let expected_filtered = role_configured && profile == CatalogProfile::Compact;
    if catalog_filtered != expected_filtered {
        return SpecialistObservation::Malformed;
    }
    if !role_configured && role_text != active_role_text {
        return SpecialistObservation::Malformed;
    }
    let capability = specialist::role_capability(role);
    let Some(read_only) = object.get("readOnly").and_then(Value::as_bool) else {
        return SpecialistObservation::Malformed;
    };
    let Some(authoring) = object.get("authoring").and_then(Value::as_bool) else {
        return SpecialistObservation::Malformed;
    };
    let Some(export_authorized) = object.get("exportAuthorized").and_then(Value::as_bool) else {
        return SpecialistObservation::Malformed;
    };
    let export_authorization = match object.get("exportAuthorization") {
        Some(Value::Null) => None,
        Some(Value::String(text)) if text == specialist::SPECIALIST_EXPORT_AUTHORIZATION => {
            Some(text.clone())
        }
        _ => return SpecialistObservation::Malformed,
    };
    let Some(allowed_tools) = object
        .get("allowedTools")
        .and_then(|value| parse_bounded_string_list(value, 64))
    else {
        return SpecialistObservation::Malformed;
    };
    let Some(allowed_commands) = object
        .get("allowedCommands")
        .and_then(|value| parse_bounded_string_list(value, 200))
    else {
        return SpecialistObservation::Malformed;
    };
    let Some(specialist_tools) = object
        .get("specialistTools")
        .and_then(|value| parse_bounded_string_list(value, 8))
    else {
        return SpecialistObservation::Malformed;
    };
    let Some(authoring_paths) = object
        .get("authoringPaths")
        .and_then(|value| parse_bounded_string_list(value, 32))
    else {
        return SpecialistObservation::Malformed;
    };
    let Some(role_guidance) = object.get("roleGuidance").and_then(Value::as_str) else {
        return SpecialistObservation::Malformed;
    };
    let Some(matrix_values) = object.get("capabilityMatrix").and_then(Value::as_array) else {
        return SpecialistObservation::Malformed;
    };
    if matrix_values.len() != specialist::role_capabilities().len() {
        return SpecialistObservation::Malformed;
    }
    let Some(capability_matrix) = matrix_values
        .iter()
        .map(parse_role_matrix)
        .collect::<Option<Vec<_>>>()
    else {
        return SpecialistObservation::Malformed;
    };
    let expected = expected_role_matrix(capability);
    let parsed = SpecialistReport {
        version: version as u32,
        role: role_text.to_owned(),
        role_configured,
        active_role: active_role_text.to_owned(),
        catalog_profile: catalog_profile_text.to_owned(),
        catalog_filtered,
        read_only,
        authoring,
        export_authorized,
        export_authorization,
        allowed_tools,
        allowed_commands,
        specialist_tools,
        authoring_paths,
        role_guidance: role_guidance.to_owned(),
        capability_matrix,
    };
    let valid = parsed.read_only == expected.read_only
        && parsed.authoring == expected.authoring
        && parsed.export_authorized == expected.export_authorized
        && parsed.export_authorization == expected.export_authorization
        && parsed.allowed_tools == expected.allowed_tools
        && parsed.allowed_commands == expected.allowed_commands
        && parsed.specialist_tools == specialist::SPECIALIST_TOOL_NAMES
        && parsed.authoring_paths == expected.authoring_paths
        && parsed.role_guidance == expected.role_guidance
        && parsed.capability_matrix
            == specialist::role_capabilities()
                .iter()
                .map(expected_role_matrix)
                .collect::<Vec<_>>();
    if valid {
        SpecialistObservation::Present(parsed)
    } else {
        SpecialistObservation::Malformed
    }
}

/// Spawn `helper`, run initialize + paginated tools/list, and build the
/// report. The child is always reaped before this returns (success or
/// failure).
pub fn run_diagnostic(
    helper: &Path,
    opts: &DiagnoseOptions,
) -> Result<DiagnosticReport, DiagnoseError> {
    let contract = match &opts.expected_schema_dir {
        Some(dir) => ExpectedContract::from_checkout_dir(dir, opts.catalog_profile)?,
        None => ExpectedContract::embedded(opts.catalog_profile),
    };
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

    let mut result = run_handshake(&mut child, opts, &contract, deadline);
    if let Ok(report) = &mut result {
        report.helper = helper.display().to_string();
        if !report.compatible {
            report.remediation = Some(remediation_for(helper));
        }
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
    contract: &ExpectedContract,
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
    let identity_observation = observe_build_identity(&init);
    let specialist_observation = observe_specialist_metadata(&init, opts.catalog_profile);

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
    let mut catalog_pages = 0usize;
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
        catalog_pages += 1;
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
    let mut specialist_report: Option<SpecialistReport> = None;
    let mut specialist_mismatches: Vec<CapabilityMismatch> = Vec::new();
    match specialist_observation {
        SpecialistObservation::Missing => {}
        SpecialistObservation::Malformed => specialist_mismatches.push(CapabilityMismatch {
            kind: "invalid-specialist-metadata".to_owned(),
            target: format!("initialize._meta.{SPECIALIST_META_KEY}"),
            field: None,
            expected: "valid bounded role capability metadata".to_owned(),
            actual: "malformed".to_owned(),
        }),
        SpecialistObservation::Present(report) => specialist_report = Some(report),
    }

    let mut expected: BTreeSet<String> = contract.tool_names.iter().cloned().collect();
    let mut expected_apply_schema = contract.apply_edits_schema.clone();
    let mut expected_has_apply = expected.contains(APPLY_EDITS);
    let role_filtered = specialist_report
        .as_ref()
        .is_some_and(|report| report.catalog_filtered);
    if role_filtered {
        let report = specialist_report
            .as_ref()
            .expect("filtered specialist report is present");
        let role = SpecialistRole::parse(&report.role).expect("validated specialist role parses");
        expected = contract
            .catalog_profile
            .tool_names()
            .iter()
            .filter(|name| specialist::role_allows_tool(role, name))
            .map(|name| (*name).to_owned())
            .collect();
        expected_has_apply = expected.contains(APPLY_EDITS);
        if expected_has_apply {
            specialist::apply_role_to_compact_schema(APPLY_EDITS, &mut expected_apply_schema, role);
        }
    }
    let expected_fp = schema_fingerprint(&expected_apply_schema);
    let expected_capabilities = if expected_has_apply {
        extract_capabilities(&expected_apply_schema)
    } else {
        CatalogCapabilities {
            command_count: 0,
            command_types: Vec::new(),
            part_id_commands: Vec::new(),
            shape_values: Vec::new(),
        }
    };
    let (schema_status, advertised_fp, advertised_capabilities, mut mismatches, mut truncated) =
        if expected_has_apply {
            match &advertised_apply_schema {
                // Tool advertised but carried no inputSchema object: drift, not missing.
                Some(schema) => {
                    let fp = schema_fingerprint(schema);
                    let (mut mismatches, mut truncated) =
                        compare_capabilities(&expected_apply_schema, schema);
                    if mismatches.is_empty() && fp != expected_fp {
                        if let Some((path, expected_value, advertised_value)) =
                            first_difference(&expected_apply_schema, schema, "inputSchema")
                        {
                            mismatches.push(CapabilityMismatch {
                                kind: "schema-path".to_owned(),
                                target: path,
                                field: None,
                                expected: bounded_value(&expected_value),
                                actual: bounded_value(&advertised_value),
                            });
                        }
                    }
                    truncated |= mismatches.len() > MAX_MISMATCHES;
                    mismatches.truncate(MAX_MISMATCHES);
                    let status = if fp == expected_fp { "match" } else { "drift" };
                    (
                        status.to_owned(),
                        Some(fp),
                        Some(extract_capabilities(schema)),
                        mismatches,
                        truncated,
                    )
                }
                None if advertised.contains(APPLY_EDITS) => {
                    ("drift".to_owned(), None, None, Vec::new(), false)
                }
                None => (
                    "missing-apply_edits".to_owned(),
                    None,
                    None,
                    Vec::new(),
                    false,
                ),
            }
        } else {
            match &advertised_apply_schema {
                Some(schema) => (
                    "drift".to_owned(),
                    Some(schema_fingerprint(schema)),
                    Some(extract_capabilities(schema)),
                    Vec::new(),
                    false,
                ),
                None if advertised.contains(APPLY_EDITS) => {
                    ("drift".to_owned(), None, None, Vec::new(), false)
                }
                None => ("not-applicable".to_owned(), None, None, Vec::new(), false),
            }
        };
    if !specialist_mismatches.is_empty() {
        mismatches.splice(0..0, specialist_mismatches);
        truncated |= mismatches.len() > MAX_MISMATCHES;
        mismatches.truncate(MAX_MISMATCHES);
    }
    let missing_tools = set_diff(&expected, &advertised);
    let extra_tools = set_diff(&advertised, &expected);
    if role_filtered {
        for tool in &extra_tools {
            if !specialist::SPECIALIST_TOOL_NAMES.contains(&tool.as_str()) {
                mismatches.push(CapabilityMismatch {
                    kind: "role-tool-not-allowed".to_owned(),
                    target: tool.clone(),
                    field: None,
                    expected: "absent for configured role".to_owned(),
                    actual: "present".to_owned(),
                });
            }
        }
    }
    let expected_catalog_fingerprint = contract.catalog_fingerprint.clone();
    let expected_catalog_profile = contract.catalog_profile.as_str().to_owned();
    let (helper_build_identity, identity_status, identity_diagnostic) = match identity_observation {
        IdentityObservation::Present(identity) => {
            let fingerprint_match = identity.catalog_fingerprint == expected_catalog_fingerprint;
            let profile_match = identity.catalog_profile == expected_catalog_profile;
            if fingerprint_match && profile_match {
                (Some(identity), "match".to_owned(), None)
            } else {
                let mut reasons = Vec::new();
                if !fingerprint_match {
                    reasons.push(format!(
                        "catalog fingerprint {} differs from expected {}",
                        identity.catalog_fingerprint, expected_catalog_fingerprint
                    ));
                }
                if !profile_match {
                    reasons.push(format!(
                        "catalog profile {} differs from expected {}",
                        identity.catalog_profile, expected_catalog_profile
                    ));
                }
                let diagnostic = format!(
                    "helper build identity {}; restage the helper or select the matching profile",
                    reasons.join(" and ")
                );
                (Some(identity), "drift".to_owned(), Some(diagnostic))
            }
        }
        IdentityObservation::Missing => (
            None,
            "missing".to_owned(),
            Some(
                "helper initialize metadata omitted build identity; restage the helper to \
                 publish build identity"
                    .to_owned(),
            ),
        ),
        IdentityObservation::Malformed => (
            None,
            "malformed".to_owned(),
            Some(
                "helper initialize metadata has malformed build identity; restage the helper"
                    .to_owned(),
            ),
        ),
    };
    if identity_status == "drift" {
        if let Some(identity) = &helper_build_identity {
            let mut insert_at = 0usize;
            if identity.catalog_fingerprint != expected_catalog_fingerprint {
                mismatches.insert(
                    insert_at,
                    CapabilityMismatch {
                        kind: "catalog-fingerprint".to_owned(),
                        target: format!(
                            "initialize._meta.{BUILD_IDENTITY_META_KEY}.catalogFingerprint"
                        ),
                        field: None,
                        expected: expected_catalog_fingerprint.clone(),
                        actual: identity.catalog_fingerprint.clone(),
                    },
                );
                insert_at += 1;
            }
            if identity.catalog_profile != expected_catalog_profile {
                mismatches.insert(
                    insert_at,
                    CapabilityMismatch {
                        kind: "catalog-profile".to_owned(),
                        target: format!(
                            "initialize._meta.{BUILD_IDENTITY_META_KEY}.catalogProfile"
                        ),
                        field: None,
                        expected: expected_catalog_profile.clone(),
                        actual: identity.catalog_profile.clone(),
                    },
                );
            }
        }
    } else if identity_status == "malformed" {
        mismatches.insert(
            0,
            CapabilityMismatch {
                kind: "invalid-build-identity".to_owned(),
                target: format!("initialize._meta.{BUILD_IDENTITY_META_KEY}"),
                field: None,
                expected: "valid build identity".to_owned(),
                actual: "malformed".to_owned(),
            },
        );
    }
    truncated |= mismatches.len() > MAX_MISMATCHES;
    mismatches.truncate(MAX_MISMATCHES);
    let identity_compatible = identity_status != "drift" && identity_status != "malformed";
    let schema_compatible = if expected_has_apply {
        schema_status == "match"
    } else {
        schema_status == "not-applicable"
    };
    let compatible = missing_tools.is_empty()
        && schema_compatible
        && mismatches.is_empty()
        && identity_compatible;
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
        helper_build_identity,
        expected_catalog_fingerprint,
        expected_catalog_profile,
        identity_status,
        identity_diagnostic,
        advertised_tools: advertised.iter().cloned().collect(),
        expected_tools: expected.iter().cloned().collect(),
        missing_tools,
        extra_tools,
        schema_status,
        advertised_schema_fingerprint: advertised_fp,
        expected_schema_fingerprint: expected_fp,
        catalog_pages,
        expected_source: contract.source.clone(),
        advertised_capabilities,
        expected_capabilities,
        capability_mismatches: mismatches,
        capability_mismatches_truncated: truncated,
        compatible,
        remediation: None,
        host,
        specialist: specialist_report,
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
    match &report.helper_build_identity {
        Some(identity) => {
            out.push_str(&format!(
                "helper build: {} (profile {}, catalog {})\n",
                identity.build_id, identity.profile, identity.catalog_profile
            ));
            out.push_str(&format!(
                "helper catalog fingerprint: {}\n",
                identity.catalog_fingerprint
            ));
        }
        None => out.push_str("helper build: (not published)\n"),
    }
    out.push_str(&format!(
        "expected catalog fingerprint: {}\n",
        report.expected_catalog_fingerprint
    ));
    out.push_str(&format!(
        "expected catalog profile: {}\n",
        report.expected_catalog_profile
    ));
    out.push_str(&format!("build identity: {}\n", report.identity_status));
    if let Some(diagnostic) = &report.identity_diagnostic {
        out.push_str(&format!("build identity diagnostic: {diagnostic}\n"));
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
    out.push_str(&format!(
        "catalog pages: {} (expected contract: {})\n",
        report.catalog_pages, report.expected_source
    ));
    if let Some(specialist) = &report.specialist {
        out.push_str(&format!(
            "specialist role: {} (role configured: {}, catalog filtered: {}, read-only: {}, export authorized: {})\n",
            specialist.role,
            specialist.role_configured,
            specialist.catalog_filtered,
            specialist.read_only,
            specialist.export_authorized
        ));
        out.push_str(&format!(
            "specialist allowed commands ({}): {}\n",
            specialist.allowed_commands.len(),
            list(&specialist.allowed_commands)
        ));
    }
    out.push_str(&format!(
        "commands: advertised {} / expected {}\n",
        report
            .advertised_capabilities
            .as_ref()
            .map(|capabilities| capabilities.command_count)
            .unwrap_or(0),
        report.expected_capabilities.command_count
    ));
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
    if report.capability_mismatches.is_empty() {
        out.push_str("capability mismatches: (none)\n");
    } else {
        out.push_str(&format!(
            "capability mismatches ({}):\n",
            report.capability_mismatches.len()
        ));
        for mismatch in &report.capability_mismatches {
            out.push_str(&format!("  - {}\n", mismatch.describe()));
        }
        if report.capability_mismatches_truncated {
            out.push_str(&format!("  - (truncated at {MAX_MISMATCHES} mismatches)\n"));
        }
    }
    out.push_str(&format!(
        "verdict: {}\n",
        if report.matches_expected() {
            "helper matches the intended build artifact"
        } else {
            "DRIFT detected: helper differs from the intended build artifact"
        }
    ));
    if let Some(remediation) = &report.remediation {
        out.push_str("remediation:\n");
        out.push_str(&format!(
            "  rebuild/restage helper: {}\n",
            remediation.restage_command
        ));
        out.push_str(&format!(
            "  reload/restart host: {}\n",
            remediation.restart_instruction
        ));
    }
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

    fn checkout_schema_dir() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("schema")
    }

    fn expected_schema() -> Value {
        expected_apply_edits_schema()
    }

    fn mismatch_kinds(mismatches: &[CapabilityMismatch]) -> Vec<(String, String, Option<String>)> {
        mismatches
            .iter()
            .map(|mismatch| {
                (
                    mismatch.kind.clone(),
                    mismatch.target.clone(),
                    mismatch.field.clone(),
                )
            })
            .collect()
    }

    #[test]
    fn specialist_metadata_observation_accepts_only_bounded_matrix_values() {
        let host = crate::specialist::SpecialistHost::from_json_str(include_str!(
            "../fixtures/specialist-config-role-geometry.json"
        ))
        .expect("role fixture valid");
        let metadata = crate::specialist::metadata_json(&host, CatalogProfile::Compact);
        let init = json!({ "_meta": { SPECIALIST_META_KEY: metadata.clone() } });
        let SpecialistObservation::Present(report) =
            observe_specialist_metadata(&init, CatalogProfile::Compact)
        else {
            panic!("valid metadata must be observed");
        };
        assert_eq!(report.role, "geometry");
        assert!(report.catalog_filtered);
        assert_eq!(report.capability_matrix.len(), 8);

        let mut wrong_role = metadata.clone();
        wrong_role["role"] = json!("secret-role-value");
        let init = json!({ "_meta": { SPECIALIST_META_KEY: wrong_role } });
        assert!(matches!(
            observe_specialist_metadata(&init, CatalogProfile::Compact),
            SpecialistObservation::Malformed
        ));

        let mut wrong_matrix = metadata.clone();
        wrong_matrix["allowedCommands"] = json!(["add-part"]);
        let init = json!({ "_meta": { SPECIALIST_META_KEY: wrong_matrix } });
        assert!(matches!(
            observe_specialist_metadata(&init, CatalogProfile::Compact),
            SpecialistObservation::Malformed
        ));

        let mut extra_field = metadata;
        extra_field["path"] = json!("/secret/path");
        let init = json!({ "_meta": { SPECIALIST_META_KEY: extra_field } });
        assert!(matches!(
            observe_specialist_metadata(&init, CatalogProfile::Compact),
            SpecialistObservation::Malformed
        ));
    }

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
        let contract = ExpectedContract::embedded(CatalogProfile::Full);
        assert_eq!(contract.source, "embedded");
        assert_eq!(contract.catalog_profile, CatalogProfile::Full);
        let mut names = contract.tool_names.clone();
        names.sort();
        let mut constants: Vec<String> = CatalogProfile::Full
            .tool_names()
            .iter()
            .map(|name| (*name).to_owned())
            .collect();
        constants.sort();
        assert_eq!(names, constants);
    }

    #[test]
    fn checkout_contract_matches_embedded_artifacts() {
        let embedded = ExpectedContract::embedded(CatalogProfile::Full);
        let checkout =
            ExpectedContract::from_checkout_dir(&checkout_schema_dir(), CatalogProfile::Full)
                .expect("checkout schema");
        assert_eq!(checkout.source, "checkout");
        let mut checkout_names = checkout.tool_names.clone();
        checkout_names.sort();
        let mut embedded_names = embedded.tool_names.clone();
        embedded_names.sort();
        assert_eq!(checkout_names, embedded_names);
        assert_eq!(
            canonical_json(&checkout.apply_edits_schema),
            canonical_json(&embedded.apply_edits_schema),
            "checkout and embedded apply_edits artifacts must agree"
        );
        assert_eq!(
            schema_fingerprint(&checkout.apply_edits_schema),
            expected_schema_fingerprint()
        );
    }

    #[test]
    fn compact_checkout_contract_matches_embedded_artifact() {
        let embedded = ExpectedContract::embedded(CatalogProfile::Compact);
        assert_eq!(embedded.catalog_profile, CatalogProfile::Compact);
        let checkout =
            ExpectedContract::from_checkout_dir(&checkout_schema_dir(), CatalogProfile::Compact)
                .expect("compact checkout schema");
        assert_eq!(checkout.source, "checkout");
        assert_eq!(
            canonical_json(&checkout.apply_edits_schema),
            canonical_json(&embedded.apply_edits_schema)
        );
        assert_eq!(checkout.catalog_fingerprint, embedded.catalog_fingerprint);
        let capabilities = extract_capabilities(&embedded.apply_edits_schema);
        assert_eq!(capabilities.command_count, 158);
        assert_eq!(capabilities.command_count, capabilities.command_types.len());
        assert!(capabilities
            .command_types
            .iter()
            .any(|command| command == "add-part"));
    }

    #[test]
    fn missing_checkout_dir_is_a_contract_failure() {
        let error = ExpectedContract::from_checkout_dir(
            Path::new("no-such-schema-directory-here"),
            CatalogProfile::Full,
        )
        .unwrap_err();
        assert_eq!(error.kind(), "expected-contract-invalid");
        assert!(matches!(error, DiagnoseError::ExpectedContract { .. }));
        assert!(
            error.to_string().len() < 400,
            "message stays bounded: {error}"
        );
    }

    #[test]
    fn capabilities_name_annular_sector_and_part_id_commands() {
        let capabilities = extract_capabilities(&expected_schema());
        assert!(capabilities.command_count > 0);
        assert_eq!(capabilities.command_count, capabilities.command_types.len());
        assert!(
            capabilities
                .command_types
                .iter()
                .any(|command| command == "draw-face-shape"),
            "oneOf command definitions contribute their shared type"
        );
        let variants = expected_schema()["properties"]["commands"]["items"]["oneOf"]
            .as_array()
            .unwrap()
            .len();
        assert_eq!(
            capabilities.command_count, variants,
            "every command variant type is represented once"
        );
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
            assert!(
                capabilities
                    .part_id_commands
                    .iter()
                    .any(|candidate| candidate == command),
                "{command} must advertise the optional partId field"
            );
        }
    }

    #[test]
    fn equal_command_count_missing_part_id_is_a_precise_mismatch() {
        let expected = expected_schema();
        let mut stale = expected.clone();
        stale["$defs"]["loftProfile"]["properties"]
            .as_object_mut()
            .unwrap()
            .remove("partId");
        assert_eq!(
            extract_capabilities(&expected).command_count,
            extract_capabilities(&stale).command_count,
            "the fixture keeps the same command count"
        );
        let (mismatches, truncated) = compare_capabilities(&expected, &stale);
        assert!(!truncated);
        assert_eq!(
            mismatch_kinds(&mismatches),
            vec![(
                "missing-field".to_owned(),
                "loft-profile".to_owned(),
                Some("partId".to_owned())
            )]
        );
        assert_eq!(
            mismatches[0].describe(),
            "missing-field loft-profile.partId: expected present, advertised absent"
        );
    }

    #[test]
    fn equal_command_count_missing_shape_value_is_a_precise_mismatch() {
        let expected = expected_schema();
        let mut stale = expected.clone();
        stale["$defs"]["createShape"]["properties"]["shape"]["enum"]
            .as_array_mut()
            .unwrap()
            .retain(|value| value != "annular-sector");
        assert_eq!(
            extract_capabilities(&expected).command_count,
            extract_capabilities(&stale).command_count
        );
        let (mismatches, _) = compare_capabilities(&expected, &stale);
        assert!(mismatches.iter().any(|mismatch| {
            mismatch.kind == "missing-shape-value"
                && mismatch.target == "create-shape"
                && mismatch.field.as_deref() == Some("shape")
                && mismatch.expected == "annular-sector"
        }));
    }

    #[test]
    fn equal_command_count_renamed_command_is_a_precise_mismatch() {
        let expected = expected_schema();
        let mut stale = expected.clone();
        stale["$defs"]["extrudeProfile"]["properties"]["type"]["const"] =
            json!("extrude-profile-old");
        assert_eq!(
            extract_capabilities(&expected).command_count,
            extract_capabilities(&stale).command_count
        );
        let (mismatches, _) = compare_capabilities(&expected, &stale);
        let kinds = mismatch_kinds(&mismatches);
        assert!(kinds.contains(&(
            "missing-command".to_owned(),
            "extrude-profile".to_owned(),
            None
        )));
        assert!(kinds.contains(&(
            "extra-command".to_owned(),
            "extrude-profile-old".to_owned(),
            None
        )));
    }

    #[test]
    fn first_difference_names_the_mutated_schema_location() {
        let expected = expected_schema();
        let mut stale = expected.clone();
        stale["$defs"]["loftProfile"]["properties"]
            .as_object_mut()
            .unwrap()
            .remove("partId");
        let (path, expected_value, advertised_value) =
            first_difference(&expected, &stale, "inputSchema").expect("schemas differ");
        assert_eq!(path, "inputSchema.$defs.loftProfile.properties.partId");
        assert_eq!(expected_value["$ref"], "#/$defs/stableId");
        assert_eq!(advertised_value, json!("(absent)"));
    }

    #[test]
    fn constraint_only_schema_change_is_detected() {
        let expected = expected_schema();
        let mut stale = expected.clone();
        stale["properties"]["dslVersion"]["const"] = json!(2);
        assert_eq!(
            extract_capabilities(&expected),
            extract_capabilities(&stale),
            "a constraint change adds no commands, fields or shape values"
        );
        let (mismatches, _) = compare_capabilities(&expected, &stale);
        assert!(mismatches.is_empty());
        assert_ne!(schema_fingerprint(&expected), schema_fingerprint(&stale));
        let (path, expected_value, advertised_value) =
            first_difference(&expected, &stale, "inputSchema").expect("schemas differ");
        assert_eq!(path, "inputSchema.properties.dslVersion.const");
        assert_eq!(expected_value, json!(1));
        assert_eq!(advertised_value, json!(2));
    }

    #[test]
    fn malformed_identity_metadata_keeps_only_validated_tokens() {
        let missing = json!({"serverInfo": {"name": "legacy"}});
        assert!(matches!(
            observe_build_identity(&missing),
            IdentityObservation::Missing
        ));
        let malformed = json!({
            "_meta": {
                BUILD_IDENTITY_META_KEY: {
                    "buildId": "/Users/example/secret",
                    "profile": "debug",
                    "catalogFingerprint": "0123456789abcdef"
                }
            }
        });
        assert!(matches!(
            observe_build_identity(&malformed),
            IdentityObservation::Malformed
        ));
        let valid = json!({
            "_meta": {
                BUILD_IDENTITY_META_KEY: {
                    "buildId": "0123456789abcdef",
                    "profile": "debug",
                    "catalogFingerprint": "fedcba9876543210"
                }
            }
        });
        let IdentityObservation::Present(identity) = observe_build_identity(&valid) else {
            panic!("valid identity must parse");
        };
        assert_eq!(identity.catalog_profile, "full");
        assert_eq!(identity.build_id, "0123456789abcdef");
        assert_eq!(identity.profile, "debug");
        assert_eq!(identity.catalog_fingerprint, "fedcba9876543210");
    }

    #[test]
    fn remediation_names_restage_and_restart() {
        let remediation = remediation_for(Path::new(
            "src-tauri/target/aarch64-apple-darwin/release/modler-mcp",
        ));
        assert_eq!(
            remediation.restage_command,
            "npm run desktop:stage-mcp -- --profile release"
        );
        assert!(remediation.restart_instruction.contains("opencode reload"));
        assert!(remediation.restart_instruction.contains("fresh session"));
        let debug = remediation_for(Path::new(
            "src-tauri/binaries/modler-mcp-aarch64-apple-darwin",
        ));
        assert_eq!(
            debug.restage_command,
            "npm run desktop:stage-mcp -- --profile debug"
        );
    }

    #[test]
    fn remediation_rebuilds_a_bundled_app_for_a_packaged_helper() {
        for path in [
            "/Users/you/Applications/Lowpoly Modler.app/Contents/MacOS/modler-mcp",
            "src-tauri/target/release/bundle/macos/Lowpoly Modler.app/Contents/MacOS/modler-mcp",
        ] {
            let remediation = remediation_for(Path::new(path));
            assert_eq!(remediation.restage_command, "npm run desktop:build");
            assert!(remediation.restart_instruction.contains("opencode reload"));
            assert!(remediation.restart_instruction.contains("fresh session"));
        }
    }
}
