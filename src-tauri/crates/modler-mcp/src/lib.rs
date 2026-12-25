//! Stdio MCP server that exposes the canonical Modler scene tools.
//!
//! This crate owns MCP discovery, tool descriptions, argument forwarding and
//! result shaping. It deliberately does not implement editor validation,
//! geometry or edit history. Scene traffic goes through [`SceneTransport`];
//! `lowpoly-modler-300.2` supplies the Unix-socket transport. This ticket runs
//! against detached and checked-in fixture transports.

#![recursion_limit = "256"]

use std::fmt;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::{Arc, Mutex};

use rmcp::handler::server::ServerHandler;
use rmcp::model::{
    CallToolRequestParams, CallToolResponse, CallToolResult, ContentBlock, Implementation,
    JsonObject, ListToolsResult, MetaObject, PaginatedRequestParams, ResourceContents,
    ServerCapabilities, ServerConfig, Tool, ToolAnnotations,
};
use rmcp::service::RequestContext;
use rmcp::ErrorData as McpError;
use rmcp::RoleServer;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

pub use modler_scene_ipc::codes;
use modler_scene_ipc::{INSPECTION_TOO_LARGE_MESSAGE, MAX_INSPECTION_RESPONSE_BYTES};

pub mod compact_render_preview;
pub mod diagnose;
mod generated_artifact;
pub mod orchestrator;
pub mod specialist;

mod compact_adapter;
mod compact_assemble;
mod compact_build_assembly;
mod compact_create_part;
mod compact_inspect_object;
mod compact_repeat;
mod compact_review_model;
mod compact_style_parts;
mod native_cache;
mod socket;
mod toon;

#[cfg(test)]
mod native_cache_tests;

pub use socket::SocketTransport;

/// Server identity required by the epic.
pub const SERVER_NAME: &str = "lowpoly-modler";

/// The checked-in schema used for MCP tool discovery.
pub const SCENE_TOOLS_SCHEMA: &str = include_str!("../schema/scene-tools.schema.json");

/// Opt-in compact catalog: concise inline host schemas, one minimal request
/// per core tool, no nested `$ref`/`oneOf`. Generated from the full catalog
/// by `scripts/generate-edit-batch-schema.mjs`.
pub const COMPACT_TOOLS_SCHEMA: &str = include_str!("../schema/compact-tools.schema.json");

/// Generated full `apply_edits` schema (batch envelope plus all 64 commands,
/// completed in lowpoly-modler-7iz.8, extended in lowpoly-modler-kbu.7,
/// lowpoly-modler-mgu.2, lowpoly-modler-mgu.3, lowpoly-modler-1p3.5,
/// lowpoly-modler-1p3.6, lowpoly-modler-1p3.7, lowpoly-modler-1p3.8,
/// lowpoly-modler-1p3.9 and lowpoly-modler-1p3.10),
/// emitted from the shared TypeScript
/// declarations in `src/scripting/editBatchDeclarations.ts` by
/// `scripts/generate-edit-batch-schema.mjs`. The generator also splices this
/// schema into [`SCENE_TOOLS_SCHEMA`]'s `apply_edits.inputSchema`, so tool
/// discovery advertises the generated output; tests pin the two together.
pub const APPLY_EDITS_GENERATED_SCHEMA: &str = include_str!("../schema/apply-edits.generated.json");

/// Stable tool names exposed by this release.
pub const CAMERA_VIEW: &str = "camera_view";
pub const INSPECT_SCENE: &str = "inspect_scene";
pub const APPLY_EDITS: &str = "apply_edits";
pub const RENDER_SCENE: &str = "render_scene";
pub const EXPORT_SCENE: &str = "export_scene";
pub const SAVE_PROJECT: &str = "save_project";
pub const SNAPSHOT_PROJECT: &str = "snapshot_project";
pub const NEW_PROJECT: &str = "new_project";
pub const OPEN_PROJECT: &str = "open_project";
pub const IMPORT_MODEL: &str = "import_model";
pub const INSERT_COMPONENT: &str = "insert_component";
pub const APPLY_GENERATED_COMPONENT: &str = "apply_generated_component";
pub const BAKE_SURFACE_NORMALS: &str = "bake_surface_normals";
pub const ASSIGN_NORMAL_MAP: &str = "assign_normal_map";
pub const GET_MODELING_REFERENCE: &str = "get_modeling_reference";
/// Compact-profile-only write adapter: not part of the released full catalog.
pub const CREATE_PART: &str = "create_part";
/// Compact-profile-only repeat adapter over native array and mirror commands.
pub const REPEAT: &str = "repeat";
/// Compact-only multi-angle preview tool; absent from the full catalog.
pub const RENDER_PREVIEW: &str = "render_preview";
/// Compact-only compact bounds/contact inspect tool; absent from the full catalog.
pub const INSPECT_OBJECT: &str = "inspect_object";
/// Compact-profile-only placement adapter: not part of the released full catalog.
pub const ASSEMBLE: &str = "assemble";
/// Compact-profile-only styling adapter: not part of the released full catalog.
pub const STYLE_PARTS: &str = "style_parts";
/// Compact-profile-only multi-step assembly compiler; not part of the released full catalog.
pub const BUILD_ASSEMBLY: &str = "build_assembly";
/// Compact-only revision-pinned model review tool; absent from the full catalog.
pub const REVIEW_MODEL: &str = "review_model";

/// All stable tool names exposed by this release, in catalog order.
/// Single source for capability comparisons (see [`diagnose`]).
pub const EXPECTED_TOOL_NAMES: [&str; 15] = [
    INSPECT_SCENE,
    APPLY_EDITS,
    RENDER_SCENE,
    EXPORT_SCENE,
    SAVE_PROJECT,
    SNAPSHOT_PROJECT,
    NEW_PROJECT,
    OPEN_PROJECT,
    IMPORT_MODEL,
    APPLY_GENERATED_COMPONENT,
    INSERT_COMPONENT,
    BAKE_SURFACE_NORMALS,
    ASSIGN_NORMAL_MAP,
    CAMERA_VIEW,
    GET_MODELING_REFERENCE,
];
pub const EXPECTED_TOOL_NAMES_WITHOUT_GENERATED: [&str; 14] = [
    INSPECT_SCENE,
    APPLY_EDITS,
    RENDER_SCENE,
    EXPORT_SCENE,
    SAVE_PROJECT,
    SNAPSHOT_PROJECT,
    NEW_PROJECT,
    OPEN_PROJECT,
    IMPORT_MODEL,
    INSERT_COMPONENT,
    BAKE_SURFACE_NORMALS,
    ASSIGN_NORMAL_MAP,
    CAMERA_VIEW,
    GET_MODELING_REFERENCE,
];

/// Explicit compact catalog tool registry. Full-catalog tools keep their
/// released order; compact-only tools are listed explicitly after them.
pub const COMPACT_TOOL_NAMES: [&str; 23] = [
    INSPECT_SCENE,
    APPLY_EDITS,
    RENDER_SCENE,
    EXPORT_SCENE,
    SAVE_PROJECT,
    SNAPSHOT_PROJECT,
    NEW_PROJECT,
    OPEN_PROJECT,
    IMPORT_MODEL,
    APPLY_GENERATED_COMPONENT,
    INSERT_COMPONENT,
    BAKE_SURFACE_NORMALS,
    ASSIGN_NORMAL_MAP,
    CAMERA_VIEW,
    GET_MODELING_REFERENCE,
    CREATE_PART,
    REPEAT,
    ASSEMBLE,
    STYLE_PARTS,
    BUILD_ASSEMBLY,
    RENDER_PREVIEW,
    INSPECT_OBJECT,
    REVIEW_MODEL,
];
pub const COMPACT_TOOL_NAMES_WITHOUT_GENERATED: [&str; 22] = [
    INSPECT_SCENE,
    APPLY_EDITS,
    RENDER_SCENE,
    EXPORT_SCENE,
    SAVE_PROJECT,
    SNAPSHOT_PROJECT,
    NEW_PROJECT,
    OPEN_PROJECT,
    IMPORT_MODEL,
    INSERT_COMPONENT,
    BAKE_SURFACE_NORMALS,
    ASSIGN_NORMAL_MAP,
    CAMERA_VIEW,
    GET_MODELING_REFERENCE,
    CREATE_PART,
    REPEAT,
    ASSEMBLE,
    STYLE_PARTS,
    BUILD_ASSEMBLY,
    RENDER_PREVIEW,
    INSPECT_OBJECT,
    REVIEW_MODEL,
];

/// Catalog profile selected for one sidecar process. `compact` is the default
/// inline catalog; `full` remains available by explicit selection.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CatalogProfile {
    Full,
    Compact,
}

impl CatalogProfile {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Full => "full",
            Self::Compact => "compact",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "full" => Some(Self::Full),
            "compact" => Some(Self::Compact),
            _ => None,
        }
    }

    pub const fn catalog_schema(self) -> &'static str {
        match self {
            Self::Full => SCENE_TOOLS_SCHEMA,
            Self::Compact => COMPACT_TOOLS_SCHEMA,
        }
    }

    pub fn tool_names(self) -> &'static [&'static str] {
        match self {
            Self::Full if generated_artifact::is_configured() => &EXPECTED_TOOL_NAMES,
            Self::Compact if generated_artifact::is_configured() => &COMPACT_TOOL_NAMES,
            Self::Full => &EXPECTED_TOOL_NAMES_WITHOUT_GENERATED,
            Self::Compact => &COMPACT_TOOL_NAMES_WITHOUT_GENERATED,
        }
    }
}

/// Default catalog profile when neither CLI nor environment selects one.
pub const DEFAULT_CATALOG_PROFILE: CatalogProfile = CatalogProfile::Compact;

/// Measured UTF-8 wire bytes of one `tools/list` JSON-RPC response line
/// (without the trailing newline) served by the full profile. Pinned as a
/// regression baseline; see docs/desktop-mcp.md for the compact comparison.
pub const FULL_TOOLS_LIST_WIRE_BYTES: usize = 488_613;

/// Measured UTF-8 wire bytes of one `tools/list` JSON-RPC response line
/// (without the trailing newline) served by the compact profile.
pub const COMPACT_TOOLS_LIST_WIRE_BYTES: usize = 69_548;

/// Version of the offline modeling-reference index. Cursors are bound to
/// this version (and to fingerprints of the index rows), so a cursor minted
/// by another catalog release is rejected instead of paging a changed index.
pub const REFERENCE_CATALOG_VERSION: u64 = 1;

const REFERENCE_TOPIC_INDEX: &str = "index";
const REFERENCE_TOPIC_COMMAND: &str = "command";
const REFERENCE_TOPIC_PRIMITIVES: &str = "primitives";
const REFERENCE_TOPIC_QUERY: &str = "query";
const REFERENCE_TOPIC_EXAMPLES: &str = "examples";
const REFERENCE_TOPIC_INTENT: &str = "intent";

/// Checked-in modeling-example registry (validated against the DSL at
/// schema-generation time by `scripts/generate-edit-batch-schema.mjs`
/// and by the TypeScript validator tests).
const MODELING_EXAMPLES_REGISTRY: &str = include_str!("../fixtures/modeling-examples.json");
/// Worked inspection-query examples shared with the TypeScript query
/// parser tests (`fixtures/query-recipe-examples.json`).
const QUERY_RECIPE_EXAMPLES: &str = include_str!("../fixtures/query-recipe-examples.json");
const REFERENCE_PAGE_MAX_ROWS: usize = 32;
const REFERENCE_QUERY_DISCOVERY_PAGE_ROWS: usize = 10;
const REFERENCE_PAGE_MAX_BYTES: usize = 16 * 1024;
const REFERENCE_CURSOR_MAX_LEN: usize = 128;
const REFERENCE_NAME_MAX_LEN: usize = 128;
const REFERENCE_INTENT_MAX_LEN: usize = 128;
const REFERENCE_INTENT_MAX_MATCHES: usize = 4;
const REFERENCE_INVALID_ARGUMENTS: &str =
    "get_modeling_reference accepts exactly { topic: \"index\" } with an optional opaque cursor from an earlier index page, { topic: \"command\", name } with one canonical command name or curated command alias, { topic: \"primitives\" } with no other fields, { topic: \"query\" } with an optional opaque discovery cursor or { topic: \"query\", kind } with one advertised inspection query kind, { topic: \"examples\" } with an optional example name, or { topic: \"intent\", intent } with non-empty intent text of at most 128 bytes";
const REFERENCE_UNKNOWN_EXAMPLE: &str =
    "get_modeling_reference unknown example name; use the suggestion field when present";
const REFERENCE_CURSOR_INVALID: &str =
    "get_modeling_reference cursor is invalid for this catalog version and topic; restart with topic \"index\" and no cursor";
const REFERENCE_UNKNOWN_COMMAND: &str =
    "get_modeling_reference unknown command name; use the suggestion field when present";
const REFERENCE_UNKNOWN_QUERY_KIND: &str =
    "get_modeling_reference unknown query kind; use the suggestion field when present";
const REFERENCE_ROLE_DENIED: &str =
    "get_modeling_reference item is outside the configured specialist role capability matrix; follow role, roleGuidance and the advertised index or metadata for allowed commands.";
const REFERENCE_ROLE_NEUTRAL_SETUP: &[&str] = &[
    "add-part",
    "create-group",
    "set-dimensions",
    "transform-part",
    "resize-part",
    "place-on-face",
    "fit-between",
    "align-parts",
    "transform-group",
];

fn reference_with_role_fields(mut value: Value, role: Option<specialist::SpecialistRole>) -> Value {
    if let Some(role) = role {
        if let Some(map) = value.as_object_mut() {
            map.insert("role".to_owned(), json!(role.as_str()));
            map.insert(
                "roleGuidance".to_owned(),
                json!(specialist::role_guidance(role)),
            );
        }
    }
    value
}

fn reference_role_denied(role: specialist::SpecialistRole, topic: &str) -> Value {
    json!({
        "ok": false,
        "code": "role-not-allowed",
        "topic": topic,
        "catalogVersion": REFERENCE_CATALOG_VERSION,
        "role": role.as_str(),
        "roleGuidance": specialist::role_guidance(role),
        "message": REFERENCE_ROLE_DENIED,
    })
}

fn reference_role_allows_example(role: specialist::SpecialistRole, entry: &Value) -> bool {
    let capability = specialist::role_capability(role);
    if capability.commands.is_empty() {
        return false;
    }
    entry["commands"].as_array().is_some_and(|commands| {
        commands.iter().any(|command| {
            command["type"]
                .as_str()
                .is_some_and(|name| capability.commands.contains(&name))
        }) && commands.iter().all(|command| {
            command["type"].as_str().is_some_and(|name| {
                capability.commands.contains(&name) || REFERENCE_ROLE_NEUTRAL_SETUP.contains(&name)
            })
        })
    })
}

/// MCP protocol version this helper negotiates, as pinned by the stdio
/// tests. Diagnostics request this version during `initialize`.
pub const MCP_PROTOCOL_VERSION: &str = "2025-11-25";

/// Extension metadata key carrying [`BuildIdentity`] in the `initialize`
/// result's `_meta` object. Additive and ignorable by hosts that do not know
/// it; never contains a filesystem path or issue identifier.
pub const BUILD_IDENTITY_META_KEY: &str = "modler/buildIdentity";

/// Compact identity of the helper build and its advertised tool catalog.
///
/// Both release and debug helpers report the crate package version (`0.1.0`),
/// so hosts and diagnostics use these fields to tell two builds apart.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildIdentity {
    /// 16 lowercase hex characters derived from the version, profile and
    /// catalog fingerprint.
    pub build_id: String,
    /// Active build profile (`debug` or `release`).
    pub profile: String,
    /// 16 lowercase hex FNV-1a fingerprint of the canonical catalog JSON.
    pub catalog_fingerprint: String,
    /// Selected catalog profile (`full` or `compact`).
    #[serde(default = "legacy_catalog_profile_string")]
    pub catalog_profile: String,
}

fn legacy_catalog_profile_string() -> String {
    // Identities predating profile selection always described the full catalog.
    CatalogProfile::Full.as_str().to_owned()
}

/// Active build profile for this helper binary.
pub fn active_profile() -> &'static str {
    if cfg!(debug_assertions) {
        "debug"
    } else {
        "release"
    }
}

/// Canonical catalog fingerprint, reusing the diagnostic hashing helper.
pub fn catalog_fingerprint(catalog: &Value) -> String {
    diagnose::schema_fingerprint(catalog)
}

fn embedded_catalog_for(profile: CatalogProfile) -> Value {
    let mut catalog: Value = serde_json::from_str(profile.catalog_schema())
        .expect("checked-in scene tool schema must parse for build identity");
    if !generated_artifact::is_configured() {
        if let Some(tools) = catalog.get_mut("tools").and_then(Value::as_array_mut) {
            tools.retain(|tool| {
                tool.get("name").and_then(Value::as_str) != Some(APPLY_GENERATED_COMPONENT)
            });
        }
    }
    catalog
}

/// Deterministic build identity for one profile and catalog value. Identical
/// inputs always yield the same identity; a schema change changes both the
/// catalog fingerprint and the build identifier.
pub fn build_identity_for_catalog(profile: &str, catalog: &Value) -> BuildIdentity {
    build_identity_for_catalog_profile(profile, CatalogProfile::Full, catalog)
}

/// Deterministic build identity for one build profile, catalog profile and
/// catalog value.
pub fn build_identity_for_catalog_profile(
    profile: &str,
    catalog_profile: CatalogProfile,
    catalog: &Value,
) -> BuildIdentity {
    let catalog_fingerprint = catalog_fingerprint(catalog);
    let material = json!({
        "catalogFingerprint": catalog_fingerprint,
        "profile": profile,
        "version": env!("CARGO_PKG_VERSION"),
    });
    let build_id = diagnose::schema_fingerprint(&material);
    BuildIdentity {
        build_id,
        profile: profile.to_owned(),
        catalog_fingerprint,
        catalog_profile: catalog_profile.as_str().to_owned(),
    }
}

/// Build identity of this helper binary and its embedded catalog profile.
pub fn embedded_build_identity_for(catalog_profile: CatalogProfile) -> BuildIdentity {
    build_identity_for_catalog_profile(
        active_profile(),
        catalog_profile,
        &embedded_catalog_for(catalog_profile),
    )
}

/// Build identity of this helper binary and its embedded full catalog.
pub fn embedded_build_identity() -> BuildIdentity {
    embedded_build_identity_for(CatalogProfile::Full)
}

/// Catalog fingerprint expected from this helper's embedded catalog profile.
pub fn expected_catalog_fingerprint_for(catalog_profile: CatalogProfile) -> String {
    catalog_fingerprint(&embedded_catalog_for(catalog_profile))
}

/// Catalog fingerprint expected from this helper's embedded full catalog.
pub fn expected_catalog_fingerprint() -> String {
    expected_catalog_fingerprint_for(CatalogProfile::Full)
}

/// One transport-level failure forwarded to the MCP host.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SceneTransportError {
    pub code: String,
    pub message: String,
    /// Optional sanitized validation details (D08), additive and
    /// backward compatible: absent on legacy errors.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub details: Option<modler_scene_ipc::ErrorDetails>,
}

impl SceneTransportError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            details: None,
        }
    }

    pub fn with_details(
        code: impl Into<String>,
        message: impl Into<String>,
        details: modler_scene_ipc::ErrorDetails,
    ) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            details: Some(details),
        }
    }

    fn as_value(&self) -> Value {
        let mut value = json!({ "code": self.code, "message": self.message });
        if let Some(details) = &self.details {
            value["details"] = serde_json::to_value(details).expect("error details must serialize");
        }
        value
    }
}

impl fmt::Display for SceneTransportError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for SceneTransportError {}

/// Boxed future used to keep [`SceneTransport`] object-safe.
pub type TransportFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Native scene transport consumed by the MCP server.
///
/// `inspect` must return the canonical `SceneInspection` object or, when a
/// query object is supplied, one canonical inspection query result.
/// `apply` receives the unmodified `EditBatchRequest` object and must return the
/// canonical `EditBatchResult` object. `render` receives the unmodified
/// `render_scene` arguments and returns one canonical render result carrying
/// base64 PNG data. `export` receives the unmodified `export_scene` arguments
/// and returns GLB data, GIF job metadata or a GIF artifact chunk.
/// `save_project` receives the unmodified `save_project` arguments and returns
/// its structured outcome verbatim; `snapshot_project` receives the unmodified
/// `snapshot_project` arguments and returns one canonical snapshot result
/// carrying base64 native-archive data; `new_project` receives the
/// unmodified `new_project` arguments and returns its guarded replacement
/// outcome verbatim; `open_project` receives the unmodified
/// `open_project` arguments and returns its pending/poll outcome verbatim;
/// `import_model` and `insert_component` receive the unmodified arguments and
/// returns its pending/poll outcome verbatim; `assign_normal_map` receives
/// the unmodified arguments and returns its pending/poll outcome verbatim.
/// The transport never validates or rewrites those payloads.
pub trait SceneTransport: Send + Sync + 'static {
    fn inspect(
        &self,
        query: Option<Map<String, Value>>,
    ) -> TransportFuture<'_, Result<Value, SceneTransportError>>;
    fn apply(&self, batch: Value) -> TransportFuture<'_, Result<Value, SceneTransportError>>;
    fn render(&self, request: Value) -> TransportFuture<'_, Result<Value, SceneTransportError>>;
    fn export(&self, request: Value) -> TransportFuture<'_, Result<Value, SceneTransportError>>;
    fn save_project(
        &self,
        request: Value,
    ) -> TransportFuture<'_, Result<Value, SceneTransportError>>;
    fn snapshot_project(
        &self,
        request: Value,
    ) -> TransportFuture<'_, Result<Value, SceneTransportError>>;
    fn new_project(
        &self,
        request: Value,
    ) -> TransportFuture<'_, Result<Value, SceneTransportError>>;
    fn open_project(
        &self,
        request: Value,
    ) -> TransportFuture<'_, Result<Value, SceneTransportError>>;
    fn import_model(
        &self,
        request: Value,
    ) -> TransportFuture<'_, Result<Value, SceneTransportError>>;
    fn insert_component(
        &self,
        request: Value,
    ) -> TransportFuture<'_, Result<Value, SceneTransportError>>;
    /// Resolve a short local receipt and hand one bounded generated request to the desktop.
    fn generated_component(
        &self,
        _request: Value,
    ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
        Box::pin(async {
            Err(SceneTransportError::new(
                codes::INCOMPATIBLE,
                "Generated components are unavailable on this transport.",
            ))
        })
    }
    fn assign_normal_map(
        &self,
        request: Value,
    ) -> TransportFuture<'_, Result<Value, SceneTransportError>>;
    fn camera_view(
        &self,
        _query: Map<String, Value>,
    ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
        Box::pin(async {
            Err(SceneTransportError::new(
                codes::INCOMPATIBLE,
                "A desktop viewport is required.",
            ))
        })
    }

    /// Normal-bake job action (8ya.2). The default keeps fixture/detached
    /// transports honest without claiming a bake they cannot run.
    fn bake_surface_normals(
        &self,
        _request: Value,
    ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
        Box::pin(async {
            Err(SceneTransportError::new(
                codes::INCOMPATIBLE,
                "This transport cannot run normal bake jobs.",
            ))
        })
    }
}

/// Transport used while no desktop app is attached.
#[derive(Debug, Default, Clone, Copy)]
pub struct DetachedTransport;

impl SceneTransport for DetachedTransport {
    fn inspect(
        &self,
        _query: Option<Map<String, Value>>,
    ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
        Box::pin(async {
            Err(SceneTransportError::new(
                codes::APP_UNAVAILABLE,
                "Modler is not running. Open a project to use scene tools.",
            ))
        })
    }

    fn apply(&self, _batch: Value) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
        Box::pin(async {
            Err(SceneTransportError::new(
                codes::APP_UNAVAILABLE,
                "Modler is not running. Open a project to use scene tools.",
            ))
        })
    }

    fn render(&self, _request: Value) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
        Box::pin(async {
            Err(SceneTransportError::new(
                codes::APP_UNAVAILABLE,
                "Modler is not running. Open a project to use scene tools.",
            ))
        })
    }

    fn export(&self, _request: Value) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
        Box::pin(async {
            Err(SceneTransportError::new(
                codes::APP_UNAVAILABLE,
                "Modler is not running. Open a project to use scene tools.",
            ))
        })
    }

    fn save_project(
        &self,
        _request: Value,
    ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
        Box::pin(async {
            Err(SceneTransportError::new(
                codes::APP_UNAVAILABLE,
                "Modler is not running. Open a project to use scene tools.",
            ))
        })
    }

    fn snapshot_project(
        &self,
        _request: Value,
    ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
        Box::pin(async {
            Err(SceneTransportError::new(
                codes::APP_UNAVAILABLE,
                "Modler is not running. Open a project to use scene tools.",
            ))
        })
    }

    fn new_project(
        &self,
        _request: Value,
    ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
        Box::pin(async {
            Err(SceneTransportError::new(
                codes::APP_UNAVAILABLE,
                "Modler is not running. Open a project to use scene tools.",
            ))
        })
    }

    fn open_project(
        &self,
        _request: Value,
    ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
        Box::pin(async {
            Err(SceneTransportError::new(
                codes::APP_UNAVAILABLE,
                "Modler is not running. Open a project to use scene tools.",
            ))
        })
    }

    fn import_model(
        &self,
        _request: Value,
    ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
        Box::pin(async {
            Err(SceneTransportError::new(
                codes::APP_UNAVAILABLE,
                "Modler is not running. Open a project to use scene tools.",
            ))
        })
    }

    fn insert_component(
        &self,
        _request: Value,
    ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
        Box::pin(async {
            Err(SceneTransportError::new(
                codes::APP_UNAVAILABLE,
                "Modler is not running. Open a project to use scene tools.",
            ))
        })
    }

    fn assign_normal_map(
        &self,
        _request: Value,
    ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
        Box::pin(async {
            Err(SceneTransportError::new(
                codes::APP_UNAVAILABLE,
                "Modler is not running. Open a project to use scene tools.",
            ))
        })
    }

    fn bake_surface_normals(
        &self,
        _request: Value,
    ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
        Box::pin(async {
            Err(SceneTransportError::new(
                codes::APP_UNAVAILABLE,
                "Modler is not running. Open a project to use scene tools.",
            ))
        })
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct FixtureFile {
    inspect: FixtureStep,
    apply: FixtureStep,
    #[serde(default)]
    render: Option<FixtureStep>,
    #[serde(default)]
    export: Option<FixtureStep>,
    #[serde(default)]
    save_project: Option<FixtureStep>,
    #[serde(default)]
    snapshot_project: Option<FixtureStep>,
    #[serde(default)]
    new_project: Option<FixtureStep>,
    #[serde(default)]
    open_project: Option<FixtureStep>,
    #[serde(default)]
    import_model: Option<FixtureStep>,
    #[serde(default)]
    insert_component: Option<FixtureStep>,
    #[serde(default)]
    assign_normal_map: Option<FixtureStep>,
    #[serde(default)]
    bake_surface_normals: Option<FixtureStep>,
    #[serde(default, alias = "inspectScript")]
    inspect_script: Option<Vec<FixtureInspectRoute>>,
    #[serde(default, alias = "applyScript")]
    apply_script: Option<Vec<FixtureStep>>,
    #[serde(default, alias = "renderScript")]
    render_script: Option<Vec<FixtureStep>>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FixtureInspectRoute {
    #[serde(default)]
    query: Option<Value>,
    result: FixtureStep,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
enum FixtureStep {
    /// Read a checked-in JSON fixture relative to the transport file.
    File(String),
    /// Inline JSON result.
    Data { data: Value },
    /// Inline transport failure.
    Error { error: SceneTransportError },
}

#[derive(Debug, Clone)]
enum FixtureBehavior {
    Data(Value),
    Error(SceneTransportError),
}

impl FixtureBehavior {
    fn resolve(step: FixtureStep, base: &Path) -> Result<Self, String> {
        match step {
            FixtureStep::File(name) => {
                let path = base.join(&name);
                let text = std::fs::read_to_string(&path)
                    .map_err(|error| format!("could not read fixture {name}: {error}"))?;
                let value = serde_json::from_str(&text)
                    .map_err(|error| format!("fixture {name} is not JSON: {error}"))?;
                Ok(Self::Data(value))
            }
            FixtureStep::Data { data } => Ok(Self::Data(data)),
            FixtureStep::Error { error } => Ok(Self::Error(error)),
        }
    }

    fn call(&self) -> Result<Value, SceneTransportError> {
        match self {
            Self::Data(value) => Ok(value.clone()),
            Self::Error(error) => Err(error.clone()),
        }
    }
}

/// In-process fixture transport for tests and for the .1 stdio proof.
///
/// The file names are checked in under `crates/modler-mcp/fixtures`. The
/// production socket transport replaces this type in `lowpoly-modler-300.2`.
#[derive(Debug, Clone)]
pub struct FixtureTransport {
    inspect: FixtureBehavior,
    inspect_script: Option<Vec<(Value, FixtureBehavior)>>,
    inspect_script_cursor: Option<Arc<std::sync::Mutex<usize>>>,
    apply: FixtureBehavior,
    apply_script: Option<Vec<FixtureBehavior>>,
    apply_script_cursor: Option<Arc<std::sync::Mutex<usize>>>,
    render: Option<FixtureBehavior>,
    render_script: Option<Vec<FixtureBehavior>>,
    render_script_cursor: Option<Arc<std::sync::Mutex<usize>>>,
    export: Option<FixtureBehavior>,
    save_project: Option<FixtureBehavior>,
    snapshot_project: Option<FixtureBehavior>,
    new_project: Option<FixtureBehavior>,
    open_project: Option<FixtureBehavior>,
    import_model: Option<FixtureBehavior>,
    insert_component: Option<FixtureBehavior>,
    assign_normal_map: Option<FixtureBehavior>,
    bake_surface_normals: Option<FixtureBehavior>,
}

impl FixtureTransport {
    pub fn from_file(path: impl AsRef<Path>) -> Result<Self, String> {
        let path = path.as_ref();
        let text = std::fs::read_to_string(path)
            .map_err(|error| format!("could not read transport fixture: {error}"))?;
        let fixture: FixtureFile = serde_json::from_str(&text)
            .map_err(|error| format!("transport fixture is not valid: {error}"))?;
        let base = path
            .parent()
            .unwrap_or_else(|| Path::new("."))
            .to_path_buf();
        let inspect_script = fixture
            .inspect_script
            .map(|routes| {
                routes
                    .into_iter()
                    .map(|route| {
                        let query = route.query.unwrap_or(Value::Null);
                        let behavior = FixtureBehavior::resolve(route.result, &base)?;
                        Ok((query, behavior))
                    })
                    .collect::<Result<Vec<_>, String>>()
            })
            .transpose()?;
        let inspect_script_cursor = inspect_script
            .as_ref()
            .map(|_| Arc::new(std::sync::Mutex::new(0usize)));
        let apply_script = fixture
            .apply_script
            .map(|steps| {
                steps
                    .into_iter()
                    .map(|step| FixtureBehavior::resolve(step, &base))
                    .collect::<Result<Vec<_>, String>>()
            })
            .transpose()?;
        let apply_script_cursor = apply_script
            .as_ref()
            .map(|_| Arc::new(std::sync::Mutex::new(0usize)));
        let render_script = fixture
            .render_script
            .map(|steps| {
                steps
                    .into_iter()
                    .map(|step| FixtureBehavior::resolve(step, &base))
                    .collect::<Result<Vec<_>, String>>()
            })
            .transpose()?;
        let render_script_cursor = render_script
            .as_ref()
            .map(|_| Arc::new(std::sync::Mutex::new(0usize)));
        Ok(Self {
            inspect: FixtureBehavior::resolve(fixture.inspect, &base)?,
            inspect_script,
            inspect_script_cursor,
            apply: FixtureBehavior::resolve(fixture.apply, &base)?,
            apply_script,
            apply_script_cursor,
            render: fixture
                .render
                .map(|step| FixtureBehavior::resolve(step, &base))
                .transpose()?,
            render_script,
            render_script_cursor,
            export: fixture
                .export
                .map(|step| FixtureBehavior::resolve(step, &base))
                .transpose()?,
            save_project: fixture
                .save_project
                .map(|step| FixtureBehavior::resolve(step, &base))
                .transpose()?,
            snapshot_project: fixture
                .snapshot_project
                .map(|step| FixtureBehavior::resolve(step, &base))
                .transpose()?,
            new_project: fixture
                .new_project
                .map(|step| FixtureBehavior::resolve(step, &base))
                .transpose()?,
            open_project: fixture
                .open_project
                .map(|step| FixtureBehavior::resolve(step, &base))
                .transpose()?,
            import_model: fixture
                .import_model
                .map(|step| FixtureBehavior::resolve(step, &base))
                .transpose()?,
            insert_component: fixture
                .insert_component
                .map(|step| FixtureBehavior::resolve(step, &base))
                .transpose()?,
            assign_normal_map: fixture
                .assign_normal_map
                .map(|step| FixtureBehavior::resolve(step, &base))
                .transpose()?,
            bake_surface_normals: fixture
                .bake_surface_normals
                .map(|step| FixtureBehavior::resolve(step, &base))
                .transpose()?,
        })
    }

    pub fn from_fixtures_dir(dir: impl AsRef<Path>, name: &str) -> Result<Self, String> {
        let path: PathBuf = dir.as_ref().join(name);
        Self::from_file(path)
    }
}

impl SceneTransport for FixtureTransport {
    fn inspect(
        &self,
        query: Option<Map<String, Value>>,
    ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
        Box::pin(async move {
            if let (Some(script), Some(cursor)) =
                (&self.inspect_script, &self.inspect_script_cursor)
            {
                let mut index = cursor.lock().unwrap();
                let route = script.get(*index).ok_or_else(|| {
                    SceneTransportError::new(
                        codes::INCOMPATIBLE,
                        "The fixture transport has no scripted inspect response.",
                    )
                })?;
                *index += 1;
                let actual = query.map(Value::Object).unwrap_or(Value::Null);
                if actual != route.0 {
                    return Err(SceneTransportError::new(
                        codes::INCOMPATIBLE,
                        "The fixture scripted inspect query does not match the expected query.",
                    ));
                }
                return route.1.call();
            }
            self.inspect.call()
        })
    }

    fn apply(&self, _batch: Value) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
        Box::pin(async move {
            if let (Some(script), Some(cursor)) = (&self.apply_script, &self.apply_script_cursor) {
                let mut index = cursor.lock().unwrap();
                let step = script.get(*index).ok_or_else(|| {
                    SceneTransportError::new(
                        codes::INCOMPATIBLE,
                        "The fixture transport has no scripted apply response.",
                    )
                })?;
                *index += 1;
                return step.call();
            }
            self.apply.call()
        })
    }

    fn render(&self, _request: Value) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
        Box::pin(async move {
            if let (Some(script), Some(cursor)) = (&self.render_script, &self.render_script_cursor)
            {
                let mut index = cursor.lock().unwrap();
                let step = script.get(*index).ok_or_else(|| {
                    SceneTransportError::new(
                        codes::INCOMPATIBLE,
                        "The fixture transport has no scripted render response.",
                    )
                })?;
                *index += 1;
                return step.call();
            }
            match &self.render {
                Some(render) => render.call(),
                None => Err(SceneTransportError::new(
                    codes::APP_UNAVAILABLE,
                    "The fixture transport has no render response.",
                )),
            }
        })
    }

    fn export(&self, _request: Value) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
        Box::pin(async move {
            match &self.export {
                Some(export) => export.call(),
                None => Err(SceneTransportError::new(
                    codes::APP_UNAVAILABLE,
                    "The fixture transport has no export response.",
                )),
            }
        })
    }

    fn save_project(
        &self,
        _request: Value,
    ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
        Box::pin(async move {
            match &self.save_project {
                Some(save_project) => save_project.call(),
                None => Err(SceneTransportError::new(
                    codes::APP_UNAVAILABLE,
                    "The fixture transport has no save response.",
                )),
            }
        })
    }

    fn snapshot_project(
        &self,
        _request: Value,
    ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
        Box::pin(async move {
            match &self.snapshot_project {
                Some(snapshot_project) => snapshot_project.call(),
                None => Err(SceneTransportError::new(
                    codes::APP_UNAVAILABLE,
                    "The fixture transport has no snapshot response.",
                )),
            }
        })
    }

    fn new_project(
        &self,
        _request: Value,
    ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
        Box::pin(async move {
            match &self.new_project {
                Some(new_project) => new_project.call(),
                None => Err(SceneTransportError::new(
                    codes::APP_UNAVAILABLE,
                    "The fixture transport has no new project response.",
                )),
            }
        })
    }

    fn open_project(
        &self,
        _request: Value,
    ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
        Box::pin(async move {
            match &self.open_project {
                Some(open_project) => open_project.call(),
                None => Err(SceneTransportError::new(
                    codes::APP_UNAVAILABLE,
                    "The fixture transport has no open project response.",
                )),
            }
        })
    }

    fn import_model(
        &self,
        _request: Value,
    ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
        Box::pin(async move {
            match &self.import_model {
                Some(import_model) => import_model.call(),
                None => Err(SceneTransportError::new(
                    codes::APP_UNAVAILABLE,
                    "The fixture transport has no import model response.",
                )),
            }
        })
    }

    fn insert_component(
        &self,
        _request: Value,
    ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
        Box::pin(async move {
            match &self.insert_component {
                Some(insert_component) => insert_component.call(),
                None => Err(SceneTransportError::new(
                    codes::APP_UNAVAILABLE,
                    "The fixture transport has no insert component response.",
                )),
            }
        })
    }

    fn assign_normal_map(
        &self,
        _request: Value,
    ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
        Box::pin(async move {
            match &self.assign_normal_map {
                Some(assign_normal_map) => assign_normal_map.call(),
                None => Err(SceneTransportError::new(
                    codes::APP_UNAVAILABLE,
                    "The fixture transport has no assign normal map response.",
                )),
            }
        })
    }

    fn bake_surface_normals(
        &self,
        _request: Value,
    ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
        Box::pin(async move {
            match &self.bake_surface_normals {
                Some(bake_surface_normals) => bake_surface_normals.call(),
                None => Err(SceneTransportError::new(
                    codes::APP_UNAVAILABLE,
                    "The fixture transport has no bake normal response.",
                )),
            }
        })
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ToolCatalog {
    server_name: String,
    tools: Vec<ToolSpec>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ToolSpec {
    name: String,
    title: Option<String>,
    description: String,
    input_schema: Value,
    #[serde(default)]
    annotations: Option<AnnotationsSpec>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AnnotationsSpec {
    read_only_hint: Option<bool>,
    destructive_hint: Option<bool>,
    idempotent_hint: Option<bool>,
    open_world_hint: Option<bool>,
}

impl ToolSpec {
    fn into_tool(self) -> Tool {
        let schema: JsonObject = serde_json::from_value(self.input_schema)
            .expect("checked-in tool input schema must be an object");
        let mut tool = Tool::new(self.name, self.description, schema);
        if let Some(title) = self.title {
            tool = tool.with_title(title);
        }
        if let Some(annotations) = self.annotations {
            tool = tool.with_annotations(ToolAnnotations::from_raw(
                None,
                annotations.read_only_hint,
                annotations.destructive_hint,
                annotations.idempotent_hint,
                annotations.open_world_hint,
            ));
        }
        tool
    }
}

fn load_catalog_for(profile: CatalogProfile) -> ToolCatalog {
    load_catalog_for_capability(profile, generated_artifact::is_configured())
}

fn load_catalog_for_capability(profile: CatalogProfile, generated_enabled: bool) -> ToolCatalog {
    let mut catalog: ToolCatalog = serde_json::from_str(profile.catalog_schema())
        .expect("checked-in scene tool schema must parse");
    if !generated_enabled {
        catalog
            .tools
            .retain(|tool| tool.name != APPLY_GENERATED_COMPONENT);
    }
    assert_eq!(
        catalog.server_name, SERVER_NAME,
        "scene tool schema must name the released server"
    );
    catalog
}

/// One row of the offline command index: canonical command name from the
/// generated schema, its category, and a one-line purpose.
#[derive(Clone)]
struct ReferenceRow {
    name: String,
    category: &'static str,
    purpose: String,
}

/// Category for one canonical edit command. The fallback (`edit`) is a
/// drift marker: tests require every generated command to be classified.
fn reference_category(name: &str) -> &'static str {
    match name {
        "add-part"
        | "transform-part"
        | "set-world-transform"
        | "rotate-node"
        | "look-at"
        | "offset-along-axis"
        | "fit-between"
        | "place-on-face"
        | "distribute-along-axis"
        | "rotate-around-point"
        | "align-axis"
        | "resize-part"
        | "set-part"
        | "set-pivot"
        | "delete-part"
        | "duplicate-part"
        | "move-vertices"
        | "randomize-vertices"
        | "taper-part"
        | "bend-part"
        | "twist-part"
        | "shear-part"
        | "smooth-part"
        | "displace-part"
        | "subdivide-part"
        | "shell-part"
        | "conform-part"
        | "bridge-loops"
        | "pull-face"
        | "inset-face"
        | "align-parts"
        | "set-dimensions"
        | "simplify-parts"
        | "set-primitive-segments"
        | "transform-parts"
        | "weld-parts"
        | "bulk-edit-parts" => "part",
        "create-group"
        | "reparent-node"
        | "transform-group"
        | "rotate-group"
        | "duplicate-group"
        | "instance-group"
        | "make-unique"
        | "refresh-instances"
        | "set-instance-material-override"
        | "set-group-pivot"
        | "group-parts"
        | "mirror-group"
        | "create-socket"
        | "snap-sockets"
        | "attach-to-node"
        | "delete-group" => "group",
        "create-clip"
        | "update-clip"
        | "delete-clip"
        | "set-key"
        | "move-key"
        | "delete-key"
        | "set-property-key"
        | "replace-property-keys"
        | "delete-property-key"
        | "delete-property-track"
        | "remap-clip-time"
        | "create-bezier-route"
        | "modify-bezier-route"
        | "delete-bezier-route"
        | "create-path-constraint"
        | "modify-path-constraint"
        | "delete-path-constraint"
        | "create-camera-rig"
        | "modify-camera-rig"
        | "delete-camera-rig"
        | "bake-camera-rig"
        | "bake-path-constraints"
        | "create-lamp"
        | "patch-lamp"
        | "attach-lamp"
        | "aim-lamp"
        | "convert-legacy-light"
        | "delete-lamp"
        | "set-camera-key"
        | "replace-camera-keys"
        | "move-camera-key"
        | "delete-camera-key"
        | "bind-camera"
        | "detach-camera"
        | "set-animation-layer-muted"
        | "bake-animation-layers"
        | "set-scalar-curve-handle"
        | "close-loop"
        | "repeat-node-tracks"
        | "animate-rotation"
        | "animate-orbit"
        | "animate-oscillate"
        | "animate-pulse" => "animation",
        "fill-face"
        | "make-face-paintable"
        | "draw-face-shape"
        | "draw-face-shapes"
        | "paint-pattern"
        | "industrial-panels"
        | "allocate-face-region"
        | "recolor-faces"
        | "remap-solid-palette"
        | "paint-gradient"
        | "paint-stripes"
        | "create-paint-sheet"
        | "pack-parts"
        | "set-instance-paint-override"
        | "clear-instance-paint-override"
        | "generate-height-from-paint"
        | "draw-height-shape"
        | "set-relief-strength"
        | "set-relief-enabled"
        | "remove-relief" => "paint",
        "set-edge-length"
        | "set-face-shading"
        | "cut-face"
        | "bevel-edge"
        | "create-supported-aperture"
        | "create-paired-control-surfaces" => "geometry",
        "linear-array"
        | "radial-array"
        | "radial-group-array"
        | "scatter-parts"
        | "create-arc"
        | "lathe-profile"
        | "sweep-profile"
        | "extrude-profile"
        | "panelize-quad"
        | "wrap-around"
        | "distribute-details"
        | "connect-points"
        | "loft-profile"
        | "add-mesh"
        | "create-shape"
        | "update-annular-recipe"
        | "update-longitudinal-loft"
        | "bake-recipe"
        | "update-radial-assembly"
        | "create-surface"
        | "detail-preset"
        | "save-camera" => "creation",
        "create-material" | "update-material" | "delete-material" | "assign-material"
        | "detach-material" => "material",
        "capture-shared-rig"
        | "clear-shared-rig"
        | "bind-skin"
        | "set-skin-weights"
        | "bind-procedural-chain"
        | "transfer-weights"
        | "replace-component"
        | "exchange-weighted-module"
        | "bind-curved-armor"
        | "reflow-curved-armor"
        | "detach-curved-armor"
        | "pin-curved-armor" => "rig",
        "set-metadata" | "set-asset-profile" | "set-sheet-layout" | "set-presentation"
        | "apply-art-profile" => "metadata",
        "project-uv" | "transform-uv" => "uv",
        _ => "edit",
    }
}

/// One-line purposes for generated commands whose schema definition carries
/// no description of its own.
fn reference_fallback_purpose(name: &str) -> &'static str {
    match name {
        "add-part" => "Creates a primitive part at a parent-local position.",
        "transform-part" => "Moves, rotates or rescales one part by partId.",
        "set-world-transform" => "Sets a node's absolute world pose by nodeId.",
        "rotate-group" => "Rotates one group about its pivot by axis and degrees.",
        "rotate-node" => "Rotates one node about its pivot by axis and degrees.",
        "align-axis" => "Aligns one node's axis to a world direction, pivot fixed.",
        "look-at" => "Aims a node's signed forward axis at a world point or another node's pivot, pivot fixed.",
        "offset-along-axis" => "Translates a node a signed distance along a local axis (world displacement follows the parent transform).",
        "fit-between" => "Stretches and aims a centered part so its long axis spans two points.",
        "attach-to-node" => "Attaches a node under an existing parent group, preserving world placement by default.",
        "place-on-face" => "Places a part flush on a face with a stated clearance gap.",
        "distribute-along-axis" => "Distributes ordered nodes evenly along an axis between two points.",
        "rotate-around-point" => "Orbits a node about a chosen world point, moving both pivot and orientation.",
        "create-group" => "Creates a named group with a caller-supplied stable id.",
        "reparent-node" => "Moves a node under a new parent group, preserving world placement.",
        "transform-group" => "Moves, rotates or rescales one group by groupId.",
        "resize-part" => "Scales one part along one axis by a factor.",
        "set-part" => "Renames a part and/or sets its solid base colour.",
        "fill-face" => "Fills one face with a solid RGBA colour.",
        "create-clip" => "Creates an empty animation clip.",
        "update-clip" => "Renames a clip, changes its end frame or loop flag.",
        "delete-clip" => "Deletes a clip and its tracks.",
        "move-key" => "Moves one key frame to a new frame.",
        "delete-key" => "Deletes one key frame.",
        "make-face-paintable" => "Allocates paint storage for one face.",
        "draw-face-shape" => "Draws a line or shape on one paintable face.",
        "draw-face-shapes" => "Draws 1-256 ordered shapes on one paintable face in sequence, preflighted before painting.",
        "draw-height-shape" => "Draws one bounded grayscale height shape on a mapped face (value 0-255), creating a neutral height layer on flat pages.",
        "make-unique" => "Clears only the selected linked-instance record, leaving meshes, transforms and texels in place.",
        "refresh-instances" => "Refreshes linked copies from their sources: transforms, vertex positions, mapped slot pixels and named-material bindings propagate, then signatures advance to current.",
        "set-instance-material-override" => "Sets or clears one per-instance named-material override on a linked copy, applied immediately and re-applied last on refresh.",
        _ => "Applies the edit command.",
    }
}

/// First sentence of a schema description, collapsed to one line and capped
/// so an index row stays compact.
fn reference_purpose(description: &str) -> String {
    let one_line: String = description.split_whitespace().collect::<Vec<_>>().join(" ");
    let sentence = match one_line.find(". ") {
        Some(end) => &one_line[..=end],
        None => &one_line,
    };
    if sentence.chars().count() <= 140 {
        return sentence.to_owned();
    }
    let truncated: String = sentence.chars().take(140).collect();
    match truncated.rfind(' ') {
        Some(end) => format!("{}…", &truncated[..end]),
        None => format!("{truncated}…"),
    }
}

/// Build the offline index from the embedded generated schema: canonical
/// command names (in generated order) plus each definition's type
/// description. No editor transport is consulted.
fn reference_index_rows() -> Vec<ReferenceRow> {
    let generated: Value = serde_json::from_str(APPLY_EDITS_GENERATED_SCHEMA)
        .expect("checked-in generated apply_edits schema must parse");
    let mut descriptions: std::collections::HashMap<String, String> = Default::default();
    if let Some(defs) = generated["inputSchema"]["$defs"].as_object() {
        for definition in defs.values() {
            let name = definition["properties"]["type"]["const"].as_str();
            let description = definition["description"].as_str();
            if let (Some(name), Some(description)) = (name, description) {
                descriptions
                    .entry(name.to_owned())
                    .or_insert_with(|| description.to_owned());
            }
        }
    }
    let commands = generated["commands"]
        .as_array()
        .expect("generated schema must carry the canonical command list");
    commands
        .iter()
        .filter_map(Value::as_str)
        .map(|name| ReferenceRow {
            purpose: descriptions
                .get(name)
                .map(|description| reference_purpose(description))
                .unwrap_or_else(|| reference_fallback_purpose(name).to_owned()),
            category: reference_category(name),
            name: name.to_owned(),
        })
        .collect()
}

fn reference_fnv1a(mut hash: u64, bytes: &[u8]) -> u64 {
    for byte in bytes {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

/// Fingerprint of the full index rows, binding cursors to the exact catalog
/// content they were minted against.
fn reference_fingerprint(rows: &[ReferenceRow]) -> u64 {
    let mut hash = 0xcbf2_9ce4_8422_2325u64;
    for row in rows {
        hash = reference_fnv1a(hash, row.name.as_bytes());
        hash = reference_fnv1a(hash, &[0]);
        hash = reference_fnv1a(hash, row.category.as_bytes());
        hash = reference_fnv1a(hash, &[0]);
        hash = reference_fnv1a(hash, row.purpose.as_bytes());
        hash = reference_fnv1a(hash, &[0]);
    }
    hash
}

fn reference_cursor_tag(topic: &str, offset: usize, fingerprint: u64) -> u64 {
    let material = format!(
        "lowpoly-modler-reference:{REFERENCE_CATALOG_VERSION}:{topic}:{offset}:{fingerprint:016x}"
    );
    reference_fnv1a(0xcbf2_9ce4_8422_2325, material.as_bytes())
}

fn reference_cursor(topic: &str, offset: usize, fingerprint: u64) -> String {
    format!(
        "v{REFERENCE_CATALOG_VERSION}:{topic}:{offset}:{:016x}",
        reference_cursor_tag(topic, offset, fingerprint)
    )
}

/// Parse a cursor back to its offset. Wrong version, wrong topic, an
/// out-of-range offset, or any tag mismatch (a forged or edited cursor)
/// yields `None`; callers report one static message and restart advice.
fn reference_cursor_offset(
    cursor: &str,
    topic: &str,
    fingerprint: u64,
    total: usize,
) -> Option<usize> {
    let mut parts = cursor.split(':');
    let version = parts.next()?.strip_prefix('v')?.parse::<u64>().ok()?;
    let cursor_topic = parts.next()?;
    let offset: usize = parts.next()?.parse().ok()?;
    let tag = u64::from_str_radix(parts.next()?, 16).ok()?;
    if parts.next().is_some()
        || version != REFERENCE_CATALOG_VERSION
        || cursor_topic != topic
        || offset == 0
        || offset >= total
        || tag != reference_cursor_tag(topic, offset, fingerprint)
    {
        return None;
    }
    Some(offset)
}

/// Serve one bounded `topic=index` page. Pages hold at most
/// [`REFERENCE_PAGE_MAX_ROWS`] rows and at most [`REFERENCE_PAGE_MAX_BYTES`]
/// serialized UTF-8 bytes, splitting only between rows. Purely offline:
/// every row comes from the embedded generated schema.
fn modeling_reference_index(
    arguments: &Map<String, Value>,
    role: Option<specialist::SpecialistRole>,
) -> Result<Value, &'static str> {
    let keys_valid = arguments
        .keys()
        .all(|key| key == "topic" || key == "cursor")
        && arguments.contains_key("topic");
    let topic_valid = matches!(
        arguments.get("topic"),
        Some(Value::String(topic)) if topic == REFERENCE_TOPIC_INDEX
    );
    if !keys_valid || !topic_valid {
        return Err(REFERENCE_INVALID_ARGUMENTS);
    }

    let rows: Vec<ReferenceRow> = match role {
        Some(role) => reference_index_rows()
            .into_iter()
            .filter(|row| specialist::role_allows_command(role, &row.name))
            .collect(),
        None => reference_index_rows(),
    };
    let fingerprint = reference_fingerprint(&rows);
    let offset = match arguments.get("cursor") {
        None => 0,
        Some(Value::String(cursor))
            if !cursor.is_empty() && cursor.len() <= REFERENCE_CURSOR_MAX_LEN =>
        {
            reference_cursor_offset(cursor, REFERENCE_TOPIC_INDEX, fingerprint, rows.len())
                .ok_or(REFERENCE_CURSOR_INVALID)?
        }
        Some(_) => return Err(REFERENCE_CURSOR_INVALID),
    };

    let build_page = |end: usize| {
        let commands: Vec<Value> = rows[offset..end]
            .iter()
            .map(|row| {
                json!({
                    "name": row.name,
                    "category": row.category,
                    "purpose": row.purpose,
                })
            })
            .collect();
        json!({
            "ok": true,
            "topic": REFERENCE_TOPIC_INDEX,
            "catalogVersion": REFERENCE_CATALOG_VERSION,
            "total": rows.len(),
            "commands": commands,
            "nextCursor": if end < rows.len() {
                Value::String(reference_cursor(REFERENCE_TOPIC_INDEX, end, fingerprint))
            } else {
                Value::Null
            },
        })
    };

    let mut end = rows.len().min(offset + REFERENCE_PAGE_MAX_ROWS);
    loop {
        let page = reference_with_role_fields(build_page(end), role);
        if compact_json(&page).len() <= REFERENCE_PAGE_MAX_BYTES || end - offset <= 1 {
            return Ok(page);
        }
        end -= 1;
    }
}

/// Collect `$defs` names referenced anywhere inside `value`, in order.
fn reference_collect_refs(value: &Value, refs: &mut Vec<String>) {
    match value {
        Value::Object(map) => {
            for (key, nested) in map {
                if key == "$ref" {
                    if let Some(target) = nested
                        .as_str()
                        .and_then(|text| text.strip_prefix("#/$defs/"))
                    {
                        refs.push(target.to_owned());
                    }
                } else {
                    reference_collect_refs(nested, refs);
                }
            }
        }
        Value::Array(items) => {
            for item in items {
                reference_collect_refs(item, refs);
            }
        }
        _ => {}
    }
}

/// Resolve only the `$defs` transitively referenced by `variants`.
fn reference_resolved_definitions(
    defs: &Map<String, Value>,
    variants: &[Value],
) -> Map<String, Value> {
    let mut resolved: Map<String, Value> = Map::new();
    let mut queue: Vec<String> = Vec::new();
    for variant in variants {
        reference_collect_refs(variant, &mut queue);
    }
    let mut index = 0;
    while index < queue.len() {
        let name = queue[index].clone();
        index += 1;
        if resolved.contains_key(&name) {
            continue;
        }
        if let Some(definition) = defs.get(&name) {
            resolved.insert(name, definition.clone());
            reference_collect_refs(definition, &mut queue);
        }
    }
    resolved
}

/// The sentence of `text` that mentions a default, or its first
/// sentence when none does, collapsed to one line.
fn reference_note(text: &str) -> String {
    let one_line: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let sentences: Vec<&str> = one_line.split(". ").collect();
    let default_sentence = sentences
        .iter()
        .find(|sentence| sentence.to_lowercase().contains("default"))
        .copied();
    let sentence: String = match default_sentence {
        Some(found) => found.to_owned(),
        None => match one_line.find(". ") {
            Some(end) => one_line[..=end].to_owned(),
            None => one_line.clone(),
        },
    };
    let sentence = sentence.as_str();
    if sentence.chars().count() <= 220 {
        return sentence.to_owned();
    }
    let truncated: String = sentence.chars().take(220).collect();
    match truncated.rfind(' ') {
        Some(end) => format!("{}…", &truncated[..end]),
        None => format!("{truncated}…"),
    }
}

/// Defaults named by the declarations, taken from property descriptions
/// ("Defaults to 8 when omitted") and variant descriptions naming the
/// field ("space defaults to … image").
fn reference_defaults_for(variants: &[Value]) -> Vec<Value> {
    let mut defaults: Vec<Value> = Vec::new();
    let mut seen: Vec<String> = Vec::new();
    let mut push = |field: &str, note: &str, defaults: &mut Vec<Value>| {
        if !seen.iter().any(|existing| existing == field) {
            seen.push(field.to_owned());
            defaults.push(json!({ "field": field, "note": reference_note(note) }));
        }
    };
    for variant in variants {
        let properties = variant["properties"].as_object();
        if let Some(description) = variant["description"].as_str() {
            let lowered = description.to_lowercase();
            if let Some(at) = lowered.find(" defaults") {
                let word: String = lowered[..at]
                    .split_whitespace()
                    .last()
                    .unwrap_or("")
                    .trim_matches(|ch: char| !ch.is_ascii_alphabetic())
                    .to_owned();
                if let Some(properties) = properties {
                    if properties.contains_key(&word) {
                        push(&word, description, &mut defaults);
                    }
                }
            }
        }
        if let Some(properties) = properties {
            for (field, schema) in properties {
                if let Some(description) = schema["description"].as_str() {
                    if description.to_lowercase().contains("default") {
                        push(field, description, &mut defaults);
                    }
                }
            }
        }
    }
    defaults
}

/// Every schema variant declaring `type` const `name`: the plain
/// definition for single-shape commands, or each `oneOf` variant for
/// multi-shape commands such as `draw-face-shape`.
fn reference_command_variants(generated: &Value, name: &str) -> Vec<Value> {
    let mut variants: Vec<Value> = Vec::new();
    let Some(defs) = generated["inputSchema"]["$defs"].as_object() else {
        return variants;
    };
    for definition in defs.values() {
        if definition["properties"]["type"]["const"].as_str() == Some(name) {
            variants.push(definition.clone());
        } else if let Some(one_of) = definition["oneOf"].as_array() {
            if !one_of.is_empty()
                && one_of
                    .iter()
                    .all(|variant| variant["properties"]["type"]["const"].as_str() == Some(name))
            {
                variants.extend(one_of.iter().cloned());
            }
        }
    }
    variants
}

fn reference_levenshtein(left: &[char], right: &[char]) -> usize {
    let mut previous: Vec<usize> = (0..=right.len()).collect();
    let mut current: Vec<usize> = vec![0; right.len() + 1];
    for (i, left_char) in left.iter().enumerate() {
        current[0] = i + 1;
        for (j, right_char) in right.iter().enumerate() {
            let cost = usize::from(left_char != right_char);
            current[j + 1] = (previous[j] + cost)
                .min(previous[j + 1] + 1)
                .min(current[j] + 1);
        }
        std::mem::swap(&mut previous, &mut current);
    }
    previous[right.len()]
}

/// Nearest canonical command name for a mistyped one, compared
/// case-insensitively. Only a canonical name is ever returned; wildly
/// off requests get no suggestion instead of echoing request text.
fn reference_nearest_command(name: &str, canonical: &[String]) -> Option<String> {
    let lowered = name.to_lowercase();
    let lowered_chars: Vec<char> = lowered.chars().collect();
    let mut best: Option<(usize, String)> = None;
    for candidate in canonical {
        let candidate_chars: Vec<char> = candidate.chars().collect();
        let distance = reference_levenshtein(&lowered_chars, &candidate_chars);
        if best
            .as_ref()
            .is_none_or(|(best_distance, _)| distance < *best_distance)
        {
            best = Some((distance, candidate.clone()));
        }
    }
    let (distance, candidate) = best?;
    let close = distance <= 2 || (lowered_chars.len() >= 8 && distance * 3 <= lowered_chars.len());
    close.then_some(candidate)
}

/// One prerequisite command with the curated guidance and a schema-valid
/// minimal example command.
struct ReferencePrerequisite {
    command: &'static str,
    when: &'static str,
    minimal: &'static str,
}

/// Curated alias for a common guessed command name. Aliases are bounded,
/// checked-in strings; request text is never echoed back as an alias.
struct ReferenceCommandAlias {
    alias: &'static str,
    canonical: &'static str,
    note: &'static str,
}

/// One curated intent route: language, keywords, purpose explanation,
/// a minimal command and an optional validated example lookup.
struct ReferenceIntent {
    command: &'static str,
    phrases: &'static [&'static str],
    keywords: &'static [&'static str],
    when: &'static str,
    minimal: &'static str,
    example: Option<&'static str>,
    prerequisites: &'static [ReferencePrerequisite],
}

const REFERENCE_PREREQ_MAKE_PAINTABLE: &[ReferencePrerequisite] = &[ReferencePrerequisite {
    command: "make-face-paintable",
    when: "Solid faces must be made paintable before fill-face or draw-face-shape writes mapped texels; skip this step when inspect_scene faces already reports paintable:true or the face is mapped. faceRef {partId,name} resolves primitive suffixes such as front or side-0.",
    minimal: r#"{"type":"make-face-paintable","faceRef":{"partId":"part-1","name":"front"}}"#,
}];

const REFERENCE_PREREQ_CREATE_SPIN_CLIP: &[ReferencePrerequisite] = &[ReferencePrerequisite {
    command: "create-clip",
    when: "Animate commands bake keys into an existing clip; create it first with create-clip (or reuse an existing clipId) and keep the range within endFrame.",
    minimal: r#"{"type":"create-clip","clipId":"clip-spin","name":"Spin","endFrame":24,"loop":true}"#,
}];

const REFERENCE_PREREQ_CREATE_ORBIT_CLIP: &[ReferencePrerequisite] = &[ReferencePrerequisite {
    command: "create-clip",
    when: "Create the target clip first with create-clip (or reuse an existing clipId); animate-orbit bakes keys into that clip.",
    minimal: r#"{"type":"create-clip","clipId":"clip-orbit","name":"Orbit","endFrame":24,"loop":true}"#,
}];

const REFERENCE_PREREQ_CREATE_MOVE_CLIP: &[ReferencePrerequisite] = &[ReferencePrerequisite {
    command: "create-clip",
    when: "Create the target clip first with create-clip (or reuse an existing clipId); this animate command bakes keys into that clip.",
    minimal: r#"{"type":"create-clip","clipId":"clip-move","name":"Move","endFrame":24,"loop":true}"#,
}];

const REFERENCE_PREREQ_CREATE_PULSE_CLIP: &[ReferencePrerequisite] = &[ReferencePrerequisite {
    command: "create-clip",
    when: "Create the target clip first with create-clip (or reuse an existing clipId); animate-pulse bakes scale keys into that clip.",
    minimal: r#"{"type":"create-clip","clipId":"clip-pulse","name":"Pulse","endFrame":24,"loop":true}"#,
}];

/// Common guessed command names mapped to canonical catalog commands.
const REFERENCE_COMMAND_ALIASES: &[ReferenceCommandAlias] = &[
    ReferenceCommandAlias {
        alias: "add-box",
        canonical: "add-part",
        note: "Use add-part with primitive \"box\"; add-part also creates chamfered-box, plane, cylinder, tube, sphere, wedge, pyramid and car-body.",
    },
    ReferenceCommandAlias {
        alias: "add-cube",
        canonical: "add-part",
        note: "Use add-part with primitive \"box\"; a cube is the unit box primitive.",
    },
    ReferenceCommandAlias {
        alias: "add-sphere",
        canonical: "add-part",
        note: "Use add-part with primitive \"sphere\".",
    },
    ReferenceCommandAlias {
        alias: "add-cylinder",
        canonical: "add-part",
        note: "Use add-part with primitive \"cylinder\".",
    },
    ReferenceCommandAlias {
        alias: "add-plane",
        canonical: "add-part",
        note: "Use add-part with primitive \"plane\".",
    },
    ReferenceCommandAlias {
        alias: "add-primitive",
        canonical: "add-part",
        note: "Use add-part with one of the nine native primitives.",
    },
    ReferenceCommandAlias {
        alias: "make-box",
        canonical: "add-part",
        note: "Use add-part with primitive \"box\" and a parent-local position.",
    },
    ReferenceCommandAlias {
        alias: "create-part",
        canonical: "add-part",
        note: "Use add-part; it creates a primitive part with an optional stable partId.",
    },
    ReferenceCommandAlias {
        alias: "move-part",
        canonical: "transform-part",
        note: "Use transform-part with a position for a parent-local move; rotation and scale are optional.",
    },
    ReferenceCommandAlias {
        alias: "translate-part",
        canonical: "transform-part",
        note: "Use transform-part with position; to move along a local axis use offset-along-axis.",
    },
    ReferenceCommandAlias {
        alias: "reposition-part",
        canonical: "transform-part",
        note: "Use transform-part with position.",
    },
    ReferenceCommandAlias {
        alias: "rotate-part",
        canonical: "rotate-node",
        note: "Use rotate-node with the part id as nodeId, an axis and signed degrees; transform-part also accepts a quaternion rotation.",
    },
    ReferenceCommandAlias {
        alias: "spin-part",
        canonical: "rotate-node",
        note: "Use rotate-node for a static angle in degrees; use create-clip then animate-rotation for an animated spin.",
    },
    ReferenceCommandAlias {
        alias: "turn-part",
        canonical: "rotate-node",
        note: "Use rotate-node with the part id as nodeId, an axis and signed degrees.",
    },
    ReferenceCommandAlias {
        alias: "paint-face",
        canonical: "fill-face",
        note: "Use fill-face for a solid colour on a face; make a solid face paintable first with make-face-paintable. Use draw-face-shape for lines, rectangles or ellipses.",
    },
    ReferenceCommandAlias {
        alias: "color-face",
        canonical: "fill-face",
        note: "Use fill-face with an RGBA color after make-face-paintable.",
    },
    ReferenceCommandAlias {
        alias: "colour-face",
        canonical: "fill-face",
        note: "Use fill-face with an RGBA color after make-face-paintable.",
    },
    ReferenceCommandAlias {
        alias: "move-group",
        canonical: "transform-group",
        note: "Use transform-group with position; group ids are stable ids.",
    },
    ReferenceCommandAlias {
        alias: "position-group",
        canonical: "transform-group",
        note: "Use transform-group with position.",
    },
    ReferenceCommandAlias {
        alias: "spin-group",
        canonical: "rotate-group",
        note: "Use rotate-group for a static angle in degrees, transform-group for an absolute pose, or create-clip then animate-rotation for an animated spin.",
    },
    ReferenceCommandAlias {
        alias: "copy-part",
        canonical: "duplicate-part",
        note: "Use duplicate-part with partId and a fresh newPartId; add mirrorAxis to mirror.",
    },
    ReferenceCommandAlias {
        alias: "copy-group",
        canonical: "duplicate-group",
        note: "Use duplicate-group with groupId and a fresh idPrefix.",
    },
    ReferenceCommandAlias {
        alias: "make-clip",
        canonical: "create-clip",
        note: "Use create-clip with a stable clipId, name, endFrame and loop flag.",
    },
    ReferenceCommandAlias {
        alias: "new-clip",
        canonical: "create-clip",
        note: "Use create-clip with a stable clipId, name, endFrame and loop flag.",
    },
    ReferenceCommandAlias {
        alias: "make-material",
        canonical: "create-material",
        note: "Use create-material with a stable materialId, name and RGBA color; assign faces with assign-material.",
    },
    ReferenceCommandAlias {
        alias: "new-material",
        canonical: "create-material",
        note: "Use create-material with a stable materialId, name and RGBA color.",
    },
    ReferenceCommandAlias {
        alias: "apply-material",
        canonical: "assign-material",
        note: "Use assign-material with a selector and materialId; create the material first with create-material.",
    },
    ReferenceCommandAlias {
        alias: "make-route",
        canonical: "create-bezier-route",
        note: "Use create-bezier-route with a full route record (id, anchors with handles, optional distanceCurve).",
    },
    ReferenceCommandAlias {
        alias: "new-route",
        canonical: "create-bezier-route",
        note: "Use create-bezier-route with a full route record (id, anchors with handles, optional distanceCurve).",
    },
    ReferenceCommandAlias {
        alias: "make-constraint",
        canonical: "create-path-constraint",
        note: "Use create-path-constraint with a full constraint record (subjectId, pathRouteId or anchor, attitude).",
    },
    ReferenceCommandAlias {
        alias: "make-camera-rig",
        canonical: "create-camera-rig",
        note: "Use create-camera-rig with a full rig record (cameraId, profile, channel drivers); bake with bake-camera-rig.",
    },
    ReferenceCommandAlias {
        alias: "new-camera-rig",
        canonical: "create-camera-rig",
        note: "Use create-camera-rig with a full rig record (cameraId, profile, channel drivers); bake with bake-camera-rig.",
    },
    ReferenceCommandAlias {
        alias: "bake-rig",
        canonical: "bake-camera-rig",
        note: "Use bake-camera-rig with a rigId and clipId; confirmReplace replaces existing in-range keys.",
    },
    ReferenceCommandAlias {
        alias: "set-keyframe",
        canonical: "set-key",
        note: "Use set-key with clipId, nodeId, frame, absolute position and XYZW rotation.",
    },
    ReferenceCommandAlias {
        alias: "orbit-part",
        canonical: "animate-orbit",
        note: "Create a clip first, then bake the orbit with animate-orbit using nodeIds, axis, pivot and cycles.",
    },
    ReferenceCommandAlias {
        alias: "make-row",
        canonical: "linear-array",
        note: "Use linear-array with partId, offset, count and idPrefix.",
    },
    ReferenceCommandAlias {
        alias: "paint-shape",
        canonical: "draw-face-shape",
        note: "Use draw-face-shape after make-face-paintable, with faceId or faceRef and kind line/rectangle/filled-rectangle/filled-ellipse.",
    },
    ReferenceCommandAlias {
        alias: "map-face",
        canonical: "make-face-paintable",
        note: "Use make-face-paintable with faceId or faceRef to allocate the face's mapped paint slot.",
    },
    ReferenceCommandAlias {
        alias: "put-on-face",
        canonical: "place-on-face",
        note: "Use place-on-face with nodeId and faceId or faceRef to place a node flush on a target face.",
    },
    ReferenceCommandAlias {
        alias: "make-group",
        canonical: "create-group",
        note: "Use create-group with stable groupId and name, or group-parts to group existing sibling parts.",
    },
    ReferenceCommandAlias {
        alias: "move-parts",
        canonical: "transform-parts",
        note: "Use transform-parts with partIds and a translation, rotation or scale delta about their shared centre.",
    },
];

const REFERENCE_INTENTS: &[ReferenceIntent] = &[
    ReferenceIntent {
        command: "add-part",
        phrases: &[
            "add a box",
            "add box",
            "create a box",
            "make a box",
            "add a part",
            "create a part",
            "add a primitive",
            "new part",
            "add a cube",
            "add a sphere",
            "add a cylinder",
            "make a model part",
        ],
        keywords: &[
            "add", "create", "make", "new", "part", "primitive", "box", "cube", "sphere",
            "cylinder", "plane", "tube", "wedge", "pyramid", "car", "body", "geometry",
        ],
        when: "Creates one new primitive part at a parent-local position with an optional stable partId, rotation, scale, name, baseColor, segments and parentGroupId. Primitive choices are box, chamfered-box, plane, cylinder, tube, sphere, wedge, pyramid and car-body; use transform-part or rotate-node afterwards to place it.",
        minimal: r#"{"type":"add-part","partId":"part-1","primitive":"box","position":{"x":0,"y":0,"z":0}}"#,
        example: Some("stable-id-part"),
        prerequisites: &[],
    },
    ReferenceIntent {
        command: "transform-part",
        phrases: &[
            "move a part",
            "move part",
            "move the box",
            "position a part",
            "place a part",
            "translate a part",
            "scale a part",
            "set part position",
            "move object",
        ],
        keywords: &[
            "move", "translate", "position", "place", "locate", "scale", "part", "object",
            "box", "parent", "local",
        ],
        when: "Sets a part's parent-local position, rotation quaternion or scale; include at least one of position, rotation or scale. Rotation is an XYZW quaternion, not degrees; use rotate-node for axis/degree rotation.",
        minimal: r#"{"type":"transform-part","partId":"part-1","position":{"x":1,"y":0,"z":0}}"#,
        example: Some("stable-id-part"),
        prerequisites: &[],
    },
    ReferenceIntent {
        command: "rotate-node",
        phrases: &[
            "rotate a part",
            "rotate part",
            "turn a part",
            "spin a part",
            "tilt a part",
            "rotate the box",
        ],
        keywords: &[
            "rotate", "turn", "spin", "tilt", "part", "node", "degrees", "axis", "pivot",
        ],
        when: "Rotates one part or group (nodeId) about its pivot by a signed angle in degrees around a local or world axis, keeping the pivot fixed. Use rotate-group when addressing a group id, or transform-part for quaternion rotation.",
        minimal: r#"{"type":"rotate-node","nodeId":"part-1","axis":{"x":0,"y":1,"z":0},"degrees":90}"#,
        example: None,
        prerequisites: &[],
    },
    ReferenceIntent {
        command: "rotate-group",
        phrases: &[
            "rotate a group",
            "rotate group",
            "spin a group",
            "turn a group",
            "rotate the group",
            "spin group",
            "rotate assembly",
        ],
        keywords: &[
            "rotate", "turn", "spin", "group", "assembly", "degrees", "axis", "pivot",
        ],
        when: "Static rotation of one group about its pivot by a signed angle in degrees around a local or world axis. For motion over a clip use create-clip then animate-rotation; transform-group sets an absolute parent-local pose.",
        minimal: r#"{"type":"rotate-group","groupId":"group-1","axis":{"x":0,"y":1,"z":0},"degrees":90}"#,
        example: None,
        prerequisites: &[],
    },
    ReferenceIntent {
        command: "transform-group",
        phrases: &[
            "move a group",
            "move group",
            "position a group",
            "place a group",
            "scale a group",
            "transform a group",
            "spin a group",
            "rotate a group",
            "set group transform",
        ],
        keywords: &[
            "move", "translate", "position", "place", "scale", "transform", "rotate", "spin",
            "group",
        ],
        when: "Sets a group's parent-local position, rotation quaternion or scale; include at least one field. Use rotate-group for axis/degrees rotation or create-clip then animate-rotation for motion over a clip.",
        minimal: r#"{"type":"transform-group","groupId":"group-1","position":{"x":0,"y":1,"z":0}}"#,
        example: None,
        prerequisites: &[],
    },
    ReferenceIntent {
        command: "animate-rotation",
        phrases: &[
            "spin a group",
            "spin group",
            "make a group spin",
            "make it spin",
            "animate a spin",
            "animated rotation",
            "rotate over time",
            "spin an object animation",
            "keyframe rotation",
            "animate rotation",
            "spin a part continuously",
            "rotating animation",
        ],
        keywords: &[
            "spin", "rotating", "rotation", "animate", "animation", "keyframe", "clip",
            "turns", "over", "time", "group",
        ],
        when: "Bakes a signed procedural spin of one part or group about a local x, y or z axis into pose keys on an existing clip. Create the clip first with create-clip; integer turns close seamlessly on a looping clip.",
        minimal: r#"{"type":"animate-rotation","clipId":"clip-spin","nodeId":"group-1","axis":"y","turns":1,"startFrame":0,"endFrame":24}"#,
        example: Some("rotate-child-group"),
        prerequisites: REFERENCE_PREREQ_CREATE_SPIN_CLIP,
    },
    ReferenceIntent {
        command: "linear-array",
        phrases: &[
            "make a row",
            "create a row",
            "make a row of parts",
            "repeat in a row",
            "repeat along a line",
            "array a part",
            "linear array",
            "row of copies",
            "copy in a row",
            "line up copies",
            "space copies in a row",
            "duplicate in a row",
            "repeat a part",
            "copy a part many times in a line",
        ],
        keywords: &[
            "row", "line", "array", "linear", "repeat", "copy", "copies", "space", "along",
            "offset", "duplicate",
        ],
        when: "Repeats one existing part into a bounded row of editable copies at source + k*offset in parent space. Count includes the source by default (includeSource true); the whole array is one undo step.",
        minimal: r#"{"type":"linear-array","partId":"part-1","offset":{"x":1,"y":0,"z":0},"count":4,"idPrefix":"row"}"#,
        example: Some("linear-array-row"),
        prerequisites: &[],
    },
    ReferenceIntent {
        command: "place-on-face",
        phrases: &[
            "put a roof on a building",
            "put a roof on a house",
            "roof on a building",
            "place on a face",
            "place a part on a face",
            "put a part on a face",
            "put on top of a building",
            "put on top of another part",
            "attach to a face",
            "mount on a face",
            "mount on top",
            "snap to face",
            "stack on a face",
            "place flush on a face",
            "place something on a surface",
            "put something on top",
            "roof on top",
            "set on face",
        ],
        keywords: &[
            "roof", "building", "house", "face", "put", "place", "mount", "attach", "flush",
            "surface", "top", "onto", "stick", "snap", "rest",
        ],
        when: "Places one existing node flush on a target face, using faceId or faceRef {partId,name} plus optional contact axis and clearance gap. Create and position the roof part first, then place-on-face aligns it to the building top; inspect_scene faces or primitives suffix names find the target face.",
        minimal: r#"{"type":"place-on-face","nodeId":"part-roof","faceRef":{"partId":"part-building","name":"top"}}"#,
        example: None,
        prerequisites: &[],
    },
    ReferenceIntent {
        command: "fill-face",
        phrases: &[
            "paint a face",
            "paint face",
            "paint the face",
            "colour a face",
            "color a face",
            "fill a face",
            "fill face with color",
            "solid paint a face",
            "paint a side",
            "paint a surface solid",
            "paint for solid face",
            "change face color",
        ],
        keywords: &[
            "paint", "face", "color", "colour", "fill", "solid", "recolor", "surface", "texel",
        ],
        when: "Fills the mapped texture pixels inside one face with solid RGBA colour; baseColor is left untouched. Make a solid face paintable first with make-face-paintable (faceRef resolves primitive suffixes like top or side-0); use draw-face-shape for shapes.",
        minimal: r#"{"type":"fill-face","faceRef":{"partId":"part-1","name":"top"},"color":[200,50,50,255]}"#,
        example: Some("painted-face"),
        prerequisites: REFERENCE_PREREQ_MAKE_PAINTABLE,
    },
    ReferenceIntent {
        command: "make-face-paintable",
        phrases: &[
            "make face paintable",
            "make a face paintable",
            "allocate face paint",
            "map a face for painting",
            "create face mapping",
            "enable painting on a face",
            "initialize face paint",
        ],
        keywords: &[
            "make", "face", "paintable", "allocate", "map", "mapping", "paint", "texture",
            "slot", "initialize",
        ],
        when: "Allocates the shared atlas paint slot for one globally unique face so fill-face or draw-face-shape can paint it; already mapped faces are a no-op. This is the face mapping prerequisite before painting solid faces.",
        minimal: r#"{"type":"make-face-paintable","faceRef":{"partId":"part-1","name":"top"}}"#,
        example: Some("painted-face"),
        prerequisites: &[],
    },
    ReferenceIntent {
        command: "draw-face-shape",
        phrases: &[
            "draw on a face",
            "draw a shape on a face",
            "draw a line on a face",
            "paint a stripe on a face",
            "draw a rectangle on a face",
            "draw an ellipse on a face",
            "paint a shape",
            "draw pixels on face",
            "paint detail on a face",
        ],
        keywords: &[
            "draw", "shape", "line", "rectangle", "ellipse", "stripe", "paint", "face",
            "detail", "pixel", "pattern",
        ],
        when: "Rasterizes one line or rectangle/ellipse shape into a mapped face's paint window; use space face for 0..1 face coordinates or image for texel coordinates. Make solid faces paintable first with make-face-paintable.",
        minimal: r#"{"type":"draw-face-shape","faceRef":{"partId":"part-1","name":"top"},"kind":"line","space":"face","start":{"x":0,"y":0},"end":{"x":1,"y":1},"color":[255,255,255,255]}"#,
        example: Some("painted-face"),
        prerequisites: REFERENCE_PREREQ_MAKE_PAINTABLE,
    },
    ReferenceIntent {
        command: "remap-solid-palette",
        phrases: &["remap solid palette", "lighten selected swatches"],
        keywords: &["palette", "swatches", "remap", "brightness"],
        when: "Read solid-palette first. Replace original opaque swatches simultaneously in one stored part, skipping mapped and bound surfaces.",
        minimal: r#"{"type":"remap-solid-palette","selector":{"partId":"part-1"},"mappings":[{"from":[31,35,43,255],"to":[60,66,75,255]}]}"#,
        example: None,
        prerequisites: &[],
    },
    ReferenceIntent {
        command: "recolor-faces",
        phrases: &[
            "recolor faces",
            "recolour faces",
            "paint multiple faces",
            "change many face colors",
            "color a group of faces",
        ],
        keywords: &[
            "recolor", "recolour", "faces", "paint", "color", "colour", "selector", "multiple",
        ],
        when: "Recolours every face matched by a bounded selector (faceIds or scoped groupId/partId filters) in one atomic command; solid faces take baseColor and mapped faces are filled like fill-face.",
        minimal: r#"{"type":"recolor-faces","selector":{"partId":"part-1"},"color":[200,50,50,255]}"#,
        example: None,
        prerequisites: &[],
    },
    ReferenceIntent {
        command: "paint-stripes",
        phrases: &[
            "paint stripes",
            "striped paint",
            "add stripes",
            "paint a striped pattern",
            "banded paint",
        ],
        keywords: &[
            "stripes", "stripe", "striped", "bands", "paint", "pattern", "period", "colors",
        ],
        when: "Paints repeating faceted stripes over selected faces from a color palette in one atomic command, using a part-local direction and period in u units.",
        minimal: r#"{"type":"paint-stripes","selector":{"partId":"part-1"},"direction":{"x":1,"y":0,"z":0},"colors":[[200,50,50,255],[50,50,200,255]],"period":0.5}"#,
        example: None,
        prerequisites: &[],
    },
    ReferenceIntent {
        command: "create-group",
        phrases: &[
            "create a group",
            "make a group",
            "new group",
            "group objects",
            "parent objects",
            "organize into a group",
            "group character parts",
            "character silhouette attachment proportions",
            "character attachment parent group",
            "attach character parts under a group",
        ],
        keywords: &[
            "create", "make", "new", "group", "organize", "hierarchy", "parent", "character", "attachment",
        ],
        when: "Creates a named empty group with a stable id for a character assembly or attachment parent; use group-parts to group existing sibling parts, or pass parentGroupId when adding new parts. For characters, compare crown-to-sole landmarks and the neutral silhouette against available views. Verify attachment roots by parent ID before detailing. Model contours, paint surface motifs, then check contacts and framing through the displayed loop.",
        minimal: r#"{"type":"create-group","groupId":"group-1","name":"Group 1"}"#,
        example: None,
        prerequisites: &[],
    },
    ReferenceIntent {
        command: "group-parts",
        phrases: &[
            "group parts",
            "group existing parts",
            "put parts in a group",
            "combine parts into a group",
            "group selected parts",
        ],
        keywords: &["group", "parts", "combine", "put", "into", "existing", "siblings"],
        when: "Groups existing sibling parts under a new caller-supplied group centred on their combined bounds while preserving world placement.",
        minimal: r#"{"type":"group-parts","partIds":["part-1","part-2"],"groupId":"group-1","name":"Group 1"}"#,
        example: None,
        prerequisites: &[],
    },
    ReferenceIntent {
        command: "reparent-node",
        phrases: &[
            "parent a part",
            "reparent a part",
            "move a part to another group",
            "change parent",
            "put in group hierarchy",
        ],
        keywords: &[
            "parent", "reparent", "child", "hierarchy", "move", "group", "attach",
        ],
        when: "Moves one part or group under a new parent group, preserving world placement by default; parentGroupId null detaches to the scene root.",
        minimal: r#"{"type":"reparent-node","nodeId":"part-1","parentGroupId":"group-1"}"#,
        example: None,
        prerequisites: &[],
    },
    ReferenceIntent {
        command: "duplicate-part",
        phrases: &[
            "copy a part",
            "duplicate a part",
            "clone a part",
            "copy part",
            "make a copy",
            "mirror a part",
        ],
        keywords: &[
            "copy", "duplicate", "clone", "mirror", "part", "newPartId",
        ],
        when: "Copies one part with fresh ids and independent textures, or mirrors it across a parent-origin axis when mirrorAxis is x, y or z; the copy starts without animation tracks.",
        minimal: r#"{"type":"duplicate-part","partId":"part-1","newPartId":"part-1-copy"}"#,
        example: None,
        prerequisites: &[],
    },
    ReferenceIntent {
        command: "radial-array",
        phrases: &[
            "make a ring",
            "make a circle of parts",
            "circular array",
            "radial array",
            "arrange around a circle",
            "ring of copies",
            "repeat around a circle",
            "circular pattern",
            "ring of parts",
        ],
        keywords: &[
            "ring", "circle", "circular", "radial", "array", "around", "repeat", "copies",
            "pattern", "pivot",
        ],
        when: "Repeats one part around a parent-local axis through a pivot; sweepDegrees 360 makes a seam-free complete circle and partial sweeps make an arc.",
        minimal: r#"{"type":"radial-array","partId":"part-1","axis":"y","pivot":{"x":0,"y":0,"z":0},"sweepDegrees":360,"count":8,"idPrefix":"ring"}"#,
        example: None,
        prerequisites: &[],
    },
    ReferenceIntent {
        command: "radial-group-array",
        phrases: &[
            "array a group in a circle",
            "circular array of group",
            "ring of groups",
            "radial array of group",
        ],
        keywords: &[
            "radial", "circular", "array", "ring", "group", "around",
        ],
        when: "Repeats a group subtree around a parent-local axis through a pivot; linked:true records instance links and recipe:true persists a radial assembly recipe.",
        minimal: r#"{"type":"radial-group-array","groupId":"group-1","axis":"y","pivot":{"x":0,"y":0,"z":0},"sweepDegrees":360,"count":6,"idPrefix":"ring"}"#,
        example: None,
        prerequisites: &[],
    },
    ReferenceIntent {
        command: "mirror-group",
        phrases: &[
            "mirror a group",
            "mirror model",
            "reflect a group",
            "make mirrored copy",
            "symmetry copy",
        ],
        keywords: &[
            "mirror", "reflect", "symmetry", "group", "copy", "axis",
        ],
        when: "Duplicates one group subtree across a parent-origin axis plane as an editable mirrored hierarchy with fresh ids and reversed face loops.",
        minimal: r#"{"type":"mirror-group","groupId":"group-1","axis":"x","idPrefix":"mir"}"#,
        example: None,
        prerequisites: &[],
    },
    ReferenceIntent {
        command: "duplicate-group",
        phrases: &[
            "copy a group",
            "duplicate a group",
            "clone a group",
            "copy whole group",
            "duplicate hierarchy",
        ],
        keywords: &[
            "copy", "duplicate", "clone", "group", "hierarchy", "subtree",
        ],
        when: "Deep-copies one group subtree with fresh ids and independent textures; pass offset to shift the copied root in parent space.",
        minimal: r#"{"type":"duplicate-group","groupId":"group-1","idPrefix":"copy"}"#,
        example: None,
        prerequisites: &[],
    },
    ReferenceIntent {
        command: "scatter-parts",
        phrases: &[
            "scatter parts",
            "scatter copies",
            "random copies",
            "spread parts randomly",
            "distribute randomly",
            "scatter objects",
            "random placement",
        ],
        keywords: &[
            "scatter", "random", "spread", "distribute", "copies", "seed", "parts", "objects",
            "placement",
        ],
        when: "Creates a bounded deterministic seeded scatter of editable copies inside parent-local bounds; the same seed reproduces identical placements.",
        minimal: r#"{"type":"scatter-parts","partId":"part-1","idPrefix":"scatter","seed":1,"bounds":{"min":{"x":-1,"y":0,"z":-1},"max":{"x":1,"y":0,"z":1}},"count":4}"#,
        example: None,
        prerequisites: &[],
    },
    ReferenceIntent {
        command: "animate-orbit",
        phrases: &[
            "orbit a part",
            "orbit around a point",
            "make a part orbit",
            "orbit animation",
            "revolve around",
            "moving in a circle over time",
        ],
        keywords: &[
            "orbit", "revolve", "around", "animation", "animate", "clip", "cycles", "pivot",
        ],
        when: "Bakes a pivot orbit for one or more nodes into pose keys on an existing clip; create the clip first with create-clip.",
        minimal: r#"{"type":"animate-orbit","clipId":"clip-orbit","nodeIds":["part-1"],"axis":"y","pivot":{"x":0,"y":0,"z":0},"cycles":1,"startFrame":0,"endFrame":24}"#,
        example: Some("orbit-part"),
        prerequisites: REFERENCE_PREREQ_CREATE_ORBIT_CLIP,
    },
    ReferenceIntent {
        command: "animate-oscillate",
        phrases: &[
            "oscillate a part",
            "make a part bounce",
            "back and forth motion",
            "vibrate animation",
            "shake animation",
            "wobble",
        ],
        keywords: &[
            "oscillate", "bounce", "shake", "vibrate", "wobble", "back", "forth", "animation",
            "clip",
        ],
        when: "Bakes a positional sine oscillation for one or more nodes into pose keys on an existing clip, along a normalized parent-local direction.",
        minimal: r#"{"type":"animate-oscillate","clipId":"clip-move","nodeIds":["part-1"],"direction":{"x":0,"y":1,"z":0},"amplitude":0.2,"cycles":2,"startFrame":0,"endFrame":24}"#,
        example: None,
        prerequisites: REFERENCE_PREREQ_CREATE_MOVE_CLIP,
    },
    ReferenceIntent {
        command: "animate-pulse",
        phrases: &[
            "pulse a part",
            "scale pulse animation",
            "grow and shrink",
            "pulsing animation",
            "breathing animation",
            "throb",
        ],
        keywords: &[
            "pulse", "scale", "grow", "shrink", "breathe", "throb", "animation", "clip",
        ],
        when: "Bakes a scale pulse for one or more nodes into pose keys on an existing clip.",
        minimal: r#"{"type":"animate-pulse","clipId":"clip-pulse","nodeIds":["part-1"],"amplitude":0.2,"cycles":2,"startFrame":0,"endFrame":24}"#,
        example: None,
        prerequisites: REFERENCE_PREREQ_CREATE_PULSE_CLIP,
    },
    ReferenceIntent {
        command: "create-clip",
        phrases: &[
            "create a clip",
            "make a clip",
            "new animation clip",
            "create animation",
            "start animation",
            "new clip",
        ],
        keywords: &[
            "create", "make", "new", "clip", "animation", "timeline", "loop", "endFrame",
        ],
        when: "Creates an empty animation clip with a stable id, name, endFrame and loop flag. Animate commands such as animate-rotation require an existing clip.",
        minimal: r#"{"type":"create-clip","clipId":"clip-1","name":"Clip 1","endFrame":24,"loop":true}"#,
        example: Some("rotate-child-group"),
        prerequisites: &[],
    },
    ReferenceIntent {
        command: "update-clip",
        phrases: &[
            "rename a clip",
            "change clip length",
            "make clip loop",
            "set clip end frame",
            "update animation clip",
        ],
        keywords: &[
            "clip", "rename", "length", "loop", "endFrame", "duration", "animation",
        ],
        when: "Patches a clip's name, endFrame or loop flag; enable looping before close-loop and keep animated ranges within endFrame.",
        minimal: r#"{"type":"update-clip","clipId":"clip-1","loop":true}"#,
        example: None,
        prerequisites: &[],
    },
    ReferenceIntent {
        command: "repeat-node-tracks",
        phrases: &["repeat node tracks", "extend a looping clip"],
        keywords: &["cycles", "repeat", "looping", "tracks"],
        when: "Inspect clip-track-summary first. Bake closed local tracks into a fresh looped clip in this transaction. Author camera and event variations separately.",
        minimal: r#"{"type":"repeat-node-tracks","sourceClipId":"short","clipId":"long","cycles":4,"nodeIds":["hull"]}"#,
        example: None,
        prerequisites: &[ReferencePrerequisite {
            command: "create-clip",
            when: "Create a destination with endFrame equal to source endFrame times cycles. This example assumes a 120-frame source.",
            minimal: r#"{"type":"create-clip","clipId":"long","name":"Long flight","endFrame":480,"loop":true}"#,
        }],
    },
    ReferenceIntent {
        command: "set-key",
        phrases: &[
            "set a keyframe",
            "keyframe a pose",
            "set pose at frame",
            "insert animation key",
            "key a transform",
        ],
        keywords: &[
            "key", "keyframe", "frame", "pose", "animation", "insert", "set", "transform",
            "rotation", "position",
        ],
        when: "Upserts one absolute pose key (parent-space pivot position and XYZW quaternion rotation) on an existing clip and node.",
        minimal: r#"{"type":"set-key","clipId":"clip-1","nodeId":"part-1","frame":0,"position":{"x":0,"y":0,"z":0},"rotation":{"x":0,"y":0,"z":0,"w":1}}"#,
        example: None,
        prerequisites: &[],
    },
    ReferenceIntent {
        command: "create-material",
        phrases: &[
            "create a material",
            "new material",
            "make a material",
            "emissive material",
            "glowing material",
            "unlit material",
            "translucent material",
            "glass material",
        ],
        keywords: &[
            "material", "create", "make", "new", "emissive", "glow", "unlit", "translucent",
            "glass", "alpha", "color",
        ],
        when: "Creates a named reusable material with an optional appearance: unlit, emissive, emissiveStrength, mapTint, alphaMode, alphaCutoff, metallic, roughness and doubleSided. Assign faces with assign-material.",
        minimal: r#"{"type":"create-material","materialId":"mat-1","name":"Material 1","color":[200,200,200,255]}"#,
        example: Some("named-material"),
        prerequisites: &[],
    },
    ReferenceIntent {
        command: "create-bezier-route",
        phrases: &[
            "create a bezier route",
            "new bezier route",
            "make a spline route",
            "bezier path",
            "editable path route",
        ],
        keywords: &[
            "bezier", "route", "path", "spline", "anchors", "curve", "create", "make", "new",
        ],
        when: "Persists one reusable Bezier route record (anchors with absolute handles, optional distance curve) at format 45; path constraints and camera rigs reference it by id.",
        minimal: r#"{"type":"create-bezier-route","route":{"version":1,"id":"route-1","name":"Route 1","closed":false,"space":"world","anchors":[{"id":"a0","position":{"x":0,"y":0,"z":0},"handleIn":{"x":-1,"y":0,"z":0},"handleOut":{"x":1,"y":0,"z":0}},{"id":"a1","position":{"x":3,"y":0,"z":0},"handleIn":{"x":2,"y":0,"z":0},"handleOut":{"x":4,"y":0,"z":0}}]}}"#,
        example: None,
        prerequisites: &[],
    },
    ReferenceIntent {
        command: "create-path-constraint",
        phrases: &[
            "create a path constraint",
            "constrain subject to path",
            "look-at constraint",
            "socket constraint",
            "follow path constraint",
        ],
        keywords: &[
            "path", "constraint", "look-at", "socket", "subject", "route", "create", "bind",
        ],
        when: "Persists one path/look-at/socket constraint record at format 45, preflighted against the document and route collection; one active writer per subject.",
        minimal: r#"{"type":"create-path-constraint","constraint":{"version":1,"id":"constraint-1","subjectId":"part-1","pathRouteId":"route-1","pathEndFrame":48,"attitude":"keep"}}"#,
        example: None,
        prerequisites: &[],
    },
    ReferenceIntent {
        command: "create-camera-rig",
        phrases: &[
            "create a camera rig",
            "chase camera rig",
            "camera dolly rig",
            "rail camera rig",
            "handheld camera rig",
        ],
        keywords: &[
            "camera", "rig", "chase", "dolly", "orbit", "crane", "rail", "handheld", "create",
        ],
        when: "Persists one editable camera rig source (profile plus one driver per channel) at format 45; bake it to editable keys with bake-camera-rig.",
        minimal: r#"{"type":"create-camera-rig","rig":{"version":1,"id":"rig-1","cameraId":"cam-1","profile":"look-at","startFrame":0,"endFrame":48,"position":{"kind":"saved"},"aim":{"kind":"world","point":{"x":0,"y":0,"z":0}},"lens":{"kind":"saved"},"shift":{"kind":"saved"}}}"#,
        example: None,
        prerequisites: &[],
    },
    ReferenceIntent {
        command: "assign-material",
        phrases: &[
            "assign a material",
            "apply material",
            "give part a material",
            "paint with material",
            "set face material",
            "use material on part",
        ],
        keywords: &[
            "material", "assign", "apply", "paint", "face", "part", "use", "set",
        ],
        when: "Assigns one named material to every face matched by a bounded selector in one atomic command; create the material first with create-material and assign through selector.partId or faceIds.",
        minimal: r#"{"type":"assign-material","selector":{"partId":"part-1"},"materialId":"mat-1"}"#,
        example: Some("named-material"),
        prerequisites: &[],
    },
    ReferenceIntent {
        command: "resize-part",
        phrases: &[
            "resize a part",
            "scale a part along an axis",
            "make a part wider",
            "make a part taller",
            "stretch a part",
        ],
        keywords: &[
            "resize", "scale", "factor", "axis", "wider", "taller", "stretch", "part",
        ],
        when: "Scales one part along one axis by a positive factor from 0.001 through 1000; use set-dimensions when you know the exact target length.",
        minimal: r#"{"type":"resize-part","partId":"part-1","axis":"x","factor":2}"#,
        example: None,
        prerequisites: &[],
    },
    ReferenceIntent {
        command: "set-dimensions",
        phrases: &[
            "set exact dimensions",
            "set part size",
            "make a part two meters wide",
            "exact part length",
            "set width height depth",
        ],
        keywords: &[
            "dimensions", "size", "width", "height", "depth", "length", "exact", "meters",
            "part",
        ],
        when: "Sets exact part-local lengths on requested x, y or z axes by adjusting only local scale; target values must be finite and greater than zero.",
        minimal: r#"{"type":"set-dimensions","partId":"part-1","dimensions":{"x":2}}"#,
        example: None,
        prerequisites: &[],
    },
    ReferenceIntent {
        command: "set-part",
        phrases: &[
            "rename a part",
            "change part color",
            "set base color",
            "set part name",
            "color a part",
        ],
        keywords: &[
            "rename", "name", "color", "colour", "baseColor", "part", "set",
        ],
        when: "Renames a part and/or sets its solid baseColor; mapped faces keep their texture and baseColor is untouched on mapped faces.",
        minimal: r#"{"type":"set-part","partId":"part-1","name":"Renamed","baseColor":[100,100,100,255]}"#,
        example: None,
        prerequisites: &[],
    },
    ReferenceIntent {
        command: "delete-part",
        phrases: &[
            "delete a part",
            "remove a part",
            "delete part",
            "remove object",
            "get rid of a part",
        ],
        keywords: &["delete", "remove", "part", "object", "erase"],
        when: "Removes one part and its keyed tracks; textures still used elsewhere keep a valid owner. Deletion is destructive and requires the inspected baseRevision.",
        minimal: r#"{"type":"delete-part","partId":"part-1"}"#,
        example: None,
        prerequisites: &[],
    },
    ReferenceIntent {
        command: "transform-parts",
        phrases: &[
            "move multiple parts",
            "transform several parts",
            "scale a group of parts",
            "rotate multiple parts together",
        ],
        keywords: &[
            "transform", "move", "rotate", "scale", "multiple", "parts", "together", "delta",
        ],
        when: "Applies one world-space translation, rotation or scale delta about the combined world-bounds centre of the listed parts.",
        minimal: r#"{"type":"transform-parts","partIds":["part-1","part-2"],"translation":{"x":1,"y":0,"z":0}}"#,
        example: None,
        prerequisites: &[],
    },
    ReferenceIntent {
        command: "align-parts",
        phrases: &[
            "align parts",
            "line up parts",
            "align to anchor",
            "make parts level",
        ],
        keywords: &[
            "align", "line", "anchor", "axis", "parts", "level",
        ],
        when: "Aligns listed parts so their world-bounds centre coordinate on one axis matches the anchor part's, without changing rotations, scales or pivots.",
        minimal: r#"{"type":"align-parts","partIds":["part-1","part-2"],"anchorId":"part-1","axis":"x"}"#,
        example: None,
        prerequisites: &[],
    },
    ReferenceIntent {
        command: "distribute-along-axis",
        phrases: &[
            "distribute parts evenly",
            "space parts evenly",
            "spread nodes between points",
            "evenly space objects",
        ],
        keywords: &[
            "distribute", "evenly", "space", "nodes", "between", "points", "spacing",
        ],
        when: "Distributes ordered node ids evenly between two world points; nodeIds[0] lands on from and the last on to.",
        minimal: r#"{"type":"distribute-along-axis","nodeIds":["part-1","part-2"],"from":{"x":0,"y":0,"z":0},"to":{"x":2,"y":0,"z":0}}"#,
        example: None,
        prerequisites: &[],
    },
    ReferenceIntent {
        command: "offset-along-axis",
        phrases: &[
            "move along an axis",
            "nudge a part",
            "offset a part along its axis",
            "shift by distance",
        ],
        keywords: &[
            "offset", "along", "axis", "distance", "shift", "nudge", "move",
        ],
        when: "Translates one node a signed distance along a node-local axis; world displacement follows the parent transform.",
        minimal: r#"{"type":"offset-along-axis","nodeId":"part-1","axis":{"x":0,"y":1,"z":0},"distance":1}"#,
        example: None,
        prerequisites: &[],
    },
    ReferenceIntent {
        command: "fit-between",
        phrases: &[
            "fit between two points",
            "stretch between points",
            "span two points",
            "connect two points with a beam",
        ],
        keywords: &[
            "fit", "between", "stretch", "span", "points", "beam", "endpoints",
        ],
        when: "Stretches and aims a centred part so its long axis spans two world endpoints.",
        minimal: r#"{"type":"fit-between","nodeId":"part-1","axis":{"x":1,"y":0,"z":0},"from":{"x":0,"y":0,"z":0},"to":{"x":2,"y":0,"z":0}}"#,
        example: None,
        prerequisites: &[],
    },
    ReferenceIntent {
        command: "look-at",
        phrases: &[
            "look at a point",
            "aim a part at a target",
            "point at something",
            "face a target",
            "orient toward target",
        ],
        keywords: &[
            "look", "aim", "point", "face", "toward", "target", "forward", "orient",
        ],
        when: "Aims a node's signed local forward axis at a world target point or another node's world pivot while keeping the pivot fixed.",
        minimal: r#"{"type":"look-at","nodeId":"part-1","forward":{"x":1,"y":0,"z":0},"target":{"x":0,"y":0,"z":5}}"#,
        example: None,
        prerequisites: &[],
    },
    ReferenceIntent {
        command: "rotate-around-point",
        phrases: &[
            "orbit statically around point",
            "rotate around a point",
            "swing around a pivot",
            "turn around a center",
        ],
        keywords: &[
            "rotate", "around", "point", "center", "pivot", "swing", "static",
        ],
        when: "Orbits a node about a chosen world point by an angle in degrees, moving both pivot and orientation while preserving orbit radius.",
        minimal: r#"{"type":"rotate-around-point","nodeId":"part-1","axis":{"x":0,"y":1,"z":0},"degrees":90,"center":{"x":0,"y":0,"z":0}}"#,
        example: None,
        prerequisites: &[],
    },
    ReferenceIntent {
        command: "align-axis",
        phrases: &[
            "align an axis",
            "point local axis at direction",
            "orient axis toward world direction",
        ],
        keywords: &[
            "align", "axis", "direction", "orient", "local", "world",
        ],
        when: "Aligns one node's signed local axis to a desired world direction, pivot fixed.",
        minimal: r#"{"type":"align-axis","nodeId":"part-1","axis":{"x":1,"y":0,"z":0},"target":{"x":0,"y":0,"z":1}}"#,
        example: None,
        prerequisites: &[],
    },
    ReferenceIntent {
        command: "set-pivot",
        phrases: &[
            "set a pivot",
            "move pivot",
            "change origin of a part",
            "set rotation pivot",
        ],
        keywords: &[
            "pivot", "origin", "set", "move", "rotation", "part",
        ],
        when: "Moves a part's node-local pivot while preserving its resting world pose; send set-pivot before set-key because keyed parts reject the change.",
        minimal: r#"{"type":"set-pivot","partId":"part-1","pivot":{"x":0,"y":0,"z":0}}"#,
        example: None,
        prerequisites: &[],
    },
    ReferenceIntent {
        command: "make-unique",
        phrases: &[
            "make instance unique",
            "detach linked instance",
            "unlink an instance",
            "break instance link",
        ],
        keywords: &[
            "unique", "detach", "unlink", "instance", "linked", "copy", "link",
        ],
        when: "Clears only the linked-instance record for one copy, leaving meshes, transforms and texels exactly in place.",
        minimal: r#"{"type":"make-unique","copyRootId":"group-copy"}"#,
        example: None,
        prerequisites: &[],
    },
    ReferenceIntent {
        command: "delete-group",
        phrases: &[
            "delete a group",
            "remove a group",
            "delete group subtree",
        ],
        keywords: &[
            "delete", "remove", "group", "subtree", "empty",
        ],
        when: "Removes one group. Empty-only by default; subtree:true removes the whole group subtree and requires previewRevision from the delete-group-preview query.",
        minimal: r#"{"type":"delete-group","groupId":"group-1"}"#,
        example: None,
        prerequisites: &[],
    },
    ReferenceIntent {
        command: "create-shape",
        phrases: &[
            "create a capsule",
            "create a dome",
            "create a rounded box",
            "create a parametric shape",
            "make a superellipsoid",
            "create an airfoil",
            "create a helix",
            "create a frustum",
            "create an ogive",
        ],
        keywords: &[
            "create", "make", "shape", "parametric", "capsule", "dome", "rounded", "box",
            "superellipsoid", "airfoil", "helix", "frustum", "ogive", "annular", "sector",
        ],
        when: "Creates one editable parametric solid through a strict shape discriminator (superellipsoid, rounded-box, corner-wedge, capsule, dome, ogive, frustum, airfoil, helix or annular-sector). Fetch this command's detail page for the per-variant fields and ranges.",
        minimal: r#"{"type":"create-shape","shape":"capsule","partId":"part-1","position":{"x":0,"y":0,"z":0},"bottomRadius":1,"topRadius":1,"height":4,"segments":8,"steps":4}"#,
        example: Some("gallery-capsule"),
        prerequisites: &[],
    },
    ReferenceIntent {
        command: "set-face-shading",
        phrases: &[
            "smooth shading",
            "make faces smooth",
            "change face shading",
            "flat shading",
        ],
        keywords: &[
            "smooth", "shading", "flat", "face", "faces", "normals",
        ],
        when: "Sets or clears the authored smooth-shading flag on named faceIds or on every face of one part when faceIds is omitted.",
        minimal: r#"{"type":"set-face-shading","partId":"part-1","smoothShading":true}"#,
        example: None,
        prerequisites: &[],
    },
    ReferenceIntent {
        command: "subdivide-part",
        phrases: &[
            "subdivide a part",
            "add edge loops",
            "slice a straight extrusion",
            "create segments on a box",
        ],
        keywords: &[
            "subdivide", "segments", "loops", "slice", "extrusion", "axis",
        ],
        when: "Subdivides a straight prism extrusion at shared axial planes between 2 and 64 segments along one part-local axis.",
        minimal: r#"{"type":"subdivide-part","partId":"part-1","axis":"x","segments":4}"#,
        example: Some("subdivide-bend-rail"),
        prerequisites: &[],
    },
    ReferenceIntent {
        command: "bend-part",
        phrases: &[
            "bend a part",
            "curve a rail",
            "make a bent pipe",
            "arc a beam",
        ],
        keywords: &[
            "bend", "bent", "curve", "arc", "rail", "beam", "angle",
        ],
        when: "Bends one part as a circular arc along a longitudinal axis with a transverse axis and signed angle in degrees.",
        minimal: r#"{"type":"bend-part","partId":"part-1","axis":"x","transverseAxis":"y","angleDegrees":60}"#,
        example: Some("subdivide-bend-rail"),
        prerequisites: &[],
    },
    ReferenceIntent {
        command: "twist-part",
        phrases: &[
            "twist a part",
            "twist a beam",
            "spin a mesh along its axis",
        ],
        keywords: &[
            "twist", "twisted", "angle", "axial", "beam",
        ],
        when: "Twists one part about a part-local axis with an angle in degrees, optionally gated by a falloff region.",
        minimal: r#"{"type":"twist-part","partId":"part-1","axis":"y","angleDegrees":30}"#,
        example: Some("native-hull-conduit"),
        prerequisites: &[],
    },
];

/// Curated discovery metadata for one advertised MCP tool. Tool rows come
/// from the active profile's embedded catalog, so compact-only wrappers are
/// never advertised to the full profile and vice versa. Aliases and phrases
/// are checked in strings; request text is never echoed back.
struct ReferenceToolIntent {
    name: &'static str,
    aliases: &'static [&'static str],
    phrases: &'static [&'static str],
    keywords: &'static [&'static str],
    when: &'static str,
    arguments: &'static str,
}

const REFERENCE_TOOL_INTENTS: &[ReferenceToolIntent] = &[
    ReferenceToolIntent {
        name: INSPECT_SCENE,
        aliases: &["inspect", "scene inspect", "read scene", "get scene", "scene summary"],
        phrases: &[
            "inspect the scene",
            "read the scene",
            "scene summary",
            "get the scene summary",
            "what is in the scene",
            "inspect scene",
        ],
        keywords: &[
            "inspect", "scene", "summary", "read", "state", "project", "parts", "faces",
            "revision",
        ],
        when: "Read-only scene inspection. Start with {query:{kind:\"summary\"}} for revision, identity and counts, then scoped parts/faces or another topic=query kind; inspect_object reviews one object and review_model bundles checks.",
        arguments: r#"{"query":{"kind":"summary"}}"#,
    },
    ReferenceToolIntent {
        name: APPLY_EDITS,
        aliases: &["edit", "edit batch", "apply batch", "batch edit", "run commands"],
        phrases: &[
            "apply an edit batch",
            "edit the scene",
            "modify the scene",
            "apply commands",
            "run an edit batch",
        ],
        keywords: &["apply", "edit", "batch", "commands", "modify", "change", "update"],
        when: "Revision-pinned canonical edit batch forwarded unchanged to the editor validator. Fetch get_modeling_reference topic=index/topic=command/topic=intent for command fields and minimal examples.",
        arguments: r#"{"dslVersion":1,"baseRevision":7,"commands":[{"type":"add-part","primitive":"box","position":{"x":0,"y":0,"z":0}}]}"#,
    },
    ReferenceToolIntent {
        name: APPLY_GENERATED_COMPONENT,
        aliases: &["procedural component", "generated model", "local generator", "publish generated component"],
        phrases: &["apply a generated component", "publish a local procedural model", "preflight generated geometry"],
        keywords: &["generated", "procedural", "artifact", "receipt", "local", "preflight"],
        when: "Opt-in local receipt handoff for one bounded native create or explicit-target regeneration. Pass only artifact receipt metadata and pins; payload bytes remain in private staging. Preflight is read-only, apply is one explicit write; inspect scoped output after apply.",
        arguments: r#"{"mode":"preflight","operation":"create","generation":"project#1.0.session.0","baseRevision":7,"artifactId":"0123456789abcdef0123456789abcdef","digest":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","compressedBytes":19000,"expiresAt":1893456000000}"#,
    },
    ReferenceToolIntent {
        name: RENDER_SCENE,
        aliases: &["render", "render image", "take a render", "render picture"],
        phrases: &[
            "render the scene",
            "render an image",
            "take a picture",
            "render a png",
            "capture a render",
            "render a preview view",
        ],
        keywords: &["render", "image", "png", "picture", "camera", "view", "screenshot"],
        when: "Read-only revision-pinned PNG render, optionally with previewBatch, clip sampling, saved cameras, targets, isolation or a multi-view contact sheet.",
        arguments: r#"{"baseRevision":7}"#,
    },
    ReferenceToolIntent {
        name: EXPORT_SCENE,
        aliases: &["export", "export gif", "export glb", "gltf export", "export model"],
        phrases: &["export a glb", "export the model", "export gltf", "export model file"],
        keywords: &["export", "gif", "glb", "gltf", "model", "file", "animation"],
        when: "Read-only revision-pinned animated GIF (camera batches and grids) or GLB export (bundled, model-only or animation-library) delivered as a bounded blob resource with no caller path.",
        arguments: r#"{"baseRevision":7}"#,
    },
    ReferenceToolIntent {
        name: SAVE_PROJECT,
        aliases: &["save", "save project", "save file"],
        phrases: &["save the project", "save my work", "write the project"],
        keywords: &["save", "project", "disk", "write", "destination"],
        when: "Save the committed project to its active authorized destination with no dialog and no path.",
        arguments: r#"{"baseRevision":7}"#,
    },
    ReferenceToolIntent {
        name: SNAPSHOT_PROJECT,
        aliases: &["snapshot", "archive project", "save archive"],
        phrases: &["snapshot the project", "save a native archive", "native archive copy"],
        keywords: &["snapshot", "archive", "lowpoly", "copy", "backup", "blob"],
        when: "Read-only standalone .lowpoly archive as an embedded blob; never writes a file or changes history.",
        arguments: r#"{"baseRevision":7}"#,
    },
    ReferenceToolIntent {
        name: NEW_PROJECT,
        aliases: &["new project", "create project", "new scene", "reset project"],
        phrases: &[
            "start a new project",
            "create a new project",
            "new blank project",
            "reset the scene",
        ],
        keywords: &["new", "project", "blank", "template", "reset", "replace"],
        when: "Guarded replacement of the open project with the blank or prop-starter template at a pinned revision.",
        arguments: r#"{"baseRevision":7,"template":"blank"}"#,
    },
    ReferenceToolIntent {
        name: OPEN_PROJECT,
        aliases: &["open project", "open file", "load project"],
        phrases: &["open a project file", "load a saved project", "open existing project"],
        keywords: &["open", "project", "load", "file", "pick", "dialog"],
        when: "Open a user-picked native project through the shared picker slot as a pending/poll request; never accepts a path.",
        arguments: r#"{"baseRevision":7}"#,
    },
    ReferenceToolIntent {
        name: IMPORT_MODEL,
        aliases: &["import", "import gltf", "import glb", "append model"],
        phrases: &[
            "import a gltf model",
            "import a glb",
            "append a model",
            "import model file",
        ],
        keywords: &["import", "model", "gltf", "glb", "append", "mesh"],
        when: "Append a user-picked glTF/GLB model as one undoable edit through the shared picker slot; never accepts a path or bytes.",
        arguments: r#"{"baseRevision":7}"#,
    },
    ReferenceToolIntent {
        name: INSERT_COMPONENT,
        aliases: &["insert", "insert component", "place component"],
        phrases: &[
            "insert a saved component",
            "insert component archive",
            "place saved component",
        ],
        keywords: &["insert", "component", "archive", "assembly", "saved", "fragment"],
        when: "Insert a user-picked saved native component archive with remapped ids through the shared picker slot; optionally include animated node tracks and compatible nested rig bindings, or attach the wrapper under parentGroupId.",
        arguments: r#"{"baseRevision":7,"animated":true,"parentGroupId":"mount"}"#,
    },
    ReferenceToolIntent {
        name: CAMERA_VIEW,
        aliases: &["recall camera", "restore view"],
        phrases: &["show saved camera in viewport", "restore previous view"],
        keywords: &["camera", "viewport", "recall", "restore"],
        when: "Recall a saved camera in the desktop viewport or restore the preceding view with null.",
        arguments: r#"{"baseRevision":7,"cameraId":"wide"}"#,
    },
    ReferenceToolIntent {
        name: BAKE_SURFACE_NORMALS,
        aliases: &[
            "bake surface normals",
            "bake normals",
            "normal bake",
            "normal map bake",
            "surface normal bake",
            "bake normal map",
            "normal map",
        ],
        phrases: &[
            "normal map bake surface normals",
            "bake surface normals",
            "bake normals",
            "bake a normal map",
            "bake normal maps",
            "bake geometry to normal map",
            "normal map from geometry",
            "project geometry to normal map",
            "project surface normals",
            "bake mesh detail into normal maps",
        ],
        keywords: &[
            "bake", "normal", "map", "surface", "normals", "detail", "geometry",
            "projection", "texture",
        ],
        when: "Project source-part geometry into tangent-space normal maps on receiver faces or parts through one cancellable job/candidate/commit path; start with action=start, poll action=status, compare candidates with render_scene bakeCandidateId, then action=commit.",
        arguments: r#"{"action":"start","baseRevision":7,"sourcePartIds":["source-part"],"receiverPartIds":["receiver-part"],"projectionDistance":0.1}"#,
    },
    ReferenceToolIntent {
        name: ASSIGN_NORMAL_MAP,
        aliases: &["assign normal map", "attach normal map", "apply normal map", "normal png"],
        phrases: &[
            "assign a normal map",
            "assign a normal png",
            "apply a normal texture",
            "set normal map on a page",
        ],
        keywords: &["assign", "normal", "map", "png", "texture", "page", "bake"],
        when: "Assign a user-picked tangent-space normal PNG to one explicitly named paint page textureId at a pinned revision through the shared picker slot.",
        arguments: r#"{"baseRevision":7,"textureId":"texture-1"}"#,
    },
    ReferenceToolIntent {
        name: GET_MODELING_REFERENCE,
        aliases: &["reference", "modeling reference", "help", "docs", "documentation", "command list"],
        phrases: &[
            "look up a command",
            "get modeling reference",
            "list commands",
            "how do i model",
            "command documentation",
            "find a modeling command",
        ],
        keywords: &["reference", "docs", "command", "help", "catalog", "lookup", "index"],
        when: "Offline bounded reference for command schemas, primitive axes, inspection query recipes, validated examples and typed intent search.",
        arguments: r#"{"topic":"index"}"#,
    },
    ReferenceToolIntent {
        name: CREATE_PART,
        aliases: &["create part", "add part", "new part", "primitive part"],
        phrases: &[
            "create a part",
            "create a primitive part",
            "add a box with dimensions",
            "make a part with dimensions",
            "size a primitive part",
        ],
        keywords: &["create", "part", "primitive", "dimensions", "size", "box"],
        when: "Compact wrapper compiling one actually sized primitive add-part (plus set-dimensions and optional placement) into one atomic batch.",
        arguments: r#"{"baseRevision":7,"partId":"part-1","primitive":"box","dimensions":{"x":1,"y":1,"z":1}}"#,
    },
    ReferenceToolIntent {
        name: REPEAT,
        aliases: &["repeat parts", "array parts", "mirror copy", "duplicate row"],
        phrases: &[
            "repeat a part",
            "make a row of parts",
            "make a ring of parts",
            "mirror a part",
            "repeat in a row",
            "array around a circle",
        ],
        keywords: &["repeat", "array", "row", "ring", "mirror", "linear", "radial", "copies"],
        when: "Compact wrapper for linear row, radial ring or axis-plane mirror repetition with one atomic Undo step.",
        arguments: r#"{"baseRevision":7,"kind":"linear","partId":"post-1","count":4,"offset":{"x":2,"y":0,"z":0},"idPrefix":"posts"}"#,
    },
    ReferenceToolIntent {
        name: ASSEMBLE,
        aliases: &["assemble", "assemble parts", "place part", "attach part", "connect parts"],
        phrases: &[
            "assemble parts",
            "place a part on a face",
            "attach a part to a group",
            "connect two parts",
            "fit a brace between points",
            "mirror a group",
            "build an assembly",
        ],
        keywords: &[
            "assemble", "placement", "attach", "fit", "connect", "mirror", "strut", "socket",
            "face", "parent",
        ],
        when: "Compact wrapper for placement, attach, fit, connect strut or mirror modes; compiles to native batches with planner-owned locks and single-step Undo.",
        arguments: r#"{"baseRevision":7,"partId":"cap-1","placement":{"relativeTo":"building-1","face":"top","gap":0.25}}"#,
    },
    ReferenceToolIntent {
        name: STYLE_PARTS,
        aliases: &["style parts", "paint parts", "color parts", "apply material", "style"],
        phrases: &[
            "paint a part",
            "color a part",
            "apply a material",
            "paint stripes on a part",
            "style the parts",
            "add detail to a part",
        ],
        keywords: &[
            "style", "color", "paint", "material", "stripes", "gradient", "panel", "detail",
            "texture",
        ],
        when: "Compact wrapper for solid colour, named material reuse/create/update, mapped gradient/stripes/pattern/panels or seeded detail presets.",
        arguments: r##"{"baseRevision":7,"style":"stripes","faceIds":["crate-1-face-front"],"palette":["#c8963c","#2d3138"],"direction":{"x":0,"y":1,"z":0},"period":0.5}"##,
    },
    ReferenceToolIntent {
        name: BUILD_ASSEMBLY,
        aliases: &["build assembly", "multi-part assembly", "assembly builder", "kiosk assembly"],
        phrases: &[
            "build a multi-part assembly",
            "create a grouped assembly",
            "build an assembly in one step",
            "compile an assembly",
            "build a kiosk",
        ],
        keywords: &[
            "build", "assembly", "multi-part", "steps", "grouped", "group", "batch", "palette",
            "kiosk",
        ],
        when: "Compact wrapper compiling ordered group/create_part/assemble/repeat/style steps (at most 64 expanded commands) into one revision-pinned atomic batch; preflight:true stays read-only.",
        arguments: r#"{"baseRevision":7,"steps":[{"op":"group","groupId":"assembly","name":"Assembly"},{"op":"create_part","partId":"base","parentGroupId":"assembly","primitive":"box","dimensions":{"x":1,"y":1,"z":1}}]}"#,
    },
    ReferenceToolIntent {
        name: RENDER_PREVIEW,
        aliases: &["preview", "render preview", "multi-angle preview", "contact sheet"],
        phrases: &[
            "render a preview",
            "preview from multiple angles",
            "render a contact sheet",
            "show front and side views",
            "preview the model",
        ],
        keywords: &["preview", "multi-angle", "contact", "sheet", "views", "render"],
        when: "Read-only multi-angle front/side/three-quarter contact sheet at a pinned revision with compact cells metadata.",
        arguments: r#"{"baseRevision":7}"#,
    },
    ReferenceToolIntent {
        name: INSPECT_OBJECT,
        aliases: &["inspect object", "object inspector", "check bounds", "check contacts"],
        phrases: &[
            "inspect a part",
            "inspect one object",
            "check part bounds",
            "check what touches",
            "inspect object bounds and contacts",
        ],
        keywords: &["inspect", "object", "bounds", "contact", "spatial", "node", "touching"],
        when: "Compact read-only spatial and contact-graph read for one stored part/group or selected ids without mesh rows.",
        arguments: r#"{"nodeId":"part-1"}"#,
    },
    ReferenceToolIntent {
        name: REVIEW_MODEL,
        aliases: &["review model", "model review", "check model", "model quality"],
        phrases: &[
            "review the model",
            "check the model",
            "find model problems",
            "review measurements",
            "validate the model",
        ],
        keywords: &[
            "review", "model", "check", "measurements", "findings", "intersections", "contact",
            "geometry",
        ],
        when: "Compact revision-pinned review combining spatial, contact, intersection, geometry, material and part checks; text-only by default with includePreview:true adding a same-revision sheet.",
        arguments: r#"{"baseRevision":7}"#,
    },
];

struct ReferenceQueryIntent {
    kind: &'static str,
    phrases: &'static [&'static str],
    keywords: &'static [&'static str],
}

const REFERENCE_QUERY_INTENTS: &[ReferenceQueryIntent] = &[
    ReferenceQueryIntent {
        kind: "summary",
        phrases: &[
            "scene summary",
            "inspect the scene",
            "project summary",
            "what is in the scene",
            "scene overview",
        ],
        keywords: &[
            "summary", "scene", "inspect", "overview", "revision", "totals",
        ],
    },
    ReferenceQueryIntent {
        kind: "groups",
        phrases: &[
            "group hierarchy",
            "list groups",
            "child groups",
            "nested groups",
            "parent group",
        ],
        keywords: &[
            "group",
            "groups",
            "hierarchy",
            "parent",
            "children",
            "pivot",
            "transforms",
        ],
    },
    ReferenceQueryIntent {
        kind: "clip-track-summary",
        phrases: &["track summary", "loop closure"],
        keywords: &["tracks", "cycles", "repeat"],
    },
    ReferenceQueryIntent {
        kind: "shot-regions",
        phrases: &["shot regions", "shots in clip", "marker ids", "timeline markers"],
        keywords: &["shots", "cuts", "markers", "regions", "clip", "ids"],
    },
    ReferenceQueryIntent {
        kind: "clips",
        phrases: &["list clips", "animation clips", "clip list"],
        keywords: &["clip", "clips", "animation", "list", "library"],
    },
    ReferenceQueryIntent {
        kind: "keys",
        phrases: &[
            "animation keys",
            "list keyframes",
            "keyframe list",
            "filtered keys",
            "node keys",
        ],
        keywords: &[
            "keys",
            "keyframes",
            "animation",
            "key",
            "clip",
            "node",
            "subtree",
            "scale",
        ],
    },
    ReferenceQueryIntent {
        kind: "face-paint",
        phrases: &[
            "face paint mapping",
            "texture mapping of a face",
            "paint bounds",
            "face texture",
        ],
        keywords: &["face", "paint", "texture", "mapping", "bounds", "texel"],
    },
    ReferenceQueryIntent {
        kind: "sheet-layout",
        phrases: &[
            "texture sheet layout",
            "named sheet layout",
            "paint sheet layout",
        ],
        keywords: &["sheet", "layout", "texture", "regions", "digest"],
    },
    ReferenceQueryIntent {
        kind: "uv-layout",
        phrases: &["uv layout", "texture uv analysis", "uv overlaps"],
        keywords: &["uv", "layout", "texture", "overlaps", "faces"],
    },
    ReferenceQueryIntent {
        kind: "intersections",
        phrases: &[
            "find intersections",
            "overlapping parts",
            "part collisions",
            "overlaps",
        ],
        keywords: &[
            "intersections",
            "overlap",
            "collision",
            "parts",
            "intersect",
        ],
    },
    ReferenceQueryIntent {
        kind: "contact-graph",
        phrases: &[
            "contact graph",
            "what touches what",
            "part contacts",
            "contact and gaps",
        ],
        keywords: &[
            "contact",
            "graph",
            "touching",
            "gaps",
            "isolation",
            "assembly",
        ],
    },
    ReferenceQueryIntent {
        kind: "scoped-diagnostics",
        phrases: &[
            "scoped diagnostics",
            "surface diagnostics",
            "fragile surfaces",
            "shot-visible defects",
        ],
        keywords: &[
            "diagnostics",
            "fragile",
            "surfaces",
            "subpixel",
            "depth",
            "uv",
            "shot",
        ],
    },
    ReferenceQueryIntent {
        kind: "shared-rig",
        phrases: &["shared rig", "rig declaration", "rig controls"],
        keywords: &["rig", "shared", "controls", "namespace", "animation"],
    },
    ReferenceQueryIntent {
        kind: "part-topology",
        phrases: &[
            "part topology",
            "mesh topology",
            "vertices edges faces",
            "face loops",
        ],
        keywords: &["topology", "vertices", "edges", "faces", "mesh", "part"],
    },
    ReferenceQueryIntent {
        kind: "parts",
        phrases: &["list parts", "part list", "scoped parts", "part records"],
        keywords: &["parts", "list", "records", "fields", "scope"],
    },
    ReferenceQueryIntent {
        kind: "faces",
        phrases: &["list faces", "face list", "scoped faces", "face records"],
        keywords: &["faces", "list", "records", "fields", "paintable"],
    },
    ReferenceQueryIntent {
        kind: "changes",
        phrases: &[
            "what changed",
            "scene changes",
            "changes since revision",
            "journal delta",
        ],
        keywords: &["changes", "delta", "revision", "journal", "resync"],
    },
    ReferenceQueryIntent {
        kind: "geometry",
        phrases: &[
            "geometry budget",
            "polygon count",
            "triangle count",
            "mesh budget",
            "mesh statistics",
            "detail overhang",
            "surface evidence",
            "near-coplanar faces",
        ],
        keywords: &[
            "geometry",
            "polygons",
            "triangles",
            "vertices",
            "budget",
            "redundant",
            "overhang",
            "surface",
        ],
    },
    ReferenceQueryIntent {
        kind: "simplify-job",
        phrases: &["simplify job", "simplification job", "simplify progress"],
        keywords: &["simplify", "job", "status", "result", "cancel", "progress"],
    },
    ReferenceQueryIntent {
        kind: "simplify-preview",
        phrases: &[
            "simplify preview",
            "preview simplify savings",
            "coplanar simplify",
        ],
        keywords: &["simplify", "preview", "coplanar", "savings", "budget"],
    },
    ReferenceQueryIntent {
        kind: "pack-preview",
        phrases: &["pack preview", "paint sheet packing", "pack parts preview"],
        keywords: &["pack", "preview", "paint", "sheet", "packing"],
    },
    ReferenceQueryIntent {
        kind: "delete-group-preview",
        phrases: &[
            "delete group preview",
            "preview group delete",
            "group subtree delete",
        ],
        keywords: &["delete", "group", "preview", "subtree", "blockers"],
    },
    ReferenceQueryIntent {
        kind: "socket-fit",
        phrases: &["socket fit", "preview socket mating", "dock sockets"],
        keywords: &["socket", "fit", "mate", "mating", "preview", "docking"],
    },
    ReferenceQueryIntent {
        kind: "primitive-segments-preview",
        phrases: &[
            "primitive segments preview",
            "round primitive segments",
            "segment change preview",
        ],
        keywords: &["primitive", "segments", "preview", "round", "radial"],
    },
    ReferenceQueryIntent {
        kind: "export-budget",
        phrases: &[
            "export budget",
            "export byte count",
            "model-only export budget",
        ],
        keywords: &["export", "budget", "glb", "bytes", "model"],
    },
    ReferenceQueryIntent {
        kind: "viewport-stats",
        phrases: &[
            "viewport stats",
            "live viewport frame",
            "webgl submission counts",
            "frame receipt",
        ],
        keywords: &[
            "viewport",
            "stats",
            "frame",
            "webgl",
            "submissions",
            "draw",
            "receipt",
        ],
    },
    ReferenceQueryIntent {
        kind: "node-metadata",
        phrases: &["node metadata", "node extras", "cloned extras"],
        keywords: &["node", "metadata", "extras", "cloned"],
    },
    ReferenceQueryIntent {
        kind: "asset-check",
        phrases: &["asset check", "asset root validation", "export fit check"],
        keywords: &["asset", "check", "placement", "export", "root"],
    },
    ReferenceQueryIntent {
        kind: "skin-authoring",
        phrases: &[
            "skin authoring operations",
            "discover bind operations",
            "game asset authoring diagnostics",
        ],
        keywords: &["skin", "authoring", "bind", "rig", "weights", "operations"],
    },
    ReferenceQueryIntent {
        kind: "cinematic-bindings",
        phrases: &[
            "cinematic bindings",
            "modlerCinematic annotations",
            "resolve semantic subjects",
            "fixture semantic id",
        ],
        keywords: &[
            "cinematic",
            "bindings",
            "semantic",
            "subjects",
            "roles",
            "cues",
            "targets",
        ],
    },
    ReferenceQueryIntent {
        kind: "cinematic-plan",
        phrases: &[
            "plan cinematic operation",
            "animate material wake cue",
            "cinematic plan execute",
            "sequence director plan",
        ],
        keywords: &[
            "cinematic",
            "plan",
            "operation",
            "sequence",
            "director",
            "wake",
            "material",
            "diff",
            "handle",
        ],
    },
    ReferenceQueryIntent {
        kind: "materials",
        phrases: &["list materials", "named materials", "material list"],
        keywords: &["materials", "named", "list", "appearance", "flags"],
    },
    ReferenceQueryIntent {
        kind: "cinematic-records",
        phrases: &[
            "list cinematic records",
            "bezier routes",
            "path constraints",
            "camera rigs list",
        ],
        keywords: &[
            "cinematic", "records", "routes", "bezier", "constraints", "rigs", "list", "path",
        ],
    },
    ReferenceQueryIntent {
        kind: "relief-pages",
        phrases: &[
            "relief pages",
            "paint page relief",
            "height relief summaries",
        ],
        keywords: &["relief", "pages", "paint", "height", "summaries"],
    },
    ReferenceQueryIntent {
        kind: "spatial",
        phrases: &[
            "spatial query",
            "world bounds",
            "bounding box",
            "world transforms",
        ],
        keywords: &["spatial", "bounds", "world", "transforms", "position"],
    },
    ReferenceQueryIntent {
        kind: "motion-analysis",
        phrases: &[
            "motion analysis",
            "sampled motion bounds",
            "animation travel",
            "range bounds relative to a node",
            "moving clearance pairs",
            "surface gap between parts",
        ],
        keywords: &[
            "motion",
            "analysis",
            "sampled",
            "range",
            "travel",
            "closure",
            "relative",
            "animation",
            "pair",
            "clearance",
            "gap",
            "contact",
            "penetration",
        ],
    },
    ReferenceQueryIntent {
        kind: "solid-palette",
        phrases: &["solid palette", "eligible swatches"],
        keywords: &["palette", "swatches", "remap"],
    },
    ReferenceQueryIntent {
        kind: "surface-analysis",
        phrases: &[
            "surface analysis",
            "paint coverage",
            "material bindings",
            "normal map coverage",
            "color palette summary",
            "unmapped solids",
            "shared sheets",
            "sheet digest",
            "texel statistics",
            "texture fingerprint",
        ],
        keywords: &[
            "surface",
            "analysis",
            "paint",
            "color",
            "material",
            "normal",
            "map",
            "coverage",
            "sheet",
            "unmapped",
            "degenerate",
            "appearance",
            "digest",
            "texel",
            "fingerprint",
            "stats",
        ],
    },
    ReferenceQueryIntent {
        kind: "color-consolidation-proposal",
        phrases: &[
            "color consolidation proposal",
            "consolidate solid colors",
            "protected color merge preview",
            "solid palette cleanup",
        ],
        keywords: &[
            "color",
            "consolidation",
            "solid",
            "palette",
            "recolor",
            "merge",
            "cleanup",
            "threshold",
            "channel",
            "delta",
            "exclusion",
            "protected",
            "proposal",
        ],
    },
    ReferenceQueryIntent {
        kind: "cameras",
        phrases: &[
            "named cameras",
            "saved cameras",
            "camera list",
            "output camera",
            "locked camera",
        ],
        keywords: &[
            "cameras",
            "saved",
            "named",
            "list",
            "view",
            "isoutput",
            "isdefault",
            "locked",
            "shift",
            "near",
            "far",
            "scope",
        ],
    },
    ReferenceQueryIntent {
        kind: "camera-keys",
        phrases: &[
            "camera keys",
            "camera binding",
            "camera track",
            "sampled camera pose",
            "camera lane",
        ],
        keywords: &[
            "camera",
            "keys",
            "binding",
            "track",
            "sampled",
            "pose",
            "coordinateSpace",
            "clip",
            "frame",
        ],
    },
    ReferenceQueryIntent {
        kind: "screen-layout",
        phrases: &[
            "screen layout",
            "screen rectangles",
            "projected screen bounds",
        ],
        keywords: &["screen", "layout", "rectangles", "screen-space", "nodes"],
    },
    ReferenceQueryIntent {
        kind: "target-preview",
        phrases: &["plant foot", "preview two-bone target keys"],
        keywords: &["ik", "target-preview"],
    },
    ReferenceQueryIntent {
        kind: "saved-poses",
        phrases: &["saved poses", "list saved gestures"],
        keywords: &["gestures", "saved-poses"],
    },
    ReferenceQueryIntent {
        kind: "pose-preview",
        phrases: &["apply gesture", "preview a saved gesture"],
        keywords: &["pose", "pose-preview"],
    },
    ReferenceQueryIntent {
        kind: "shot-plan",
        phrases: &[
            "shot plan",
            "camera comparison sheet",
            "preview shot timing",
            "gif output clock plan",
            "camera frame pairs",
        ],
        keywords: &[
            "shot",
            "plan",
            "shotplan",
            "camera",
            "comparison",
            "sheet",
            "preview",
            "timing",
            "clock",
            "coverage",
            "gate",
            "frames",
            "gif",
            "settings",
        ],
    },
    ReferenceQueryIntent {
        kind: "shot-analysis",
        phrases: &[
            "shot analysis",
            "validate shot",
            "framing and motion analysis",
            "render-free shot review",
        ],
        keywords: &[
            "shot-analysis",
            "validate",
            "framing",
            "motion",
            "clearance",
            "jump",
            "drift",
            "verdict",
        ],
    },
    ReferenceQueryIntent {
        kind: "instances",
        phrases: &["linked instances", "instance list", "linked copies"],
        keywords: &["instances", "linked", "copies", "status", "stale"],
    },
    ReferenceQueryIntent {
        kind: "lighting",
        phrases: &["scene lighting", "lighting query", "lights"],
        keywords: &[
            "lighting",
            "light",
            "lights",
            "directional",
            "ambient",
            "effective",
        ],
    },
    ReferenceQueryIntent {
        kind: "bulk-edit-preview",
        phrases: &[
            "bulk edit preview",
            "preview bulk edit",
            "filtered part scope preview",
        ],
        keywords: &["bulk", "edit", "preview", "filtered", "scope", "parts"],
    },
    ReferenceQueryIntent {
        kind: "edit-batch-preflight",
        phrases: &[
            "validate an edit batch",
            "dry run edit batch",
            "edit batch preflight",
            "preflight a batch",
        ],
        keywords: &[
            "validate",
            "preflight",
            "dry",
            "run",
            "batch",
            "edit",
            "plan",
        ],
    },
    ReferenceQueryIntent {
        kind: "weld-preview",
        phrases: &[
            "weld preview",
            "preview weld",
            "weld consequences",
            "check weld parts",
        ],
        keywords: &[
            "weld", "preview", "union", "parts", "blockers", "relief", "keys",
        ],
    },
];

fn reference_tool_intent(name: &str) -> Option<&'static ReferenceToolIntent> {
    REFERENCE_TOOL_INTENTS
        .iter()
        .find(|entry| entry.name == name)
}

fn reference_query_intent(kind: &str) -> Option<&'static ReferenceQueryIntent> {
    REFERENCE_QUERY_INTENTS
        .iter()
        .find(|entry| entry.kind == kind)
}

struct ReferenceToolRow {
    name: String,
    title: String,
    purpose: String,
    arguments: Value,
}

struct ReferenceQueryRow {
    kind: String,
    title: String,
    summary: String,
    example: Value,
}

struct ReferenceRecipeRow {
    name: String,
    title: String,
    purpose: String,
}

fn reference_profile_tool_rows(profile: CatalogProfile) -> Vec<ReferenceToolRow> {
    let catalog: Value =
        serde_json::from_str(profile.catalog_schema()).expect("checked-in tool catalog must parse");
    let empty = Vec::new();
    let tools = catalog["tools"].as_array().unwrap_or(&empty);
    tools
        .iter()
        .filter_map(|tool| {
            let name = tool["name"].as_str()?;
            let intent = reference_tool_intent(name)?;
            let description = tool["description"].as_str().unwrap_or("");
            Some(ReferenceToolRow {
                name: name.to_owned(),
                title: tool["title"]
                    .as_str()
                    .map(str::to_owned)
                    .unwrap_or_else(|| name.to_owned()),
                purpose: reference_purpose(description),
                arguments: reference_curated_json(intent.arguments),
            })
        })
        .collect()
}

fn reference_profile_tool_rows_for(
    profile: CatalogProfile,
    role: Option<specialist::SpecialistRole>,
) -> Vec<ReferenceToolRow> {
    match role {
        Some(role) => reference_profile_tool_rows(profile)
            .into_iter()
            .filter(|row| specialist::role_allows_tool(role, &row.name))
            .collect(),
        None => reference_profile_tool_rows(profile),
    }
}

fn reference_query_rows() -> Vec<ReferenceQueryRow> {
    let catalog: Value =
        serde_json::from_str(SCENE_TOOLS_SCHEMA).expect("checked-in scene tool catalog must parse");
    let empty: Map<String, Value> = Map::new();
    let inspect = catalog["tools"]
        .as_array()
        .and_then(|tools| tools.iter().find(|tool| tool["name"] == INSPECT_SCENE))
        .expect("catalog must carry inspect_scene");
    let defs = inspect["inputSchema"]["$defs"]
        .as_object()
        .unwrap_or(&empty);
    let examples_registry: Value =
        serde_json::from_str(QUERY_RECIPE_EXAMPLES).expect("query recipe examples must parse");
    let examples = examples_registry["examples"].as_object();
    let kinds: Vec<String> = inspect["inputSchema"]["properties"]["query"]["oneOf"]
        .as_array()
        .map(|refs| {
            refs.iter()
                .filter_map(|reference| {
                    reference["$ref"]
                        .as_str()
                        .and_then(|text| text.strip_prefix("#/$defs/"))
                })
                .filter_map(|name| defs.get(name))
                .filter_map(|definition| definition["properties"]["kind"]["const"].as_str())
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    kinds
        .into_iter()
        .filter_map(|kind| {
            let meta = reference_query_meta(&kind)?;
            let variant = defs
                .values()
                .find(|definition| definition["properties"]["kind"]["const"] == kind)?;
            let summary = variant["description"]
                .as_str()
                .map(reference_purpose)
                .unwrap_or_else(|| meta.title.to_owned());
            let example = examples
                .and_then(|map| map.get(&kind))
                .and_then(|entry| entry.get("query"))
                .cloned()
                .unwrap_or_else(|| json!({ "kind": kind }));
            Some(ReferenceQueryRow {
                kind,
                title: meta.title.to_owned(),
                summary,
                example,
            })
        })
        .collect()
}

fn reference_recipe_rows() -> Vec<ReferenceRecipeRow> {
    reference_examples_entries()
        .into_iter()
        .filter_map(|entry| {
            let name = entry["name"].as_str()?.to_owned();
            let title = entry["title"].as_str().unwrap_or(&name).to_owned();
            let description = entry["description"].as_str().unwrap_or(&name);
            let purpose = reference_purpose(description);
            Some(ReferenceRecipeRow {
                name,
                title,
                purpose,
            })
        })
        .collect()
}

fn reference_curated_json(text: &str) -> Value {
    serde_json::from_str(text).expect("curated modeling-reference JSON must parse")
}

fn reference_intent_normalize(text: &str) -> String {
    let mut normalized = String::new();
    let mut pending_space = false;
    for character in text.chars() {
        if character.is_alphanumeric() {
            if pending_space && !normalized.is_empty() {
                normalized.push(' ');
            }
            pending_space = false;
            for lowered in character.to_lowercase() {
                normalized.push(lowered);
            }
        } else {
            pending_space = true;
        }
    }
    normalized
}

fn reference_intent_stem(token: &str) -> String {
    let chars: Vec<char> = token.chars().collect();
    if chars.len() > 4 && token.ends_with("ies") {
        let mut stem: String = token.chars().take(chars.len() - 3).collect();
        stem.push('y');
        stem
    } else if chars.len() > 3 && token.ends_with('s') && !token.ends_with("ss") {
        token.chars().take(chars.len() - 1).collect()
    } else {
        token.to_owned()
    }
}

fn reference_intent_stopword(token: &str) -> bool {
    matches!(
        token,
        "a" | "an"
            | "the"
            | "to"
            | "of"
            | "in"
            | "into"
            | "onto"
            | "on"
            | "for"
            | "with"
            | "it"
            | "my"
            | "this"
            | "that"
            | "and"
            | "or"
            | "is"
            | "be"
            | "at"
            | "as"
            | "by"
            | "from"
            | "some"
            | "something"
            | "please"
            | "can"
            | "you"
            | "i"
            | "we"
            | "want"
            | "need"
    )
}

fn reference_intent_tokens(text: &str) -> Vec<String> {
    reference_intent_normalize(text)
        .split_whitespace()
        .map(reference_intent_stem)
        .collect()
}

fn reference_intent_content_tokens(text: &str) -> Vec<String> {
    let mut tokens: Vec<String> = reference_intent_tokens(text)
        .into_iter()
        .filter(|token| !token.is_empty() && !reference_intent_stopword(token))
        .collect();
    tokens.sort();
    tokens.dedup();
    tokens
}

fn reference_intent_contains_phrase(haystack: &str, needle: &str) -> bool {
    if needle.is_empty() || haystack.is_empty() {
        return false;
    }
    let padded_haystack = format!(" {haystack} ");
    let padded_needle = format!(" {needle} ");
    padded_haystack.contains(&padded_needle)
}

struct ReferenceIntentScore {
    score: i64,
    strong: bool,
    matched: Option<String>,
}

/// Deterministic intent ranking shared by tools, commands, query kinds and
/// recipes. Exact names and curated phrases score above partial keyword
/// matches; request text is only compared, never returned.
fn reference_score_intent_entry(
    query_norm: &str,
    query_set: &std::collections::BTreeSet<String>,
    name: &str,
    aliases: &[&str],
    phrases: &[&str],
    keywords: &[&str],
) -> ReferenceIntentScore {
    let mut score: i64 = 0;
    let mut strong = false;
    let mut matched: Option<String> = None;
    let name_norm = reference_intent_normalize(name);
    if query_norm == name_norm {
        score += 1000;
        strong = true;
        matched = Some(name.to_owned());
    } else if reference_intent_contains_phrase(query_norm, &name_norm) {
        score += 150;
        strong = true;
        matched = Some(name.to_owned());
    } else {
        let name_tokens = reference_intent_content_tokens(name);
        let matched_tokens = name_tokens
            .iter()
            .filter(|token| query_set.contains(*token))
            .count();
        if matched_tokens > 0 {
            score += matched_tokens as i64 * 8;
            if name_tokens.len() >= 2 && matched_tokens == name_tokens.len() {
                score += 20;
                strong = true;
                matched = Some(name.to_owned());
            }
        }
    }

    let mut alias_score: i64 = 0;
    let mut alias_label: Option<String> = None;
    for alias in aliases {
        let alias_norm = reference_intent_normalize(alias);
        if alias_norm.is_empty() {
            continue;
        }
        if query_norm == alias_norm {
            if 1000 > alias_score {
                alias_score = 1000;
                alias_label = Some((*alias).to_owned());
            }
        } else if reference_intent_contains_phrase(query_norm, &alias_norm) {
            let candidate_score = 160 + alias_norm.split_whitespace().count() as i64 * 5;
            if candidate_score > alias_score {
                alias_score = candidate_score;
                alias_label = Some((*alias).to_owned());
            }
        }
    }
    if alias_score > 0 {
        score += alias_score;
        strong = true;
        if matched.is_none() {
            matched = alias_label;
        }
    }

    let mut phrase_score: i64 = 0;
    let mut phrase_label: Option<String> = None;
    for phrase in phrases {
        let phrase_norm = reference_intent_normalize(phrase);
        if phrase_norm.is_empty() {
            continue;
        }
        let content = reference_intent_content_tokens(&phrase_norm);
        let content_len = content.len() as i64;
        let candidate_score = if query_norm == phrase_norm {
            Some(220 + content_len * 5)
        } else if reference_intent_contains_phrase(query_norm, &phrase_norm) {
            Some(150 + content_len * 5)
        } else if content.len() >= 2 && content.iter().all(|token| query_set.contains(token)) {
            Some(40 + content_len * 5)
        } else {
            None
        };
        if let Some(candidate_score) = candidate_score {
            if candidate_score > phrase_score {
                phrase_score = candidate_score;
                phrase_label = Some((*phrase).to_owned());
            }
        }
    }
    if phrase_score > 0 {
        score += phrase_score;
        strong = true;
        if matched.is_none() {
            matched = phrase_label;
        }
    }

    let mut keyword_tokens: std::collections::BTreeSet<String> = Default::default();
    for keyword in keywords {
        for token in reference_intent_content_tokens(keyword) {
            keyword_tokens.insert(token);
        }
    }
    let matched_keywords = keyword_tokens
        .iter()
        .filter(|token| query_set.contains(*token))
        .count();
    score += matched_keywords as i64 * 4;

    ReferenceIntentScore {
        score,
        strong,
        matched,
    }
}

fn reference_tool_match_value(
    tool: &ReferenceToolRow,
    intent: &ReferenceToolIntent,
    matched: Option<String>,
) -> Value {
    let arguments = tool.arguments.clone();
    json!({
        "kind": "tool",
        "type": "tool",
        "tool": tool.name,
        "name": tool.name,
        "title": tool.title,
        "purpose": tool.purpose,
        "when": intent.when,
        "matched": matched,
        "arguments": arguments,
        "minimal": arguments,
        "nextCall": { "tool": tool.name, "arguments": arguments },
    })
}

fn reference_query_match_value(row: &ReferenceQueryRow, matched: Option<String>) -> Value {
    let detail_lookup = json!({ "topic": REFERENCE_TOPIC_QUERY, "kind": row.kind });
    json!({
        "kind": "query",
        "type": "query",
        "topic": REFERENCE_TOPIC_QUERY,
        "query": row.kind,
        "name": row.kind,
        "title": row.title,
        "purpose": row.summary,
        "when": row.summary,
        "matched": matched,
        "minimal": { "query": row.example },
        "example": row.example,
        "detailLookup": detail_lookup,
        "nextCall": { "tool": INSPECT_SCENE, "arguments": { "query": row.example } },
    })
}

fn reference_recipe_match_value(row: &ReferenceRecipeRow, matched: Option<String>) -> Value {
    let detail_lookup = json!({ "topic": REFERENCE_TOPIC_EXAMPLES, "name": row.name });
    json!({
        "kind": "recipe",
        "type": "recipe",
        "topic": REFERENCE_TOPIC_EXAMPLES,
        "recipe": row.name,
        "name": row.name,
        "title": row.title,
        "purpose": row.purpose,
        "when": row.purpose,
        "matched": matched,
        "detailLookup": detail_lookup,
        "exampleLookup": detail_lookup,
        "nextCall": {
            "tool": GET_MODELING_REFERENCE,
            "arguments": { "topic": REFERENCE_TOPIC_EXAMPLES, "name": row.name },
        },
    })
}

fn reference_tool_exact_lookup(
    name: &str,
    profile: CatalogProfile,
    role: Option<specialist::SpecialistRole>,
) -> Option<(ReferenceToolRow, &'static ReferenceToolIntent, String)> {
    let normalized = reference_intent_normalize(name);
    if normalized.is_empty() {
        return None;
    }
    for tool in reference_profile_tool_rows_for(profile, role) {
        let Some(intent) = reference_tool_intent(&tool.name) else {
            continue;
        };
        if reference_intent_normalize(&tool.name) == normalized {
            let matched = tool.name.clone();
            return Some((tool, intent, matched));
        }
        for alias in intent.aliases {
            if reference_intent_normalize(alias) == normalized {
                let matched = (*alias).to_owned();
                return Some((tool, intent, matched));
            }
        }
        for phrase in intent.phrases {
            if reference_intent_normalize(phrase) == normalized {
                let matched = (*phrase).to_owned();
                return Some((tool, intent, matched));
            }
        }
    }
    None
}

fn reference_query_exact_lookup(name: &str) -> Option<(ReferenceQueryRow, String)> {
    let normalized = reference_intent_normalize(name);
    if normalized.is_empty() {
        return None;
    }
    for row in reference_query_rows() {
        if reference_intent_normalize(&row.kind) == normalized {
            let matched = row.kind.clone();
            return Some((row, matched));
        }
        if reference_intent_normalize(&row.title) == normalized {
            let matched = row.title.clone();
            return Some((row, matched));
        }
        if let Some(intent) = reference_query_intent(&row.kind) {
            for phrase in intent.phrases {
                if reference_intent_normalize(phrase) == normalized {
                    let matched = (*phrase).to_owned();
                    return Some((row, matched));
                }
            }
        }
    }
    None
}

fn reference_recipe_rows_for(role: Option<specialist::SpecialistRole>) -> Vec<ReferenceRecipeRow> {
    let Some(role) = role else {
        return reference_recipe_rows();
    };
    let filtered: Vec<Value> = reference_examples_entries()
        .into_iter()
        .filter(|entry| reference_role_allows_example(role, entry))
        .collect();
    filtered
        .into_iter()
        .filter_map(|entry| {
            let name = entry["name"].as_str()?.to_owned();
            let title = entry["title"].as_str().unwrap_or(&name).to_owned();
            let description = entry["description"].as_str().unwrap_or(&name);
            let purpose = reference_purpose(description);
            Some(ReferenceRecipeRow {
                name,
                title,
                purpose,
            })
        })
        .collect()
}

fn reference_recipe_exact_lookup(
    name: &str,
    role: Option<specialist::SpecialistRole>,
) -> Option<(ReferenceRecipeRow, String)> {
    let normalized = reference_intent_normalize(name);
    if normalized.is_empty() {
        return None;
    }
    for row in reference_recipe_rows_for(role) {
        if reference_intent_normalize(&row.name) == normalized {
            let matched = row.name.clone();
            return Some((row, matched));
        }
        if reference_intent_normalize(&row.title) == normalized {
            let matched = row.title.clone();
            return Some((row, matched));
        }
    }
    None
}

fn reference_command_exact_lookup(
    name: &str,
    role: Option<specialist::SpecialistRole>,
) -> Option<(String, String)> {
    let normalized = reference_intent_normalize(name);
    if normalized.is_empty() {
        return None;
    }
    let all_rows = reference_index_rows();
    let rows: Vec<&ReferenceRow> = all_rows
        .iter()
        .filter(|row| role.is_none_or(|role| specialist::role_allows_command(role, &row.name)))
        .collect();
    if let Some(row) = rows
        .iter()
        .find(|row| reference_intent_normalize(&row.name) == normalized)
    {
        return Some((row.name.clone(), row.name.clone()));
    }
    let alias = reference_command_alias(name)?;
    rows.iter()
        .find(|row| row.name == alias.canonical)
        .map(|row| (row.name.clone(), alias.alias.to_owned()))
}

fn reference_command_suggestion_value(canonical: &str, matched: &str) -> Value {
    let rows = reference_index_rows();
    let row = rows.iter().find(|row| row.name == canonical);
    let detail_lookup = json!({ "topic": REFERENCE_TOPIC_COMMAND, "name": canonical });
    json!({
        "kind": "command",
        "type": "command",
        "topic": REFERENCE_TOPIC_COMMAND,
        "command": canonical,
        "name": canonical,
        "category": row.map(|row| row.category).unwrap_or("edit"),
        "purpose": row.map(|row| row.purpose.clone()).unwrap_or_default(),
        "matched": matched,
        "detailLookup": detail_lookup,
        "nextCall": {
            "tool": GET_MODELING_REFERENCE,
            "arguments": { "topic": REFERENCE_TOPIC_COMMAND, "name": canonical },
        },
    })
}

/// Resolve a guess made under the wrong reference topic to the canonical
/// kind/topic and an actionable next call. Uses only checked-in names.
fn reference_wrong_kind_suggestion(
    name: &str,
    profile: CatalogProfile,
    source: &str,
    role: Option<specialist::SpecialistRole>,
) -> Option<(&'static str, Value)> {
    let allow_tool = source != "tool";
    let allow_command = source != "command";
    let allow_query = source != "query";
    let allow_recipe = source != "examples";
    if allow_tool {
        if let Some((tool, intent, matched)) = reference_tool_exact_lookup(name, profile, role) {
            return Some((
                "tool",
                reference_tool_match_value(&tool, intent, Some(matched)),
            ));
        }
    }
    if allow_command {
        if let Some((canonical, matched)) = reference_command_exact_lookup(name, role) {
            return Some((
                "command",
                reference_command_suggestion_value(&canonical, &matched),
            ));
        }
    }
    if allow_query {
        if let Some((row, matched)) = reference_query_exact_lookup(name) {
            return Some(("query", reference_query_match_value(&row, Some(matched))));
        }
    }
    if allow_recipe {
        if let Some((row, matched)) = reference_recipe_exact_lookup(name, role) {
            return Some(("recipe", reference_recipe_match_value(&row, Some(matched))));
        }
    }
    None
}

fn reference_attach_wrong_kind_fields(
    mut response: Value,
    name: &str,
    profile: CatalogProfile,
    source: &str,
    role: Option<specialist::SpecialistRole>,
) -> Value {
    let mut suggested_kind = Value::Null;
    let mut suggested_topic = Value::Null;
    let mut suggested_tool = Value::Null;
    let mut kind_suggestion = Value::Null;
    let mut next_call = Value::Null;
    if let Some((kind, suggestion)) = reference_wrong_kind_suggestion(name, profile, source, role) {
        suggested_kind = json!(kind);
        if let Some(topic) = suggestion.get("topic").and_then(Value::as_str) {
            suggested_topic = json!(topic);
        }
        if kind == "tool" {
            if let Some(tool) = suggestion.get("tool").cloned() {
                suggested_tool = tool;
            }
            if let Some(call) = suggestion.get("nextCall").cloned() {
                next_call = call;
            }
        } else if let Some(detail) = suggestion.get("detailLookup").cloned() {
            next_call = json!({
                "tool": GET_MODELING_REFERENCE,
                "arguments": detail,
            });
        } else if let Some(call) = suggestion.get("nextCall").cloned() {
            next_call = call;
        }
        kind_suggestion = suggestion;
    }
    response["kindSuggestion"] = kind_suggestion;
    response["suggestedKind"] = suggested_kind;
    response["suggestedTopic"] = suggested_topic;
    response["suggestedTool"] = suggested_tool;
    response["nextCall"] = next_call;
    reference_with_role_fields(response, role)
}

fn reference_command_alias(name: &str) -> Option<&'static ReferenceCommandAlias> {
    let normalized = reference_intent_normalize(name);
    if normalized.is_empty() {
        return None;
    }
    REFERENCE_COMMAND_ALIASES
        .iter()
        .find(|alias| reference_intent_normalize(alias.alias) == normalized)
}

fn reference_prerequisite_values(prerequisites: &[ReferencePrerequisite]) -> Vec<Value> {
    prerequisites
        .iter()
        .map(|prerequisite| {
            json!({
                "command": prerequisite.command,
                "when": prerequisite.when,
                "minimal": reference_curated_json(prerequisite.minimal),
                "detailLookup": {
                    "topic": REFERENCE_TOPIC_COMMAND,
                    "name": prerequisite.command,
                },
            })
        })
        .collect()
}

fn reference_command_prerequisites(command: &str) -> Vec<Value> {
    REFERENCE_INTENTS
        .iter()
        .find(|entry| entry.command == command)
        .map(|entry| reference_prerequisite_values(entry.prerequisites))
        .unwrap_or_default()
}

/// Typed, profile-aware intent search over checked-in tool metadata,
/// curated command language, advertised inspection query kinds and validated
/// recipe examples. Offline and bounded: matches are ranked deterministically,
/// capped to [`REFERENCE_INTENT_MAX_MATCHES`] and held under the 16 KiB
/// reference bound. Unknown or ambiguous input returns static fallbacks and
/// never echoes request text.
fn modeling_reference_intent(
    arguments: &Map<String, Value>,
    profile: CatalogProfile,
    role: Option<specialist::SpecialistRole>,
) -> Result<Value, Value> {
    let invalid = || {
        json!({
            "code": "invalid-arguments",
            "message": REFERENCE_INVALID_ARGUMENTS,
        })
    };
    let keys_valid = arguments
        .keys()
        .all(|key| key == "topic" || key == "intent")
        && arguments.contains_key("topic")
        && arguments.contains_key("intent");
    let intent = match arguments.get("intent") {
        Some(Value::String(intent))
            if !intent.trim().is_empty() && intent.len() <= REFERENCE_INTENT_MAX_LEN =>
        {
            intent.clone()
        }
        _ => return Err(invalid()),
    };
    let topic_valid = matches!(
        arguments.get("topic"),
        Some(Value::String(topic)) if topic == REFERENCE_TOPIC_INTENT
    );
    if !keys_valid || !topic_valid {
        return Err(invalid());
    }

    let query_norm = reference_intent_normalize(&intent);
    let query_content: Vec<String> = reference_intent_content_tokens(&query_norm);
    let query_set: std::collections::BTreeSet<String> = query_content.iter().cloned().collect();

    struct Candidate {
        order: usize,
        index: usize,
        score: i64,
        strong: bool,
        row: Value,
    }

    let fallback = |status: &str| {
        let message = match status {
            "unknown" => "No curated intent matched; search tool names, commands, query kinds or recipe names, or browse topic \"index\" for canonical command names and purposes and topic \"examples\" for validated batches.",
            "ambiguous" => "Multiple matches may fit; compare the ranked kinds and follow each nextCall (tool call, topic/command, topic/query kind or topic/examples name) for full constraints, defaults and validated examples.",
            _ => "Follow the matched nextCall or fetch topic \"command\" for full constraints and defaults, topic \"query\" for inspection recipes, or topic \"examples\" for the named validated batch.",
        };
        json!({
            "message": message,
            "calls": [
                { "topic": REFERENCE_TOPIC_INDEX },
                { "topic": REFERENCE_TOPIC_EXAMPLES },
                { "topic": REFERENCE_TOPIC_PRIMITIVES },
            ],
        })
    };

    let build_response = |status: &str, matches: Vec<Value>| {
        reference_with_role_fields(
            json!({
                "ok": true,
                "topic": REFERENCE_TOPIC_INTENT,
                "catalogVersion": REFERENCE_CATALOG_VERSION,
                "status": status,
                "matches": matches,
                "fallback": fallback(status),
            }),
            role,
        )
    };

    if query_set.is_empty() {
        return Ok(build_response("unknown", Vec::new()));
    }

    let mut candidates: Vec<Candidate> = Vec::new();

    // Tools from the active profile's embedded catalog (profile and role
    // filtered).
    for (index, tool) in reference_profile_tool_rows_for(profile, role)
        .iter()
        .enumerate()
    {
        let Some(intent) = reference_tool_intent(&tool.name) else {
            continue;
        };
        let score = reference_score_intent_entry(
            &query_norm,
            &query_set,
            &tool.name,
            intent.aliases,
            intent.phrases,
            intent.keywords,
        );
        if score.score >= 8 {
            let row = reference_tool_match_value(tool, intent, score.matched);
            candidates.push(Candidate {
                order: 0,
                index,
                score: score.score,
                strong: score.strong,
                row,
            });
        }
    }

    // Curated command intents preserve their existing ranking and fields.
    let command_rows: Vec<ReferenceRow> = match role {
        Some(role) => reference_index_rows()
            .into_iter()
            .filter(|row| specialist::role_allows_command(role, &row.name))
            .collect(),
        None => reference_index_rows(),
    };
    for (index, entry) in REFERENCE_INTENTS.iter().enumerate() {
        if role.is_some_and(|role| !specialist::role_allows_command(role, entry.command)) {
            continue;
        }
        let aliases: Vec<&str> = REFERENCE_COMMAND_ALIASES
            .iter()
            .filter(|alias| alias.canonical == entry.command)
            .map(|alias| alias.alias)
            .collect();
        let score = reference_score_intent_entry(
            &query_norm,
            &query_set,
            entry.command,
            &aliases,
            entry.phrases,
            entry.keywords,
        );
        if score.score > 0 {
            let Some(row) = command_rows.iter().find(|row| row.name == entry.command) else {
                continue;
            };
            let example = match entry.example {
                Some(name) => json!(name),
                None => Value::Null,
            };
            let example_lookup = match entry.example {
                Some(name) => json!({ "topic": REFERENCE_TOPIC_EXAMPLES, "name": name }),
                None => Value::Null,
            };
            let minimal = reference_curated_json(entry.minimal);
            let row_value = json!({
                "kind": "command",
                "type": "command",
                "topic": REFERENCE_TOPIC_COMMAND,
                "name": entry.command,
                "command": entry.command,
                "category": row.category,
                "purpose": row.purpose,
                "when": entry.when,
                "matched": score.matched,
                "minimal": minimal,
                "detailLookup": { "topic": REFERENCE_TOPIC_COMMAND, "name": entry.command },
                "nextCall": {
                    "tool": APPLY_EDITS,
                    "arguments": {
                        "dslVersion": 1,
                        "baseRevision": 0,
                        "commands": [minimal],
                    },
                },
                "example": example,
                "exampleLookup": example_lookup,
                "prerequisites": reference_prerequisite_values(entry.prerequisites),
            });
            candidates.push(Candidate {
                order: 1,
                index,
                score: score.score,
                strong: score.strong,
                row: row_value,
            });
        }
    }

    // Exact canonical command names without a curated intent still resolve.
    for (index, row) in command_rows.iter().enumerate() {
        if REFERENCE_INTENTS
            .iter()
            .any(|entry| entry.command == row.name)
        {
            continue;
        }
        if query_norm != reference_intent_normalize(&row.name) {
            continue;
        }
        let detail_lookup = json!({ "topic": REFERENCE_TOPIC_COMMAND, "name": row.name });
        let row_value = json!({
            "kind": "command",
            "type": "command",
            "topic": REFERENCE_TOPIC_COMMAND,
            "name": row.name,
            "command": row.name,
            "category": row.category,
            "purpose": row.purpose,
            "when": Value::Null,
            "matched": row.name,
            "minimal": Value::Null,
            "detailLookup": detail_lookup,
            "nextCall": {
                "tool": GET_MODELING_REFERENCE,
                "arguments": { "topic": REFERENCE_TOPIC_COMMAND, "name": row.name },
            },
            "example": Value::Null,
            "exampleLookup": Value::Null,
            "prerequisites": [],
        });
        candidates.push(Candidate {
            order: 1,
            index: REFERENCE_INTENTS.len() + index,
            score: 1000,
            strong: true,
            row: row_value,
        });
    }

    // Advertised inspection query kinds and their curated language.
    for (index, row) in reference_query_rows().iter().enumerate() {
        let Some(intent) = reference_query_intent(&row.kind) else {
            continue;
        };
        let mut phrase_strings: Vec<String> = intent
            .phrases
            .iter()
            .map(|phrase| (*phrase).to_owned())
            .collect();
        if !row.title.trim().is_empty() {
            phrase_strings.push(row.title.clone());
        }
        let phrase_refs: Vec<&str> = phrase_strings.iter().map(String::as_str).collect();
        let mut keyword_strings: Vec<String> = intent
            .keywords
            .iter()
            .map(|keyword| (*keyword).to_owned())
            .collect();
        keyword_strings.extend(reference_intent_content_tokens(&row.kind));
        keyword_strings.extend(reference_intent_content_tokens(&row.title));
        let keyword_refs: Vec<&str> = keyword_strings.iter().map(String::as_str).collect();
        let score = reference_score_intent_entry(
            &query_norm,
            &query_set,
            &row.kind,
            &[],
            &phrase_refs,
            &keyword_refs,
        );
        if score.score >= 8 {
            let row_value = reference_query_match_value(row, score.matched);
            candidates.push(Candidate {
                order: 2,
                index,
                score: score.score,
                strong: score.strong,
                row: row_value,
            });
        }
    }

    // Validated modeling-example recipes.
    for (index, row) in reference_recipe_rows_for(role).iter().enumerate() {
        let title = row.title.clone();
        let phrase_refs = [title.as_str()];
        let mut keyword_strings = reference_intent_content_tokens(&row.name);
        keyword_strings.extend(reference_intent_content_tokens(&row.title));
        let keyword_refs: Vec<&str> = keyword_strings.iter().map(String::as_str).collect();
        let score = reference_score_intent_entry(
            &query_norm,
            &query_set,
            &row.name,
            &[],
            &phrase_refs,
            &keyword_refs,
        );
        if score.score >= 8 {
            let row_value = reference_recipe_match_value(row, score.matched);
            candidates.push(Candidate {
                order: 3,
                index,
                score: score.score,
                strong: score.strong,
                row: row_value,
            });
        }
    }

    if candidates.is_empty() {
        return Ok(build_response("unknown", Vec::new()));
    }
    candidates.sort_by(|left, right| {
        right
            .score
            .cmp(&left.score)
            .then(left.order.cmp(&right.order))
            .then(left.index.cmp(&right.index))
    });
    let top_score = candidates[0].score;
    let selected: Vec<Candidate> = candidates
        .into_iter()
        .filter(|candidate| candidate.score >= 4 && candidate.score * 4 >= top_score)
        .take(REFERENCE_INTENT_MAX_MATCHES)
        .collect();
    if selected.is_empty() {
        return Ok(build_response("unknown", Vec::new()));
    }
    let status = if selected[0].strong || (selected.len() == 1 && selected[0].score >= 8) {
        "matched"
    } else {
        "ambiguous"
    };

    let mut matches: Vec<Value> = selected
        .into_iter()
        .map(|candidate| candidate.row)
        .collect();
    let status = if matches.is_empty() {
        "unknown"
    } else {
        status
    };
    loop {
        let response = build_response(status, matches.clone());
        if compact_json(&response).len() <= REFERENCE_PAGE_MAX_BYTES || matches.len() <= 1 {
            return Ok(response);
        }
        matches.pop();
    }
}

/// Serve one bounded `topic=command` detail: the command's schema
/// variants resolved from the embedded generated schema, with only the
/// `$defs` those variants transitively reference. Unknown names return
/// a nearest canonical suggestion (or none) and never echo the request.
fn modeling_reference_command(
    arguments: &Map<String, Value>,
    profile: CatalogProfile,
    role: Option<specialist::SpecialistRole>,
) -> Result<Value, Value> {
    let invalid = || {
        json!({
            "code": "invalid-arguments",
            "message": REFERENCE_INVALID_ARGUMENTS,
        })
    };
    let keys_valid = arguments.keys().all(|key| key == "topic" || key == "name")
        && arguments.contains_key("topic")
        && arguments.contains_key("name");
    let name = match arguments.get("name") {
        Some(Value::String(name)) if !name.is_empty() && name.len() <= REFERENCE_NAME_MAX_LEN => {
            name.clone()
        }
        _ => return Err(invalid()),
    };
    let topic_valid = matches!(
        arguments.get("topic"),
        Some(Value::String(topic)) if topic == REFERENCE_TOPIC_COMMAND
    );
    if !keys_valid || !topic_valid {
        return Err(invalid());
    }

    let all_rows = reference_index_rows();
    let rows: Vec<ReferenceRow> = match role {
        Some(role) => all_rows
            .iter()
            .filter(|row| specialist::role_allows_command(role, &row.name))
            .cloned()
            .collect(),
        None => all_rows.clone(),
    };
    let all_canonical: Vec<String> = all_rows.iter().map(|row| row.name.clone()).collect();
    let canonical: Vec<String> = rows.iter().map(|row| row.name.clone()).collect();
    let resolved_alias = if canonical.iter().any(|candidate| candidate == &name) {
        None
    } else {
        let alias = reference_command_alias(&name).filter(|alias| {
            all_canonical
                .iter()
                .any(|candidate| candidate == alias.canonical)
        });
        if let (Some(role), Some(alias)) = (role, alias) {
            if !specialist::role_allows_command(role, alias.canonical) {
                return Err(reference_role_denied(role, REFERENCE_TOPIC_COMMAND));
            }
        }
        alias.filter(|alias| {
            canonical
                .iter()
                .any(|candidate| candidate == alias.canonical)
        })
    };
    let canonical_name = resolved_alias
        .map(|alias| alias.canonical.to_owned())
        .unwrap_or_else(|| name.clone());
    if all_canonical
        .iter()
        .any(|candidate| candidate == &canonical_name)
        && !canonical
            .iter()
            .any(|candidate| candidate == &canonical_name)
    {
        if let Some(role) = role {
            return Err(reference_role_denied(role, REFERENCE_TOPIC_COMMAND));
        }
    }
    if !canonical
        .iter()
        .any(|candidate| candidate == &canonical_name)
    {
        let suggestion = reference_nearest_command(&name, &canonical)
            .map(Value::String)
            .unwrap_or(Value::Null);
        let response = json!({
            "ok": false,
            "code": "unknown-command",
            "topic": REFERENCE_TOPIC_COMMAND,
            "catalogVersion": REFERENCE_CATALOG_VERSION,
            "suggestion": suggestion,
            "message": REFERENCE_UNKNOWN_COMMAND,
        });
        return Err(reference_attach_wrong_kind_fields(
            response, &name, profile, "command", role,
        ));
    }
    let row = rows
        .iter()
        .find(|row| row.name == canonical_name)
        .expect("canonical name came from the index rows");
    let generated: Value = serde_json::from_str(APPLY_EDITS_GENERATED_SCHEMA)
        .expect("checked-in generated apply_edits schema must parse");
    let variants = reference_command_variants(&generated, &canonical_name);
    let empty_defs: Map<String, Value> = Map::new();
    let defs = generated["inputSchema"]["$defs"]
        .as_object()
        .unwrap_or(&empty_defs);
    let definitions = reference_resolved_definitions(defs, &variants);
    let defaults = reference_defaults_for(&variants);
    let related: Vec<String> = rows
        .iter()
        .filter(|candidate| candidate.category == row.category && candidate.name != canonical_name)
        .map(|candidate| candidate.name.clone())
        .collect();
    let prerequisites = reference_command_prerequisites(&canonical_name);
    let alias = match resolved_alias {
        Some(alias) => json!({
            "name": alias.alias,
            "canonical": alias.canonical,
            "note": alias.note,
        }),
        None => Value::Null,
    };
    Ok(reference_with_role_fields(
        json!({
            "ok": true,
            "topic": REFERENCE_TOPIC_COMMAND,
            "catalogVersion": REFERENCE_CATALOG_VERSION,
            "name": row.name,
            "category": row.category,
            "purpose": row.purpose,
            "variants": variants,
            "defaults": defaults,
            "definitions": Value::Object(definitions),
            "related": related,
            "alias": alias,
            "prerequisites": prerequisites,
        }),
        role,
    ))
}

fn reference_round6(value: f64) -> f64 {
    (value * 1_000_000.0).round() / 1_000_000.0
}

fn reference_ring_position(index: usize, segments: usize, radius: f64, y: f64) -> [f64; 3] {
    let angle = index as f64 / segments as f64 * std::f64::consts::TAU;
    [angle.sin() * radius, y, angle.cos() * radius]
}

/// Constructed native vertices for one primitive kind at the default
/// segment count, mirroring the canonical mesh builders in
/// `src/editor/primitives.ts` (unit-sized local space, +Y up).
fn reference_primitive_vertices(kind: &str) -> Vec<[f64; 3]> {
    const SEGMENTS: usize = 8;
    let unit_base: [[f64; 3]; 4] = [
        [-0.5, -0.5, -0.5],
        [0.5, -0.5, -0.5],
        [0.5, -0.5, 0.5],
        [-0.5, -0.5, 0.5],
    ];
    match kind {
        "box" => vec![
            [-0.5, -0.5, -0.5],
            [0.5, -0.5, -0.5],
            [0.5, -0.5, 0.5],
            [-0.5, -0.5, 0.5],
            [-0.5, 0.5, -0.5],
            [0.5, 0.5, -0.5],
            [0.5, 0.5, 0.5],
            [-0.5, 0.5, 0.5],
        ],
        "chamfered-box" => {
            let mut vertices = Vec::new();
            for sx in [-1.0, 1.0] {
                for sy in [-1.0, 1.0] {
                    for sz in [-1.0, 1.0] {
                        for axis in 0..3 {
                            let corner = [sx, sy, sz];
                            let mut position = [0.0; 3];
                            for component in 0..3 {
                                position[component] =
                                    corner[component] * if component == axis { 0.5 } else { 0.42 };
                            }
                            vertices.push(position);
                        }
                    }
                }
            }
            vertices
        }
        "plane" => vec![
            [-0.5, 0.0, 0.5],
            [0.5, 0.0, 0.5],
            [0.5, 0.0, -0.5],
            [-0.5, 0.0, -0.5],
        ],
        "cylinder" => (0..SEGMENTS)
            .flat_map(|index| {
                [
                    reference_ring_position(index, SEGMENTS, 0.5, -0.5),
                    reference_ring_position(index, SEGMENTS, 0.5, 0.5),
                ]
            })
            .collect(),
        "tube" => (0..SEGMENTS)
            .flat_map(|index| {
                [
                    reference_ring_position(index, SEGMENTS, 0.5, -0.5),
                    reference_ring_position(index, SEGMENTS, 0.5, 0.5),
                    reference_ring_position(index, SEGMENTS, 0.38, -0.5),
                    reference_ring_position(index, SEGMENTS, 0.38, 0.5),
                ]
            })
            .collect(),
        "sphere" => {
            let ring_count = SEGMENTS / 2 - 1;
            let mut vertices = vec![[0.0, 0.5, 0.0]];
            for ring in 0..ring_count {
                let latitude = if ring_count == 1 {
                    0.0
                } else {
                    -std::f64::consts::FRAC_PI_4
                        + ring as f64 * (std::f64::consts::FRAC_PI_2) / (ring_count - 1) as f64
                };
                let y = latitude.sin() * 0.5;
                let radius = latitude.cos() * 0.5;
                for index in 0..SEGMENTS {
                    vertices.push(reference_ring_position(index, SEGMENTS, radius, y));
                }
            }
            vertices.push([0.0, -0.5, 0.0]);
            vertices
        }
        "wedge" => [
            unit_base.as_slice(),
            &[[-0.5, 0.5, -0.5], [0.5, 0.5, -0.5]][..],
        ]
        .concat(),
        "pyramid" => [unit_base.as_slice(), &[[0.0, 0.5, 0.0]][..]].concat(),
        "car-body" => {
            let mut vertices = Vec::new();
            for z in [-0.73, -0.5, 0.16, 0.73] {
                vertices.push([-0.34, -0.32, z]);
                vertices.push([0.34, -0.32, z]);
                vertices.push([-0.4, 0.06, z]);
                vertices.push([0.4, 0.06, z]);
            }
            vertices.push([-0.27, 0.35, -0.36]);
            vertices.push([0.27, 0.35, -0.36]);
            vertices.push([-0.27, 0.35, -0.055]);
            vertices.push([0.27, 0.35, -0.055]);
            vertices
        }
        _ => Vec::new(),
    }
}

/// Face suffix names (after `-face-`) for one primitive kind at the
/// default segment count, in builder order.
fn reference_primitive_faces(kind: &str) -> Vec<String> {
    const SEGMENTS: usize = 8;
    let owned = |names: &[&str]| names.iter().map(|name| name.to_string()).collect();
    match kind {
        "box" => owned(&["bottom", "top", "front", "back", "right", "left"]),
        "chamfered-box" => {
            let mut faces = owned(&["left", "right", "bottom", "top", "back", "front"]);
            for pair in ["xy", "xz", "yz"] {
                for sign_a in ['n', 'p'] {
                    for sign_b in ['n', 'p'] {
                        faces.push(format!("bevel-{pair}-{sign_a}{sign_b}"));
                    }
                }
            }
            for sx in ['n', 'p'] {
                for sy in ['n', 'p'] {
                    for sz in ['n', 'p'] {
                        faces.push(format!("corner-{sx}{sy}{sz}"));
                    }
                }
            }
            faces
        }
        "plane" => owned(&["top"]),
        "cylinder" => {
            let mut faces = owned(&["bottom-cap", "top-cap"]);
            faces.extend((0..SEGMENTS).map(|index| format!("side-{index}")));
            faces
        }
        "tube" => (0..SEGMENTS)
            .flat_map(|index| {
                [
                    format!("outer-side-{index}"),
                    format!("inner-side-{index}"),
                    format!("bottom-cap-{index}"),
                    format!("top-cap-{index}"),
                ]
            })
            .collect(),
        "sphere" => {
            let mut faces = Vec::new();
            for index in 0..SEGMENTS {
                faces.push(format!("top-{index}"));
                faces.push(format!("bottom-{index}"));
            }
            for band in 0..(SEGMENTS / 2 - 2) {
                for index in 0..SEGMENTS {
                    faces.push(format!("band-{band}-{index}"));
                }
            }
            faces
        }
        "wedge" => owned(&["bottom", "slope", "back", "left", "right"]),
        "pyramid" => owned(&["bottom", "front", "back", "left", "right"]),
        "car-body" => {
            let mut faces = owned(&[
                "front",
                "rear",
                "hood",
                "trunk",
                "roof",
                "windshield",
                "rear-window",
                "left-window",
                "right-window",
            ]);
            for section in ["rear", "middle", "front"] {
                for part in ["bottom", "left", "right"] {
                    faces.push(format!("{section}-{part}"));
                }
            }
            faces
        }
        _ => Vec::new(),
    }
}

fn reference_primitive_axis_orientation(kind: &str) -> (Option<&'static str>, &'static str) {
    match kind {
        "box" => (None, "centred unit cube with faces on +/-X, +/-Y and +/-Z"),
        "chamfered-box" => (
            None,
            "centred unit cube with bevelled edges; major faces on +/-X, +/-Y and +/-Z",
        ),
        "plane" => (
            Some("Y"),
            "single quad in the local XZ ground plane at y=0; face normal +Y",
        ),
        "cylinder" => (
            Some("Y"),
            "axis +Y: rings at y=-0.5 and y=+0.5, ring index 0 at +Z advancing toward +X",
        ),
        "tube" => (
            Some("Y"),
            "open bore along +Y: outer radius 0.5, inner radius 0.38, rings at y=+/-0.5",
        ),
        "sphere" => (Some("Y"), "single poles at y=+/-0.5 on the +Y axis"),
        "wedge" => (
            Some("Z"),
            "triangular prism: slope face faces +Z, back face at z=-0.5, top edge along X",
        ),
        "pyramid" => (
            Some("Y"),
            "square base at y=-0.5 with a single apex at (0, 0.5, 0) on +Y",
        ),
        "car-body" => (
            Some("Z"),
            "+Z forward: length along Z, width along X, height along Y",
        ),
        _ => (None, "Applies the primitive."),
    }
}

/// Serve `topic=primitives`: per-primitive native size, sample bounds
/// derived from constructed native vertices, axis/orientation, face
/// names and UV orientation, plus project transform conventions.
/// Offline and bounded; invalid shapes never echo request text.
fn modeling_reference_primitives(
    arguments: &Map<String, Value>,
    role: Option<specialist::SpecialistRole>,
) -> Result<Value, Value> {
    let invalid = || {
        json!({
            "code": "invalid-arguments",
            "message": REFERENCE_INVALID_ARGUMENTS,
        })
    };
    let keys_valid = arguments.len() == 1 && arguments.contains_key("topic");
    let topic_valid = matches!(
        arguments.get("topic"),
        Some(Value::String(topic)) if topic == REFERENCE_TOPIC_PRIMITIVES
    );
    if !keys_valid || !topic_valid {
        return Err(invalid());
    }

    let generated: Value = serde_json::from_str(APPLY_EDITS_GENERATED_SCHEMA)
        .expect("checked-in generated apply_edits schema must parse");
    let kinds: Vec<String> = generated["inputSchema"]["$defs"]["addPart"]["properties"]
        ["primitive"]["enum"]
        .as_array()
        .expect("generated schema must carry the primitive kinds")
        .iter()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect();

    let primitives: Vec<Value> = kinds
        .iter()
        .map(|kind| {
            let vertices = reference_primitive_vertices(kind);
            let mut min = [f64::INFINITY; 3];
            let mut max = [f64::NEG_INFINITY; 3];
            for vertex in &vertices {
                for axis in 0..3 {
                    min[axis] = min[axis].min(vertex[axis]);
                    max[axis] = max[axis].max(vertex[axis]);
                }
            }
            let min: Vec<f64> = min.iter().map(|value| reference_round6(*value)).collect();
            let max: Vec<f64> = max.iter().map(|value| reference_round6(*value)).collect();
            let faces = reference_primitive_faces(kind);
            let (axis, orientation) = reference_primitive_axis_orientation(kind);
            let round = matches!(kind.as_str(), "cylinder" | "tube" | "sphere");
            json!({
                "name": kind,
                "nativeSize": {
                    "x": reference_round6(max[0] - min[0]),
                    "y": reference_round6(max[1] - min[1]),
                    "z": reference_round6(max[2] - min[2]),
                },
                "sampleBounds": {
                    "min": { "x": min[0], "y": min[1], "z": min[2] },
                    "max": { "x": max[0], "y": max[1], "z": max[2] },
                },
                "axis": axis,
                "orientation": orientation,
                "faces": faces,
                "faceCount": faces.len(),
                "defaultSegments": if round { json!(8) } else { Value::Null },
                "segmentValues": if round { json!([8, 16, 32]) } else { Value::Null },
                "uvOrientation": {
                    "origin": "upper-left",
                    "u": "right",
                    "v": "down",
                    "initialMapping": "unmapped",
                },
            })
        })
        .collect();

    let mut compact_tools: Vec<&str> = vec![
        "create_part",
        "assemble",
        "repeat",
        "style_parts",
        "build_assembly",
        "render_preview",
        "inspect_object",
        "review_model",
    ];
    if let Some(role) = role {
        compact_tools.retain(|name| specialist::role_allows_tool(role, name));
    }
    let advanced_fallback = match role {
        Some(role) if !specialist::role_allows_tool(role, APPLY_EDITS) => Value::Null,
        _ => json!("apply_edits"),
    };
    Ok(reference_with_role_fields(
        json!({
            "ok": true,
            "topic": REFERENCE_TOPIC_PRIMITIVES,
            "catalogVersion": REFERENCE_CATALOG_VERSION,
            "conventions": {
                "units": "meters",
                "up": "+Y",
                "front": "+Z",
                "quaternionOrder": "XYZW",
                "pivot": {
                    "default": { "x": 0, "y": 0, "z": 0 },
                    "semantics": "position is the pivot location in parent space; world transform is T(position) * R * S * T(-pivot)",
                },
                "frameRateFps": 24,
                "uv": { "origin": "upper-left", "u": "right", "v": "down" },
                "winding": "counter-clockwise as seen from outside the solid",
                "compactTools": compact_tools,
                "advancedFallback": advanced_fallback,
            },
            "primitives": primitives,
            "total": primitives.len(),
        }),
        role,
    ))
}

/// Result field lists for every advertised inspection recipe, matching the
/// canonical result shapes in `src/scripting/editDsl.ts`.
fn reference_query_result_fields(kind: &str) -> Vec<&'static str> {
    match kind {
        "summary" => vec![
            "kind",
            "revision",
            "projectName",
            "generation",
            "selection",
            "totals",
            "groups",
            "nextCursor",
        ],
        "groups" => vec!["kind", "revision", "scope", "items", "nextCursor"],
        "clip-track-summary" => vec![
            "kind", "revision", "clipId", "endFrame", "loop", "lanes", "items", "nextCursor",
        ],
        "shot-regions" => vec![
            "kind",
            "revision",
            "clipId",
            "endFrame",
            "fps",
            "items",
            "totalShotCount",
            "totalMarkerCount",
            "nextCursor",
        ],
        "clips" => vec!["kind", "revision", "fps", "items", "nextCursor"],
        "keys" => vec!["kind", "revision", "clipId", "items", "nextCursor"],
        "face-paint" => vec![
            "kind",
            "revision",
            "faceId",
            "partId",
            "texture",
            "paintBounds",
        ],
        "sheet-layout" => vec!["kind", "revision", "textureId", "layout", "digest"],
        "uv-layout" => vec![
            "kind",
            "revision",
            "textureId",
            "width",
            "height",
            "layout",
            "digest",
            "totals",
            "faces",
            "overlaps",
            "nextCursor",
        ],
        "intersections" => vec!["kind", "revision", "items", "nextCursor"],
        "contact-graph" => vec![
            "kind",
            "revision",
            "scope",
            "pose",
            "tolerance",
            "nearGap",
            "anchors",
            "measurements",
            "estimate",
            "search",
            "pairs",
            "assemblies",
            "components",
            "totalComponentCount",
            "componentsTruncated",
            "isolatedPartIds",
            "isolatedPartIdsTruncated",
            "hiddenPartIds",
            "hiddenPartIdsTruncated",
            "nextCursor",
        ],
        "scoped-diagnostics" => vec![
            "kind",
            "revision",
            "rows",
            "total",
            "counts",
            "coverage",
            "cameraKey",
            "cacheKey",
            "nextCursor",
        ],
        "shared-rig" => vec!["kind", "revision", "rig", "items", "nextCursor"],
        "part-topology" => vec![
            "kind",
            "revision",
            "partId",
            "element",
            "items",
            "nextCursor",
        ],
        "parts" => vec!["kind", "revision", "scope", "items", "nextCursor"],
        "faces" => vec!["kind", "revision", "scope", "items", "nextCursor"],
        "changes" => vec![
            "kind",
            "revision",
            "generation",
            "sinceRevision",
            "resyncRequired",
            "reason",
            "createdPartIds",
            "modifiedPartIds",
            "removedPartIds",
            "createdGroupIds",
            "modifiedGroupIds",
            "removedGroupIds",
            "createdClipIds",
            "modifiedClipIds",
            "removedClipIds",
            "createdFaceIds",
            "modifiedFaceIds",
            "removedFaceIds",
            "createdTextureIds",
            "modifiedTextureIds",
            "removedTextureIds",
            "paintChanges",
            "keyChanges",
            "sharedRigChanged",
            "totals",
            "nextCursor",
        ],
        "geometry" => vec![
            "kind",
            "revision",
            "scope",
            "rankBy",
            "totals",
            "parts",
            "groups",
            "candidates",
            "totalCandidateCount",
            "candidatesTruncated",
            "pairChecksPerformed",
            "searchTruncated",
            "surfaceEvidence",
            "nextCursor",
        ],
        "simplify-job" => vec![
            "kind",
            "jobId",
            "revision",
            "state",
            "completed",
            "total",
            "error",
            "offset",
            "nextOffset",
            "items",
        ],
        "simplify-preview" => vec![
            "kind",
            "revision",
            "scope",
            "batched",
            "scopePartCount",
            "rows",
            "totals",
            "nextCursor",
        ],
        "pack-preview" => vec![
            "kind",
            "revision",
            "scope",
            "options",
            "status",
            "sheet",
            "failurePartId",
            "failureFaceId",
            "required",
            "blockedTextureIds",
            "affected",
            "rows",
            "message",
            "nextCursor",
        ],
        "delete-group-preview" => vec![
            "kind",
            "revision",
            "groupId",
            "subtree",
            "groupCount",
            "partCount",
            "faceCount",
            "textureCount",
            "clipCount",
            "trackCount",
            "keyCount",
            "lockedNodeIds",
            "lockedNodeCount",
            "blockers",
            "deletable",
        ],
        "socket-fit" => vec![
            "kind",
            "revision",
            "ok",
            "movingRootId",
            "movingSocketId",
            "targetSocketId",
            "movingRole",
            "targetRole",
            "distanceM",
            "angleDegrees",
            "span",
            "rollDegrees",
            "plan",
            "changed",
            "residual",
            "code",
            "field",
            "message",
        ],
        "primitive-segments-preview" => vec![
            "kind",
            "revision",
            "scope",
            "batched",
            "scopePartCount",
            "rows",
            "totals",
            "nextCursor",
        ],
        "export-budget" => vec![
            "kind",
            "revision",
            "mode",
            "meshes",
            "primitives",
            "triangles",
            "materials",
            "textures",
            "textureBytes",
        ],
        "viewport-stats" => vec![
            "playback",
            "kind",
            "revision",
            "generation",
            "status",
            "reason",
            "receipt",
            "stale",
            "context",
            "scope",
        ],
        "node-metadata" => vec!["kind", "revision", "nodeId", "nodeKind", "name", "extras"],
        "asset-check" => vec![
            "kind",
            "revision",
            "rootGroupId",
            "assetId",
            "pass",
            "checks",
            "diagnostics",
        ],
        "skin-authoring" => vec![
            "kind",
            "revision",
            "profile",
            "totals",
            "operations",
            "items",
            "clipSample",
            "nextCursor",
        ],
        "cinematic-bindings" => vec![
            "kind",
            "revision",
            "matchCount",
            "totals",
            "items",
            "unresolvedReferences",
            "unresolvedReferencesTruncated",
            "ambiguities",
            "nextCursor",
        ],
        "cinematic-plan" => vec![
            "kind",
            "action",
            "revision",
            "generation",
            "plan",
            "operations",
            "handle",
            "state",
            "reconcile",
            "execution",
        ],
        "materials" => vec!["kind", "revision", "items", "nextCursor"],
        "cinematic-records" => vec!["kind", "revision", "items", "nextCursor"],
        "relief-pages" => vec![
            "kind",
            "revision",
            "pages",
            "totalPageCount",
            "reliefPageCount",
            "nextCursor",
        ],
        "spatial" => vec![
            "kind",
            "revision",
            "clipId",
            "frame",
            "nodeId",
            "nodeKind",
            "name",
            "parentGroupId",
            "local",
            "parentMatrix",
            "worldMatrix",
            "worldPivot",
            "basis",
            "determinant",
            "worldTrs",
            "worldTrsDiagnostic",
            "bounds",
            "scope",
            "items",
            "nextCursor",
        ],
        "motion-analysis" => vec![
            "kind",
            "revision",
            "clipId",
            "relativeTo",
            "frameRange",
            "boundsFrame",
            "units",
            "sampling",
            "status",
            "measured",
            "requestedFrameCount",
            "evaluatedFrameCount",
            "evaluatedFrames",
            "unmeasuredFrames",
            "truncation",
            "targets",
            "targetCount",
            "returnedTargetCount",
            "unmeasuredTargetIds",
            "pairs",
            "pairCount",
            "returnedPairCount",
            "unmeasuredPairIds",
            "work",
        ],
        "solid-palette" => vec![
            "kind", "revision", "scope", "examinedFaceCount", "protectedFaceCount",
            "exclusions", "partTotals", "colors", "nextCursor",
        ],
        "surface-analysis" => vec![
            "kind",
            "revision",
            "scope",
            "units",
            "partCount",
            "faceCount",
            "sheetCount",
            "baseColors",
            "solidColors",
            "materials",
            "appearance",
            "coverage",
            "sheets",
            "sheetEvidence",
            "nextCursor",
        ],
        "color-consolidation-proposal" => vec![
            "kind",
            "revision",
            "scope",
            "units",
            "maxChannelDelta",
            "status",
            "partCount",
            "faceCount",
            "candidateFaceCount",
            "candidateColorCount",
            "changedFaceCount",
            "changedColorCount",
            "changedPartCount",
            "changedPartIds",
            "changedPartIdsTruncated",
            "excludedFaceCount",
            "exclusions",
            "mappings",
            "mappingCount",
            "returnedMappingCount",
            "omittedMappingCount",
            "omittedMappingFaceCount",
            "maxColorShift",
            "proposalDigest",
            "batch",
            "prospective",
            "blockers",
        ],
        "cameras" => vec!["kind", "revision", "items", "nextCursor"],
        "camera-keys" => vec![
            "kind",
            "revision",
            "cameraId",
            "clipId",
            "coordinateSpace",
            "binding",
            "keySelection",
            "items",
            "sampled",
            "nextCursor",
        ],
        "screen-layout" => vec!["kind", "revision", "sampleSize", "clipId", "frame", "items"],
        "target-preview" => vec![
            "kind",
            "revision",
            "clipId",
            "commands",
            "affectedNodeIds",
            "replacedKeyCount",
            "frameCount",
            "pointError",
            "angleError",
            "worstPointFrame",
            "worstAngleFrame",
        ],
        "saved-poses" => vec!["kind", "revision", "items"],
        "pose-preview" => vec![
            "kind",
            "revision",
            "clipId",
            "commands",
            "affectedNodeIds",
            "replacedKeyCount",
            "frameCount",
        ],
        "shot-plan" => vec![
            "clearance",
            "kind",
            "revision",
            "clipId",
            "gate",
            "sheet",
            "sourceFrames",
            "timing",
            "coverage",
            "settings",
            "cells",
        ],
        "shot-analysis" => vec![
            "kind",
            "revision",
            "nextCursor",
            "clipId",
            "gate",
            "source",
            "timing",
            "verdict",
            "verdictBasis",
            "coverage",
            "thresholds",
            "units",
            "caveats",
            "samples",
            "derivatives",
            "accelerations",
            "cutTransitions",
            "findings",
            "beats",
            "nextInspection",
        ],
        "instances" => vec!["kind", "revision", "items", "nextCursor"],
        "lighting" => vec!["kind", "revision", "authored", "effective"],
        "bulk-edit-preview" => vec![
            "kind",
            "revision",
            "partCount",
            "partIds",
            "faceCount",
            "mappedFaceCount",
            "hiddenPartIds",
            "hiddenPartCount",
            "lockedPartIds",
            "lockedPartCount",
        ],
        "edit-batch-preflight" => vec![
            "kind",
            "ok",
            "complete",
            "code",
            "revision",
            "commandCount",
            "chunkCount",
            "limits",
            "before",
            "planned",
            "expansion",
            "modifierWork",
            "affected",
            "issues",
            "unsupported",
        ],
        "weld-preview" => vec![
            "kind",
            "ok",
            "status",
            "code",
            "revision",
            "baseRevision",
            "command",
            "impact",
            "blockers",
        ],
        _ => Vec::new(),
    }
}

struct ReferenceQueryMeta {
    title: &'static str,
    units: &'static str,
    scope: &'static str,
    continuation: &'static str,
    notes: &'static [&'static str],
    paginated: bool,
    projection: Option<(
        &'static [&'static str],
        &'static [&'static str],
        &'static str,
    )>,
}

const PART_PROJECTION_FIELDS: &[&str] = &[
    "id",
    "name",
    "parentGroupId",
    "position",
    "rotation",
    "scale",
    "pivot",
    "bounds",
];
const FACE_PROJECTION_FIELDS: &[&str] = &[
    "id",
    "partId",
    "baseColor",
    "textureId",
    "paintable",
    "materialId",
];

fn reference_query_meta(kind: &str) -> Option<ReferenceQueryMeta> {
    let meta = match kind {
        "summary" => ReferenceQueryMeta {
            title: "Compact scene summary",
            units: "Counts are integers; revision is the committed scene revision; geometry, positions and face rows are not returned.",
            scope: "Whole committed scene; no scope fields. `groups` is one bounded page of direct-child group counts (root-level parts appear in no group row). Selection reports counts only; resolve selected ids with a fresh full inspect_scene({}).",
            continuation: "Omit cursor for the first page; reuse nextCursor verbatim as cursor with the same kind until nextCursor is null. Cursors are pinned to revision; a mismatch rejects stale-revision.",
            notes: &[
                "totals are global on every page and groups pages at most 64 rows and 4000 UTF-8 bytes.",
                "A fresh summary after a project replacement recovers the new identity and revision.",
            ],
            paginated: true,
            projection: None,
        },
        "groups" => ReferenceQueryMeta {
            title: "Page the stored group hierarchy",
            units: "Transforms are parent-local meters with XYZW quaternions and unitless scale; pivot is parent-local meters; ids and names carry no units.",
            scope: "Omit parentGroupId for every stored group in document order, or supply an exact stored group id to list its direct-child groups (includeDescendants:true folds in all descendant subgroups and requires parentGroupId). The parent group itself is never a row. Unknown parent ids reject unknown-group; a valid empty scope returns an empty page. Rows carry id, name, parentGroupId and parent-local position, rotation, scale and pivot, including empty groups.",
            continuation: "Reuse nextCursor verbatim as cursor with the same kind, parentGroupId and includeDescendants until nextCursor is null; cursors are pinned to revision and reject stale-revision. Pages hold at most 64 rows and 4000 UTF-8 bytes.",
            notes: &[
                "Read-only; rows clone local transforms and pivot and never mutate the document or selection.",
                "No limit or field-projection fields are accepted; out-of-range cursor offsets reject invalid-arguments.",
            ],
            paginated: true,
            projection: None,
        },
        "clip-track-summary" => ReferenceQueryMeta {
            title: "Discover local tracks suitable for repetition",
            units: "Frames and integer key and lane counts.",
            scope: "One stored clipId in document track order. No pose or transform arrays.",
            continuation: "Reuse nextCursor verbatim with the same clipId until null.",
            notes: &["Closed tracks of looping clips can be selected for repeat-node-tracks."],
            paginated: true,
            projection: None,
        },
        "shot-regions" => ReferenceQueryMeta {
            title: "Page shot regions and markers for one clip",
            units: "Frames are integer 0..endFrame; ids and names are text; ranges are half-open [startFrame, endFrameExclusive).",
            scope: "One existing clip named by required clipId; unknown clips reject unknown-clip. Shot rows derive from the stored camera-cut lane (persisted shot id or null, derived id, index, name, groupId, selected cameraId or null for the implicit no-cuts shot, implicit and zero-length terminal empty flags) followed by marker rows (id, name, frame) in frame order. Totals count rows before paging.",
            continuation: "Reuse nextCursor verbatim as cursor with the same kind and clipId until nextCursor is null. Cursors are pinned to revision and reject stale-revision. Pages hold at most 64 rows.",
            notes: &[
                "A repeated camera selection appears as distinct shot rows with distinct persisted ids when authored.",
                "No limit or field-projection fields are accepted; unknown clipId rejects unknown-clip.",
            ],
            paginated: true,
            projection: None,
        },
        "clips" => ReferenceQueryMeta {
            title: "Page project clips",
            units: "fps is 24; frame indices are integers in 0..endFrame; clip fields carry no geometry units.",
            scope: "Whole project clips in document order; no scope fields. includeLibraryEligibility true adds libraryEligibility ({eligible:true} or {eligible:false, reason, nodeId?}) computed with the animation-library export checks; absent or false preserves the legacy clip row shape.",
            continuation: "Reuse nextCursor verbatim as cursor with the same kind and includeLibraryEligibility until nextCursor is null. Cursors are pinned to revision; a mismatch rejects stale-revision.",
            notes: &["No scope or limit field; extra or unknown fields reject invalid-arguments. Rows are capped at 64 per page and 4000 UTF-8 bytes."],
            paginated: true,
            projection: None,
        },
        "keys" => ReferenceQueryMeta {
            title: "Page authored keys for one clip",
            units: "Frames are integer 0..endFrame; positions/scales are parent-local in world units (meters); rotations are XYZW quaternions.",
            scope: "One existing clip named by required clipId; unknown clips reject unknown-clip. Optional nodeId filters one exact stored part or group; nodeIds filters 1-32 distinct exact stored ids. Unknown filtered ids reject unknown-node. nodeIds cannot combine with nodeId/includeDescendants. includeDescendants:true (requires nodeId) folds a group's descendant groups and parts into the filter. Filters apply before counting and paging. Rows follow clip/track order. channels optionally projects a nonempty unique subset of position, rotation and scale; nodeId/frame always remain. Scale rows include the effective absolute local pose and filtered rows include authoredScale (true when the stored key authored scale, false when resolved from the node rest scale), only when scale is included. Omitted channels preserve the full legacy row shape.",
            continuation: "Reuse nextCursor verbatim as cursor with the same clipId, nodeId/nodeIds, includeDescendants and channels until nextCursor is null; cursors are pinned to revision and reject stale-revision. Filtering happens before counting and cursor offsets, so pages cover only matching rows.",
            notes: &[
                "No limit field is accepted; channels is the only row projection field.",
                "authoredScale appears only on filtered rows when scale is included; the envelope stays {kind, revision, clipId, items, nextCursor}.",
            ],
            paginated: true,
            projection: None,
        },
        "face-paint" => ReferenceQueryMeta {
            title: "Resolve one face's texture mapping and paint bounds",
            units: "texture width/height and paintBounds x/y/width/height are integer pixels with an upper-left origin; UVs are 0..1 with v down; pixels are sRGB bytes.",
            scope: "Exactly one target: stored faceId xor semantic faceRef {partId, name}. faceRef name is the exact builder face suffix after `${partId}-face-` (for example front or side-0), resolved against the current mesh at command time; both targets reject invalid-face-reference and unknown/edited suffixes reject unknown-face.",
            continuation: "Not paginated; no cursor. The mapping is from the committed document at the returned revision.",
            notes: &[
                "texture and paintBounds are null when the face is unmapped.",
                "Use faces or part-topology to find a face id, or faceRef when the builder suffix is known; both work with make-face-paintable/fill-face face references.",
            ],
            paginated: false,
            projection: None,
        },
        "sheet-layout" => ReferenceQueryMeta {
            title: "Read one texture's named sheet layout",
            units: "Layout region/width/height values are integer sheet pixels; digest is a hex layout digest excluding pixels and the lock flag.",
            scope: "One existing texture named by required textureId; unknown textures reject missing-texture. layout is null when the texture has no named layout; digest is computed whenever the texture exists.",
            continuation: "Not paginated; no cursor.",
            notes: &["Read-only; named regions and the locked flag are returned without pixel payloads."],
            paginated: false,
            projection: None,
        },
        "uv-layout" => ReferenceQueryMeta {
            title: "Analyze one texture's UV layout",
            units: "width/height are sheet pixels; texelsPerWorldUnit is texels per world meter (null when degenerate); areaPx is square pixels; geometry/world units are meters.",
            scope: "One existing texture named by required textureId; unknown textures reject missing-texture. faces rows are UV face mappings; overlaps are positive-area UV overlap pairs.",
            continuation: "Reuse nextCursor verbatim as cursor with the same textureId until nextCursor is null; cursors are pinned to revision and reject stale-revision.",
            notes: &[
                "totals are global on every page; faces page at most 64 rows and 4000 bytes; truncated means the overlap scan hit its budget.",
                "flags report outOfRange and degenerate faces; no pixel buffers are returned.",
            ],
            paginated: true,
            projection: None,
        },
        "intersections" => ReferenceQueryMeta {
            title: "Find world-space part intersections",
            units: "World-space meters; pairId/partIds identify parts in document order; point and penetration depth are in meters; triangleIntersections is a count.",
            scope: "Optional nodeIds list of stored part ids checked against the whole scene (including the other listed parts); omit nodeIds for every part pair. Returned pairs are unique and ordered by document part order.",
            continuation: "Reuse nextCursor verbatim as cursor with the same nodeIds until nextCursor is null; cursors are pinned to revision and reject stale-revision.",
            notes: &[
                "status is intersecting only when triangle-level tests confirm; aabb-only rows overlap only by world AABB and do not prove contact.",
                "Rows page at most 64 per page and 4000 UTF-8 bytes; no scope or limit fields.",
            ],
            paginated: true,
            projection: None,
        },
        "contact-graph" => ReferenceQueryMeta {
            title: "Contact graph and per-assembly cost ranking",
            units: "World-space meters; tolerance and nearGap are nonnegative world-unit distances with nearGap >= tolerance; gap and contactPoint are meters; estimates are labeled geometry-derived, never measured.",
            scope: "Scoped like parts/faces: omit groupId and partId for the whole scene, partId for one part, or groupId for direct children (includeDescendants:true folds descendant subgroups). anchorIds holds at most 64 scoped part ids. clipId requires frame; frame alone samples every clip; neither samples the rest pose.",
            continuation: "Reuse nextCursor verbatim as cursor with the same scope, thresholds, anchors and sampled pose until nextCursor is null; cursors are pinned to revision and reject stale-revision.",
            notes: &[
                "contact rows are confirmed graph edges, near-gap rows are candidates and clearance rows are intentional gaps.",
                "Search truncation is explicit via search.truncated and incompleteReason; isolated/hidden lists carry exact totals.",
            ],
            paginated: true,
            projection: None,
        },
        "scoped-diagnostics" => ReferenceQueryMeta {
            title: "Scoped surface diagnostics at shot resolution",
            units: "Rows carry stable keys, classes, part/face ids, first/worst/last frames, witness points in meters, and min/max/at-worst measurements (pixels, NDC depth units, meters or UV area by class) with their declared thresholds. cameraKey/cacheKey fingerprint the measurement inputs; revision is the committed scene revision.",
            scope: "Optional partIds scope (parts and/or groups). clipId requires frame or frames (at most 128 sampled frames); frames without a clip reject. The fragile stage needs exactly one camera form (camera or 1-16 cameras: named, sequence, pose or matrices) plus width/height (default 512); includeFragile:false runs the posed stage only. classes, defectOnly, hideIntentional and query filter rows after measurement; maxEvents bounds listed rows with suppression counted in coverage.",
            continuation: "Reuse nextCursor verbatim as cursor with the same query until nextCursor is null; cursors are pinned to revision and reject stale-revision. Pages hold at most 64 rows.",
            notes: &[
                "Bounds alone never produce a row: depth ties need clipped pixel overlap, UV conflicts positive UV area, penetration triangle evidence.",
                "Incomplete coverage stays unknown and is named in coverage.incompleteReasons; it is never an all-clear.",
            ],
            paginated: true,
            projection: None,
        },
        "shared-rig" => ReferenceQueryMeta {
            title: "Read the declared Shared Rig",
            units: "Declaration metadata and diagnostics only; no measured geometry units.",
            scope: "Whole project; rig is null when no Shared Rig is declared. items list declared controls with carrier paths, rest poses and diagnostics, in document order.",
            continuation: "Reuse nextCursor verbatim as cursor with the same kind until nextCursor is null; cursors are pinned to revision and reject stale-revision.",
            notes: &["Read-only; capture-shared-rig and clear-shared-rig commands change the declaration."],
            paginated: true,
            projection: None,
        },
        "part-topology" => ReferenceQueryMeta {
            title: "Page one part's mesh topology",
            units: "Vertex positions and edge lengths are part-local meters; ids are stable vertex/face ids; no world transforms are returned.",
            scope: "Required stored partId and element (vertices, edges or faces); unknown parts reject unknown-part. vertices rows are mesh order; edges are canonical unique undirected pairs with incident faceIds; faces rows carry ordered vertex loops plus shading/sidedness flags.",
            continuation: "Reuse nextCursor verbatim as cursor with the same partId and element until nextCursor is null; cursors are pinned to revision and reject stale-revision.",
            notes: &["A shared edge appears once listing both incident faceIds; effectivelyTwoSided is the effective sidedness under the part-level rule."],
            paginated: true,
            projection: None,
        },
        "parts" => ReferenceQueryMeta {
            title: "Page scoped part records with field projection",
            units: "TRS is parent-local in meters with XYZW quaternions and unitless scale; bounds is a part-local meter AABB (present when the part has vertices); revision is the committed scene revision.",
            scope: "Omit both scope ids for every part, set partId for one part, or set groupId for direct-child parts (includeDescendants:true folds descendant subgroups). groupId and partId together, includeDescendants without groupId, and blank/unknown ids reject invalid-arguments/unknown-part/unknown-group.",
            continuation: "Reuse nextCursor verbatim as cursor with the same scope and fields until nextCursor is null; cursors are pinned to revision and reject stale-revision. Pages hold at most 64 rows and 4000 UTF-8 bytes of items; there is no limit field.",
            notes: &[
                "fields allowlist: id, name, parentGroupId, position, rotation, scale, pivot, bounds. Omit fields for every field; [] returns ids only; id is always returned even when unlisted; unknown or duplicate fields reject invalid-arguments.",
                "Rows are in document order, not ranked.",
            ],
            paginated: true,
            projection: Some((
                PART_PROJECTION_FIELDS,
                &["id"],
                "Omit fields for all allowlisted fields; [] returns ids only (id is always returned). Unknown or duplicate fields reject invalid-arguments.",
            )),
        },
        "faces" => ReferenceQueryMeta {
            title: "Page scoped face records with field projection",
            units: "baseColor is [r,g,b,a] sRGB bytes 0..255; textureId/materialId are nullable ids; paintable is boolean; no geometry units are returned.",
            scope: "Omit both scope ids for every face, set partId for one part's faces, or set groupId for faces of direct-child parts (includeDescendants:true folds descendant subgroups). Rows are in document order: parts in document order, then mesh order. groupId and partId together, includeDescendants without groupId, and blank ids reject invalid-arguments.",
            continuation: "Reuse nextCursor verbatim as cursor with the same scope and fields until nextCursor is null; cursors are pinned to revision and reject stale-revision. Pages hold at most 64 rows and 4000 UTF-8 bytes of items; there is no limit field.",
            notes: &[
                "fields allowlist: id, partId, baseColor, textureId, paintable, materialId. Omit fields for every field; [] returns ids only; id and partId are always returned even when unlisted; unknown or duplicate fields reject invalid-arguments.",
                "Use face-paint for one face's texture mapping/paint bounds and part-topology for vertex loops and edge topology.",
            ],
            paginated: true,
            projection: Some((
                FACE_PROJECTION_FIELDS,
                &["id", "partId"],
                "Omit fields for all allowlisted fields; [] returns ids only (id and partId are always returned). Unknown or duplicate fields reject invalid-arguments.",
            )),
        },
        "changes" => ReferenceQueryMeta {
            title: "Read bounded net changes since a cached revision",
            units: "Revisions and frames are nonnegative safe integers; counts are integers; no geometry units are returned.",
            scope: "Whole-project journal delta from required sinceRevision to the current revision. Echo the generation token from an earlier changes result so a replaced project or reused revision number resyncs instead of leaking ids.",
            continuation: "Reuse nextCursor verbatim as cursor with the same sinceRevision and generation until nextCursor is null; cursors are pinned to revision and reject stale-revision. Pages hold at most 64 rows and 4000 UTF-8 bytes; totals are exact and global on every page.",
            notes: &[
                "resyncRequired true with reason project-replaced, evicted-history or unknown-revision returns empty lists and the current revision/generation to resync from; rows are the net effect across the window.",
                "sinceRevision equal to the current revision in the same generation is an empty delta; sinceRevision ahead of the current revision is an unknown-revision resync.",
            ],
            paginated: true,
            projection: None,
        },
        "geometry" => ReferenceQueryMeta {
            title: "Ranked geometry budgets and redundant-mesh candidates",
            units: "polygon/triangle/vertex/unique-edge counts are integers; triangles are fan-equivalent max(0, vertices-2) per face; candidate bounds are world-space meters; volumeRatio is unitless.",
            scope: "Scoped like parts/faces: omit both ids for the whole scene, partId for one part, or groupId for direct children (includeDescendants:true folds descendant subgroups). rankBy is triangles, polygons or vertices (default triangles); part rows rank descending with document-order ties; group rows always rank by triangles with subtree-inclusive scoped rollups. Optional surfaceNodeIds (1-32 distinct stored part ids) and detailPairs ({detailId,supportId}, 1-16 pairs) add rest-pose surfaceEvidence measured from native world-space faces with optional surfaceTolerance (default 0.001 m) and surfaceAngleToleranceDegrees (default 5).",
            continuation: "Reuse nextCursor verbatim as cursor with the same scope, rankBy and surface options until nextCursor is null; one cursor offset pages ranked parts and groups lists in parallel (at most 64 rows and 4000 UTF-8 bytes per list). candidates, totalCandidateCount and optional surfaceEvidence repeat on every page; cursors are pinned to revision.",
            notes: &[
                "Read-only; never mutates, deletes or simplifies. candidates are duplicate-mesh sets, hidden parts and enclosed parts, capped at 64 per page with exact totalCandidateCount.",
                "The enclosed-part search caps at 100000 document-order world-AABB pair checks and flags searchTruncated; sphere-in-aabb is stronger evidence than plain aabb, and intersecting visible neighbours demote confidence.",
                "surfaceEvidence detailPairs measure projected detail/support spans and overhang in the support face plane (a measurement, not defect proof); near-coplanar candidates require overlapping projected faces, nearly parallel normals within angle tolerance and small plane distance within tolerance. Face-pair (50000) and per-part face (512) budgets stop explicitly in search.truncated/incompleteReason.",
            ],
            paginated: true,
            projection: None,
        },
        "simplify-job" => ReferenceQueryMeta {
            title: "Control or inspect a bounded simplification job",
            units: "completed, total and offset are integer item counts; jobId is an opaque identifier.",
            scope: "action is required and is start, status, result or cancel. start accepts optional partId or groupId scope and includeDescendants; status, result and cancel require jobId. offset pages result items.",
            continuation: "For result pages, pass nextOffset as offset until nextOffset is null. Job state, completed and total describe progress; terminal errors are returned in error.",
            notes: &[
                "Jobs are bounded and do not replay a completed mutation. Use status to reconcile progress and result to retrieve completed items.",
            ],
            paginated: false,
            projection: None,
        },
        "simplify-preview" => ReferenceQueryMeta {
            title: "Preview coplanar simplify savings for a scope",
            units: "All counts are integers; savedTriangles = before.triangles - after.triangles (negative when increasing); scopePartCount is the exact full-scope part count in batched mode.",
            scope: "Scoped like parts/faces (omit both ids whole scene, partId one part, groupId direct children with includeDescendants:true folding descendants). Default mode classifies at most 512 scoped parts or rejects simplify-scope-too-large; batched:true traverses any scope size in 64-part batches with page-local totals and exact scopePartCount. Rows are in document order, never ranked, with status simplifiable, skipped (skipReason locked, hidden, nonuniform-material, nonuniform-appearance or unsupported) or unchanged.",
            continuation: "Reuse nextCursor verbatim as cursor with the same scope and batched value until nextCursor is null; cursors are pinned to revision. batched continuations require an opaque cursor.token pinning revision, query and project identity (changed query rejects invalid-arguments, project/revision mismatch stale-revision); ordinary cursors reject token. Pages hold at most 64 rows and 4000 UTF-8 bytes.",
            notes: &[
                "Read-only; never mutates, deletes or simplifies. Echo the returned revision as previewRevision on simplify-parts; the apply keeps its own 512-part cap and re-derives classification.",
                "Default totals cover the full non-skipped scope on every page; batched totals cover only returned page rows (sum across pages). skipReasonCounts appears when skippedCount > 0 and explains zero predicted savings alongside unchangedCount.",
            ],
            paginated: true,
            projection: None,
        },
        "pack-preview" => ReferenceQueryMeta {
            title: "Preview paint-sheet packing for a scope",
            units: "solidIslandSize, gutter, width, height, usedWidth, usedHeight are sheet pixels; usedArea and sheetArea are square pixels; maxAxis/maxPixels are planner limits; counts are integers.",
            scope: "Scoped like parts/faces; at most 512 scoped parts or rejects pack-scope-too-large. solidIslandSize is an integer 2..256 (default 32); gutter is an integer 0..8 (default 1). status is ready, blocked, overflow, unsupported-uv or no-scope; per-part status is eligible or skipped with skipReason hidden, locked, linked-instance or layout-locked.",
            continuation: "Reuse nextCursor verbatim as cursor with the same scope and options until nextCursor is null; cursors are pinned to revision. rows page at most 64 rows and 4000 UTF-8 bytes; sheet, affected, required, blockedTextureIds, options and status cover the full scope on every page.",
            notes: &[
                "Read-only; no sheet pixels are allocated and revision/selection/undo history never move. Echo the returned revision as previewRevision on pack-parts.",
                "affected id lists are capped at 512 with exact counts and a truncated flag; blockedTextureIds is sorted.",
            ],
            paginated: true,
            projection: None,
        },
        "delete-group-preview" => ReferenceQueryMeta {
            title: "Preview deleting one group subtree",
            units: "Counts are integers (groups, parts, faces, owned textures, unique clips, removed tracks, authored keys); no geometry units.",
            scope: "One existing group named by required groupId; unknown groups reject unknown-group. subtree false or omitted mirrors the empty-only delete-group default and reports a group-not-empty blocker for a populated group; subtree true inventories the entire descendant subtree. lockedNodeIds is bounded to 64 with exact lockedNodeCount; deletable is true only with no blockers and no locks.",
            continuation: "Not paginated; no cursor.",
            notes: &[
                "Read-only; never mutates the document, revision, selection or undo history. Echo the returned revision as previewRevision on a subtree delete-group.",
                "blocker codes: group-not-empty, keyed-target, delete-group-rig-member, linked-instance, part-locked.",
            ],
            paginated: false,
            projection: None,
        },
        "socket-fit" => ReferenceQueryMeta {
            title: "Preview mating a moving socket assembly to a target socket",
            units: "distanceM and residual are meters; angleDegrees is degrees 0..180; rollDegrees is degrees; offset and plan.position are meters (offset in target socket local axes); span values are authored spanM in meters with difference moving minus target or null; plan.rotation is XYZW quaternion and scale is unitless.",
            scope: "Required stored ids: movingRootId (part or group moving assembly), movingSocketId (validated extras.socket group inside movingRootId), targetSocketId (validated extras.socket group outside the moving subtree). Roles must mate: mount/hitch pair or placement/ground-contact with the same role. Socket local +Y is the mating axis; frames mate anti-parallel; rollDegrees 0 aligns +X; offset clears in target socket axes. Keyed frames reject animated-target; locked moving assembly rejects part-locked; mirrored/sheared/singular frames reject transform-not-representable.",
            continuation: "Not paginated; no cursor.",
            notes: &[
                "Read-only; never mutates the document, revision, selection or undo history. Echo the returned revision as fitRevision on snap-sockets.",
                "Failure results still carry kind socket-fit and the current revision, with ok:false and code/field/message; success carries ok:true, changed and the verified residual.",
            ],
            paginated: false,
            projection: None,
        },
        "primitive-segments-preview" => ReferenceQueryMeta {
            title: "Preview round-primitive radial segment changes",
            units: "segments is the target radial segment enum 8, 16 or 32; polygon/triangle/vertex counts are integers; savedTriangles is the difference (negative when increasing); scopePartCount is exact in batched mode.",
            scope: "Same scope rules as simplify-preview: omit both ids whole scene, partId one part, groupId direct children with includeDescendants:true folding descendants. Rows in document order with status eligible, skipped (skipReason hidden, locked, mapped-paint, nonuniform-material, painted-mesh, nonuniform-appearance, unsupported-kind, edited-mesh or segments-out-of-range) or unchanged, primitiveKind and currentSegments when recognized. Default mode caps at 512 scoped parts or rejects primitive-segments-scope-too-large; batched:true traverses any scope size in 64-part batches.",
            continuation: "Reuse nextCursor verbatim as cursor with the same scope, segments and batched value until nextCursor is null; cursors are pinned to revision. batched continuations require a cursor.token pinning revision, query and project identity (changed query rejects invalid-arguments, project/revision mismatch stale-revision); ordinary cursors reject token. Pages hold at most 64 rows and 4000 UTF-8 bytes.",
            notes: &[
                "Read-only; never mutates/deletes. Echo the returned revision as previewRevision on set-primitive-segments; the apply keeps its 512-part cap and re-derives classification.",
                "Default totals cover the full scope on every page; batched totals cover only page rows. skipReasonCounts appears when skippedCount > 0 to separate skipped geometry from unchangedCount.",
            ],
            paginated: true,
            projection: None,
        },
        "export-budget" => ReferenceQueryMeta {
            title: "Count decoded model-only export budget",
            units: "primitives is a surface cost proxy, not measured draw calls; triangles/mesh/texture/material counts are integers; textureBytes is the sum of width*height*4 (unencoded RGBA bytes) over used textures.",
            scope: "Whole committed document; exact query {kind:\"export-budget\"} only with no scope, cursor or extra fields.",
            continuation: "Not paginated; no cursor.",
            notes: &[
                "Counts equal the decoded model-only GLB; unreferenced textures are excluded. Read-only.",
            ],
            paginated: false,
            projection: None,
        },
        "viewport-stats" => ReferenceQueryMeta {
            title: "Read the last completed live viewport frame receipt",
            units: "calls counts WebGL draw submissions (not FPS and not export-budget primitives); triangles/lines/points follow renderer.info.render semantics; viewport dimensions are CSS pixels plus device pixel ratio and drawing-buffer pixels; camera pose positions/targets are world meters; timestamp is epoch milliseconds; revision/generation are host integers.",
            scope: "Whole live viewport; optional playbackWindowMs (250..5000) adds monotonic completed frame intervals, no scope or cursor. status is observed, stale, transient, context-lost or unavailable; reason names the cause (revision-changed, generation-changed, revision-and-generation-changed, no-completed-render, webgl-context-lost, host-hook-omitted, viewport-unavailable or renderer-unavailable). receipt is the immutable last completed frame (frame number, timestamp, revision, generation, viewport CSS/pixel dimensions, camera identity and pose, animation clipId/frame or null, pass scope/coverage, calls, triangles, lines, points) and is null when none completed. stale carries receipt/current revision and generation mismatch flags.",
            continuation: "Not paginated; no cursor. One-shot read-only observation of the last completed live frame; it never forces a redraw.",
            notes: &[
                "Read-only: never changes revision, selection, playhead, history, dirty state or renderer state. Use export-budget for decoded model-only GLB counts; live submissions differ.",
                "Transient, context-lost and unavailable states fabricate no counters. WebGL context loss is explicit and restored renders publish a new receipt; stale means the committed session or lifecycle advanced before a new frame completed.",
            ],
            paginated: false,
            projection: None,
        },
        "node-metadata" => ReferenceQueryMeta {
            title: "Read one node's cloned extras metadata",
            units: "Metadata only; extras JSON is bounded to depth 8 and 16 KiB serialized; no geometry units.",
            scope: "One stored part or group named by required nodeId; unknown nodes reject unknown-node. nodeKind is part or group and name is the stored display name; extras is cloned or null when absent.",
            continuation: "Not paginated; no cursor.",
            notes: &["Read-only; exact query {kind:\"node-metadata\", nodeId} only."],
            paginated: false,
            projection: None,
        },
        "asset-check" => ReferenceQueryMeta {
            title: "Validate placement and export fit of one asset root",
            units: "Ground-contact tolerance is 1 mm; maxSpanM and footprint are meters; maxMeshes and maxSurfaces are nonnegative integers; asset profile units are meters with +Y up.",
            scope: "One existing asset root group named by required rootGroupId. Optional limits {maxSpanM>0, maxMeshes>=0, maxSurfaces>=0}. Checks needing the asset profile report skipped with an absent-metadata diagnostic when the profile is absent.",
            continuation: "Not paginated; no cursor.",
            notes: &[
                "Read-only; never edits. checks have id, pass/fail/skipped status, message, nodeIds and totalCount; diagnostics carry code/message/nodeIds.",
            ],
            paginated: false,
            projection: None,
        },
        "skin-authoring" => ReferenceQueryMeta {
            title: "Discover game-asset authoring operations and page skin summaries",
            units: "Counts are integers; rowCount is a weighted vertex-row count (rows are never returned); joints are sorted binding names; frame/endFrame are clip frames at 24 fps.",
            scope: "Optional exact partId or groupId scope (mutually exclusive; includeDescendants expands a group), optional clipId sample of track/key counts, and a capability profile (full, limited or legacy; default full). Operations report availability for the document state and profile; legacy profiles get discovery and clip sample only. No filesystem path fields exist; mutations ride the existing revision-pinned edit batches and planner edits, one commit per accepted action.",
            continuation: "Reuse nextCursor verbatim as cursor with the same scope fields until nextCursor is null; cursors are pinned to revision and reject stale-revision. Pages hold at most 64 part rows.",
            notes: &[
                "Read-only; never edits and never returns per-vertex weight rows or vertex positions.",
                "Unknown part/group/clip ids reject unknown-part, unknown-group or unknown-clip; a cancelled or stale summary returns no partial page.",
            ],
            paginated: true,
            projection: None,
        },
        "cinematic-bindings" => ReferenceQueryMeta {
            title: "Resolve cinematic subjects and targets from modlerCinematic annotations",
            units: "Counts are integers; frame is a clip frame at 24 fps when a cue resolves to a marker; material ids are stable material ids and reasons are stable match tokens (role-match, owner-match, target-match, cue-match, semantic-id-match, explicit-node-id, annotated).",
            scope: "Optional exact role, ownerId, targetId, cueId or semanticId filters (AND), optional sequenceId clip scoping cue resolution, and explicit nodeId/nodeIds subjects visible even without annotations. Rows carry claimed links plus resolved owner/targets, unresolved and duplicate references, cue resolution, cycle and ambiguity evidence, animated-state disagreements, and affected material consumers. Annotations are inert data; stable ids in rows determine later writes.",
            continuation: "Reuse nextCursor verbatim as cursor with the same filters until nextCursor is null; cursors and expectedRevision are pinned to the session revision and reject stale-revision. Pages hold at most 64 rows.",
            notes: &[
                "Read-only; never edits, executes annotation text, or treats names/labels/prose outside modlerCinematic as bindings.",
                "Unknown explicit nodes reject unknown-node and an unknown sequenceId rejects unknown-clip; invalid annotations are reported per row (valid:false) and never produce a write set.",
            ],
            paginated: true,
            projection: None,
        },
        "cinematic-plan" => ReferenceQueryMeta {
            title: "Plan, inspect, reconcile or execute a bounded cinematic operation",
            units: "Frames are clip frames at 24 fps unless the clip authors another rate; counts are integers; handle and digest are opaque plan pins (digest is 16 lowercase hex); plan status is ready, blocked or oversized with measured costs (commandCount, keyCount, laneCount, materialCount).",
            scope: "Actions: plan (compile generation+revision+sequenceId+operation+version+range+explicit A1 targets+typed params into a short-lived handle and bounded diff; defaults resolve once), catalog (registry availability), status/cancel/reconcile by handle, and execute (lease-gated sequence-director dispatch applying the pinned plan as one native batch and one undo step). Reconcile decides uncertain acknowledgements from lane ground truth before any retry; cancel is closed for uncertain plans. Oversized plans return explicit split points (material-axis, or frame-axis when values per material exceed the batch cap) instead of partial writes.",
            continuation: "Plans pin generation and revision; a stale plan rejects stale-revision/stale-generation for fresh inspection and is never replayed. Handles are short-lived in-memory records (bounded store, generation-purged); replan from a fresh cinematic-bindings resolution after expiry.",
            notes: &[
                "Execute accepts only handle/digest/generation pins: raw commands, chunks and caller-supplied role text are denied; the executing role binds from the writer lease principal (sequence-director) in the helper and desktop router.",
                "Unknown operations reject operation-unavailable until their recipe lands; unavailable catalog rows advertise honestly. A role may propose out-of-scope work (the diff marks the owning role) but cannot execute denied targets.",
            ],
            paginated: false,
            projection: None,
        },
        "cinematic-records" => ReferenceQueryMeta {
            title: "Page persisted cinematic records (routes, constraints, rigs)",
            units: "Frames are clip frames at the owning clip rate; counts are integers; ownedChannels lists rig channel names (position, aim, lens, shift, secondary).",
            scope: "Whole project persisted records in kind order (routes, then constraints, then rigs), each sorted by id ascending: route name/closed/space/parent/anchorCount/distance-curve presence, constraint subject/clip scope/enabled/route/attitude, rig camera/clip scope/profile/range/enabled/owned channels. Read-only summaries; author records with create-bezier-route, create-path-constraint and create-camera-rig.",
            continuation: "Reuse nextCursor verbatim as cursor with the same kind until nextCursor is null; cursors are pinned to revision and reject stale-revision. Pages hold at most 64 rows and 4000 UTF-8 bytes; no limit field.",
            notes: &["No scope or field-projection fields."],
            paginated: true,
            projection: None,
        },
        "materials" => ReferenceQueryMeta {
            title: "Page named materials with effective appearance",
            units: "color is [r,g,b,a] and emissive/mapTint are RGB sRGB byte triples 0..255; metallic, roughness, alphaCutoff and emissiveStrength are unitless; counts are integers.",
            scope: "Whole project named materials sorted by id ascending; effective flags resolve over material defaults (unlit, emissive, emissiveStrength, mapTint, alphaMode, alphaCutoff, metallic, roughness, doubleSided) plus faceCount and partCount usage.",
            continuation: "Reuse nextCursor verbatim as cursor with the same kind until nextCursor is null; cursors are pinned to revision and reject stale-revision. Pages hold at most 64 rows and 4000 UTF-8 bytes; no limit field.",
            notes: &["No scope or field-projection fields."],
            paginated: true,
            projection: None,
        },
        "relief-pages" => ReferenceQueryMeta {
            title: "Page paint-page relief summaries",
            units: "width/height are pixels; enabled/strength are null when flat; authoredBytes is stored PNG byte length; runtimeNormalBytes is width*height*4 decoded RGBA bytes when lit else 0; colorBytes is width*height*4; counts are integers.",
            scope: "Whole project textures in document order; no pixel or PNG payloads are returned. sourceKind is none, height or png; referencedPartCount/referencedFaceCount count mapped faces.",
            continuation: "Reuse nextCursor verbatim as cursor with the same kind until nextCursor is null; cursors are pinned to revision and reject stale-revision. Pages hold at most 64 rows and 4000 UTF-8 bytes; totalPageCount and reliefPageCount are global on every page.",
            notes: &["No scope or field-projection fields."],
            paginated: true,
            projection: None,
        },
        "spatial" => ReferenceQueryMeta {
            title: "Read rest-pose or sampled world transforms and bounds",
            units: "Positions/pivots/axes/half-extents/bounds are meters; rotations are XYZW quaternions; parentMatrix/worldMatrix are 16 column-major numbers; determinant/scale are unitless; frame is an integer 0..clip endFrame.",
            scope: "Exactly one of nodeId (single node) or groupId (group rows). includeDescendants is group-only: it measures descendant vertices into bounds and includes descendant rows; it rejects part nodes (invalid-arguments). clipId requires frame; frame alone samples every clip (render semantics); neither samples the rest pose. Unknown or ambiguous ids reject unknown-node.",
            continuation: "Single-node mode is not paginated and rejects cursor. Group-rows mode: reuse nextCursor verbatim as cursor (spatial cursor {revision,offset,frame?,clipId?}) with the same groupId, includeDescendants, clipId and frame until nextCursor is null; replaying a cursor at another frame, clip or revision rejects stale-revision.",
            notes: &[
                "worldTrs and bounds.oriented are null with a diagnostic under shear or degeneracy; no rotation is fabricated, and axis-aligned bounds are still returned.",
                "bounds is null when the measured node set has no vertices; a bare group with includeDescendants false has null bounds.",
            ],
            paginated: true,
            projection: None,
        },
        "motion-analysis" => ReferenceQueryMeta {
            title: "Measure sampled motion bounds and moving pair clearances",
            units: "Bounds and extrema coordinates are in the requested reference frame (world when relativeTo is omitted); distances travelM, positionDeltaM, maxCornerDeltaM and all pair gaps/thresholds are world metres; counts and frames are integers. With a scaled reference frame, coordinate extents are reference-frame coordinates while distance fields remain world metres.",
            scope: "Required clipId (exact stored clip), targetIds (1-16 distinct stored part/group ids; group targets measure descendant parts) and frameRange {start,end,step} of nonnegative integer bounds inside the clip with a positive integer step, including the endpoint exactly once including a final short step. Optional relativeTo names one stored part/group whose world matrix is inverted per sampled pose to convert target mesh vertices into its frame; unknown ids reject unknown-node/unknown-clip and singular reference transforms reject invalid-arguments. Optional pairs (1-16 independent explicit {partIds:[a,b], tolerance?, clearance?} stored-part pairs) validate both ids exist as distinct stored parts, reject groups/self/duplicate pairs, and resolve nonnegative finite tolerance/clearance overrides over request-level tolerance/clearance defaults (default 0) in world metres. Each pose evaluates clip transforms once and reuses transforms across targets and pairs; pairs measure exact world surface gaps and triangle intersections through the editor distance kernel, never inferring a distance from a contact-graph absence.",
            continuation: "Not paginated; no cursor. One bounded request evaluates at most 256 poses, 250000 target vertex samples, 250000 shared triangle-pair surface checks across all pairs/frames and 12288 result row bytes (targets first, then pairs); pose/vertex/work/result caps and cancellation return status partial with measured:false, unmeasuredFrames, unmeasuredTargetIds/unmeasuredPairIds and work counts. Rerun with a narrower range, fewer targets/pairs or larger tolerances instead of assuming the remainder passed.",
            notes: &[
                "Read-only: never changes document, revision, selection, playhead, undo history or dirty state; sampled integer frames are finite evidence and never prove between-sample motion, continuous collision absence or volume containment. Report stale revision/generation/document replacement as stale-revision.",
                "targets rows report sampled union bounds, per-axis min/max extrema with the first attaining frame, first/last endpoint closure bounds/positions and deltas, travelM, measured frame/vertex counts and measured flags; sampling states integerFramesOnly, betweenSamplesMeasured:false and volumeContainmentMeasured:false.",
                "pairs rows report pairId/partIds, resolved toleranceM/clearanceM, worstFrame/minGapM and worstFrameFindings plus separate surfaceIntersection (exact triangle hit point), designedContact (gap <= tolerance), clearanceViolation (non-contact gap < clearance) and penetration (AABB-overlap least-axis candidate, not a volume proof). boundsOverlap with null surfaceIntersection sets containmentCaveat: aabb-overlap-without-surface-intersection-does-not-exclude-containment. Conservative bounds prune frames without changing findings; prunedFrameCount and work.pairFramesPruned account for skipped exact work.",
                "work reports poseBudget 256, vertexSampleBudget 250000, resultByteBudget 12288, pairBudget 16, pairCount, surfaceCheckBudget 250000, surfaceChecks, pairFramesEvaluated, pairFramesPruned and transformEvaluations. truncation.reason is pose-budget, vertex-budget, work-budget, result-budget, no-surface or cancelled; unmeasuredFrames describes remaining requested frames and unmeasuredTargetIds/unmeasuredPairIds list rows omitted by the result-byte cap.",
            ],
            paginated: false,
            projection: None,
        },
        "solid-palette" => ReferenceQueryMeta {
            title: "Inspect eligible solid palette swatches",
            units: "Original sRGB RGBA bytes and face counts.",
            scope: "Whole scene, partId, or groupId with optional includeDescendants.",
            continuation: "Reuse nextCursor verbatim as cursor with identical scope until null.",
            notes: &["Read-only. Use original swatches for remap-solid-palette."],
            paginated: true,
            projection: None,
        },
        "surface-analysis" => ReferenceQueryMeta {
            title: "Summarize scoped paint, materials and normal-map coverage",
            units: "Area values and denominators are square meters; colors are sRGB RGBA bytes 0..255; counts are integers; sheet width/height are pixels. Opt-in evidence digests are lowercase hex SHA-256 over canonical dimensions plus decoded bytes (color: decoded RGBA; normal PNG: canonical opaque RGBA; normal height: decoded grayscale); texel statistics report exact counts and per-channel byte min/max/mean 0..255.",
            scope: "Scoped like parts/faces: omit both ids for the whole scene, partId for one part, or groupId for direct-child parts (includeDescendants:true folds descendant subgroups). Measures rest-pose world-space face areas with the shared render/review surface accounting. Separates stored face baseColor rankings (baseColors), resolved solid-color rankings over stored-solid faces after named-material override (solidColors), named/dangling material bindings (materials), resolved appearance flags (appearance: unlit, emissive, transparency, alphaMode counts, two-sided), mapped and enabled-normal-map coverage with explicit measured-area denominators, unmapped solid/missing-texture/unmapped-paintable splits, and unique referenced sheets sorted by textureId (shared sheets count once). Top color and binding lists return at most 32 rows with exact omitted counts; `sheets` pages at most 64 rows and 4000 UTF-8 bytes. Optional includeSheetEvidence:true adds paged per-row color/normal digests, stored vs effective normal enablement and stored full-sheet texel statistics plus top-level sheetEvidence caps/work/status/partial reason; visible mapped coverage stays distinct from stored sheet contents. Omitted or false keeps the legacy response unchanged. No raw texel bytes, PNG payloads or base64 are read into results; the cache holds digests/statistics only.",
            continuation: "Reuse nextCursor verbatim as cursor with the same scope until nextCursor is null; cursors are pinned to revision and reject stale-revision. Pages hold at most 64 sheet rows and 4000 UTF-8 bytes; partCount, faceCount, sheetCount, rankings, bindings, appearance and coverage cover the full scope on every page. Opt-in evidence measures page rows only within a 4194304 decoded-byte budget (color RGBA + decoded normal bytes); budget, decode failure, result-size or cancellation stops deterministically with status partial, partial:true, reason (decode-budget, decode-failed, result-budget or cancelled) and per-row unmeasured reason. Stale revision/document/generation rejects stale-revision. Evidence cache is keyed on immutable content + project generation, bounded, and cleared after edits, undo, project replacement and grant loss.",
            notes: &[
                "Read-only; never changes revision, selection, history or dirty state. Degenerate measured faces (zero world area) count in degenerateFaceCount; unmeasured faces (missing vertices or fewer than three corners) are excluded from area denominators and counted in unmeasuredFaceCount.",
                "Transparent faces use resolved alphaMode MASK/BLEND or unspecified legacy alpha below 255; explicit OPAQUE stays opaque. Emissive counts resolve a non-black triple; two-sided uses material doubleSided when explicit, else the face/legacy rule. Mapped texture alpha pixels are never read.",
                "Color and normal digests are independent: a one-pixel color repaint changes only the color digest; a normal-only edit changes only the normal digest; enablement/strength changes keep the stored-data digest stable while reporting stored enabled and effective flags. Equal decoded images with different source encodings/hashes yield equal digests. Height-layer digests cover decoded grayscale bytes, not derived tangent normals.",
                "Evidence never returns pixels, PNG bytes, base64 or binary values; digests and statistics cover the full stored sheet, not only mapped UV regions. Duplicate consumers and shared sheets count once; unmeasured rows never imply unchanged contents.",
            ],
            paginated: true,
            projection: None,
        },
        "color-consolidation-proposal" => ReferenceQueryMeta {
            title: "Propose bounded protected solid-color consolidation",
            units: "Colors are sRGB RGBA bytes 0..255; maxChannelDelta, channelDelta and maxColorShift are inclusive max |R|,|G|,|B| byte deltas; counts and faces are integers; modelCost uses the model-only export-budget counts; prospective preflight uses edit-batch-preflight accounting.",
            scope: "Scoped like surface-analysis/parts/faces: omit scope ids for the whole scene, partId for one part, or groupId for direct-child parts (includeDescendants:true folds descendant subgroups). Required maxChannelDelta is an integer 0..255. Eligible faces are opaque, unmapped, unbound, non-emissive solid faces; locked, mapped (including shared UVs), material-bound (including dangling bindings), emissive, transparent (stored alpha < 255) and explicit/resolved alphaMode faces are excluded with mutually exclusive reason counts (precedence locked, mapped, materialBound, emissive, transparent, alphaMode). Candidate colors rank by face count descending then RGBA ascending; each is a representative unless within maxChannelDelta of the nearest original representative (smallest channel distance, then representative face count descending, then RGBA ascending). Merged colors never become representatives, so there is no transitive drift. Mappings (max 64 rows, exact omitted counts), per-mapping and maximum shifts, changed parts (max 64 ids, exact count), exclusions, and prospective per-face application are reported; application uses an atomic recolor-faces batch generated one command per changed representative in representative order with document-order faceIds.",
            continuation: "Not paginated; no cursor. Selector overflow beyond 4096 faceIds or more than 64 commands returns status blocked with blockers and no batch. A ready result includes batch {dslVersion, baseRevision, previewDigest, commands} and proposalDigest equal to previewDigest; apply that exact batch through apply_edits with previewDigest. A stale baseRevision, changed command or changed project generation rejects unchanged (stale-revision/digest-mismatch); re-query after any edit or history movement. Read-only queries never change revision, selection, history or dirty state.",
            notes: &[
                "Shading flags (flat vs smooth), baseColor alpha and every protected face record stay unchanged; only eligible candidate faces listed in the batch are recolored. Protected faces are never silently quantized.",
                "Representative selection is deterministic and count-first with fixed RGBA/distance tie breaks; merged colors never chain-merge through a representative, so each original color resolves against original chosen representatives only.",
                "status is noop when no eligible face changes (batch, proposalDigest and prospective are null), blocked when the generated plan overflows selector/batch/schema/planner limits (blockers list issues, no partial plan), and ready with prospective preflight and before/after modelCost (meshes, primitives, triangles, materials, textures, textureBytes).",
            ],
            paginated: false,
            projection: None,
        },
        "cameras" => ReferenceQueryMeta {
            title: "Page saved named cameras",
            units: "position/target/up are world-space meters; fovDegrees is degrees >0 and <180; orthoHeight is meters; near/far are manual clip distances in meters (positive, near < far); shift is a normalized framing shift in full frame widths (x) and heights (y), positive moving the subject right/up; lens and shift fields are null when inapplicable or absent.",
            scope: "Whole project saved camera records in stable order; optional cameraId scopes the page to one exact saved camera (unknown-camera when missing); a fresh project returns an empty page. Each row reports id, name, position, target, up, projection (perspective or orthographic), fovDegrees/orthoHeight, isDefault (startup presentation.defaultCameraId match; false until designated), isOutput (explicit presentation.outputCameraId match), locked (authored FL8.4 lock), shift ({x,y} or null) and near/far (numbers or null).",
            continuation: "Reuse nextCursor verbatim as cursor with the same kind and cameraId scope until nextCursor is null; cursors are pinned to revision and reject stale-revision when expired.",
            notes: &["cameraId scopes to one saved camera; field projection is not supported. isOutput mirrors presentation.outputCameraId independently of isDefault; locked protects replacement/removal/shot edits with camera-locked until an explicit replace with locked:false; shift and paired manual near/far match render_scene, GIF and shared shot optics."],
            paginated: true,
            projection: None,
        },
        "camera-keys" => ReferenceQueryMeta {
            title: "Inspect one camera binding, key lane and sampled pose",
            units: "eye/rotation/focus/target/up/shift are in the named coordinate space (world meters for world, or declared attachment space for binding); focus and orthoHeight are meters; fovDegrees is degrees; hold is frames; frame is an integer 0..clip endFrame.",
            scope: "Required cameraId names an existing saved camera (unknown-camera). Optional clipId names a committed clip (unknown-clip) whose cameraTracks lane for this camera is paged; omitted clipId returns no key rows. Optional frame requires clipId and resolves the sampled world pose through the shared camera lane and node binding sampler (invalid-arguments when outside the clip). coordinateSpace is binding when the camera has an attachment binding and world otherwise; each item row carries cameraId, clipId, frame, coordinateSpace, eye, rotation, focus, fovDegrees/orthoHeight, shift, hold and easing. keySelection lists the page cameraId/clipId/frames, binding clones the stored attachment/aim offsets and spaces or null, and sampled reports source keys/record, coordinateSpace world and eye/rotation/target/up/focus/lens/shift or null.",
            continuation: "Reuse nextCursor verbatim as cursor with the same cameraId, clipId and frame until nextCursor is null; cursors are pinned to revision and reject stale-revision. Pages hold at most 64 key rows; keySelection covers only the returned page.",
            notes: &[
                "Read-only; never mutates camera records, clip lanes, model tracks or undo history. Sampled poses resolve node poses first, then camera keys, attachment, aim/roll and lens.",
                "coordinateSpace reports the stored key space (binding only for attachment-bound cameras); sampled is always resolved world space. Model tracks and scene objects are untouched.",
            ],
            paginated: true,
            projection: None,
        },
        "screen-layout" => ReferenceQueryMeta {
            title: "Measure normalized screen rectangles for explicit nodes",
            units: "rect values are normalized 0..1 with a top-left origin (x/y top-left of rect, width/height fractions of sampleSize); sampleSize width/height are integer pixels 16..1024 (default 512); fovDegrees is degrees; orthoHeight and camera/world positions are meters.",
            scope: "Required nodeIds: 1..64 distinct existing part/group ids. Exactly one cameraId (saved camera) xor camera {position, target, up?, projection?, fovDegrees?, orthoHeight?}; perspective uses fovDegrees 0..180, orthographic uses orthoHeight>0 and rejects fovDegrees. Optional clipId+frame sampling: clipId requires frame; frame alone samples every clip; neither samples the rest pose. Behind-camera nodes return rect null; nodes crossing the frustum report clipped true.",
            continuation: "Not paginated; no cursor.",
            notes: &["Read-only; triangles clip in homogeneous space. Missing/unknown cameras reject unknown-camera."],
            paginated: false,
            projection: None,
        },
        "target-preview" => ReferenceQueryMeta {
            title: "Preview two-bone target keys",
            units: "Integer clip frames at 24 fps, positions in meters and angular errors in degrees.",
            scope: "Preview a direct root, joint and tip chain over at most 121 inclusive frames. A null target plants the initial world point. Target and pole use world space, offset and aim axis use tip space, direction uses world space.",
            continuation: "Not paginated. Pin baseRevision again after a change.",
            notes: &["Read-only. Preview commands are ordinary set-key edits. Use the same baseRevision and at most 64 commands per chunk in one batch."],
            paginated: false,
            projection: None,
        },
        "saved-poses" => ReferenceQueryMeta {
            title: "List saved gestures",
            units: "Integer clip frames at 24 fps, positions in meters and angular errors in degrees.",
            scope: "Read the saved pose library with pose IDs, namespaces and shared rig bindings. No active clip needed.",
            continuation: "Not paginated. Pin baseRevision again after a change.",
            notes: &["Read-only. Preview commands are ordinary set-key edits. Use the same baseRevision and at most 64 commands per chunk in one batch."],
            paginated: false,
            projection: None,
        },
        "pose-preview" => ReferenceQueryMeta {
            title: "Preview a saved gesture",
            units: "Integer clip frames at 24 fps, positions in meters and angular errors in degrees.",
            scope: "Resolve a stored pose against compatible shared controls for one clip frame. Supply explicit counterpart bindings to mirror.",
            continuation: "Not paginated. Pin baseRevision again after a change.",
            notes: &["Read-only. Preview commands are ordinary set-key edits. Use the same baseRevision and at most 64 commands per chunk in one batch."],
            paginated: false,
            projection: None,
        },
        "shot-plan" => ReferenceQueryMeta {
            title: "Plan a bounded shot comparison sheet read-only",
            units: "gate/sheet/cell dimensions are pixels (cell 16..1024, composite sides <=1024); source frames and timing ticks are integer authored frames at 24 fps; durationSeconds is output seconds after speed scaling and GIF centisecond quantization; matrices are column-major 16-number view/projection matrices; coverage counts are integers.",
            scope: "Optional clearance {subjectIds, safeInset?} requires baseRevision and a single saved camera or sequence. Reports per-edge margins over the full displayed schedule. Required clipId (committed clip driving the output clock and default cell sampling) and views: 1..9 ordered cells, each exactly one preset view, saved cameraId or sequence source {kind:\"sequence\"} plus optional frame, per-cell clipId (requires frame) and animated:true (cameraId + frame + clip lane). Sequence cells select the clip cameraCuts last cut at or before the cell frame and validate the cut lane against saved cameras; explicit cameraId cells ignore cuts. Optional width/height (16..1024 default 512), columns, fit controls for view cells (projection/fovDegrees/cameraMode/padding/zoom/targetPartIds/targetGroupIds), and output-clock fields repeat/frameStep/fps/startFrame/endFrame/speed/direction/background/paletteBudget/dither/alphaPolicy. Optional baseRevision rejects stale-revision. Missing/unknown cameras, missing/empty/invalid cuts, missing clips, out-of-range frames, conflicting fit/camera combinations and oversized sheets reject before any work.",
            continuation: "Not paginated; no cursor. One-shot read-only plan; rerun after any edit or history movement. rendered previews use the same cell request shape through render_scene or compact render_preview.",
            notes: &[
                "Read-only: never allocates WebGL/PNG pixels, writes files or media, or changes revision, selection, viewport, playhead, dirty state or Undo history.",
                "Reuses the shared output clock (gifPlan), contact-sheet parser/layout and shot camera resolver; matrices match rendered sheet cells for the same request. Coverage compares rendered cell source frames and clip identity with the top-level clip and its scheduled samples; mismatched-clip cells are unmatched and never cover scheduled samples, and coverage never infers visibility, appearance or motion for unsampled frames.",
                "Returned settings are normalized dialog settings (dimensions, background, repeat, frameStep/fps/effectiveFps, range, speed, direction, paletteBudget/paletteColors, dither, alphaPolicy, frameCount, duration, filename); no file write or external process is implicit.",
            ],
            paginated: false,
            projection: None,
        },
        "shot-analysis" => ReferenceQueryMeta {
            title: "Analyze framing and motion across shot boundaries without rendering",
            units: "gate/sample bounds/edge clearance/projected drift in pixels (gate 1..1024); subject and camera speeds in meters/second, acceleration in meters/second^2, angular rates in degrees/second, camera travel in meters; frames and coverage/vertex counts are integers.",
            scope: "Required clipId and 1..16 distinct subjectIds (stored part/group ids); optional baseRevision/expectedRevision pin the caller's revision and reject stale-revision. source selects fit, sequence, saved cameraId (animated?) or a viewport pose; omitted uses sequence when the clip has camera cuts, else fit (which reports samples unavailable, never a pass). Output-clock fields repeat/frameStep/fps/startFrame/endFrame/speed/direction follow the shared GIF schedule; maxSamples (1..1024, default 128), maxVertexSamples, safeInset [0,0.5), thresholds, deliberateExceptions, deliberateCropSubjectIds, caller beats and extra cuts are bounded. Hidden part ids come from host view state, never wire input.",
            continuation: "Reuse nextCursor verbatim as cursor with the same kind, clipId, subjectIds and other analysis fields until nextCursor is null. Cursors are pinned to revision and reject stale-revision; cursor pages sample rows at the inspection page cap while coverage, derivatives, findings and beats stay whole.",
            notes: &[
                "Read-only and render-free: never allocates WebGL/PNG pixels, writes files or media, or changes revision, selection, playhead, dirty state or Undo history.",
                "Verdict order is fail > unknown > sampled-pass; a sampled pass makes no claim about unseen frames, missing coverage can never pass, and bounds never establish occlusion.",
                "Derivatives split at authored cuts and use elapsed display time; pairs spanning omitted outputs are interval averages and never produce jump findings. Cancellation and moved revisions discard the run rather than returning partial results.",
            ],
            paginated: true,
            projection: None,
        },
        "instances" => ReferenceQueryMeta {
            title: "Page linked instances",
            units: "nodeCount/faceCount/paintOverrideCount are integer counts; no geometry units are returned.",
            scope: "Whole project linked-instance records sorted by copyRootId: sourceGroupId, current/stale/broken status against the stored source signature, correspondence counts, paint override counts and sorted override source part ids.",
            continuation: "Reuse nextCursor verbatim as cursor with the same kind until nextCursor is null; cursors are pinned to revision and reject stale-revision. Pages hold at most 64 rows and 4000 UTF-8 bytes.",
            notes: &["No scope or field-projection fields."],
            paginated: true,
            projection: None,
        },
        "lighting" => ReferenceQueryMeta {
            title: "Read authored and effective lighting",
            units: "Colours are sRGB byte triples 0..255; intensities/strength/ambientFloor are unitless; direction is normalized in the selected space; grain cellPx is pixels, strength 0..1, bands integer 2..16.",
            scope: "Whole project; exact query {kind:\"lighting\"} only with no scope, cursor or extra fields. authored is present-only cloned stored lighting; effective resolves legacy defaults (enabled true, grain null, space world, white ambient x0 with ambientFloor 0.24, directional white x1, glow false).",
            continuation: "Not paginated; no cursor.",
            notes: &["Reply is bounded by the authored light list (at most eight point lights) and independent of geometry size."],
            paginated: false,
            projection: None,
        },
        "bulk-edit-preview" => ReferenceQueryMeta {
            title: "Preview a filtered bulk part scope before editing",
            units: "Counts are integers (partCount, faceCount, mappedFaceCount, hidden/locked totals); no geometry units.",
            scope: "Required scope: exactly one of partIds (1..256 unique stored ids) or groupId, with includeDescendants only alongside groupId and an optional case-sensitive nameFilter {kind: exact|prefix|suffix|contains, value 1..120}. Matches resolve in document order; unknown ids reject unknown-part, unknown groups unknown-group, and more than 256 matches part-scope-too-large. Hidden/locked flags come from host view state.",
            continuation: "Not paginated; no cursor. partIds, hiddenPartIds and lockedPartIds are each capped at 64 with exact partCount/hiddenPartCount/lockedPartCount.",
            notes: &[
                "Read-only; never mutates the document, revision, selection or undo history. Echo the returned revision as previewRevision on bulk-edit-parts.",
                "mappedFaceCount counts matched mapped faces that a set-part recolor would skip.",
            ],
            paginated: false,
            projection: None,
        },
        "edit-batch-preflight" => ReferenceQueryMeta {
            title: "Validate and plan an edit batch without writing",
            units: "Counts are integers (parts/groups/faces/vertices/clips/textures/materials/cameras); textureBytes is decoded RGBA bytes width*height*4 over all textures; expansion.work = generatedParts+generatedFaces+generatedVertices; modifierWork is cumulative planner work units.",
            scope: "Read-only query against the current committed revision: baseRevision must equal the current revision (an older value returns complete:false code stale-revision with the current revision and no issues). Exactly one of commands (legacy batch, 1..64) or chunks (transaction, 1..4 chunks of 1..64 commands sharing one revision pin, working document and aggregate budgets). Command shape is deferred to the same validator/planner as apply, so issues keep paths commands[i]... or chunks[c].commands[j]... with the global command index. Planning runs on a discarded working document; busy editor returns editor-busy; worker-only weld-parts returns complete:false with an unsupported list carrying the chunk path. Never mutates the document, revision, selection, caches, undo history or dirty state.",
            continuation: "Not paginated; no cursor. One-shot preview; rerun after any revision change.",
            notes: &[
                "This is an inspect_scene read-only query, not a write envelope: the query has kind:\"edit-batch-preflight\", baseRevision and commands/chunks, with no dslVersion or label. To apply after complete:true, send the unchanged commands or chunks in an apply_edits envelope {dslVersion:1, baseRevision, commands|chunks} pinned to the same unchanged revision. Do not pass the preflight query object to apply_edits and do not add dslVersion/label to the query.",
                "If the revision changed after preflight, reinspect and re-preflight instead of replaying. On success complete:true reports limits, before/planned counts, expansion, modifierWork and affected totals; on failure complete:false returns the exact apply issues and code.",
            ],
            paginated: false,
            projection: None,
        },
        "weld-preview" => ReferenceQueryMeta {
            title: "Preview weld consequences through the desktop worker",
            units: "Geometry counts are integer parts/faces/triangles (fan-equivalent max(0, vertexCount-2) per face)/vertices; id lists are capped at 64 with exact part counts and idListsTruncated; material record counts are integers; animation counts are integers.",
            scope: "One pinned weld-parts command in `command` {type:\"weld-parts\", partIds, destinationId} against baseRevision (must equal the current revision; otherwise status blocked code stale-revision). Runs the same asynchronous desktop worker candidate path as apply_edits with selection, lock, visibility, sibling, keyed, solid, exterior and paint-bake checks, then discards the candidate. Ready previews report impact: removed/retained part and source texture ids, added texture ids, before/after geometry, paint mapping counts (solidFaceCount, textureFaceCount, bakedFaceCount), face material assignment changes and material record counts, relief conflicts/preserved normal-map texture ids, and affected animation/keys. Blocked previews omit impact and return blockers with native planner/worker issue codes and paths (including keyed-target, part-locked, ineligible-weld, paint-allocation-failed for unsupported relief, weld-cancelled, weld-timeout).",
            continuation: "Not paginated; no cursor. One-shot read-only preview; apply requires a separate explicit apply_edits request with full validation.",
            notes: &[
                "Read-only: never mutates the document, revision, selection, caches, undo history or dirty state and never clears relief or keys. Synchronous transports reject with worker-unavailable; cancellation, project replacement and stale guards publish no predictions.",
                "Blocked previews intentionally omit unavailable impact predictions; fix the native blocker and re-preview rather than expecting partial estimates.",
            ],
            paginated: false,
            projection: None,
        },
        _ => return None,
    };
    Some(meta)
}

/// Derive a continuation query from the original query by replacing only
/// `cursor`. Paging must never change scope, element, anchors, thresholds or
/// sampled pose, or the second page inspects different data.
fn reference_query_next_page(query: &Value, cursor: Value) -> Value {
    let mut next = query
        .as_object()
        .cloned()
        .expect("reference query must be an object");
    next.insert("cursor".to_owned(), cursor);
    Value::Object(next)
}

fn reference_query_paging(note: &str, query: &Value) -> Value {
    json!({
        "note": note,
        "nextQuery": reference_query_next_page(
            query,
            json!({ "revision": 3, "offset": 64 }),
        ),
    })
}

/// Worked examples per recipe come from the shared fixture validated by both
/// the Rust contract tests and the real TypeScript query parser.
fn reference_query_example(
    kind: &str,
    examples: &Map<String, Value>,
    meta: &ReferenceQueryMeta,
) -> Option<Value> {
    let source = examples.get(kind)?.as_object()?;
    let query = source.get("query")?.clone();
    let mut example = Map::new();
    example.insert("query".to_owned(), query.clone());
    if let Some(result) = source.get("result") {
        example.insert("result".to_owned(), result.clone());
    }
    if meta.paginated {
        example.insert(
            "paging".to_owned(),
            reference_query_paging(meta.continuation, &query),
        );
    }
    Some(Value::Object(example))
}

/// Compact summary of one query-variant property schema: the raw schema
/// with any description reduced to its first sentence.
fn reference_query_field_summary(schema: &Value) -> Value {
    let mut summary = schema.clone();
    if let Some(description) = schema["description"].as_str() {
        summary["description"] = json!(reference_purpose(description));
    }
    summary
}

/// Viewport/query conventions shared by every inspection recipe.
fn reference_query_conventions() -> Value {
    json!({
        "units": "meters",
        "up": "+Y",
        "front": "+Z",
        "quaternionOrder": "XYZW",
        "matrices": "column-major 16 numbers",
        "colors": "sRGB bytes; RGBA or RGB triples 0..255",
        "frameRateFps": 24,
        "pagination": "There is no limit field. List pages hold at most 64 rows and 4000 UTF-8 bytes. Reuse each returned nextCursor verbatim as cursor with the same query fields; ordinary cursors are revision-pinned and reject stale-revision.",
    })
}

/// Serve `topic=query`: a bounded paged discovery list of every advertised
/// `inspect_scene` query kind, or one kind's complete recipe (required and
/// optional fields, schema field summaries, resolved definitions, projection
/// allowlist, result fields, units/scope/continuation rules and a validated
/// example). Offline and bounded; unknown shapes never echo request text.
fn modeling_reference_query(
    arguments: &Map<String, Value>,
    profile: CatalogProfile,
    role: Option<specialist::SpecialistRole>,
) -> Result<Value, Value> {
    let invalid = || {
        json!({
            "code": "invalid-arguments",
            "message": REFERENCE_INVALID_ARGUMENTS,
        })
    };
    let invalid_cursor = || {
        json!({
            "code": "invalid-arguments",
            "message": REFERENCE_CURSOR_INVALID,
        })
    };
    let topic_valid = matches!(
        arguments.get("topic"),
        Some(Value::String(topic)) if topic == REFERENCE_TOPIC_QUERY
    );
    if !topic_valid {
        return Err(invalid());
    }

    let catalog: Value =
        serde_json::from_str(SCENE_TOOLS_SCHEMA).expect("checked-in scene tool catalog must parse");
    let empty: Map<String, Value> = Map::new();
    let inspect = catalog["tools"]
        .as_array()
        .and_then(|tools| tools.iter().find(|tool| tool["name"] == INSPECT_SCENE))
        .expect("catalog must carry inspect_scene");
    let defs = inspect["inputSchema"]["$defs"]
        .as_object()
        .unwrap_or(&empty);
    let variant_of = |kind: &str| -> Option<Value> {
        defs.values()
            .find(|definition| definition["properties"]["kind"]["const"] == kind)
            .cloned()
    };

    let available_kinds: Vec<String> = inspect["inputSchema"]["properties"]["query"]["oneOf"]
        .as_array()
        .map(|refs| {
            refs.iter()
                .filter_map(|reference| {
                    reference["$ref"]
                        .as_str()
                        .and_then(|text| text.strip_prefix("#/$defs/"))
                })
                .filter_map(|name| defs.get(name))
                .filter_map(|definition| definition["properties"]["kind"]["const"].as_str())
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();

    let cursor_def = defs.get("inspectionCursor");
    let cursor_required: Vec<Value> = cursor_def
        .and_then(|definition| definition["required"].as_array())
        .cloned()
        .unwrap_or_default();
    let cursor_fields: Vec<Value> = cursor_def
        .and_then(|definition| definition["properties"].as_object())
        .map(|properties| {
            properties
                .keys()
                .map(|field| json!(field))
                .collect::<Vec<Value>>()
        })
        .unwrap_or_default();
    let geometry_def = variant_of("geometry").unwrap_or(Value::Null);
    let scope_fields: Vec<Value> = ["groupId", "partId", "includeDescendants"]
        .iter()
        .filter(|field| geometry_def["properties"][**field].is_object())
        .map(|field| json!(field))
        .collect();

    let examples_registry: Value = serde_json::from_str(QUERY_RECIPE_EXAMPLES)
        .expect("checked-in query recipe examples must parse");
    let examples = examples_registry["examples"]
        .as_object()
        .expect("query recipe examples must carry an examples object");

    let has_kind = arguments.contains_key("kind");
    let has_cursor = arguments.contains_key("cursor");
    let other_keys = arguments
        .keys()
        .any(|key| !matches!(key.as_str(), "topic" | "kind" | "cursor"));
    if other_keys || (has_kind && has_cursor) {
        return Err(invalid());
    }

    if has_kind {
        let kind = match arguments.get("kind") {
            Some(Value::String(kind))
                if !kind.is_empty() && kind.len() <= REFERENCE_NAME_MAX_LEN =>
            {
                kind.clone()
            }
            _ => return Err(invalid()),
        };
        let Some(variant) = variant_of(&kind) else {
            let suggestion = reference_nearest_command(&kind, &available_kinds)
                .map(Value::String)
                .unwrap_or(Value::Null);
            let response = json!({
                "ok": false,
                "code": "unknown-kind",
                "topic": REFERENCE_TOPIC_QUERY,
                "catalogVersion": REFERENCE_CATALOG_VERSION,
                "suggestion": suggestion,
                "message": REFERENCE_UNKNOWN_QUERY_KIND,
            });
            return Err(reference_attach_wrong_kind_fields(
                response, &kind, profile, "query", role,
            ));
        };
        let Some(meta) = reference_query_meta(&kind) else {
            let response = json!({
                "ok": false,
                "code": "unknown-kind",
                "topic": REFERENCE_TOPIC_QUERY,
                "catalogVersion": REFERENCE_CATALOG_VERSION,
                "suggestion": Value::Null,
                "message": REFERENCE_UNKNOWN_QUERY_KIND,
            });
            return Err(reference_attach_wrong_kind_fields(
                response, &kind, profile, "query", role,
            ));
        };
        let Some(properties) = variant["properties"].as_object() else {
            return Err(invalid());
        };
        let required_names: Vec<&str> = variant["required"]
            .as_array()
            .map(|fields| {
                fields
                    .iter()
                    .filter_map(Value::as_str)
                    .filter(|field| *field != "kind")
                    .collect()
            })
            .unwrap_or_default();
        let required: Vec<Value> = required_names.iter().map(|field| json!(field)).collect();
        let mut optional_names: Vec<&str> = properties
            .keys()
            .filter(|field| *field != "kind" && !required_names.contains(&field.as_str()))
            .map(String::as_str)
            .collect();
        optional_names.sort_unstable();
        let optional: Vec<Value> = optional_names.iter().map(|field| json!(field)).collect();
        let fields: Map<String, Value> = properties
            .iter()
            .filter(|(field, _)| *field != "kind")
            .map(|(field, schema)| (field.clone(), reference_query_field_summary(schema)))
            .collect();
        let definitions = reference_resolved_definitions(defs, &[variant.clone()]);
        let projection = meta
            .projection
            .map(|(allowed, always_returned, detail)| {
                json!({
                    "allowed": allowed,
                    "alwaysReturned": always_returned,
                    "detail": detail,
                })
            })
            .unwrap_or(Value::Null);
        let summary = variant["description"]
            .as_str()
            .map(reference_purpose)
            .unwrap_or_else(|| meta.title.to_owned());
        let Some(example) = reference_query_example(&kind, examples, &meta) else {
            return Err(invalid());
        };
        return Ok(reference_with_role_fields(
            json!({
                "ok": true,
                "topic": REFERENCE_TOPIC_QUERY,
                "catalogVersion": REFERENCE_CATALOG_VERSION,
                "kind": kind,
                "title": meta.title,
                "summary": summary,
                "required": required,
                "optional": optional,
                "fields": Value::Object(fields),
                "definitions": Value::Object(definitions),
                "projection": projection,
                "resultFields": reference_query_result_fields(&kind),
                "rules": {
                    "units": meta.units,
                    "scope": meta.scope,
                    "continuation": meta.continuation,
                    "notes": meta.notes,
                },
                "example": example,
            }),
            role,
        ));
    }

    // Discovery mode: `{topic:"query"}` or `{topic:"query", cursor}`.
    let mut rows: Vec<Value> = Vec::new();
    for kind in &available_kinds {
        let Some(variant) = variant_of(kind) else {
            continue;
        };
        let Some(meta) = reference_query_meta(kind) else {
            continue;
        };
        let properties = variant["properties"]
            .as_object()
            .cloned()
            .unwrap_or_default();
        let required_names: Vec<&str> = variant["required"]
            .as_array()
            .map(|fields| {
                fields
                    .iter()
                    .filter_map(Value::as_str)
                    .filter(|field| *field != "kind")
                    .collect()
            })
            .unwrap_or_default();
        let required: Vec<Value> = required_names.iter().map(|field| json!(field)).collect();
        let mut optional_names: Vec<&str> = properties
            .keys()
            .filter(|field| *field != "kind" && !required_names.contains(&field.as_str()))
            .map(String::as_str)
            .collect();
        optional_names.sort_unstable();
        let optional: Vec<Value> = optional_names.iter().map(|field| json!(field)).collect();
        let summary = variant["description"]
            .as_str()
            .map(reference_purpose)
            .unwrap_or_else(|| meta.title.to_owned());
        rows.push(json!({
            "kind": kind,
            "title": meta.title,
            "summary": summary,
            "required": required,
            "optional": optional,
            "paginated": meta.paginated,
            "detailLookup": { "topic": REFERENCE_TOPIC_QUERY, "kind": kind },
        }));
    }
    let fingerprint = reference_fnv1a(
        0xcbf2_9ce4_8422_2325,
        compact_json(&Value::Array(rows.clone())).as_bytes(),
    );
    let offset = match arguments.get("cursor") {
        None => 0,
        Some(Value::String(cursor))
            if !cursor.is_empty() && cursor.len() <= REFERENCE_CURSOR_MAX_LEN =>
        {
            reference_cursor_offset(cursor, REFERENCE_TOPIC_QUERY, fingerprint, rows.len())
                .ok_or_else(invalid_cursor)?
        }
        Some(_) => return Err(invalid_cursor()),
    };
    let build_page = |end: usize| {
        let page_rows: Vec<Value> = rows[offset..end].to_vec();
        let next_cursor = if end < rows.len() {
            Value::String(reference_cursor(REFERENCE_TOPIC_QUERY, end, fingerprint))
        } else {
            Value::Null
        };
        reference_with_role_fields(
            json!({
                "ok": true,
                "topic": REFERENCE_TOPIC_QUERY,
                "catalogVersion": REFERENCE_CATALOG_VERSION,
                "total": rows.len(),
                "kindCount": rows.len(),
                "availableKinds": available_kinds,
                "conventions": reference_query_conventions(),
                "cursorScope": {
                    "cursor": {
                        "required": cursor_required,
                        "fields": cursor_fields,
                    },
                    "scopeFields": scope_fields,
                    "note": "Query cursors are separate from discovery cursors. For list recipes, reuse the returned nextCursor verbatim as cursor with the same query kind and scope; cursors are pinned to the revision they were minted at. There is no limit field: page size is server-bounded (at most 64 rows and 4000 UTF-8 bytes). Pass a discovery nextCursor as cursor with topic=query and no kind.",
                },
                "recipes": page_rows,
                "nextCursor": next_cursor,
            }),
            role,
        )
    };
    let mut end = rows.len().min(offset + REFERENCE_QUERY_DISCOVERY_PAGE_ROWS);
    loop {
        let page = build_page(end);
        if compact_json(&page).len() <= REFERENCE_PAGE_MAX_BYTES || end - offset <= 1 {
            return Ok(page);
        }
        end -= 1;
    }
}

fn reference_examples_entries() -> Vec<Value> {
    let registry: Value = serde_json::from_str(MODELING_EXAMPLES_REGISTRY)
        .expect("checked-in modeling example registry must parse");
    registry["examples"]
        .as_array()
        .expect("modeling example registry must carry examples")
        .clone()
}

fn reference_examples_usage() -> Value {
    let registry: Value = serde_json::from_str(MODELING_EXAMPLES_REGISTRY)
        .expect("checked-in modeling example registry must parse");
    registry
        .get("usage")
        .and_then(Value::as_str)
        .map(|usage| json!(usage))
        .unwrap_or(Value::Null)
}

/// Serve `topic=examples`: list the validated modeling-example registry,
/// or fetch one example batch by name. Offline and bounded; unknown
/// names return a nearest canonical suggestion (or none) and never
/// echo request text.
fn modeling_reference_examples(
    arguments: &Map<String, Value>,
    profile: CatalogProfile,
    role: Option<specialist::SpecialistRole>,
) -> Result<Value, Value> {
    let invalid = || {
        json!({
            "code": "invalid-arguments",
            "message": REFERENCE_INVALID_ARGUMENTS,
        })
    };
    let keys_valid = arguments.keys().all(|key| key == "topic" || key == "name")
        && matches!(
            arguments.get("topic"),
            Some(Value::String(topic)) if topic == REFERENCE_TOPIC_EXAMPLES
        );
    if !keys_valid {
        return Err(invalid());
    }
    let all_entries = reference_examples_entries();
    let entries: Vec<Value> = match role {
        Some(role) => all_entries
            .iter()
            .filter(|entry| reference_role_allows_example(role, entry))
            .cloned()
            .collect(),
        None => all_entries,
    };
    let names: Vec<String> = entries
        .iter()
        .filter_map(|entry| entry["name"].as_str().map(str::to_owned))
        .collect();

    let requested = match arguments.get("name") {
        None => None,
        Some(Value::String(name)) if !name.is_empty() && name.len() <= REFERENCE_NAME_MAX_LEN => {
            Some(name.clone())
        }
        Some(_) => return Err(invalid()),
    };

    let Some(name) = requested else {
        let examples: Vec<Value> = entries
            .iter()
            .map(|entry| {
                json!({
                    "name": entry["name"],
                    "title": entry["title"],
                    "description": entry["description"],
                    "commandTypes": entry["commands"]
                        .as_array()
                        .map(|commands| {
                            commands
                                .iter()
                                .filter_map(|command| command["type"].as_str())
                                .collect::<Vec<_>>()
                        })
                        .unwrap_or_default(),
                })
            })
            .collect();
        return Ok(reference_with_role_fields(
            json!({
                "ok": true,
                "topic": REFERENCE_TOPIC_EXAMPLES,
                "catalogVersion": REFERENCE_CATALOG_VERSION,
                "usage": reference_examples_usage(),
                "total": examples.len(),
                "examples": examples,
            }),
            role,
        ));
    };

    let Some(entry) = entries
        .iter()
        .find(|entry| entry["name"].as_str() == Some(name.as_str()))
    else {
        let full_entries = reference_examples_entries();
        let exists_in_full = full_entries
            .iter()
            .any(|entry| entry["name"].as_str() == Some(name.as_str()));
        if exists_in_full {
            if let Some(role) = role {
                return Err(reference_role_denied(role, REFERENCE_TOPIC_EXAMPLES));
            }
        }
        let suggestion = reference_nearest_command(&name, &names)
            .map(Value::String)
            .unwrap_or(Value::Null);
        let response = json!({
            "ok": false,
            "code": "unknown-example",
            "topic": REFERENCE_TOPIC_EXAMPLES,
            "catalogVersion": REFERENCE_CATALOG_VERSION,
            "suggestion": suggestion,
            "message": REFERENCE_UNKNOWN_EXAMPLE,
        });
        return Err(reference_attach_wrong_kind_fields(
            response, &name, profile, "examples", role,
        ));
    };

    Ok(reference_with_role_fields(
        json!({
            "ok": true,
            "topic": REFERENCE_TOPIC_EXAMPLES,
            "catalogVersion": REFERENCE_CATALOG_VERSION,
            "usage": reference_examples_usage(),
            "name": entry["name"],
            "title": entry["title"],
            "description": entry["description"],
            "batch": {
                "dslVersion": 1,
                "baseRevision": 0,
                "commands": entry["commands"],
            },
        }),
        role,
    ))
}

/// MCP server implementation backed by one [`SceneTransport`].
pub struct SceneServer {
    server_name: String,
    catalog_profile: CatalogProfile,
    build_identity: BuildIdentity,
    tools: Vec<Tool>,
    transport: Arc<dyn SceneTransport>,
    specialist: Option<Arc<specialist::SpecialistHost>>,
    /// Generation-scoped in-memory comparison baselines (lowpoly-modler-2uz.3).
    pub(crate) baseline_cache: Mutex<compact_review_model::BaselineCache>,
    native_cache: Mutex<native_cache::NativeCache>,
}

impl SceneServer {
    pub fn new(transport: Arc<dyn SceneTransport>) -> Self {
        Self::with_profile(transport, DEFAULT_CATALOG_PROFILE)
    }

    pub fn with_profile(
        transport: Arc<dyn SceneTransport>,
        catalog_profile: CatalogProfile,
    ) -> Self {
        Self::with_profile_capability(
            transport,
            catalog_profile,
            generated_artifact::is_configured(),
        )
    }

    pub fn with_profile_capability(
        transport: Arc<dyn SceneTransport>,
        catalog_profile: CatalogProfile,
        generated_enabled: bool,
    ) -> Self {
        let catalog = load_catalog_for_capability(catalog_profile, generated_enabled);
        let mut identity_catalog: Value = serde_json::from_str(catalog_profile.catalog_schema())
            .expect("checked-in scene tool schema must parse for identity");
        if !generated_enabled {
            if let Some(tools) = identity_catalog
                .get_mut("tools")
                .and_then(Value::as_array_mut)
            {
                tools.retain(|tool| {
                    tool.get("name").and_then(Value::as_str) != Some(APPLY_GENERATED_COMPONENT)
                });
            }
        }
        let build_identity = build_identity_for_catalog_profile(
            active_profile(),
            catalog_profile,
            &identity_catalog,
        );
        let tools = catalog.tools.into_iter().map(ToolSpec::into_tool).collect();
        Self {
            server_name: catalog.server_name,
            catalog_profile,
            build_identity,
            tools,
            transport,
            specialist: None,
            baseline_cache: Mutex::new(compact_review_model::BaselineCache::new()),
            native_cache: Mutex::new(native_cache::NativeCache::new()),
        }
    }

    /// Replace the baseline cache clock for deterministic expiry tests.
    #[cfg(test)]
    pub(crate) fn set_baseline_clock<F>(&self, clock: F)
    where
        F: Fn() -> u64 + Send + Sync + 'static,
    {
        *self
            .baseline_cache
            .lock()
            .unwrap_or_else(|error| error.into_inner()) =
            compact_review_model::BaselineCache::with_clock(clock);
    }

    /// Enable the opt-in host-owned specialist workflow. This appends four
    /// bounded tools at runtime without changing the embedded full/compact
    /// catalogs, fingerprints or unconfigured instructions. When a role is
    /// configured on the compact profile, the compact base catalog is filtered
    /// to that role's capability matrix before the four tools are appended.
    pub fn with_specialist(mut self, host: Arc<specialist::SpecialistHost>) -> Self {
        if self.specialist.is_none() {
            self.native_cache
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .clear_all();
            if self.catalog_profile == CatalogProfile::Compact {
                if let Some(role) = host.configured_role() {
                    self.tools
                        .retain(|tool| specialist::role_allows_tool(role, tool.name.as_ref()));
                    for tool in &mut self.tools {
                        specialist::apply_role_to_tool(tool, role);
                    }
                }
            }
            self.tools.extend(specialist::opt_in_tools());
        }
        self.specialist = Some(host);
        self
    }

    /// Configured role filter active for this compact server instance.
    fn role_filter(&self) -> Option<specialist::SpecialistRole> {
        if self.catalog_profile != CatalogProfile::Compact {
            return None;
        }
        self.enforcement_role()
    }

    /// Only an explicit host role opts into restrictions. The current brief
    /// stage can change on handoff and must never determine permissions.
    fn enforcement_role(&self) -> Option<specialist::SpecialistRole> {
        self.specialist
            .as_ref()
            .and_then(|host| host.configured_role())
    }

    /// Dispatch one tool call without going through MCP framing.
    pub async fn dispatch(
        &self,
        name: &str,
        arguments: JsonObject,
    ) -> Result<CallToolResponse, McpError> {
        if let Some(role) = self.enforcement_role() {
            if let Err(denial) = specialist::validate_role_tool(role, name) {
                return Ok(specialist::role_denial_result(role, denial).into());
            }
        }
        match name {
            CAMERA_VIEW => {
                if arguments.len() != 2
                    || arguments
                        .get("baseRevision")
                        .and_then(Value::as_u64)
                        .is_none()
                    || !matches!(arguments.get("cameraId"), Some(Value::Null))
                        && !arguments
                            .get("cameraId")
                            .and_then(Value::as_str)
                            .is_some_and(|id| !id.trim().is_empty())
                {
                    return Ok(tool_error(
                        "invalid-arguments",
                        "Expected baseRevision and a saved cameraId or null to restore.",
                    )
                    .into());
                }
                Ok(match self.transport.camera_view(arguments).await {
                    Ok(value) => {
                        let failed = value.get("ok").and_then(Value::as_bool) != Some(true);
                        tool_result(value, failed)
                    }
                    Err(error) => transport_error_result(error),
                }
                .into())
            }
            INSPECT_SCENE => Ok(self.inspect_value(arguments).await.into()),
            APPLY_EDITS => Ok(self.apply_value(arguments).await.into()),
            RENDER_SCENE => Ok(self.render_value(arguments).await.into()),
            RENDER_PREVIEW if self.catalog_profile == CatalogProfile::Compact => {
                Ok(self.render_preview_value(arguments).await.into())
            }
            EXPORT_SCENE => Ok(self.export_value(arguments).await.into()),
            SAVE_PROJECT => Ok(self.save_value(arguments).await.into()),
            SNAPSHOT_PROJECT => Ok(self.snapshot_value(arguments).await.into()),
            NEW_PROJECT => Ok(self.new_value(arguments).await.into()),
            OPEN_PROJECT => Ok(self.open_value(arguments).await.into()),
            IMPORT_MODEL => Ok(self.import_value(arguments).await.into()),
            INSERT_COMPONENT => Ok(self.insert_value(arguments).await.into()),
            APPLY_GENERATED_COMPONENT => Ok(self.generated_component_value(arguments).await.into()),
            BAKE_SURFACE_NORMALS => Ok(self.bake_value(arguments).await.into()),
            ASSIGN_NORMAL_MAP => Ok(self.assign_value(arguments).await.into()),
            // Offline by construction: served from the embedded generated
            // schema without touching the transport, so it works with no
            // app running and can never trigger a recovery write.
            GET_MODELING_REFERENCE => Ok(self.modeling_reference_value(arguments).into()),
            CREATE_PART if self.catalog_profile == CatalogProfile::Compact => {
                Ok(self.create_part_value(arguments).await.into())
            }
            ASSEMBLE if self.catalog_profile == CatalogProfile::Compact => {
                Ok(self.assemble_value(arguments).await.into())
            }
            STYLE_PARTS if self.catalog_profile == CatalogProfile::Compact => {
                Ok(self.style_parts_value(arguments).await.into())
            }
            BUILD_ASSEMBLY if self.catalog_profile == CatalogProfile::Compact => {
                Ok(self.build_assembly_value(arguments).await.into())
            }
            REPEAT if self.catalog_profile == CatalogProfile::Compact => {
                Ok(self.repeat_value(arguments).await.into())
            }
            RENDER_PREVIEW if self.catalog_profile == CatalogProfile::Compact => {
                Ok(self.render_preview_value(arguments).await.into())
            }
            INSPECT_OBJECT if self.catalog_profile == CatalogProfile::Compact => Ok(
                compact_inspect_object::inspect_object_value(self, arguments)
                    .await
                    .into(),
            ),
            REVIEW_MODEL if self.catalog_profile == CatalogProfile::Compact => {
                Ok(compact_review_model::review_model_value(self, arguments)
                    .await
                    .into())
            }
            specialist::SPECIALIST_BRIEF_TOOL if self.specialist.is_some() => {
                let host = self.specialist.as_ref().expect("specialist host present");
                Ok(specialist::brief_value(host, &arguments).into())
            }
            specialist::SPECIALIST_HANDOFF_TOOL if self.specialist.is_some() => {
                let host = self.specialist.as_ref().expect("specialist host present");
                Ok(
                    specialist::handoff_tool_value(host, self.transport.as_ref(), arguments)
                        .await
                        .into(),
                )
            }
            specialist::SPECIALIST_RESUME_TOOL if self.specialist.is_some() => {
                let host = self.specialist.as_ref().expect("specialist host present");
                Ok(
                    specialist::resume_value(host, self.transport.as_ref(), arguments)
                        .await
                        .into(),
                )
            }
            specialist::SPECIALIST_REVIEW_TOOL if self.specialist.is_some() => {
                let host = self.specialist.as_ref().expect("specialist host present");
                Ok(
                    specialist::review_tool_value(host, self.transport.as_ref(), arguments)
                        .await
                        .into(),
                )
            }
            other => Err(McpError::invalid_params(
                format!("unknown tool: {other}"),
                None,
            )),
        }
    }

    fn modeling_reference_value(&self, arguments: JsonObject) -> CallToolResult {
        let cache_key = compact_json(&Value::Object(arguments.clone()));
        if let Some(value) = self
            .native_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get_reference(&cache_key)
        {
            return tool_result(value, false);
        }
        let role = self.role_filter();
        let is_command = matches!(
            arguments.get("topic"),
            Some(Value::String(topic)) if topic == REFERENCE_TOPIC_COMMAND
        );
        if is_command {
            return match modeling_reference_command(&arguments, self.catalog_profile, role) {
                Ok(value) => tool_result(
                    self.native_cache
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .reference(cache_key, value),
                    false,
                ),
                Err(error) => tool_result(error, true),
            };
        }
        let is_primitives = matches!(
            arguments.get("topic"),
            Some(Value::String(topic)) if topic == REFERENCE_TOPIC_PRIMITIVES
        );
        if is_primitives {
            return match modeling_reference_primitives(&arguments, role) {
                Ok(value) => tool_result(
                    self.native_cache
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .reference(cache_key, value),
                    false,
                ),
                Err(error) => tool_result(error, true),
            };
        }
        let is_query = matches!(
            arguments.get("topic"),
            Some(Value::String(topic)) if topic == REFERENCE_TOPIC_QUERY
        );
        if is_query {
            return match modeling_reference_query(&arguments, self.catalog_profile, role) {
                Ok(value) => tool_result(
                    self.native_cache
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .reference(cache_key, value),
                    false,
                ),
                Err(error) => tool_result(error, true),
            };
        }
        let is_examples = matches!(
            arguments.get("topic"),
            Some(Value::String(topic)) if topic == REFERENCE_TOPIC_EXAMPLES
        );
        if is_examples {
            return match modeling_reference_examples(&arguments, self.catalog_profile, role) {
                Ok(value) => tool_result(
                    self.native_cache
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .reference(cache_key, value),
                    false,
                ),
                Err(error) => tool_result(error, true),
            };
        }
        let is_intent = matches!(
            arguments.get("topic"),
            Some(Value::String(topic)) if topic == REFERENCE_TOPIC_INTENT
        );
        if is_intent {
            return match modeling_reference_intent(&arguments, self.catalog_profile, role) {
                Ok(value) => tool_result(
                    self.native_cache
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .reference(cache_key, value),
                    false,
                ),
                Err(error) => tool_result(error, true),
            };
        }
        match modeling_reference_index(&arguments, role) {
            Ok(value) => tool_result(
                self.native_cache
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .reference(cache_key, value),
                false,
            ),
            Err(message) => tool_error("invalid-arguments", message),
        }
    }

    async fn inspect_value(&self, arguments: JsonObject) -> CallToolResult {
        if arguments.contains_key("_modlerCache") {
            return tool_error(
                "invalid-arguments",
                "_modlerCache is reserved for the editor protocol.",
            );
        }
        let remember = arguments.get("remember").and_then(Value::as_bool) == Some(true);
        let conditional = arguments.get("ifUnchanged").and_then(Value::as_str);
        if arguments.contains_key("remember") && !remember
            || arguments.contains_key("ifUnchanged") && conditional.is_none()
            || remember && conditional.is_some()
        {
            return tool_error("invalid-arguments", "remember:true and ifUnchanged:string are mutually exclusive; ifUnchanged must be a valid cache token.");
        }
        if let Some(token) = conditional {
            if !native_cache::NativeCache::token_valid(token) {
                return tool_error(
                    "invalid-arguments",
                    "ifUnchanged must be a 1–64 character ASCII cache token.",
                );
            }
        }
        let mut forwarded = arguments.clone();
        forwarded.remove("remember");
        forwarded.remove("ifUnchanged");
        let query = match inspect_query(&forwarded) {
            Ok(query) => query,
            Err(error) => {
                return tool_argument_error(&error.message, error.path, &error.guidance);
            }
        };
        if query
            .as_ref()
            .is_some_and(|q| q.contains_key("_modlerCache"))
        {
            return tool_error(
                "invalid-arguments",
                "_modlerCache is reserved for the editor protocol.",
            );
        }
        if let (Some(role), Some(query_value)) = (self.enforcement_role(), query.as_ref()) {
            if let Err(denial) = specialist::validate_role_inspect_query(role, query_value) {
                return specialist::role_denial_result(role, denial);
            }
            // Cinematic-plan execute (A3): lease-principal-gated dispatch.
            // The configured specialist role is the lease principal here;
            // caller role text and raw batches are denied inside the gate.
            let cinematic_execute = query_value.get("kind").and_then(Value::as_str) == Some("cinematic-plan")
                && query_value.get("action").and_then(Value::as_str) == Some("execute");
            if cinematic_execute {
                if let Err(denial) = specialist::validate_sequence_director_cinematic_execute(role, Some(role), query_value) {
                    return specialist::role_denial_result(role, denial);
                }
            }
        }
        let stable_kind = query
            .as_ref()
            .and_then(|q| q.get("kind").and_then(Value::as_str))
            .filter(|k| {
                matches!(
                    *k,
                    "clips" | "cameras" | "keys" | "camera-keys" | "groups" | "parts"
                )
            })
            .map(str::to_owned);
        if (remember || conditional.is_some()) && stable_kind.is_none() {
            return tool_error("invalid-arguments", "Conditional caching is supported only for clips, cameras, keys, camera-keys, groups, and parts queries.");
        }
        let qstr = (remember || conditional.is_some())
            .then(|| compact_json(&query.clone().map(Value::Object).unwrap_or(Value::Null)));
        let previous = conditional.and_then(|token| {
            let key = qstr.as_deref()?;
            self.native_cache
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .matching(token, key)
                .cloned()
        });
        let fresh_token = if remember || conditional.is_some() {
            Some(
                self.native_cache
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .reserve(),
            )
        } else {
            None
        };
        let mut wire_query = query;
        if remember || conditional.is_some() {
            let mut q = wire_query.take().unwrap_or_default();
            let mut marker = json!({"store":fresh_token});
            if let Some(token) = previous.as_ref().map(|e| e.token.clone()) {
                marker["match"] = json!(token);
            }
            q.insert("_modlerCache".into(), marker);
            wire_query = Some(q);
        }
        match self.transport.inspect(wire_query).await {
            Ok(value) => {
                if !remember && conditional.is_none() && value.get("_modlerUnchanged").is_some() {
                    self.native_cache
                        .lock()
                        .unwrap_or_else(|error| error.into_inner())
                        .clear_all();
                    return tool_error(
                        "incompatible",
                        "The editor returned a private conditional cache marker without a cache request.",
                    );
                }
                if remember || conditional.is_some() {
                    if value.get("_modlerUnchanged").is_some() {
                        let verified = value.get("_modlerUnchanged").and_then(Value::as_bool)
                            == Some(true)
                            && value.as_object().is_some_and(|o| {
                                o.len() == 3 && o.contains_key("kind") && o.contains_key("revision")
                            })
                            && value
                                .get("revision")
                                .and_then(Value::as_u64)
                                .zip(value.get("kind").and_then(Value::as_str))
                                .is_some_and(|(r, k)| {
                                    previous.as_ref().is_some_and(|e| {
                                        e.revision == r
                                            && Some(&e.kind) == stable_kind.as_ref()
                                            && e.kind == k
                                    })
                                });
                        if verified {
                            let old = previous.expect("verified cache entry");
                            let result = json!({"kind":old.kind,"revision":old.revision,"unchanged":true,"cacheToken":old.token});
                            let text = toon::encode(&result);
                            if text.len() <= MAX_INSPECTION_RESPONSE_BYTES {
                                return CallToolResult::success(vec![ContentBlock::text(text)]);
                            }
                        }
                        self.native_cache
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .clear_reads();
                        return tool_error("incompatible", "The editor returned an unverified conditional cache marker. Retry inspect_scene without remember or ifUnchanged.");
                    }
                    let mut full = value.clone();
                    let pending = fresh_token.clone().and_then(|token| {
                        value
                            .get("revision")
                            .and_then(Value::as_u64)
                            .zip(stable_kind.clone())
                            .map(|(revision, kind)| (token, kind, revision))
                    });
                    if let Some((token, _, _)) = &pending {
                        if let Some(o) = full.as_object_mut() {
                            o.insert("cacheToken".into(), json!(token));
                        }
                    }
                    let text = toon::encode(&full);
                    if compact_json(&full).len() > MAX_INSPECTION_RESPONSE_BYTES
                        || text.len() > MAX_INSPECTION_RESPONSE_BYTES
                    {
                        return tool_error(codes::SCENE_TOO_LARGE, INSPECTION_TOO_LARGE_MESSAGE);
                    }
                    if let Some((token, kind, revision)) = pending {
                        self.native_cache
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .store(
                                token,
                                qstr.clone().expect("cache query exists"),
                                kind,
                                revision,
                            );
                    }
                    return CallToolResult::success(vec![ContentBlock::text(text)]);
                }
                // Bound both the incoming document and the emitted text. Never
                // fall back to JSON or duplicate it in structuredContent.
                if compact_json(&value).len() > MAX_INSPECTION_RESPONSE_BYTES {
                    return tool_error(codes::SCENE_TOO_LARGE, INSPECTION_TOO_LARGE_MESSAGE);
                }
                let text = toon::encode(&value);
                if text.len() > MAX_INSPECTION_RESPONSE_BYTES {
                    return tool_error(codes::SCENE_TOO_LARGE, INSPECTION_TOO_LARGE_MESSAGE);
                }
                CallToolResult::success(vec![ContentBlock::text(text)])
            }
            Err(error) => {
                self.native_cache
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .clear_all();
                transport_error_result(error)
            }
        }
    }

    async fn apply_value(&self, arguments: JsonObject) -> CallToolResult {
        let batch = Value::Object(arguments);
        if let Some(role) = self.enforcement_role() {
            if let Err(denial) = specialist::validate_role_apply_batch(role, &batch, "") {
                return specialist::role_denial_result(role, denial);
            }
        }
        match self.transport.apply(batch).await {
            Ok(value) => apply_result(value),
            Err(error) => transport_error_result(error),
        }
    }

    async fn create_part_value(&self, arguments: JsonObject) -> CallToolResult {
        if let Some(role) = self.enforcement_role() {
            if let Err(denial) = specialist::validate_role_raw_nested_batches(role, &arguments, "")
            {
                return specialist::role_denial_result(role, denial);
            }
        }
        let batch = match compact_create_part::compile_create_part(&arguments) {
            Ok(batch) => batch,
            Err(error) => {
                return tool_argument_error(&error.message, error.path, &error.guidance);
            }
        };
        if let Some(role) = self.enforcement_role() {
            if let Err(denial) = specialist::validate_role_expanded_batch(role, &batch, None) {
                return specialist::role_denial_result(role, denial);
            }
        }
        match self.transport.apply(batch).await {
            Ok(value) => apply_result(value),
            Err(error) => transport_error_result(error),
        }
    }

    async fn repeat_value(&self, arguments: JsonObject) -> CallToolResult {
        if let Some(role) = self.enforcement_role() {
            if let Err(denial) = specialist::validate_role_raw_nested_batches(role, &arguments, "")
            {
                return specialist::role_denial_result(role, denial);
            }
        }
        let batch = match compact_repeat::compile_repeat(&arguments) {
            Ok(batch) => batch,
            Err(error) => {
                return tool_argument_error(&error.message, error.path, &error.guidance);
            }
        };
        if let Some(role) = self.enforcement_role() {
            if let Err(denial) = specialist::validate_role_expanded_batch(role, &batch, None) {
                return specialist::role_denial_result(role, denial);
            }
        }
        match self.transport.apply(batch).await {
            Ok(value) => apply_result(value),
            Err(error) => transport_error_result(error),
        }
    }

    async fn assemble_value(&self, arguments: JsonObject) -> CallToolResult {
        if let Some(role) = self.enforcement_role() {
            if let Err(denial) = specialist::validate_role_raw_nested_batches(role, &arguments, "")
            {
                return specialist::role_denial_result(role, denial);
            }
        }
        let batch = match compact_assemble::compile_assemble(&arguments) {
            Ok(batch) => batch,
            Err(error) => {
                return tool_argument_error(&error.message, error.path, &error.guidance);
            }
        };
        if let Some(role) = self.enforcement_role() {
            if let Err(denial) = specialist::validate_role_expanded_batch(role, &batch, None) {
                return specialist::role_denial_result(role, denial);
            }
        }
        match self.transport.apply(batch).await {
            Ok(value) => apply_result(value),
            Err(error) => transport_error_result(error),
        }
    }

    async fn style_parts_value(&self, arguments: JsonObject) -> CallToolResult {
        if let Some(role) = self.enforcement_role() {
            if let Err(denial) = specialist::validate_role_raw_nested_batches(role, &arguments, "")
            {
                return specialist::role_denial_result(role, denial);
            }
        }
        let plan = match compact_style_parts::compile_style_parts(&arguments) {
            Ok(plan) => plan,
            Err(error) => {
                return tool_argument_error(&error.message, error.path, &error.guidance);
            }
        };
        if let Some(role) = self.enforcement_role() {
            if let Err(denial) = specialist::validate_role_expanded_batch(role, &plan.batch, None) {
                return specialist::role_denial_result(role, denial);
            }
        }
        match self.transport.apply(plan.batch.clone()).await {
            Ok(value) => {
                let reported = compact_style_parts::with_style_report(value, &plan);
                apply_result(reported)
            }
            Err(error) => transport_error_result(error),
        }
    }

    async fn build_assembly_value(&self, arguments: JsonObject) -> CallToolResult {
        if let Some(role) = self.enforcement_role() {
            if let Err(denial) = specialist::validate_role_raw_nested_batches(role, &arguments, "")
            {
                return specialist::role_denial_result(role, denial);
            }
        }
        let plan = match compact_build_assembly::compile_build_assembly(&arguments) {
            Ok(plan) => plan,
            Err(error) => {
                return tool_argument_error_dynamic(&error.message, &error.path, &error.guidance);
            }
        };
        if let Some(role) = self.enforcement_role() {
            let mapped = |index: usize| plan.role_step_path(index);
            if let Err(denial) = specialist::validate_role_expanded_batch(
                role,
                &plan.batch,
                Some(&mapped as &dyn Fn(usize) -> String),
            ) {
                return specialist::role_denial_result(role, denial);
            }
        }
        if plan.preflight {
            let query = plan.preflight_query();
            let Some(query_object) = query.as_object().cloned() else {
                unreachable!("preflight query is an object");
            };
            return match self.transport.inspect(Some(query_object)).await {
                Ok(value) => {
                    let mapped = compact_build_assembly::map_native_result(value, &plan);
                    let reported = compact_build_assembly::with_assembly_report(mapped, &plan);
                    compact_build_assembly::preflight_result(reported)
                }
                Err(error) => transport_error_result(compact_build_assembly::map_transport_error(
                    error, &plan,
                )),
            };
        }
        match self.transport.apply(plan.batch.clone()).await {
            Ok(value) => {
                let mapped = compact_build_assembly::map_native_result(value, &plan);
                let reported = compact_build_assembly::with_assembly_report(mapped, &plan);
                apply_result(reported)
            }
            Err(error) => {
                transport_error_result(compact_build_assembly::map_transport_error(error, &plan))
            }
        }
    }

    async fn render_value(&self, arguments: JsonObject) -> CallToolResult {
        if let Some(role) = self.enforcement_role() {
            if let Err(denial) = specialist::validate_role_render_arguments(role, &arguments) {
                return specialist::role_denial_result(role, denial);
            }
        }
        if let Err(error) = render_projection_request(&arguments) {
            return tool_argument_error(&error.message, error.path, &error.guidance);
        }
        let request = Value::Object(arguments);
        match self.transport.render(request).await {
            Ok(value) => render_result(value),
            Err(error) => transport_error_result(error),
        }
    }

    async fn render_preview_value(&self, arguments: JsonObject) -> CallToolResult {
        if let Some(role) = self.enforcement_role() {
            if let Err(denial) = specialist::validate_role_render_arguments(role, &arguments) {
                return specialist::role_denial_result(role, denial);
            }
        }
        compact_render_preview::render_preview(
            self.transport.as_ref(),
            arguments,
            self.enforcement_role(),
        )
        .await
    }

    async fn export_value(&self, arguments: JsonObject) -> CallToolResult {
        if let Err(message) = export_root_group_request(&arguments) {
            return tool_error("invalid-arguments", &message);
        }
        let request = Value::Object(arguments);
        match self.transport.export(request).await {
            Ok(value) => export_result(value),
            Err(error) => transport_error_result(error),
        }
    }

    async fn save_value(&self, arguments: JsonObject) -> CallToolResult {
        if let Err(message) = pinned_revision_request(&arguments, SAVE_PROJECT) {
            return tool_error("invalid-arguments", &message);
        }
        let request = Value::Object(arguments);
        match self.transport.save_project(request).await {
            Ok(value) => save_result(value),
            Err(error) => transport_error_result(error),
        }
    }

    async fn insert_value(&self, arguments: JsonObject) -> CallToolResult {
        let mut picker = arguments.clone();
        if !arguments.contains_key("requestId") {
            if picker
                .remove("animated")
                .is_some_and(|value| !value.is_boolean())
                || picker
                    .remove("parentGroupId")
                    .is_some_and(|value| !value.as_str().is_some_and(|id| !id.trim().is_empty()))
            {
                return tool_error(
                    "invalid-arguments",
                    "Expected optional animated boolean and parentGroupId string.",
                );
            }
        }
        if let Err(message) = open_project_request(&picker, INSERT_COMPONENT) {
            return tool_error("invalid-arguments", &message);
        }
        let request = Value::Object(arguments);
        match self.transport.insert_component(request).await {
            Ok(value) => insert_component_result(value),
            Err(error) => transport_error_result(error),
        }
    }

    async fn generated_component_value(&self, arguments: JsonObject) -> CallToolResult {
        if let Err(message) = generated_component_request(&arguments) {
            return tool_error("invalid-arguments", &message);
        }
        let request = Value::Object(arguments);
        match self.transport.generated_component(request).await {
            Ok(value) => tool_result(
                value.clone(),
                value.get("ok").and_then(Value::as_bool) == Some(false),
            ),
            Err(error) => transport_error_result(error),
        }
    }

    async fn assign_value(&self, arguments: JsonObject) -> CallToolResult {
        if let Err(message) = assign_normal_map_request(&arguments) {
            return tool_error("invalid-arguments", &message);
        }
        let request = Value::Object(arguments);
        match self.transport.assign_normal_map(request).await {
            Ok(value) => assign_normal_map_result(value),
            Err(error) => transport_error_result(error),
        }
    }

    async fn bake_value(&self, arguments: JsonObject) -> CallToolResult {
        if let Err(message) = bake_request(&arguments) {
            return tool_error("invalid-arguments", &message);
        }
        if let Some(role) = self.enforcement_role() {
            if let Err(denial) = specialist::validate_role_bake_arguments(role, &arguments) {
                return specialist::role_denial_result(role, denial);
            }
        }
        let request = Value::Object(arguments);
        match self.transport.bake_surface_normals(request).await {
            Ok(value) => bake_result(value),
            Err(error) => transport_error_result(error),
        }
    }

    async fn import_value(&self, arguments: JsonObject) -> CallToolResult {
        if let Err(message) = open_project_request(&arguments, IMPORT_MODEL) {
            return tool_error("invalid-arguments", &message);
        }
        let request = Value::Object(arguments);
        match self.transport.import_model(request).await {
            Ok(value) => import_model_result(value),
            Err(error) => transport_error_result(error),
        }
    }

    async fn open_value(&self, arguments: JsonObject) -> CallToolResult {
        if let Err(message) = open_project_request(&arguments, OPEN_PROJECT) {
            return tool_error("invalid-arguments", &message);
        }
        let request = Value::Object(arguments);
        match self.transport.open_project(request).await {
            Ok(value) => open_project_result(value),
            Err(error) => transport_error_result(error),
        }
    }

    async fn new_value(&self, arguments: JsonObject) -> CallToolResult {
        if let Err(message) = new_project_request(&arguments) {
            return tool_error("invalid-arguments", &message);
        }
        let request = Value::Object(arguments);
        match self.transport.new_project(request).await {
            Ok(value) => new_project_result(value),
            Err(error) => transport_error_result(error),
        }
    }

    async fn snapshot_value(&self, arguments: JsonObject) -> CallToolResult {
        if let Err(message) = pinned_revision_request(&arguments, SNAPSHOT_PROJECT) {
            return tool_error("invalid-arguments", &message);
        }
        let request = Value::Object(arguments);
        match self.transport.snapshot_project(request).await {
            Ok(value) => snapshot_result(value),
            Err(error) => transport_error_result(error),
        }
    }
}

/// Validate the outer `bake_surface_normals` arguments before any transport
/// call (8ya.2): the action selects the required fields, deep selection and
/// budget checks stay editor-side, and no path-like input is accepted.
fn bake_request(arguments: &Map<String, Value>) -> Result<(), String> {
    fn safe_revision(value: Option<&Value>) -> bool {
        matches!(
            value,
            Some(Value::Number(number))
                if number.as_u64().is_some_and(|revision| revision <= 9_007_199_254_740_991)
        )
    }
    fn ids_ok(ids: &[Value]) -> bool {
        ids.iter()
            .all(|id| id.as_str().is_some_and(|s| !s.trim().is_empty()))
    }
    fn id_list(value: Option<&Value>) -> bool {
        value.is_none_or(|entry| entry.as_array().is_some_and(|ids| ids_ok(ids)))
    }
    fn nonempty_id_list(value: Option<&Value>) -> bool {
        value.is_some_and(|entry| {
            entry
                .as_array()
                .is_some_and(|ids| !ids.is_empty() && ids_ok(ids))
        })
    }
    fn id_field(value: Option<&Value>) -> bool {
        value.is_some_and(|entry| entry.as_str().is_some_and(|s| !s.trim().is_empty()))
    }
    let action = arguments.get("action").and_then(Value::as_str);
    let invalid = || {
        "bake_surface_normals accepts {action:\"start\", baseRevision, sourcePartIds, receiverPartIds and/or receiverFaceIds, projectionDistance, optional normalStrength/replaceExistingNormalLayer/supersample/gutter/posePolicy}, {action:\"status\"|\"cancel\", jobId and/or candidateId}, or {action:\"commit\", candidateId, baseRevision, optional removePartIds}".to_string()
    };
    match action {
        Some("start") => {
            let distance_ok = matches!(
                arguments.get("projectionDistance"),
                Some(Value::Number(number)) if number.as_f64().is_some_and(|d| d.is_finite() && d > 0.0)
            );
            let strength_ok = arguments.get("normalStrength").is_none_or(|value| {
                value
                    .as_f64()
                    .is_some_and(|strength| strength.is_finite() && (0.0..=4.0).contains(&strength))
            });
            let pose_policy_ok = arguments
                .get("posePolicy")
                .is_none_or(|value| matches!(value.as_str(), Some("strict" | "rigid-rest")));
            let receivers_ok = nonempty_id_list(arguments.get("receiverPartIds"))
                || nonempty_id_list(arguments.get("receiverFaceIds"));
            if safe_revision(arguments.get("baseRevision"))
                && nonempty_id_list(arguments.get("sourcePartIds"))
                && id_list(arguments.get("receiverPartIds"))
                && id_list(arguments.get("receiverFaceIds"))
                && receivers_ok
                && distance_ok
                && strength_ok
                && pose_policy_ok
            {
                Ok(())
            } else {
                Err(invalid())
            }
        }
        Some("status") | Some("cancel") => {
            if id_field(arguments.get("jobId")) || id_field(arguments.get("candidateId")) {
                Ok(())
            } else {
                Err(invalid())
            }
        }
        Some("commit") => {
            if id_field(arguments.get("candidateId"))
                && safe_revision(arguments.get("baseRevision"))
                && id_list(arguments.get("removePartIds"))
            {
                Ok(())
            } else {
                Err(invalid())
            }
        }
        _ => Err(invalid()),
    }
}

/// Shape one editor bake outcome (8ya.2): the editor's typed
/// `{ok, ...}` payload passes verbatim; a missing/non-boolean `ok` is an
/// incompatible app response, mirroring the apply/save guards.
fn bake_result(value: Value) -> CallToolResult {
    match value.get("ok").and_then(Value::as_bool) {
        Some(ok) => tool_result(value, !ok),
        None => tool_error(
            codes::INCOMPATIBLE,
            "The Modler app returned an unexpected bake result.",
        ),
    }
}

/// Validate the outer `save_project`/`snapshot_project` arguments before any
/// transport call: exactly `{ baseRevision }` with a JavaScript-safe
/// non-negative integer. The revision pin itself is decided by the editor.
fn generated_component_request(arguments: &Map<String, Value>) -> Result<(), String> {
    let allowed = [
        "mode",
        "operation",
        "generation",
        "baseRevision",
        "artifactId",
        "digest",
        "compressedBytes",
        "expiresAt",
        "parentGroupId",
        "translation",
        "targetRootId",
    ];
    if arguments.keys().any(|key| !allowed.contains(&key.as_str())) {
        return Err("Only generated component pins, receipt fields, placement and targetRootId are accepted.".to_owned());
    }
    if !matches!(arguments.get("mode"), Some(Value::String(mode)) if mode == "preflight" || mode == "apply")
    {
        return Err("mode must be preflight or apply.".to_owned());
    }
    let operation = arguments.get("operation").and_then(Value::as_str);
    if !matches!(operation, Some("create" | "regenerate")) {
        return Err("operation must be create or regenerate.".to_owned());
    }
    for key in ["generation", "baseRevision", "expiresAt"] {
        if key == "generation" {
            if !arguments
                .get(key)
                .and_then(Value::as_str)
                .is_some_and(|value| !value.is_empty() && value.len() <= 128)
            {
                return Err("generation must be a bounded opaque scene token.".to_owned());
            }
        } else if !arguments
            .get(key)
            .and_then(Value::as_u64)
            .is_some_and(|value| value <= 9_007_199_254_740_991)
        {
            return Err(
                "baseRevision and expiresAt must be safe non-negative integers.".to_owned(),
            );
        }
    }
    if !arguments
        .get("artifactId")
        .and_then(Value::as_str)
        .is_some_and(|value| {
            value.len() == 32
                && value
                    .bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        })
        || !arguments
            .get("digest")
            .and_then(Value::as_str)
            .is_some_and(|value| {
                value.len() == 64
                    && value
                        .bytes()
                        .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
            })
    {
        return Err("artifactId or digest is invalid.".to_owned());
    }
    if !arguments
        .get("compressedBytes")
        .and_then(Value::as_u64)
        .is_some_and(|size| (1..=320 * 1024).contains(&size))
    {
        return Err("compressedBytes is outside the allowed limit.".to_owned());
    }
    if let Some(parent) = arguments.get("parentGroupId") {
        if !parent
            .as_str()
            .is_some_and(|value| !value.trim().is_empty() && value.len() <= 128)
        {
            return Err("parentGroupId must be a bounded non-empty id.".to_owned());
        }
    }
    if let Some(translation) = arguments.get("translation") {
        let Some(translation) = translation.as_object() else {
            return Err("translation must contain finite x, y and z values.".to_owned());
        };
        if translation.len() != 3
            || ["x", "y", "z"].iter().any(|key| {
                !translation
                    .get(*key)
                    .and_then(Value::as_f64)
                    .is_some_and(f64::is_finite)
            })
        {
            return Err("translation must contain finite x, y and z values.".to_owned());
        }
    }
    match (operation, arguments.get("targetRootId")) {
        (Some("create"), None) => Ok(()),
        (Some("regenerate"), Some(Value::String(target)))
            if !target.trim().is_empty()
                && target.len() <= 128
                && !arguments.contains_key("parentGroupId")
                && !arguments.contains_key("translation") =>
        {
            Ok(())
        }
        (Some("create"), Some(_)) => Err("create does not accept targetRootId.".to_owned()),
        _ => Err("regenerate requires an explicit targetRootId.".to_owned()),
    }
}

fn pinned_revision_request(
    arguments: &Map<String, Value>,
    tool: &'static str,
) -> Result<(), String> {
    let valid = arguments.len() == 1
        && matches!(
            arguments.get("baseRevision"),
            Some(Value::Number(number))
                if number.as_u64().is_some_and(|revision| revision <= 9_007_199_254_740_991)
        );
    if valid {
        Ok(())
    } else {
        Err(format!(
            "{tool} accepts exactly {{ baseRevision }} with a non-negative safe-integer revision"
        ))
    }
}

/// Validate the outer `new_project` arguments before any transport call:
/// exactly `{ baseRevision, template }` with a JavaScript-safe
/// non-negative integer revision and a built-in template name. No path,
/// destination or force fields are accepted; the editor decides the
/// stale/pending/dirty guards.
fn new_project_request(arguments: &Map<String, Value>) -> Result<(), String> {
    let valid_revision = matches!(
        arguments.get("baseRevision"),
        Some(Value::Number(number))
            if number.as_u64().is_some_and(|revision| revision <= 9_007_199_254_740_991)
    );
    let valid_template = matches!(
        arguments.get("template"),
        Some(Value::String(template)) if template == "blank" || template == "prop-starter"
    );
    if arguments.len() == 2 && valid_revision && valid_template {
        Ok(())
    } else {
        Err(format!(
            "{NEW_PROJECT} accepts exactly {{ baseRevision, template }} with a non-negative safe-integer revision and a built-in template (blank or prop-starter)"
        ))
    }
}

/// Validate the outer `open_project` arguments before any transport call:
/// `{ baseRevision }` to start, plus an optional string `requestId` to
/// poll. No path or destination fields are accepted; the editor mints
/// request ids and decides unknown/mismatched polls.
fn open_project_request(arguments: &Map<String, Value>, tool: &'static str) -> Result<(), String> {
    let keys_ok = arguments.len() == 1 && arguments.contains_key("baseRevision")
        || arguments.len() == 2
            && arguments.contains_key("baseRevision")
            && arguments.contains_key("requestId");
    let valid_revision = matches!(
        arguments.get("baseRevision"),
        Some(Value::Number(number))
            if number.as_u64().is_some_and(|revision| revision <= 9_007_199_254_740_991)
    );
    let valid_request_id = match arguments.get("requestId") {
        None => true,
        Some(Value::String(request_id)) => !request_id.is_empty() && request_id.len() <= 128,
        Some(_) => false,
    };
    if keys_ok && valid_revision && valid_request_id {
        Ok(())
    } else {
        Err(format!(
            "{tool} accepts exactly {{ baseRevision }} or {{ baseRevision, requestId }} with a non-negative safe-integer revision and a string requestId"
        ))
    }
}

/// Validate the outer `assign_normal_map` arguments before any transport
/// call: a start `{ baseRevision, textureId }` plus optional
/// `directXInput`/`strength`/`enabled`, or a poll
/// `{ baseRevision, requestId }`. No path, filename or image-bytes
/// fields are accepted; the editor decides texture existence, shared
/// page locks and PNG validity.
fn assign_normal_map_request(arguments: &Map<String, Value>) -> Result<(), String> {
    let invalid = || {
        "assign_normal_map accepts { baseRevision, textureId, optional directXInput, strength (0-4), enabled } to start or { baseRevision, requestId } to poll, with a non-negative safe-integer revision"
            .to_string()
    };
    let revision_ok = matches!(
        arguments.get("baseRevision"),
        Some(Value::Number(number))
            if number.as_u64().is_some_and(|revision| revision <= 9_007_199_254_740_991)
    );
    if !revision_ok {
        return Err(invalid());
    }
    if arguments.contains_key("requestId") {
        let poll_ok = arguments.len() == 2
            && matches!(
                arguments.get("requestId"),
                Some(Value::String(request_id))
                    if !request_id.is_empty() && request_id.len() <= 128
            );
        return if poll_ok { Ok(()) } else { Err(invalid()) };
    }
    let keys_ok = arguments.keys().all(|key| {
        matches!(
            key.as_str(),
            "baseRevision" | "textureId" | "directXInput" | "strength" | "enabled"
        )
    });
    let texture_ok = matches!(
        arguments.get("textureId"),
        Some(Value::String(texture_id)) if !texture_id.trim().is_empty()
    );
    let flags_ok = matches!(arguments.get("directXInput"), None | Some(Value::Bool(_)))
        && matches!(arguments.get("enabled"), None | Some(Value::Bool(_)));
    let strength_ok = match arguments.get("strength") {
        None => true,
        Some(Value::Number(number)) => number
            .as_f64()
            .is_some_and(|strength| strength.is_finite() && (0.0..=4.0).contains(&strength)),
        Some(_) => false,
    };
    if keys_ok && texture_ok && flags_ok && strength_ok {
        Ok(())
    } else {
        Err(invalid())
    }
}

/// One bounded outer-argument rejection with a safe path and next step.
#[derive(Debug)]
pub(crate) struct ToolArgumentError {
    pub(crate) path: &'static str,
    pub(crate) message: String,
    pub(crate) guidance: String,
}

/// Validate only the additive `render_scene` projection fields before
/// any transport call: `projection` must be perspective/orthographic
/// when present, `fovDegrees` must be finite with 0 < fov < 180, and the
/// two are incompatible (fov has no orthographic meaning). All other
/// render fields keep their existing schema/editor validation layers.
fn render_projection_request(arguments: &Map<String, Value>) -> Result<(), ToolArgumentError> {
    let projection = arguments.get("projection");
    let fov = arguments.get("fovDegrees");
    let projection_text = match projection {
        None => None,
        Some(Value::String(projection))
            if projection == "perspective" || projection == "orthographic" =>
        {
            Some(projection.as_str())
        }
        Some(_) => Some("invalid"),
    };
    let projection_valid = projection_text != Some("invalid");
    let fov_valid = match fov {
        None => true,
        Some(Value::Number(number)) => number
            .as_f64()
            .is_some_and(|fov| fov.is_finite() && fov > 0.0 && fov < 180.0),
        Some(_) => false,
    };
    let incompatible =
        fov.is_some() && matches!(projection, Some(Value::String(p)) if p == "orthographic");
    if projection_valid && fov_valid && !incompatible {
        return Ok(());
    }
    if incompatible {
        return Err(ToolArgumentError {
            path: "fovDegrees",
            message: "render_scene fovDegrees is incompatible with projection orthographic (offending path: fovDegrees). Omit fovDegrees for orthographic, or use projection perspective. Example: {\"baseRevision\":0,\"projection\":\"orthographic\"}.".to_owned(),
            guidance: "Omit fovDegrees when projection is orthographic; fovDegrees has no orthographic meaning. Example: {\"baseRevision\":0,\"projection\":\"orthographic\"}.".to_owned(),
        });
    }
    if !projection_valid {
        return Err(ToolArgumentError {
            path: "projection",
            message: "render_scene projection must be perspective or orthographic (offending path: projection). Allowed values: perspective, orthographic. Example: {\"baseRevision\":0,\"projection\":\"perspective\"}.".to_owned(),
            guidance: "Allowed values: perspective, orthographic. Example: {\"baseRevision\":0,\"projection\":\"perspective\"}.".to_owned(),
        });
    }
    Err(ToolArgumentError {
        path: "fovDegrees",
        message: "render_scene fovDegrees must be a finite number greater than 0 and less than 180 (offending path: fovDegrees). Example: {\"baseRevision\":0,\"projection\":\"perspective\",\"fovDegrees\":45}.".to_owned(),
        guidance: "fovDegrees must be a finite number greater than 0 and less than 180. Example: {\"baseRevision\":0,\"projection\":\"perspective\",\"fovDegrees\":45}.".to_owned(),
    })
}

/// Validate only the additive scoped-export field before any transport
/// call: `rootGroupId` (when present) must be a nonblank string and the
/// effective mode must be exactly `model-only` — omitted mode means the
/// legacy bundled export, which is incompatible. All other export
/// fields keep their existing schema/editor validation layers.
fn export_root_group_request(arguments: &Map<String, Value>) -> Result<(), String> {
    let Some(root_group_id) = arguments.get("rootGroupId") else {
        return Ok(());
    };
    let id_valid = matches!(root_group_id, Value::String(id) if id.trim().len() > 0);
    let mode_valid = matches!(
        arguments.get("mode"),
        Some(Value::String(mode)) if mode == "model-only"
    );
    if id_valid && mode_valid {
        Ok(())
    } else {
        Err(
            "export_scene rootGroupId must be a nonblank group id string supplied with mode model-only"
                .to_owned(),
        )
    }
}

pub(crate) fn compact_json(value: &Value) -> String {
    serde_json::to_string(value).expect("serde_json::Value must serialize")
}

/// Validate the outer `inspect_scene` arguments before any transport call.
///
/// An empty object requests the full committed inspection. Otherwise exactly
/// one `query` object is accepted; every other key, and a non-object query, is
/// rejected as `invalid-arguments`.
fn inspect_query(
    arguments: &Map<String, Value>,
) -> Result<Option<Map<String, Value>>, ToolArgumentError> {
    if arguments.is_empty() {
        return Ok(None);
    }
    let guidance = "Example: {\"query\":{\"kind\":\"summary\"}}. Reference: get_modeling_reference {\"topic\":\"query\"}.".to_owned();
    if arguments.len() != 1 || !arguments.contains_key("query") {
        return Err(ToolArgumentError {
            path: "query",
            message: "inspect_scene accepts only an empty object or exactly { query } (offending path: query). Example: {\"query\":{\"kind\":\"summary\"}}.".to_owned(),
            guidance,
        });
    }
    match arguments.get("query") {
        Some(Value::Object(query)) => Ok(Some(query.clone())),
        _ => Err(ToolArgumentError {
            path: "query",
            message: "inspect_scene.query must be an inspection query object (offending path: query). Example: {\"query\":{\"kind\":\"summary\"}}.".to_owned(),
            guidance,
        }),
    }
}

pub(crate) fn tool_result(value: Value, is_error: bool) -> CallToolResult {
    let text = compact_json(&value);
    tool_result_with_text(value, text, is_error)
}

fn tool_result_with_text(value: Value, text: String, is_error: bool) -> CallToolResult {
    let mut result = CallToolResult::structured(value);
    result.content = vec![ContentBlock::text(text)];
    result.is_error = Some(is_error);
    result
}

pub(crate) fn tool_error(code: &str, message: &str) -> CallToolResult {
    tool_result(json!({ "code": code, "message": message }), true)
}

/// Safe outer-argument rejection carrying allowlisted path/reason/guidance
/// details (same sanitized vocabulary as editor inspection failures).
pub(crate) fn tool_argument_error(
    message: &str,
    path: &'static str,
    guidance: &str,
) -> CallToolResult {
    tool_argument_error_dynamic(message, path, guidance)
}

pub(crate) fn tool_argument_error_dynamic(
    message: &str,
    path: &str,
    guidance: &str,
) -> CallToolResult {
    let mut value = json!({ "code": "invalid-arguments", "message": message });
    let details = modler_scene_ipc::ErrorDetails {
        path: path.to_owned(),
        reason: "invalid-field".to_owned(),
        allowed_fields: Vec::new(),
        guidance: Some(guidance.to_owned()),
    }
    .sanitized();
    if let Some(details) = details {
        value["details"] = serde_json::to_value(details).expect("error details must serialize");
    }
    tool_result(value, true)
}

const STALE_REVISION_REFERENCE: &str = "inspect_scene {\"query\":{\"kind\":\"summary\"}}";
const STALE_REVISION_GUIDANCE: &str = "The batch was not applied because baseRevision does not match the current revision. Call inspect_scene to read the current revision, then resubmit with baseRevision set to it; nothing was applied.";
const EDIT_OUTCOME_UNKNOWN_REFERENCE: &str = "inspect_scene {}";
const EDIT_OUTCOME_UNKNOWN_GUIDANCE: &str = "The edit outcome is uncertain; do not replay the batch. Inspect the whole scene with inspect_scene {} to recover the current revision, then recompute the edit.";

pub(crate) fn transport_error_result(error: SceneTransportError) -> CallToolResult {
    // Editor/transport messages are surfaced only after the shared IPC
    // sanitizer: safe text passes verbatim, anything carrying paths,
    // control characters, URLs, backslashes or excess length collapses
    // to the generic fallback (D07). Codes are preserved.
    let mut sanitized = SceneTransportError::new(
        error.code.clone(),
        modler_scene_ipc::sanitize_error_message(&error.message),
    );
    sanitized.details = error
        .details
        .clone()
        .and_then(|details| details.sanitized());
    let mut value = sanitized.as_value();
    if sanitized.code == codes::EDIT_OUTCOME_UNKNOWN {
        if let Some(object) = value.as_object_mut() {
            object.insert(
                "guidance".to_owned(),
                Value::String(EDIT_OUTCOME_UNKNOWN_GUIDANCE.to_owned()),
            );
            object.insert(
                "reference".to_owned(),
                Value::String(EDIT_OUTCOME_UNKNOWN_REFERENCE.to_owned()),
            );
        }
    }
    tool_result(value, true)
}

fn apply_result(value: Value) -> CallToolResult {
    match value.get("ok").and_then(Value::as_bool) {
        Some(ok) => {
            let mut value = value;
            if !ok && value.get("code").and_then(Value::as_str) == Some("stale-revision") {
                if let Some(object) = value.as_object_mut() {
                    object.insert("path".to_owned(), json!("baseRevision"));
                    object.insert(
                        "guidance".to_owned(),
                        Value::String(STALE_REVISION_GUIDANCE.to_owned()),
                    );
                    object.insert(
                        "reference".to_owned(),
                        Value::String(STALE_REVISION_REFERENCE.to_owned()),
                    );
                }
            }
            tool_result(value, !ok)
        }
        None => tool_error(
            codes::INCOMPATIBLE,
            "The Modler app returned an unexpected edit result.",
        ),
    }
}

/// Shape one successful render as an MCP `image/png` block plus structured
/// revision and dimensions. The base64 payload stays out of structuredContent
/// so hosts receive it exactly once.
fn render_result(value: Value) -> CallToolResult {
    if value.get("ok").and_then(Value::as_bool) == Some(false) {
        return tool_result(value, true);
    }

    let revision = value.get("revision").and_then(Value::as_u64);
    let width = value.get("width").and_then(Value::as_u64);
    let height = value.get("height").and_then(Value::as_u64);
    let png = value.get("png").and_then(Value::as_str);
    let (Some(revision), Some(width), Some(height), Some(png)) = (revision, width, height, png)
    else {
        return tool_error(
            codes::INCOMPATIBLE,
            "The Modler app returned an unexpected render result.",
        );
    };

    // Additive framing (center/distance/near/far) passes through untouched
    // so callers can assert the fit without parsing the PNG. A present but
    // non-object framing is a malformed render result.
    let framing = value.get("framing").cloned();
    if let Some(framing) = &framing {
        if !framing.is_object() {
            return tool_error(
                codes::INCOMPATIBLE,
                "The Modler app returned an unexpected render result.",
            );
        }
    }
    // Additive physical-camera metadata passes through verbatim when
    // the editor supplied it (R02 cameraMode=physical; rasterProjection
    // since R01): a present camera must be an object and a present
    // rasterProjection a string, mirroring the framing guard above.
    let camera = value.get("camera").cloned();
    if let Some(camera) = &camera {
        if !camera.is_object() {
            return tool_error(
                codes::INCOMPATIBLE,
                "The Modler app returned an unexpected render result.",
            );
        }
    }
    // Additive explicit fixed-camera metadata (R04) passes through
    // verbatim when present, mirroring the camera guard above.
    let fixed_camera = value.get("fixedCamera").cloned();
    if let Some(fixed_camera) = &fixed_camera {
        if !fixed_camera.is_object() {
            return tool_error(
                codes::INCOMPATIBLE,
                "The Modler app returned an unexpected render result.",
            );
        }
    }
    let raster_projection = value.get("rasterProjection").cloned();
    if let Some(raster_projection) = &raster_projection {
        if !raster_projection.is_string() {
            return tool_error(
                codes::INCOMPATIBLE,
                "The Modler app returned an unexpected render result.",
            );
        }
    }
    let camera_id = value.get("cameraId").cloned();
    if let Some(camera_id) = &camera_id {
        if !camera_id.is_string() {
            return tool_error(
                codes::INCOMPATIBLE,
                "The Modler app returned an unexpected render result.",
            );
        }
    }
    // Additive preview digest (V08) passes through verbatim when the
    // editor supplied it, mirroring the cameraId guard above.
    let preview_digest = value.get("previewDigest").cloned();
    if let Some(preview_digest) = &preview_digest {
        if !preview_digest.is_string() {
            return tool_error(
                codes::INCOMPATIBLE,
                "The Modler app returned an unexpected render result.",
            );
        }
    }
    // Additive preview impact counts (4m0.8) pass through verbatim when the
    // editor supplied them: one array of typed command-impact objects.
    let preview_impacts = value.get("previewImpacts").cloned();
    if let Some(preview_impacts) = &preview_impacts {
        let valid = preview_impacts.as_array().is_some_and(|entries| {
            entries.iter().all(|entry| {
                entry.is_object()
                    && entry
                        .get("type")
                        .and_then(Value::as_str)
                        .is_some_and(|kind| matches!(kind, "simplify-parts" | "bulk-edit-parts"))
                    && entry.get("commandIndex").and_then(Value::as_u64).is_some()
            })
        });
        if !valid {
            return tool_error(
                codes::INCOMPATIBLE,
                "The Modler app returned an unexpected render result.",
            );
        }
    }
    // Additive normal-bake candidate echo (8ya.2): candidate id must be a
    // string, hidden ids an array of strings, and the light direction an
    // {x,y,z} object, mirroring the guards above.
    let bake_candidate_id = value.get("bakeCandidateId").cloned();
    if let Some(candidate) = &bake_candidate_id {
        if !candidate.is_string() {
            return tool_error(
                codes::INCOMPATIBLE,
                "The Modler app returned an unexpected render result.",
            );
        }
    }
    let hidden_part_ids = value.get("hiddenPartIds").cloned();
    if let Some(hidden) = &hidden_part_ids {
        let valid = hidden
            .as_array()
            .is_some_and(|entries| entries.iter().all(Value::is_string));
        if !valid {
            return tool_error(
                codes::INCOMPATIBLE,
                "The Modler app returned an unexpected render result.",
            );
        }
    }
    let removed_part_ids = value.get("removedPartIds").cloned();
    if let Some(removed) = &removed_part_ids {
        let valid = removed
            .as_array()
            .is_some_and(|entries| entries.iter().all(Value::is_string));
        if !valid {
            return tool_error(
                codes::INCOMPATIBLE,
                "The Modler app returned an unexpected render result.",
            );
        }
    }
    let bake_light_direction = value.get("lightDirection").cloned();
    if let Some(direction) = &bake_light_direction {
        let valid = direction.is_object()
            && ["x", "y", "z"].iter().all(|axis| {
                direction
                    .get(*axis)
                    .and_then(Value::as_f64)
                    .is_some_and(f64::is_finite)
            });
        if !valid {
            return tool_error(
                codes::INCOMPATIBLE,
                "The Modler app returned an unexpected render result.",
            );
        }
    }
    // Additive boolean presentation flags (R10 dither/antialias, R11
    // outline): present values must be booleans, mirroring the
    // rasterProjection guard above. Absent stays omitted.
    for field in ["outline", "ditheredLighting", "antialias"] {
        if let Some(flag) = value.get(field) {
            if !flag.is_boolean() {
                return tool_error(
                    codes::INCOMPATIBLE,
                    "The Modler app returned an unexpected render result.",
                );
            }
        }
    }
    // Additive isolated node ids (V05) pass through verbatim when
    // present as an array of strings, mirroring the cameraId guard.
    let isolated_node_ids = value.get("isolatedNodeIds").cloned();
    if let Some(isolated) = &isolated_node_ids {
        let valid = isolated
            .as_array()
            .is_some_and(|entries| entries.iter().all(Value::is_string));
        if !valid {
            return tool_error(
                codes::INCOMPATIBLE,
                "The Modler app returned an unexpected render result.",
            );
        }
    }
    // Additive visible-pixel counts (V09) pass through verbatim when
    // present as an object, mirroring the camera guard above.
    let visible_pixels = value.get("visiblePixels").cloned();
    if let Some(visible_pixels) = &visible_pixels {
        if !visible_pixels.is_object() {
            return tool_error(
                codes::INCOMPATIBLE,
                "The Modler app returned an unexpected render result.",
            );
        }
    }
    // Additive R03 camera matrices pass through verbatim when present:
    // each must be an array of exactly 16 finite numbers, mirroring the
    // framing/camera guards above.
    for field in ["viewMatrix", "projectionMatrix"] {
        if let Some(matrix) = value.get(field) {
            let valid = matrix.as_array().is_some_and(|entries| {
                entries.len() == 16
                    && entries
                        .iter()
                        .all(|entry| entry.as_f64().is_some_and(f64::is_finite))
            });
            if !valid {
                return tool_error(
                    codes::INCOMPATIBLE,
                    "The Modler app returned an unexpected render result.",
                );
            }
        }
    }
    // Additive contact-sheet metadata (V03): columns must be a number
    // and cells an array of objects when present; nested cell fields
    // pass through verbatim with no deep validation.
    if let Some(columns) = value.get("columns") {
        if !columns.is_number() {
            return tool_error(
                codes::INCOMPATIBLE,
                "The Modler app returned an unexpected render result.",
            );
        }
    }
    let cells = value.get("cells").cloned();
    if let Some(cells) = &cells {
        let valid = cells
            .as_array()
            .is_some_and(|entries| entries.iter().all(Value::is_object));
        if !valid {
            return tool_error(
                codes::INCOMPATIBLE,
                "The Modler app returned an unexpected render result.",
            );
        }
    }
    // Additive shot-plan metadata (FL8.16): echo plan clipId, effective gate,
    // sheet rectangle, per-cell source frames and normalized timing/coverage/
    // settings objects; malformed types are incompatible.
    let plan_clip_id = value.get("clipId").cloned();
    if let Some(entry) = &plan_clip_id {
        if !entry.is_string() {
            return tool_error(
                codes::INCOMPATIBLE,
                "The Modler app returned an unexpected render result.",
            );
        }
    }
    for field in ["gate", "sheet", "timing", "coverage", "settings"] {
        if let Some(entry) = value.get(field) {
            if !entry.is_object() {
                return tool_error(
                    codes::INCOMPATIBLE,
                    "The Modler app returned an unexpected render result.",
                );
            }
        }
    }
    let plan_source_frames = value.get("sourceFrames").cloned();
    if let Some(entry) = &plan_source_frames {
        let valid = entry.as_array().is_some_and(|frames| {
            frames.iter().all(|frame| {
                frame.is_null()
                    || frame
                        .as_u64()
                        .is_some_and(|value| value <= 9_007_199_254_740_991)
            })
        });
        if !valid {
            return tool_error(
                codes::INCOMPATIBLE,
                "The Modler app returned an unexpected render result.",
            );
        }
    }
    let mut structured = json!({
        "ok": true,
        "revision": revision,
        "width": width,
        "height": height,
    });
    if let Some(framing) = framing {
        structured["framing"] = framing;
    }
    if let Some(raster_projection) = raster_projection {
        structured["rasterProjection"] = raster_projection;
    }
    if let Some(camera_id) = camera_id {
        structured["cameraId"] = camera_id;
    }
    if let Some(preview_digest) = preview_digest {
        structured["previewDigest"] = preview_digest;
    }
    if let Some(preview_impacts) = preview_impacts {
        structured["previewImpacts"] = preview_impacts;
    }
    if let Some(candidate) = bake_candidate_id {
        structured["bakeCandidateId"] = candidate;
    }
    if let Some(hidden) = hidden_part_ids {
        structured["hiddenPartIds"] = hidden;
    }
    if let Some(removed) = removed_part_ids {
        structured["removedPartIds"] = removed;
    }
    if let Some(direction) = bake_light_direction {
        structured["lightDirection"] = direction;
    }
    for field in ["outline", "ditheredLighting", "antialias"] {
        if let Some(flag) = value.get(field).cloned() {
            structured[field] = flag;
        }
    }
    if let Some(visible_pixels) = visible_pixels {
        structured["visiblePixels"] = visible_pixels;
    }
    if let Some(columns) = value.get("columns").cloned() {
        structured["columns"] = columns;
    }
    if let Some(cells) = cells {
        structured["cells"] = cells;
    }
    if let Some(entry) = plan_clip_id {
        structured["clipId"] = entry;
    }
    for field in ["gate", "sheet", "timing", "coverage", "settings"] {
        if let Some(entry) = value.get(field).cloned() {
            structured[field] = entry;
        }
    }
    if let Some(entry) = plan_source_frames {
        structured["sourceFrames"] = entry;
    }
    if let Some(isolated) = isolated_node_ids {
        structured["isolatedNodeIds"] = isolated;
    }
    if let Some(camera) = camera {
        structured["camera"] = camera;
    }
    if let Some(fixed_camera) = fixed_camera {
        structured["fixedCamera"] = fixed_camera;
    }
    for field in ["viewMatrix", "projectionMatrix"] {
        if let Some(matrix) = value.get(field).cloned() {
            structured[field] = matrix;
        }
    }
    let mut result = CallToolResult::structured(structured);
    result.content = vec![ContentBlock::image(png, "image/png")];
    result.is_error = Some(false);
    result
}

/// Filename slug for stable resource URIs, without leaking a local path.
fn filename_slug(filename: &str) -> String {
    let mut slug = String::with_capacity(filename.len());
    for character in filename.chars() {
        if character.is_ascii_alphanumeric() || matches!(character, '.' | '-' | '_') {
            slug.push(character);
        } else if !slug.ends_with('-') {
            slug.push('-');
        }
    }
    slug.trim_matches('-').to_owned()
}

/// Turn one exported GLB into a stable resource URI without leaking a local
/// path. The structured result still carries the exact suggested filename.
fn export_resource_uri(filename: &str) -> String {
    let slug = filename_slug(filename);
    if slug.is_empty() {
        "modler://export/scene.glb".to_owned()
    } else {
        format!("modler://export/{slug}")
    }
}

/// Turn one native snapshot into a stable resource URI without leaking a
/// local path. The structured result still carries the suggested filename.
fn snapshot_resource_uri(filename: &str) -> String {
    let slug = filename_slug(filename);
    if slug.is_empty() {
        "modler://snapshot/project.lowpoly".to_owned()
    } else {
        format!("modler://snapshot/{slug}")
    }
}

/// GIF jobs return progress and artifact metadata separately from the bytes.
/// Only a complete artifact is a displayable GIF. Chunks are opaque bytes.
fn gif_export_result(mut value: Value) -> CallToolResult {
    let invalid = || tool_error(codes::INCOMPATIBLE, "Unexpected GIF export response.");
    if !matches!(
        value["outcome"].as_str(),
        Some("pending" | "ready" | "busy" | "canceled")
    ) || !value["revision"].is_u64()
        || !value["requestId"].is_string()
        || !value["completed"].is_u64()
        || !value["total"].is_u64()
    {
        return invalid();
    }
    if let Some(artifacts) = value.get("artifacts") {
        if !artifacts.as_array().is_some_and(|items| {
            items.iter().all(|item| {
                item["filename"].as_str().is_some_and(is_display_filename)
                    && item["byteLength"].is_u64()
            })
        }) {
            return invalid();
        }
    }
    let Some(blob) = value.as_object_mut().and_then(|obj| obj.remove("gif")) else {
        return if value.get("artifactIndex").is_some() {
            invalid()
        } else {
            tool_result(value, false)
        };
    };
    let (Value::String(blob), Some(filename), Some(offset), Some(length)) = (
        blob,
        value["filename"].as_str(),
        value["offset"].as_u64(),
        value["byteLength"].as_u64(),
    ) else {
        return invalid();
    };
    if !is_display_filename(filename)
        || value["outcome"] != "ready"
        || value["mediaType"] != "image/gif"
        || !value["artifactIndex"].is_u64()
        || offset >= length
        || blob.is_empty()
    {
        return invalid();
    }
    let (uri, mime) = match value.get("nextOffset") {
        Some(Value::Null) if offset == 0 => (export_resource_uri(filename), "image/gif"),
        Some(next) if next.is_null() || next.as_u64().is_some_and(|n| offset < n && n < length) => {
            (
                format!("{}?offset={offset}", export_resource_uri(filename)),
                "application/octet-stream",
            )
        }
        _ => return invalid(),
    };
    let mut result = CallToolResult::structured(value);
    result.content = vec![ContentBlock::resource(
        ResourceContents::BlobResourceContents {
            uri,
            mime_type: Some(mime.to_owned()),
            blob,
            meta: None,
        },
    )];
    result.is_error = Some(false);
    result
}

/// Shape one exported GLB as an MCP embedded blob resource plus structured
/// metadata. The base64 payload stays out of structuredContent so hosts receive
/// it exactly once.
fn export_result(value: Value) -> CallToolResult {
    if value.get("ok").and_then(Value::as_bool) == Some(false) {
        return tool_result(value, true);
    }
    if value["format"] == "gif" {
        return gif_export_result(value);
    }
    // An oversized desktop export is delivered through the editor-owned
    // native save picker as a bounded pending/poll outcome. The bytes stay
    // local: only the outcome, display name, media type and byte count cross
    // the protocol, and no caller path is ever forwarded.
    if let Some(outcome) = value.get("outcome").and_then(Value::as_str) {
        return export_delivery_result(&value, outcome);
    }

    let revision = value.get("revision").and_then(Value::as_u64);
    let filename = value.get("filename").and_then(Value::as_str);
    let media_type = value.get("mediaType").and_then(Value::as_str);
    let byte_length = value.get("byteLength").and_then(Value::as_u64);
    let glb = value.get("glb").and_then(Value::as_str);
    let (Some(revision), Some(filename), Some(media_type), Some(byte_length), Some(glb)) =
        (revision, filename, media_type, byte_length, glb)
    else {
        return tool_error(
            codes::INCOMPATIBLE,
            "The Modler app returned an unexpected export result.",
        );
    };
    if media_type != "model/gltf-binary" || filename.trim().is_empty() {
        return tool_error(
            codes::INCOMPATIBLE,
            "The Modler app returned an unexpected export result.",
        );
    }

    let mut result = CallToolResult::structured(json!({
        "ok": true,
        "revision": revision,
        "filename": filename,
        "mediaType": media_type,
        "byteLength": byte_length,
    }));
    result.content = vec![ContentBlock::resource(
        ResourceContents::BlobResourceContents {
            uri: export_resource_uri(filename),
            mime_type: Some(media_type.to_owned()),
            blob: glb.to_owned(),
            meta: None,
        },
    )];
    result.is_error = Some(false);
    result
}

/// Whether `name` is a display filename only (no directory separators or
/// drive prefix), so a native host answer can never smuggle a local path.
fn is_display_filename(name: &str) -> bool {
    !name.trim().is_empty() && !name.contains('/') && !name.contains('\\')
}

/// Shape one oversized-export delivery outcome. Clear outcomes pass through
/// untouched (a failed save is a reported outcome, not a transport error);
/// malformed shapes become a stable `incompatible` tool error.
fn export_delivery_result(value: &Value, outcome: &str) -> CallToolResult {
    let revision = value.get("revision").and_then(Value::as_u64);
    let generation = value.get("generation").and_then(Value::as_str);
    let request_id = value.get("requestId").and_then(Value::as_str);
    let (Some(revision), Some(generation), Some(request_id)) = (revision, generation, request_id)
    else {
        return tool_error(
            codes::INCOMPATIBLE,
            "The Modler app returned an unexpected export delivery result.",
        );
    };
    if request_id.is_empty() {
        return tool_error(
            codes::INCOMPATIBLE,
            "The Modler app returned an unexpected export delivery result.",
        );
    }

    if outcome == "busy" {
        let kind = value.get("kind").and_then(Value::as_str);
        if !matches!(
            kind,
            Some("open" | "import" | "component" | "normal-map" | "export")
        ) {
            return tool_error(
                codes::INCOMPATIBLE,
                "The Modler app returned an unexpected export delivery result.",
            );
        }
        return tool_result(
            json!({
                "ok": true,
                "outcome": "busy",
                "revision": revision,
                "generation": generation,
                "requestId": request_id,
                "kind": kind,
            }),
            false,
        );
    }

    if outcome == "unsupported-host" {
        return tool_result(
            json!({
                "ok": true,
                "outcome": "unsupported-host",
                "revision": revision,
                "generation": generation,
                "requestId": request_id,
            }),
            false,
        );
    }

    let filename = value.get("filename").and_then(Value::as_str);
    let media_type = value.get("mediaType").and_then(Value::as_str);
    let byte_length = value.get("byteLength").and_then(Value::as_u64);
    let (Some(filename), Some(media_type), Some(byte_length)) = (filename, media_type, byte_length)
    else {
        return tool_error(
            codes::INCOMPATIBLE,
            "The Modler app returned an unexpected export delivery result.",
        );
    };
    if media_type != "model/gltf-binary"
        || !is_display_filename(filename)
        || !matches!(
            outcome,
            "pending" | "delivered" | "canceled" | "failed" | "stale"
        )
    {
        return tool_error(
            codes::INCOMPATIBLE,
            "The Modler app returned an unexpected export delivery result.",
        );
    }

    let mut sanitized = json!({
        "ok": true,
        "outcome": outcome,
        "revision": revision,
        "generation": generation,
        "filename": filename,
        "mediaType": media_type,
        "byteLength": byte_length,
        "requestId": request_id,
    });
    if outcome == "failed" {
        // Host failure text is never forwarded verbatim: the API already
        // supplies a fixed path-free message, and the shared IPC sanitizer
        // collapses anything else.
        let message = value
            .get("error")
            .and_then(Value::as_str)
            .map(modler_scene_ipc::sanitize_error_message)
            .unwrap_or_else(|| "The GLB could not be saved.".to_owned());
        sanitized["error"] = Value::String(message);
    }
    tool_result(sanitized, false)
}

/// Shape one async component-insert outcome. Editor failures
/// (`ok:false`) pass through as tool errors; clear outcomes (`pending`,
/// `inserted`, `canceled`, `stale`, `failed`, `busy`,
/// `unsupported-host`) pass through verbatim.
fn insert_component_result(value: Value) -> CallToolResult {
    if value.get("ok").and_then(Value::as_bool) == Some(false) {
        return tool_result(value, true);
    }
    let outcome = value.get("outcome").and_then(Value::as_str);
    let revision = value.get("revision").and_then(Value::as_u64);
    let generation = value.get("generation").and_then(Value::as_str);
    let outcome_valid = matches!(
        outcome,
        Some(
            "pending" | "inserted" | "canceled" | "stale" | "failed" | "busy" | "unsupported-host"
        )
    );
    if !outcome_valid || revision.is_none() || generation.is_none() {
        return tool_error(
            codes::INCOMPATIBLE,
            "The Modler app returned an unexpected insert component result.",
        );
    }
    tool_result(value, false)
}

/// Shape one async normal-map assignment outcome. Editor failures
/// (`ok:false`) pass through as tool errors; clear outcomes (`pending`,
/// `assigned`, `canceled`, `stale`, `failed`, `busy`,
/// `unsupported-host`) pass through verbatim. No filename, path or
/// image-bytes field is ever part of the result shape.
fn assign_normal_map_result(value: Value) -> CallToolResult {
    if value.get("ok").and_then(Value::as_bool) == Some(false) {
        return tool_result(value, true);
    }
    let outcome = value.get("outcome").and_then(Value::as_str);
    let revision = value.get("revision").and_then(Value::as_u64);
    let generation = value.get("generation").and_then(Value::as_str);
    let outcome_valid = matches!(
        outcome,
        Some(
            "pending" | "assigned" | "canceled" | "stale" | "failed" | "busy" | "unsupported-host"
        )
    );
    if !outcome_valid || revision.is_none() || generation.is_none() {
        return tool_error(
            codes::INCOMPATIBLE,
            "The Modler app returned an unexpected assign normal map result.",
        );
    }
    tool_result(value, false)
}

/// Shape one async model-import outcome. Editor failures (`ok:false`)
/// pass through as tool errors; clear outcomes (`pending`, `imported`,
/// `canceled`, `stale`, `failed`, `busy`, `unsupported-host`) pass
/// through verbatim. No filename or path field is ever part of the
/// result shape (missing companions are basenames only).
fn import_model_result(value: Value) -> CallToolResult {
    if value.get("ok").and_then(Value::as_bool) == Some(false) {
        return tool_result(value, true);
    }
    let outcome = value.get("outcome").and_then(Value::as_str);
    let revision = value.get("revision").and_then(Value::as_u64);
    let generation = value.get("generation").and_then(Value::as_str);
    let outcome_valid = matches!(
        outcome,
        Some(
            "pending" | "imported" | "canceled" | "stale" | "failed" | "busy" | "unsupported-host"
        )
    );
    if !outcome_valid || revision.is_none() || generation.is_none() {
        return tool_error(
            codes::INCOMPATIBLE,
            "The Modler app returned an unexpected import model result.",
        );
    }
    tool_result(value, false)
}

/// Shape one async native-open outcome. Editor failures (`ok:false`, e.g.
/// a stale start pin) pass through as tool errors; clear outcomes
/// (`pending`, `opened`, `canceled`, `stale`, `failed`, `busy`,
/// `confirmation-required`, `unsupported-host`) pass through verbatim.
/// No filename or path field is ever part of the result shape.
fn open_project_result(value: Value) -> CallToolResult {
    if value.get("ok").and_then(Value::as_bool) == Some(false) {
        return tool_result(value, true);
    }
    let outcome = value.get("outcome").and_then(Value::as_str);
    let revision = value.get("revision").and_then(Value::as_u64);
    let generation = value.get("generation").and_then(Value::as_str);
    let outcome_valid = matches!(
        outcome,
        Some(
            "pending"
                | "opened"
                | "canceled"
                | "stale"
                | "failed"
                | "busy"
                | "confirmation-required"
                | "unsupported-host"
        )
    );
    if !outcome_valid || revision.is_none() || generation.is_none() {
        return tool_error(
            codes::INCOMPATIBLE,
            "The Modler app returned an unexpected open project result.",
        );
    }
    tool_result(value, false)
}

/// Shape one guarded template-replacement outcome. Editor failures
/// (`ok:false`, e.g. a stale revision) pass through as tool errors; clear
/// host outcomes (`created`, `confirmation-required`, `busy`,
/// `unsupported-host`, `failed`) pass through verbatim.
fn new_project_result(value: Value) -> CallToolResult {
    if value.get("ok").and_then(Value::as_bool) == Some(false) {
        return tool_result(value, true);
    }
    let outcome = value.get("outcome").and_then(Value::as_str);
    let revision = value.get("revision").and_then(Value::as_u64);
    let generation = value.get("generation").and_then(Value::as_str);
    let template = value.get("template").and_then(Value::as_str);
    let outcome_valid = matches!(
        outcome,
        Some("created" | "confirmation-required" | "busy" | "unsupported-host" | "failed")
    );
    let template_valid = matches!(template, Some("blank" | "prop-starter"));
    if !outcome_valid || revision.is_none() || generation.is_none() || !template_valid {
        return tool_error(
            codes::INCOMPATIBLE,
            "The Modler app returned an unexpected new project result.",
        );
    }
    tool_result(value, false)
}

/// Shape one native save outcome. Editor failures (`ok:false`, e.g. a stale
/// revision) pass through as tool errors; clear host outcomes pass through
/// verbatim as structured content with no path anywhere in the result.
fn save_result(value: Value) -> CallToolResult {
    if value.get("ok").and_then(Value::as_bool) == Some(false) {
        return tool_result(value, true);
    }
    let outcome = value.get("outcome").and_then(Value::as_str);
    let revision = value.get("revision").and_then(Value::as_u64);
    let generation = value.get("generation").and_then(Value::as_str);
    let dirty = value.get("dirty").and_then(Value::as_bool);
    let outcome_valid = matches!(
        outcome,
        Some("saved" | "unsaved" | "canceled" | "busy" | "stale" | "failed" | "unsupported-host")
    );
    if !outcome_valid || revision.is_none() || generation.is_none() || dirty.is_none() {
        return tool_error(
            codes::INCOMPATIBLE,
            "The Modler app returned an unexpected save result.",
        );
    }
    tool_result(value, false)
}

/// Shape one native snapshot as an MCP embedded blob resource plus structured
/// metadata, mirroring `export_scene`. The base64 archive stays out of
/// structuredContent so hosts receive it exactly once.
fn snapshot_result(value: Value) -> CallToolResult {
    if value.get("ok").and_then(Value::as_bool) == Some(false) {
        return tool_result(value, true);
    }

    let revision = value.get("revision").and_then(Value::as_u64);
    let generation = value.get("generation").and_then(Value::as_str);
    let filename = value.get("filename").and_then(Value::as_str);
    let media_type = value.get("mediaType").and_then(Value::as_str);
    let byte_length = value.get("byteLength").and_then(Value::as_u64);
    let bytes = value.get("bytes").and_then(Value::as_str);
    let (Some(revision), Some(filename), Some(media_type), Some(byte_length), Some(bytes)) =
        (revision, filename, media_type, byte_length, bytes)
    else {
        return tool_error(
            codes::INCOMPATIBLE,
            "The Modler app returned an unexpected snapshot result.",
        );
    };
    if media_type != "application/zip" || filename.trim().is_empty() || bytes.is_empty() {
        return tool_error(
            codes::INCOMPATIBLE,
            "The Modler app returned an unexpected snapshot result.",
        );
    }

    let mut structured = json!({
        "ok": true,
        "revision": revision,
        "filename": filename,
        "mediaType": media_type,
        "byteLength": byte_length,
    });
    if let Some(generation) = generation {
        structured["generation"] = Value::String(generation.to_owned());
    }
    let mut result = CallToolResult::structured(structured);
    result.content = vec![ContentBlock::resource(
        ResourceContents::BlobResourceContents {
            uri: snapshot_resource_uri(filename),
            mime_type: Some(media_type.to_owned()),
            blob: bytes.to_owned(),
            meta: None,
        },
    )];
    result.is_error = Some(false);
    result
}

/// Short creation guide served as the MCP server instructions. Keeps
/// the safety/revision rules from the long form while pointing at
/// offline `get_modeling_reference` lookups and validated examples
/// instead of repeating tool/query detail inline.
const SERVER_INSTRUCTIONS: &str = "Lowpoly Modler: blockout -> silhouette -> paint -> motion -> delivery. Start summary first: inspect_scene {query:{kind:\"summary\"}} gives revision/identity/totals; use scoped parts/faces, not blanket reads. Summary selection has counts only; resolve selected ids with full inspect_scene({}). Keep reads/advice read-only. Pin edits/renders/exports to revision; apply_edits never infers revision, never retries. On stale-revision/uncertain writes reinspect and recompute; never replay. remember:true on explicit clips/cameras/keys/camera-keys/parts/groups query adds cacheToken; repeat query with ifUnchanged for unchanged receipt. Stale/missing tokens return full rows; omit options to recover. Refresh after compaction; never reuse across role or project changes. Conventions +Y up, +Z front, parent-local, XYZW; scale/palette from request. get_modeling_reference topic=primitives, topic=query, topic=examples; also command/index. Render early, two views, silhouette before surface detail; final contact/appearance. Paint unmapped faces in one undoable batch: make-face-paintable then fill-face. unsaved save/snapshot pinned (no path). project-replaced/scene-reset: fresh summary or query-free full inspect_scene; verify identity/reacquire. Never replay prior ids.";

const COMPACT_SERVER_INSTRUCTIONS: &str = "summary first: inspect_scene summary gives revision/identity/totals; scoped parts/faces; summary selection has counts only; resolve selected ids via full read. blockout->silhouette->paint->delivery. create_part, assemble, repeat, style_parts, build_assembly, render_preview, inspect_object, review_model (text-only; visibilityChecks, focusIds/detailPairs, includePreview:true, captureBaseline->baselineId, compareTo). apply_edits advanced fallback. Name important features; captureBaseline before major changes; inspect small view set; correct one supported issue; remeasure; simple edits. weld-preview; separate explicit authorization. Pin edits/renders/exports; apply_edits never infers revision, never retries. stale-revision/uncertain writes: reinspect/recompute; never replay/reuse prior ids. remember:true adds cacheToken. Repeat query with ifUnchanged only while rows are retained. Stale/missing tokens return full rows; omit both to refresh after compaction. Never reuse across role/project changes. +Y up, +Z front, parent-local, XYZW. get_modeling_reference topic=primitives, topic=query, topic=examples. Render early: two views; silhouette before surface detail; final contact/appearance. Paint: undoable batch: make-face-paintable then fill-face. unsaved save/snapshot pinned (no path). project-replaced: fresh summary or query-free inspect_scene; verify identity/reacquire. read-only.";

impl ServerHandler for SceneServer {
    fn get_info(&self) -> ServerConfig {
        let mut meta = MetaObject::new();
        meta.insert(
            BUILD_IDENTITY_META_KEY.to_owned(),
            serde_json::to_value(self.build_identity.clone())
                .expect("build identity serializes to JSON"),
        );
        if let Some(host) = &self.specialist {
            meta.insert(
                specialist::SPECIALIST_META_KEY.to_owned(),
                specialist::metadata_json(host, self.catalog_profile),
            );
        }
        let base_instructions = match self.catalog_profile {
            CatalogProfile::Full => SERVER_INSTRUCTIONS,
            CatalogProfile::Compact => COMPACT_SERVER_INSTRUCTIONS,
        };
        let instructions = match &self.specialist {
            Some(host) => {
                let mut text = format!(
                    "{base_instructions}{}",
                    specialist::SERVER_INSTRUCTIONS_SUFFIX
                );
                if let Some(role) = host.configured_role() {
                    text.push_str(&specialist::server_role_instruction_note(role));
                }
                text
            }
            None => base_instructions.to_owned(),
        };
        let mut config = ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
            .with_server_info(Implementation::new(
                self.server_name.clone(),
                env!("CARGO_PKG_VERSION"),
            ))
            .with_instructions(instructions);
        config.meta = Some(meta);
        config
    }

    async fn list_tools(
        &self,
        _request: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, McpError> {
        Ok(ListToolsResult {
            tools: self.tools.clone(),
            ..Default::default()
        })
    }

    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        _context: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, McpError> {
        self.dispatch(request.name.as_ref(), request.arguments.unwrap_or_default())
            .await
    }
}

/// Parse the embedded tool catalog for schema-focused tests.
pub fn tool_catalog() -> (String, Vec<Tool>) {
    tool_catalog_for(CatalogProfile::Full)
}

/// Parse the embedded tool catalog for one selected profile.
pub fn tool_catalog_for(catalog_profile: CatalogProfile) -> (String, Vec<Tool>) {
    let catalog = load_catalog_for(catalog_profile);
    let server_name = catalog.server_name;
    let tools = catalog.tools.into_iter().map(ToolSpec::into_tool).collect();
    (server_name, tools)
}

pub fn tool_catalog_for_capability(
    catalog_profile: CatalogProfile,
    generated_enabled: bool,
) -> (String, Vec<Tool>) {
    let catalog = load_catalog_for_capability(catalog_profile, generated_enabled);
    (
        catalog.server_name,
        catalog.tools.into_iter().map(ToolSpec::into_tool).collect(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Map;
    use std::collections::VecDeque;
    use std::sync::Mutex;

    #[test]
    fn generated_component_tool_catalog_and_receipt_contract_are_strict() {
        for profile in [CatalogProfile::Full, CatalogProfile::Compact] {
            let (_, tools) = tool_catalog_for_capability(profile, true);
            let tool = tools
                .iter()
                .find(|tool| tool.name.as_ref() == APPLY_GENERATED_COMPONENT)
                .unwrap();
            let schema = serde_json::to_value(tool).unwrap();
            assert_eq!(schema["inputSchema"]["additionalProperties"], false);
            assert_eq!(
                schema["inputSchema"]["properties"]["generation"]["type"],
                "string"
            );
            assert_eq!(
                schema["inputSchema"]["properties"]["operation"]["enum"],
                json!(["create", "regenerate"])
            );
        }
        let create = json!({"mode":"preflight","operation":"create","generation":"project#1.0.session.0","baseRevision":7,
            "artifactId":"0123456789abcdef0123456789abcdef","digest":"a".repeat(64),"compressedBytes":19000,"expiresAt":1893456000000u64});
        assert!(generated_component_request(create.as_object().unwrap()).is_ok());
        let mut regenerate = create.as_object().unwrap().clone();
        regenerate.insert("operation".into(), json!("regenerate"));
        assert!(generated_component_request(&regenerate).is_err());
        regenerate.insert("targetRootId".into(), json!("root-one"));
        assert!(generated_component_request(&regenerate).is_ok());
        regenerate.insert("translation".into(), json!({"x":0,"y":0,"z":0}));
        assert!(generated_component_request(&regenerate).is_err());
        assert!(specialist::validate_role_tool(
            specialist::SpecialistRole::Reviewer,
            APPLY_GENERATED_COMPONENT
        )
        .is_err());
        assert!(specialist::validate_role_tool(
            specialist::SpecialistRole::Geometry,
            APPLY_GENERATED_COMPONENT
        )
        .is_ok());
    }

    #[test]
    fn generated_component_discovery_and_identity_follow_capability() {
        for profile in [CatalogProfile::Full, CatalogProfile::Compact] {
            let off =
                SceneServer::with_profile_capability(Arc::new(DetachedTransport), profile, false);
            let on =
                SceneServer::with_profile_capability(Arc::new(DetachedTransport), profile, true);
            assert!(!off
                .tools
                .iter()
                .any(|tool| tool.name.as_ref() == APPLY_GENERATED_COMPONENT));
            assert!(on
                .tools
                .iter()
                .any(|tool| tool.name.as_ref() == APPLY_GENERATED_COMPONENT));
            assert_ne!(
                off.build_identity.catalog_fingerprint,
                on.build_identity.catalog_fingerprint
            );
            assert_eq!(off.build_identity.catalog_profile, profile.as_str());
            assert_eq!(on.build_identity.catalog_profile, profile.as_str());
        }
    }

    const SCENE: &str = include_str!("../fixtures/scene-inspection.json");
    const SUCCESS: &str = include_str!("../fixtures/apply-success-result.json");
    const STALE: &str = include_str!("../fixtures/apply-stale-result.json");
    const INVALID: &str = include_str!("../fixtures/apply-invalid-result.json");

    fn json_of(text: &str) -> Value {
        serde_json::from_str(text).unwrap()
    }

    fn structured(result: &CallToolResult) -> &Value {
        result.structured_content.as_ref().unwrap()
    }

    fn text_of(result: &CallToolResult) -> String {
        match &result.content[0] {
            ContentBlock::Text(text) => text.text.clone(),
            other => panic!("expected text content, got {other:?}"),
        }
    }

    #[derive(Default)]
    struct RecordingTransport {
        batch: Mutex<Option<Value>>,
        query: Mutex<Option<Option<Value>>>,
        render: Mutex<Option<Value>>,
        export: Mutex<Option<Value>>,
        save: Mutex<Option<Value>>,
        snapshot: Mutex<Option<Value>>,
        new_project: Mutex<Option<Value>>,
        open_project: Mutex<Option<Value>>,
        import_model: Mutex<Option<Value>>,
        insert_component: Mutex<Option<Value>>,
        assign_normal_map: Mutex<Option<Value>>,
        bake: Mutex<Option<Value>>,
        reply: Mutex<Option<Value>>,
        inspect_reply: Mutex<Option<Value>>,
        render_reply: Mutex<Option<Value>>,
        render_error: Mutex<Option<SceneTransportError>>,
        inspect_error: Mutex<Option<SceneTransportError>>,
        apply_error: Mutex<Option<SceneTransportError>>,
    }

    impl SceneTransport for RecordingTransport {
        fn camera_view(
            &self,
            query: Map<String, Value>,
        ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
            Box::pin(async move {
                *self.query.lock().unwrap() = Some(Some(Value::Object(query)));
                Ok(json!({"ok": true, "revision": 7}))
            })
        }

        fn inspect(
            &self,
            query: Option<Map<String, Value>>,
        ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
            Box::pin(async move {
                *self.query.lock().unwrap() = Some(query.map(Value::Object));
                if let Some(error) = self.inspect_error.lock().unwrap().clone() {
                    return Err(error);
                }
                Ok(self
                    .inspect_reply
                    .lock()
                    .unwrap()
                    .clone()
                    .unwrap_or_else(|| json_of(SCENE)))
            })
        }

        fn apply(&self, batch: Value) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
            Box::pin(async move {
                *self.batch.lock().unwrap() = Some(batch);
                if let Some(error) = self.apply_error.lock().unwrap().clone() {
                    return Err(error);
                }
                let value = self
                    .reply
                    .lock()
                    .unwrap()
                    .clone()
                    .unwrap_or_else(|| json_of(SUCCESS));
                Ok(value)
            })
        }

        fn render(
            &self,
            request: Value,
        ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
            Box::pin(async move {
                *self.render.lock().unwrap() = Some(request);
                if let Some(error) = self.render_error.lock().unwrap().clone() {
                    return Err(error);
                }
                if let Some(reply) = self.render_reply.lock().unwrap().clone() {
                    return Ok(reply);
                }
                Ok(json!({
                    "ok": true,
                    "revision": 7,
                    "width": 32,
                    "height": 24,
                    "png": "iVBORw0KGgo=",
                }))
            })
        }

        fn export(
            &self,
            request: Value,
        ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
            Box::pin(async move {
                *self.export.lock().unwrap() = Some(request);
                Ok(json!({
                    "ok": true,
                    "revision": 7,
                    "filename": "Export fixture.glb",
                    "mediaType": "model/gltf-binary",
                    "byteLength": 4,
                    "glb": "Z2xURg==",
                }))
            })
        }

        fn save_project(
            &self,
            request: Value,
        ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
            Box::pin(async move {
                *self.save.lock().unwrap() = Some(request);
                Ok(json!({
                    "ok": true,
                    "outcome": "saved",
                    "revision": 7,
                    "generation": "project#1.1.session.0",
                    "dirty": false,
                    "savedRevision": 7,
                }))
            })
        }

        fn snapshot_project(
            &self,
            request: Value,
        ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
            Box::pin(async move {
                *self.snapshot.lock().unwrap() = Some(request);
                Ok(json!({
                    "ok": true,
                    "revision": 7,
                    "generation": "project#1.1.session.0",
                    "filename": "Snapshot fixture.lowpoly",
                    "mediaType": "application/zip",
                    "byteLength": 4,
                    "bytes": "UEsDBA==",
                }))
            })
        }

        fn new_project(
            &self,
            request: Value,
        ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
            Box::pin(async move {
                *self.new_project.lock().unwrap() = Some(request);
                Ok(json!({
                    "ok": true,
                    "outcome": "created",
                    "revision": 8,
                    "generation": "project#1.2.session.1",
                    "template": "prop-starter",
                    "dirty": false,
                    "savedRevision": 8,
                }))
            })
        }

        fn open_project(
            &self,
            request: Value,
        ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
            Box::pin(async move {
                *self.open_project.lock().unwrap() = Some(request);
                Ok(json!({
                    "ok": true,
                    "outcome": "pending",
                    "revision": 7,
                    "generation": "project#1.1.session.0",
                    "dirty": false,
                    "requestId": "open-1",
                }))
            })
        }

        fn import_model(
            &self,
            request: Value,
        ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
            Box::pin(async move {
                *self.import_model.lock().unwrap() = Some(request);
                Ok(json!({
                    "ok": true,
                    "outcome": "pending",
                    "kind": "import",
                    "revision": 7,
                    "generation": "project#1.1.session.0",
                    "dirty": false,
                    "requestId": "import-1",
                }))
            })
        }

        fn insert_component(
            &self,
            request: Value,
        ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
            Box::pin(async move {
                *self.insert_component.lock().unwrap() = Some(request);
                Ok(json!({
                    "ok": true,
                    "outcome": "pending",
                    "kind": "component",
                    "revision": 7,
                    "generation": "project#1.1.session.0",
                    "dirty": false,
                    "requestId": "component-1",
                }))
            })
        }

        fn assign_normal_map(
            &self,
            request: Value,
        ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
            Box::pin(async move {
                *self.assign_normal_map.lock().unwrap() = Some(request);
                Ok(json!({
                    "ok": true,
                    "outcome": "pending",
                    "kind": "normal-map",
                    "revision": 7,
                    "generation": "project#1.1.session.0",
                    "dirty": false,
                    "requestId": "normal-map-1",
                }))
            })
        }

        fn bake_surface_normals(
            &self,
            request: Value,
        ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
            Box::pin(async move {
                *self.bake.lock().unwrap() = Some(request);
                Ok(json!({
                    "ok": true,
                    "action": "start",
                    "jobId": "bake-job-1",
                    "status": "running",
                    "revision": 7,
                }))
            })
        }
    }

    #[tokio::test]
    async fn transient_camera_view_and_animated_component_arguments() {
        let transport = Arc::new(RecordingTransport::default());
        let server = SceneServer::new(transport.clone());
        for id in [json!("wide"), Value::Null] {
            let input = json!({"baseRevision":7,"cameraId":id});
            let result = server
                .dispatch(CAMERA_VIEW, input.as_object().unwrap().clone())
                .await
                .unwrap();
            assert_eq!(complete_result(result).is_error, Some(false));
            assert_eq!(*transport.query.lock().unwrap(), Some(Some(input)));
        }
        let invalid = server.dispatch(CAMERA_VIEW, Map::new()).await.unwrap();
        assert_eq!(complete_result(invalid).is_error, Some(true));
        let insert = json!({"baseRevision":7,"animated":true,"parentGroupId":"mount"});
        assert_eq!(
            server
                .insert_value(insert.as_object().unwrap().clone())
                .await
                .is_error,
            Some(false)
        );
        assert_eq!(*transport.insert_component.lock().unwrap(), Some(insert));
    }

    #[test]
    fn catalog_exposes_exactly_the_fourteen_scene_tools() {
        let (server_name, tools) = tool_catalog();
        assert_eq!(server_name, SERVER_NAME);
        let names: Vec<_> = tools.iter().map(|tool| tool.name.as_ref()).collect();
        assert_eq!(
            names,
            [
                INSPECT_SCENE,
                APPLY_EDITS,
                RENDER_SCENE,
                EXPORT_SCENE,
                SAVE_PROJECT,
                SNAPSHOT_PROJECT,
                NEW_PROJECT,
                OPEN_PROJECT,
                IMPORT_MODEL,
                INSERT_COMPONENT,
                BAKE_SURFACE_NORMALS,
                ASSIGN_NORMAL_MAP,
                CAMERA_VIEW,
                GET_MODELING_REFERENCE
            ]
        );
    }

    #[test]
    fn embedded_schema_advertises_skin_authoring_commands() {
        // A3: the six authoring commands must route through the embedded
        // apply_edits schema in BOTH the full and compact catalogs, with
        // closed objects and no filesystem path fields (picker-only hosts).
        // Compact catalog inlines commands (no $defs): assert the type enum.
        {
            let compact: Value = serde_json::from_str(COMPACT_TOOLS_SCHEMA).unwrap();
            let apply = compact["tools"]
                .as_array()
                .unwrap()
                .iter()
                .find(|tool| tool["name"] == "apply_edits")
                .expect("compact catalog must advertise apply_edits");
            let kinds = apply["inputSchema"]["properties"]["commands"]["items"]["properties"]["type"]["enum"]
                .as_array()
                .unwrap();
            for kind in [
                "bind-skin",
                "set-skin-weights",
                "bind-procedural-chain",
                "transfer-weights",
                "replace-component",
                "exchange-weighted-module",
            ] {
                assert!(kinds.iter().any(|value| value == kind), "compact catalog must route {kind}");
            }
        }
        for (label, catalog) in [("full", SCENE_TOOLS_SCHEMA)] {
            let value: Value = serde_json::from_str(catalog).unwrap();
            let apply = value["tools"]
                .as_array()
                .unwrap()
                .iter()
                .find(|tool| tool["name"] == "apply_edits")
                .unwrap_or_else(|| panic!("{label} catalog must advertise apply_edits"));
            let defs = apply["inputSchema"]["$defs"]
                .as_object()
                .unwrap_or_else(|| panic!("{label} apply_edits schema must carry $defs"));
            for (def, required) in [
                ("bindSkin", vec!["type", "partId", "rows"]),
                ("setSkinWeights", vec!["type", "partId", "operationId", "mode"]),
                ("bindProceduralChain", vec!["type", "partId"]),
                (
                    "transferWeights",
                    vec!["type", "sourcePartId", "targetPartId", "maxDistance", "minNormalDot"],
                ),
                ("replaceComponent", vec!["type", "slotId", "sourceRootId"]),
                ("exchangeWeightedModule", vec!["type", "slotId", "sourceRootId"]),
            ] {
                let schema = defs.get(def).unwrap_or_else(|| {
                    panic!("{label} apply_edits schema must define {def}")
                });
                assert_eq!(schema["type"], "object", "{label} {def} must be an object");
                assert_eq!(
                    schema["additionalProperties"], false,
                    "{label} {def} must be closed"
                );
                let got: Vec<&str> = schema["required"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|field| field.as_str().unwrap())
                    .collect();
                assert_eq!(got, required, "{label} {def} required fields");
                for forbidden in ["path", "sourcePath", "uri", "file"] {
                    assert!(
                        schema["properties"][forbidden].is_null(),
                        "{label} {def} must not accept a {forbidden} field"
                    );
                }
            }
            // bind-skin rows carry planner bindingName influences, bounded.
            let rows = &defs["bindSkin"]["properties"]["rows"];
            assert_eq!(rows["type"], "array");
            assert_eq!(rows["minItems"], 1);
            let influence = &rows["items"]["properties"]["influences"]["items"];
            assert!(influence["properties"]["bindingName"].is_object());
            assert!(influence["properties"]["joint"].is_null());
            // set-skin-weights modes are the W1 trio.
            let modes = defs["setSkinWeights"]["properties"]["mode"]["enum"]
                .as_array()
                .unwrap();
            for mode in ["rigid", "two-joint", "envelope"] {
                assert!(modes.iter().any(|value| value == mode), "{label} mode {mode}");
            }
        }
        // Discovery routing: skin-authoring stays an advertised query kind.
        assert!(reference_query_rows()
            .iter()
            .any(|row| row.kind == "skin-authoring"));
        assert!(reference_query_meta("skin-authoring").is_some());
    }

    #[test]
    fn embedded_schema_advertises_assign_normal_map() {
        let value: Value = serde_json::from_str(SCENE_TOOLS_SCHEMA).unwrap();
        let assign = value["tools"]
            .as_array()
            .unwrap()
            .iter()
            .find(|tool| tool["name"] == ASSIGN_NORMAL_MAP)
            .expect("published catalog must advertise assign_normal_map");
        assert_eq!(assign["annotations"]["readOnlyHint"], false);
        assert_eq!(assign["annotations"]["destructiveHint"], false);
        let schema = &assign["inputSchema"];
        assert_eq!(schema["type"], "object");
        assert_eq!(schema["additionalProperties"], false);
        assert_eq!(
            schema["required"].as_array().unwrap(),
            &vec![json!("baseRevision"), json!("textureId")]
        );
        for field in [
            "baseRevision",
            "textureId",
            "requestId",
            "directXInput",
            "strength",
            "enabled",
        ] {
            assert!(schema["properties"][field].is_object(), "missing {field}");
        }
        assert!(schema["properties"]["path"].is_null());
        assert!(schema["properties"]["bytes"].is_null());
        let description = assign["description"].as_str().unwrap();
        assert!(description.contains("shared picker slot"));
        assert!(description.contains("one undo"));
        assert!(description.contains("dimensions exactly matching"));
    }

    #[test]
    fn embedded_schema_advertises_bake_surface_normals() {
        let value: Value = serde_json::from_str(SCENE_TOOLS_SCHEMA).unwrap();
        let bake = value["tools"]
            .as_array()
            .unwrap()
            .iter()
            .find(|tool| tool["name"] == BAKE_SURFACE_NORMALS)
            .expect("published catalog must advertise bake_surface_normals");
        assert_eq!(bake["annotations"]["readOnlyHint"], false);
        assert_eq!(bake["annotations"]["destructiveHint"], false);
        let schema = &bake["inputSchema"];
        assert_eq!(schema["type"], "object");
        assert_eq!(schema["additionalProperties"], false);
        assert_eq!(
            schema["required"].as_array().unwrap(),
            &vec![json!("action")]
        );
        assert_eq!(
            schema["properties"]["action"]["enum"],
            json!(["start", "status", "cancel", "commit"])
        );
        for field in [
            "baseRevision",
            "sourcePartIds",
            "receiverPartIds",
            "receiverFaceIds",
            "projectionDistance",
            "normalStrength",
            "posePolicy",
            "jobId",
            "candidateId",
            "removePartIds",
        ] {
            assert!(schema["properties"][field].is_object(), "missing {field}");
        }
        assert_eq!(
            schema["properties"]["posePolicy"]["enum"],
            json!(["strict", "rigid-rest"])
        );
        assert!(bake["description"]
            .as_str()
            .unwrap()
            .contains("without re-applying"));
        assert!(bake["description"].as_str().unwrap().contains("rigid-rest"));
        let render = value["tools"]
            .as_array()
            .unwrap()
            .iter()
            .find(|tool| tool["name"] == RENDER_SCENE)
            .expect("render_scene advertised");
        for field in [
            "bakeCandidateId",
            "hidePartIds",
            "removePartIds",
            "lightDirection",
        ] {
            assert!(
                render["inputSchema"]["properties"][field].is_object(),
                "render_scene missing {field}"
            );
        }
    }

    #[tokio::test]
    async fn bake_start_forwards_verbatim_and_passes_outcome_through() {
        let transport = Arc::new(RecordingTransport::default());
        let server = SceneServer::new(transport.clone());
        let result = server
            .dispatch(
                BAKE_SURFACE_NORMALS,
                serde_json::json!({
                    "action": "start",
                    "baseRevision": 7,
                    "sourcePartIds": ["source"],
                    "receiverPartIds": ["receiver"],
                    "projectionDistance": 0.6
                })
                .as_object()
                .unwrap()
                .clone(),
            )
            .await
            .unwrap();
        let call = complete_result(result);
        assert_eq!(call.is_error, Some(false));
        assert_eq!(structured(&call)["jobId"], json!("bake-job-1"));
        let forwarded = transport.bake.lock().unwrap().clone().unwrap();
        assert_eq!(forwarded["action"], json!("start"));
        assert_eq!(forwarded["sourcePartIds"], json!(["source"]));

        let rigid = server
            .dispatch(
                BAKE_SURFACE_NORMALS,
                serde_json::json!({
                    "action": "start",
                    "baseRevision": 7,
                    "sourcePartIds": ["source"],
                    "receiverPartIds": ["receiver"],
                    "projectionDistance": 0.6,
                    "posePolicy": "rigid-rest"
                })
                .as_object()
                .unwrap()
                .clone(),
            )
            .await
            .unwrap();
        let rigid_call = complete_result(rigid);
        assert_eq!(rigid_call.is_error, Some(false));
        let rigid_forwarded = transport.bake.lock().unwrap().clone().unwrap();
        assert_eq!(rigid_forwarded["posePolicy"], json!("rigid-rest"));
    }

    #[tokio::test]
    async fn bake_rejects_malformed_arguments_before_forwarding() {
        let transport = Arc::new(RecordingTransport::default());
        let server = SceneServer::new(transport.clone());
        for arguments in [
            serde_json::json!({ "action": "bogus" }),
            serde_json::json!({ "action": "start", "baseRevision": 7 }),
            serde_json::json!({
                "action": "start",
                "baseRevision": 7,
                "sourcePartIds": ["source"],
                "receiverPartIds": ["receiver"],
                "projectionDistance": 0.6,
                "posePolicy": "loose"
            }),
            serde_json::json!({ "action": "commit", "baseRevision": 7 }),
            serde_json::json!({ "action": "status" }),
        ] {
            let result = server
                .dispatch(BAKE_SURFACE_NORMALS, arguments.as_object().unwrap().clone())
                .await
                .unwrap();
            let call = complete_result(result);
            assert_eq!(call.is_error, Some(true), "{arguments}");
            assert_eq!(structured(&call)["code"], json!("invalid-arguments"));
        }
        assert!(transport.bake.lock().unwrap().is_none());
    }

    #[test]
    fn bake_result_marks_typed_failures_and_rejects_malformed_outcomes() {
        let failed = bake_result(json!({
            "ok": false,
            "code": "ineligible-removal",
            "message": "maps alone",
        }));
        assert_eq!(failed.is_error, Some(true));
        assert_eq!(structured(&failed)["code"], json!("ineligible-removal"));
        let malformed = bake_result(json!({ "status": "ready" }));
        assert_eq!(malformed.is_error, Some(true));
        assert_eq!(structured(&malformed)["code"], json!("incompatible"));
    }

    #[test]
    fn embedded_schema_advertises_offline_modeling_reference() {
        let value: Value = serde_json::from_str(SCENE_TOOLS_SCHEMA).unwrap();
        let reference = value["tools"]
            .as_array()
            .unwrap()
            .iter()
            .find(|tool| tool["name"] == GET_MODELING_REFERENCE)
            .expect("published catalog must advertise get_modeling_reference");
        assert_eq!(reference["annotations"]["readOnlyHint"], true);
        assert_eq!(reference["annotations"]["destructiveHint"], false);
        assert_eq!(reference["annotations"]["idempotentHint"], true);
        let schema = &reference["inputSchema"];
        assert_eq!(schema["type"], "object");
        assert_eq!(schema["additionalProperties"], false);
        assert_eq!(
            schema["required"].as_array().unwrap(),
            &vec![json!("topic")]
        );
        assert_eq!(
            schema["properties"]["topic"]["enum"],
            json!([
                "index",
                "command",
                "primitives",
                "query",
                "examples",
                "intent"
            ])
        );
        assert_eq!(schema["properties"]["intent"]["type"], "string");
        assert_eq!(schema["properties"]["intent"]["minLength"], json!(1));
        assert_eq!(schema["properties"]["intent"]["maxLength"], json!(128));
        assert_eq!(schema["properties"]["name"]["type"], "string");
        assert_eq!(schema["properties"]["name"]["minLength"], json!(1));
        assert_eq!(schema["properties"]["name"]["maxLength"], json!(128));
        assert_eq!(
            schema["properties"]["cursor"]["$ref"],
            "#/$defs/referenceCursor"
        );
        assert_eq!(schema["$defs"]["referenceCursor"]["maxLength"], json!(128));
        assert!(reference["description"]
            .as_str()
            .unwrap()
            .contains("without opening the editor"));
    }

    #[test]
    fn embedded_schema_is_valid_json_with_read_only_inspect() {
        let value: Value = serde_json::from_str(SCENE_TOOLS_SCHEMA).unwrap();
        assert_eq!(value["serverName"], SERVER_NAME);
        let tools = value["tools"].as_array().unwrap();
        assert_eq!(tools.len(), 15);
        let inspect = &tools[0];
        assert_eq!(inspect["name"], INSPECT_SCENE);
        assert_eq!(inspect["annotations"]["readOnlyHint"], true);
        assert_eq!(inspect["inputSchema"]["type"], "object");
        assert!(inspect["inputSchema"]["properties"]["query"]["oneOf"].is_array());
        assert_eq!(inspect["inputSchema"]["additionalProperties"], false);
        let apply = &tools[1];
        assert_eq!(apply["name"], APPLY_EDITS);
        assert_eq!(
            apply["inputSchema"]["properties"]["dslVersion"]["type"],
            "integer"
        );
        assert_eq!(apply["inputSchema"]["properties"]["dslVersion"]["const"], 1);
        assert_eq!(
            apply["inputSchema"]["properties"]["commands"]["maxItems"],
            64
        );
        let render = &tools[2];
        assert_eq!(render["name"], RENDER_SCENE);
        assert_eq!(render["annotations"]["readOnlyHint"], true);
        assert_eq!(
            render["inputSchema"]["properties"]["baseRevision"]["minimum"],
            0
        );
        assert_eq!(render["inputSchema"]["properties"]["width"]["default"], 512);
        assert_eq!(
            render["inputSchema"]["properties"]["height"]["maximum"],
            1024
        );
        assert_eq!(
            render["inputSchema"]["properties"]["padding"]["maximum"],
            10
        );
        assert_eq!(render["inputSchema"]["properties"]["padding"]["minimum"], 0);
        assert_eq!(
            render["inputSchema"]["properties"]["zoom"]["exclusiveMinimum"],
            0
        );
        assert_eq!(render["inputSchema"]["properties"]["zoom"]["maximum"], 1000);
        assert_eq!(
            render["inputSchema"]["properties"]["view"]["enum"],
            json!(["front", "back", "left", "right", "three-quarter", "top"])
        );
        assert_eq!(
            render["inputSchema"]["properties"]["targetPartIds"]["items"]["pattern"],
            "\\S"
        );
        assert_eq!(
            render["inputSchema"]["properties"]["cameraMode"]["type"],
            "string"
        );
        assert_eq!(
            render["inputSchema"]["properties"]["cameraMode"]["enum"],
            json!(["physical"])
        );
        assert!(render["description"]
            .as_str()
            .unwrap()
            .contains("cameraMode"));
        assert_eq!(
            render["inputSchema"]["properties"]["background"]["anyOf"],
            json!([
                { "type": "string", "const": "transparent" },
                {
                    "type": "array",
                    "minItems": 3,
                    "maxItems": 3,
                    "items": { "type": "integer", "minimum": 0, "maximum": 255 }
                }
            ])
        );
        assert!(render["description"]
            .as_str()
            .unwrap()
            .contains("background"));
        assert_eq!(
            render["inputSchema"]["properties"]["ditheredLighting"]["type"],
            "boolean"
        );
        assert_eq!(
            render["inputSchema"]["properties"]["antialias"]["type"],
            "boolean"
        );
        assert_eq!(
            render["inputSchema"]["properties"]["outline"]["type"],
            "boolean"
        );
        assert!(render["description"].as_str().unwrap().contains("outline"));
        assert_eq!(
            render["inputSchema"]["properties"]["cameraId"]["type"],
            "string"
        );
        assert_eq!(
            render["inputSchema"]["properties"]["cameraId"]["minLength"],
            json!(1)
        );
        assert_eq!(
            render["inputSchema"]["properties"]["cameraId"]["pattern"],
            "\\S"
        );
        assert_eq!(
            render["inputSchema"]["properties"]["previewBatch"]["type"],
            "object"
        );
        let preview_batch_description = render["inputSchema"]["properties"]["previewBatch"]
            ["description"]
            .as_str()
            .unwrap();
        assert!(preview_batch_description.contains("add-part/create-group"));
        assert!(preview_batch_description.contains("add-part/create-group/add-mesh"));
        assert!(preview_batch_description.contains("previewDigest"));
        assert!(preview_batch_description.contains("weld-parts"));
        assert!(preview_batch_description.contains("transform-part/transform-group, additive"));
        assert!(!preview_batch_description.contains("transform-part/transform-group only"));
        assert!(!preview_batch_description.contains("Pure synchronous transform,"));
        assert!(render["description"].as_str().unwrap().contains(
            "transform-part/transform-group, additive (add-part/create-group/add-mesh), paint and key"
        ));
        assert!(render["description"]
            .as_str()
            .unwrap()
            .contains("previewImpacts"));
        assert!(!render["description"]
            .as_str()
            .unwrap()
            .contains("pure synchronous transform, add"));
        assert!(render["description"]
            .as_str()
            .unwrap()
            .contains("previewBatch"));
        assert_eq!(
            render["inputSchema"]["properties"]["visiblePixelTargets"]["type"],
            "array"
        );
        assert_eq!(
            render["inputSchema"]["properties"]["isolateNodeIds"]["type"],
            "array"
        );
        assert_eq!(
            render["inputSchema"]["properties"]["isolateNodeIds"]["minItems"],
            json!(1)
        );
        assert!(
            render["inputSchema"]["properties"]["isolateNodeIds"]
                .get("maxItems")
                .is_none(),
            "isolateNodeIds carries no catalog count cap (TS dedupes, no max)"
        );
        assert!(render["description"]
            .as_str()
            .unwrap()
            .contains("isolateNodeIds"));
        assert_eq!(
            render["inputSchema"]["properties"]["views"]["type"],
            "array"
        );
        assert_eq!(
            render["inputSchema"]["properties"]["views"]["maxItems"],
            json!(9)
        );
        assert_eq!(
            render["inputSchema"]["properties"]["columns"]["type"],
            "integer"
        );
        assert_eq!(
            render["inputSchema"]["properties"]["columns"]["minimum"],
            json!(1)
        );
        assert_eq!(
            render["inputSchema"]["properties"]["frames"]["type"],
            "array"
        );
        assert_eq!(
            render["inputSchema"]["properties"]["frames"]["maxItems"],
            json!(9)
        );
        assert_eq!(
            render["inputSchema"]["properties"]["frames"]["items"]["type"],
            "integer"
        );
        assert_eq!(
            render["inputSchema"]["properties"]["frames"]["items"]["minimum"],
            json!(0)
        );
        assert_eq!(
            render["inputSchema"]["properties"]["frames"]["items"]["maximum"],
            json!(9007199254740991u64)
        );
        assert!(render["inputSchema"]["properties"]["frames"]["description"]
            .as_str()
            .unwrap()
            .contains("locked camera"));
        assert_eq!(
            render["inputSchema"]["properties"]["visiblePixelTargets"]["maxItems"],
            json!(16)
        );
        assert!(render["description"].as_str().unwrap().contains("camera"));
        let fixed_camera = &render["inputSchema"]["properties"]["camera"];
        assert_eq!(fixed_camera["type"], "object");
        assert_eq!(fixed_camera["additionalProperties"], false);
        assert_eq!(
            fixed_camera["required"].as_array().unwrap(),
            &vec![json!("position"), json!("target")]
        );
        assert_eq!(
            fixed_camera["properties"]["position"]["$ref"],
            "#/$defs/vec3"
        );
        assert_eq!(fixed_camera["properties"]["target"]["$ref"], "#/$defs/vec3");
        assert_eq!(fixed_camera["properties"]["up"]["$ref"], "#/$defs/vec3");
        assert_eq!(
            fixed_camera["properties"]["projection"]["enum"],
            json!(["perspective", "orthographic"])
        );
        assert_eq!(
            fixed_camera["properties"]["fovDegrees"]["exclusiveMinimum"],
            json!(0)
        );
        assert_eq!(
            fixed_camera["properties"]["fovDegrees"]["exclusiveMaximum"],
            json!(180)
        );
        assert_eq!(
            fixed_camera["properties"]["orthoHeight"]["exclusiveMinimum"],
            json!(0)
        );
        assert_eq!(fixed_camera["properties"]["shift"]["type"], "object");
        assert_eq!(
            fixed_camera["properties"]["shift"]["additionalProperties"],
            false
        );
        assert_eq!(
            fixed_camera["properties"]["shift"]["required"]
                .as_array()
                .unwrap(),
            &vec![json!("x"), json!("y")]
        );
        assert_eq!(
            fixed_camera["properties"]["shift"]["properties"]["x"]["type"],
            "number"
        );
        assert_eq!(
            fixed_camera["properties"]["shift"]["properties"]["y"]["type"],
            "number"
        );
        assert_eq!(
            fixed_camera["properties"]["near"]["exclusiveMinimum"],
            json!(0)
        );
        assert_eq!(
            fixed_camera["properties"]["far"]["exclusiveMinimum"],
            json!(0)
        );
        // Local vec3 def inside the render schema (no cross-tool $ref).
        assert_eq!(
            render["inputSchema"]["$defs"]["vec3"],
            json!({
                "type": "object",
                "additionalProperties": false,
                "required": ["x", "y", "z"],
                "properties": {
                    "x": { "type": "number" },
                    "y": { "type": "number" },
                    "z": { "type": "number" }
                }
            })
        );
        assert!(render["description"]
            .as_str()
            .unwrap()
            .contains("unknown-part"));
        let export = &tools[3];
        assert_eq!(export["name"], EXPORT_SCENE);
        assert_eq!(export["annotations"]["readOnlyHint"], true);
        assert_eq!(
            export["inputSchema"]["properties"]["baseRevision"]["minimum"],
            0
        );
        assert_eq!(export["inputSchema"]["additionalProperties"], false);
        assert_eq!(
            export["inputSchema"]["required"].as_array().unwrap(),
            &vec![json!("baseRevision")]
        );
    }

    #[test]
    fn embedded_schema_advertises_shared_rig_library_eligibility_and_part_topology_queries() {
        let value: Value = serde_json::from_str(SCENE_TOOLS_SCHEMA).unwrap();
        let inspect = value["tools"]
            .as_array()
            .unwrap()
            .iter()
            .find(|tool| tool["name"] == INSPECT_SCENE)
            .expect("published catalog must advertise inspect_scene");
        let schema = &inspect["inputSchema"];
        assert!(schema["description"]
            .as_str()
            .unwrap()
            .contains("includeLibraryEligibility"));
        let one_of = schema["properties"]["query"]["oneOf"].as_array().unwrap();
        let refs: Vec<_> = one_of
            .iter()
            .map(|entry| entry["$ref"].as_str().unwrap())
            .collect();
        assert_eq!(
            refs,
            vec![
                "#/$defs/summaryQuery",
                "#/$defs/groupsQuery",
                "#/$defs/clipTrackSummaryQuery",
                "#/$defs/clipsQuery",
                "#/$defs/keysQuery",
                "#/$defs/facePaintQuery",
                "#/$defs/sheetLayoutQuery",
                "#/$defs/uvLayoutQuery",
                "#/$defs/intersectionsQuery",
                "#/$defs/contactGraphQuery",
                "#/$defs/scopedDiagnosticsQuery",
                "#/$defs/sharedRigQuery",
                "#/$defs/partTopologyQuery",
                "#/$defs/partsQuery",
                "#/$defs/facesQuery",
                "#/$defs/changesQuery",
                "#/$defs/geometryQuery",
                "#/$defs/simplifyJobQuery",
                "#/$defs/simplifyPreviewQuery",
                "#/$defs/packPreviewQuery",
                "#/$defs/deleteGroupPreviewQuery",
                "#/$defs/socketFitQuery",
                "#/$defs/primitiveSegmentsPreviewQuery",
                "#/$defs/exportBudgetQuery",
                "#/$defs/viewportStatsQuery",
                "#/$defs/nodeMetadataQuery",
                "#/$defs/assetCheckQuery",
                "#/$defs/skinAuthoringQuery",
                "#/$defs/cinematicBindingsQuery",
                "#/$defs/cinematicPlanQuery",
                "#/$defs/materialsQuery",
                "#/$defs/cinematicRecordsQuery",
                "#/$defs/reliefPagesQuery",
                "#/$defs/spatialQuery",
                "#/$defs/motionAnalysisQuery",
                "#/$defs/solidPaletteQuery",
                "#/$defs/surfaceAnalysisQuery",
                "#/$defs/colorConsolidationProposalQuery",
                "#/$defs/camerasQuery",
                "#/$defs/cameraKeysQuery",
                "#/$defs/screenLayoutQuery",
                "#/$defs/targetPreviewQuery",
                "#/$defs/savedPosesQuery",
                "#/$defs/posePreviewQuery",
                "#/$defs/shotPlanQuery",
                "#/$defs/shotAnalysisQuery",
                "#/$defs/instancesQuery",
                "#/$defs/lightingQuery",
                "#/$defs/bulkEditPreviewQuery",
                "#/$defs/editBatchPreflightQuery",
                "#/$defs/weldPreviewQuery",
                "#/$defs/shotRegionsQuery",
            ]
        );
        let defs = &schema["$defs"];
        let weld_preview = &defs["weldPreviewQuery"];
        assert_eq!(weld_preview["additionalProperties"], false);
        assert_eq!(
            weld_preview["required"].as_array().unwrap(),
            &vec![json!("kind"), json!("baseRevision"), json!("command")]
        );
        assert_eq!(weld_preview["properties"]["kind"]["const"], "weld-preview");
        assert_eq!(
            weld_preview["properties"]["command"]["required"]
                .as_array()
                .unwrap(),
            &vec![json!("type"), json!("partIds"), json!("destinationId")]
        );
        assert_eq!(
            weld_preview["properties"]["command"]["properties"]["type"]["const"],
            "weld-parts"
        );
        let summary = &defs["summaryQuery"];
        assert_eq!(summary["properties"]["kind"]["const"], "summary");
        assert_eq!(summary["additionalProperties"], false);
        assert_eq!(
            summary["required"].as_array().unwrap(),
            &vec![json!("kind")]
        );
        assert_eq!(
            summary["properties"]["cursor"]["$ref"],
            "#/$defs/inspectionCursor"
        );
        let groups = &defs["groupsQuery"];
        assert_eq!(groups["properties"]["kind"]["const"], "groups");
        assert_eq!(groups["additionalProperties"], false);
        assert_eq!(groups["required"].as_array().unwrap(), &vec![json!("kind")]);
        assert_eq!(
            groups["properties"]["parentGroupId"]["$ref"],
            "#/$defs/referenceId"
        );
        assert_eq!(
            groups["properties"]["includeDescendants"]["type"],
            "boolean"
        );
        assert_eq!(
            groups["properties"]["cursor"]["$ref"],
            "#/$defs/inspectionCursor"
        );
        assert!(groups["description"]
            .as_str()
            .unwrap()
            .contains("stale-revision"));
        let keys = &defs["keysQuery"];
        assert_eq!(keys["properties"]["kind"]["const"], "keys");
        assert_eq!(keys["additionalProperties"], false);
        assert_eq!(
            keys["required"].as_array().unwrap(),
            &vec![json!("kind"), json!("clipId")]
        );
        assert_eq!(keys["properties"]["clipId"]["$ref"], "#/$defs/referenceId");
        assert_eq!(keys["properties"]["nodeId"]["$ref"], "#/$defs/referenceId");
        assert_eq!(keys["properties"]["nodeIds"]["minItems"], 1);
        assert_eq!(keys["properties"]["nodeIds"]["maxItems"], 32);
        assert_eq!(keys["properties"]["nodeIds"]["uniqueItems"], true);
        assert_eq!(
            keys["properties"]["nodeIds"]["items"]["$ref"],
            "#/$defs/referenceId"
        );
        assert_eq!(keys["properties"]["channels"]["minItems"], 1);
        assert_eq!(keys["properties"]["channels"]["uniqueItems"], true);
        assert_eq!(keys["properties"]["includeDescendants"]["type"], "boolean");
        assert_eq!(
            keys["properties"]["cursor"]["$ref"],
            "#/$defs/inspectionCursor"
        );
        assert!(keys["description"]
            .as_str()
            .unwrap()
            .contains("authoredScale"));
        assert!(inspect["description"]
            .as_str()
            .unwrap()
            .contains("compact summary"));
        let asset_check = &defs["assetCheckQuery"];
        assert_eq!(asset_check["properties"]["kind"]["const"], "asset-check");
        assert_eq!(asset_check["additionalProperties"], false);
        assert_eq!(
            asset_check["required"].as_array().unwrap(),
            &vec![json!("kind"), json!("rootGroupId")]
        );
        assert_eq!(
            asset_check["properties"]["rootGroupId"]["$ref"],
            "#/$defs/referenceId"
        );
        assert_eq!(
            asset_check["properties"]["limits"]["additionalProperties"],
            false
        );
        let shared_rig = &defs["sharedRigQuery"];
        assert_eq!(shared_rig["properties"]["kind"]["const"], "shared-rig");
        assert_eq!(shared_rig["additionalProperties"], false);
        assert_eq!(
            shared_rig["required"].as_array().unwrap(),
            &vec![json!("kind")]
        );
        assert_eq!(
            shared_rig["properties"]["cursor"]["$ref"],
            "#/$defs/inspectionCursor"
        );
        let clips = &defs["clipsQuery"];
        assert_eq!(clips["required"].as_array().unwrap(), &vec![json!("kind")]);
        assert_eq!(
            clips["properties"]["includeLibraryEligibility"]["type"],
            "boolean"
        );
        let topology = &defs["partTopologyQuery"];
        assert_eq!(topology["properties"]["kind"]["const"], "part-topology");
        assert_eq!(topology["additionalProperties"], false);
        assert_eq!(
            topology["required"].as_array().unwrap(),
            &vec![json!("kind"), json!("partId"), json!("element")]
        );
        assert_eq!(
            topology["properties"]["partId"]["$ref"],
            "#/$defs/referenceId"
        );
        assert_eq!(
            topology["properties"]["element"]["enum"],
            json!(["vertices", "edges", "faces"])
        );
        assert_eq!(
            topology["properties"]["cursor"]["$ref"],
            "#/$defs/inspectionCursor"
        );
        let parts = &defs["partsQuery"];
        assert_eq!(parts["properties"]["kind"]["const"], "parts");
        assert_eq!(parts["additionalProperties"], false);
        assert_eq!(parts["required"].as_array().unwrap(), &vec![json!("kind")]);
        assert_eq!(
            parts["properties"]["groupId"]["$ref"],
            "#/$defs/referenceId"
        );
        assert_eq!(parts["properties"]["partId"]["$ref"], "#/$defs/referenceId");
        assert_eq!(parts["properties"]["includeDescendants"]["type"], "boolean");
        assert_eq!(
            parts["properties"]["fields"]["items"]["enum"],
            json!([
                "id",
                "name",
                "parentGroupId",
                "position",
                "rotation",
                "scale",
                "pivot",
                "bounds"
            ])
        );
        assert_eq!(
            parts["properties"]["cursor"]["$ref"],
            "#/$defs/inspectionCursor"
        );
        let faces = &defs["facesQuery"];
        assert_eq!(faces["properties"]["kind"]["const"], "faces");
        assert_eq!(faces["additionalProperties"], false);
        assert_eq!(faces["required"].as_array().unwrap(), &vec![json!("kind")]);
        assert_eq!(
            faces["properties"]["groupId"]["$ref"],
            "#/$defs/referenceId"
        );
        assert_eq!(faces["properties"]["partId"]["$ref"], "#/$defs/referenceId");
        assert_eq!(faces["properties"]["includeDescendants"]["type"], "boolean");
        assert_eq!(
            faces["properties"]["fields"]["items"]["enum"],
            json!([
                "id",
                "partId",
                "baseColor",
                "textureId",
                "paintable",
                "materialId"
            ])
        );
        assert_eq!(
            faces["properties"]["cursor"]["$ref"],
            "#/$defs/inspectionCursor"
        );
        assert!(inspect["description"]
            .as_str()
            .unwrap()
            .contains("Scoped parts and faces"));
        let changes = &defs["changesQuery"];
        assert_eq!(changes["properties"]["kind"]["const"], "changes");
        assert_eq!(changes["additionalProperties"], false);
        assert_eq!(
            changes["required"].as_array().unwrap(),
            &vec![json!("kind"), json!("sinceRevision")]
        );
        assert_eq!(changes["properties"]["sinceRevision"]["type"], "integer");
        assert_eq!(changes["properties"]["sinceRevision"]["minimum"], json!(0));
        assert_eq!(
            changes["properties"]["sinceRevision"]["maximum"],
            json!(9007199254740991u64)
        );
        assert_eq!(
            changes["properties"]["generation"]["$ref"],
            "#/$defs/referenceId"
        );
        assert_eq!(
            changes["properties"]["cursor"]["$ref"],
            "#/$defs/inspectionCursor"
        );
        assert!(inspect["description"]
            .as_str()
            .unwrap()
            .contains("resyncRequired"));
        let geometry = &defs["geometryQuery"];
        assert_eq!(geometry["properties"]["kind"]["const"], "geometry");
        assert_eq!(geometry["additionalProperties"], false);
        assert_eq!(
            geometry["required"].as_array().unwrap(),
            &vec![json!("kind")]
        );
        assert_eq!(
            geometry["properties"]["groupId"]["$ref"],
            "#/$defs/referenceId"
        );
        assert_eq!(
            geometry["properties"]["partId"]["$ref"],
            "#/$defs/referenceId"
        );
        assert_eq!(
            geometry["properties"]["includeDescendants"]["type"],
            "boolean"
        );
        assert_eq!(
            geometry["properties"]["rankBy"]["enum"],
            json!(["triangles", "polygons", "vertices"])
        );
        assert_eq!(
            geometry["properties"]["cursor"]["$ref"],
            "#/$defs/inspectionCursor"
        );
        assert!(inspect["description"]
            .as_str()
            .unwrap()
            .contains("geometry query"));
        let export_budget = &defs["exportBudgetQuery"];
        assert_eq!(
            export_budget["properties"]["kind"]["const"],
            "export-budget"
        );
        assert_eq!(export_budget["additionalProperties"], false);
        assert_eq!(
            export_budget["required"].as_array().unwrap(),
            &vec![json!("kind")]
        );
        assert_eq!(
            export_budget["properties"]
                .as_object()
                .unwrap()
                .keys()
                .collect::<Vec<_>>(),
            vec!["kind"]
        );
        assert!(inspect["description"]
            .as_str()
            .unwrap()
            .contains("export-budget query"));
        let viewport_stats = &defs["viewportStatsQuery"];
        assert_eq!(
            viewport_stats["properties"]["kind"]["const"],
            "viewport-stats"
        );
        assert_eq!(viewport_stats["additionalProperties"], false);
        assert_eq!(
            viewport_stats["required"].as_array().unwrap(),
            &vec![json!("kind")]
        );
        assert_eq!(
            viewport_stats["properties"]
                .as_object()
                .unwrap()
                .keys()
                .collect::<Vec<_>>(),
            vec!["kind", "playbackWindowMs"]
        );
        assert!(inspect["description"]
            .as_str()
            .unwrap()
            .contains("viewport-stats query"));
        let node_metadata = &defs["nodeMetadataQuery"];
        assert_eq!(
            node_metadata["properties"]["kind"]["const"],
            "node-metadata"
        );
        assert_eq!(node_metadata["additionalProperties"], false);
        assert_eq!(
            node_metadata["required"].as_array().unwrap(),
            &vec![json!("kind"), json!("nodeId")]
        );
        assert_eq!(
            node_metadata["properties"]["nodeId"]["$ref"],
            "#/$defs/referenceId"
        );
        assert!(inspect["description"]
            .as_str()
            .unwrap()
            .contains("node-metadata query"));
        let materials_query = &defs["materialsQuery"];
        assert_eq!(materials_query["properties"]["kind"]["const"], "materials");
        assert_eq!(materials_query["additionalProperties"], false);
        assert_eq!(
            materials_query["required"].as_array().unwrap(),
            &vec![json!("kind")]
        );
        assert_eq!(
            materials_query["properties"]["cursor"]["$ref"],
            "#/$defs/inspectionCursor"
        );
        assert!(inspect["description"]
            .as_str()
            .unwrap()
            .contains("materials query"));
        let spatial_query = &defs["spatialQuery"];
        assert_eq!(spatial_query["properties"]["kind"]["const"], "spatial");
        assert_eq!(spatial_query["additionalProperties"], false);
        assert_eq!(
            spatial_query["required"].as_array().unwrap(),
            &vec![json!("kind")]
        );
        assert_eq!(
            spatial_query["anyOf"],
            json!([{ "required": ["nodeId"] }, { "required": ["groupId"] }])
        );
        assert_eq!(
            spatial_query["properties"]["nodeId"]["$ref"],
            "#/$defs/referenceId"
        );
        assert_eq!(
            spatial_query["properties"]["groupId"]["$ref"],
            "#/$defs/referenceId"
        );
        assert_eq!(
            spatial_query["properties"]["clipId"]["$ref"],
            "#/$defs/referenceId"
        );
        assert_eq!(spatial_query["properties"]["frame"]["type"], "integer");
        assert_eq!(spatial_query["properties"]["frame"]["minimum"], json!(0));
        assert_eq!(
            spatial_query["properties"]["cursor"]["$ref"],
            "#/$defs/spatialPageCursor"
        );
        let mut spatial_property_keys: Vec<_> = spatial_query["properties"]
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        spatial_property_keys.sort_unstable();
        // Key order depends on serde_json preserve_order feature
        // unification (workspace builds enable it), so compare sorted.
        assert_eq!(
            spatial_property_keys,
            vec![
                "clipId",
                "cursor",
                "frame",
                "groupId",
                "includeDescendants",
                "kind",
                "nodeId"
            ]
        );
        assert_eq!(
            spatial_query["properties"]["includeDescendants"]["type"],
            "boolean"
        );
        assert!(spatial_query["description"]
            .as_str()
            .unwrap()
            .contains("bounds"));
        assert!(spatial_query["description"]
            .as_str()
            .unwrap()
            .contains("stale-revision"));
        let spatial_cursor = &defs["spatialPageCursor"];
        assert_eq!(spatial_cursor["additionalProperties"], false);
        assert_eq!(
            spatial_cursor["required"].as_array().unwrap(),
            &vec![json!("revision"), json!("offset")]
        );
        let mut spatial_cursor_property_keys: Vec<_> = spatial_cursor["properties"]
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        spatial_cursor_property_keys.sort_unstable();
        assert_eq!(
            spatial_cursor_property_keys,
            vec!["clipId", "frame", "offset", "revision"]
        );
        assert_eq!(
            spatial_cursor["properties"]["frame"]["anyOf"][0]["type"],
            "integer"
        );
        assert_eq!(
            spatial_cursor["properties"]["frame"]["anyOf"][0]["minimum"],
            json!(0)
        );
        assert_eq!(
            spatial_cursor["properties"]["frame"]["anyOf"][0]["maximum"],
            json!(9007199254740991i64)
        );
        assert_eq!(
            spatial_cursor["properties"]["frame"]["anyOf"][1],
            json!({ "type": "null" })
        );
        assert_eq!(
            spatial_cursor["properties"]["clipId"]["anyOf"],
            json!([{ "$ref": "#/$defs/referenceId" }, { "type": "null" }])
        );
        let cameras_query = &defs["camerasQuery"];
        assert_eq!(cameras_query["properties"]["kind"]["const"], "cameras");
        assert_eq!(cameras_query["additionalProperties"], false);
        assert_eq!(
            cameras_query["required"].as_array().unwrap(),
            &vec![json!("kind")]
        );
        assert_eq!(
            cameras_query["properties"]["cursor"]["$ref"],
            "#/$defs/inspectionCursor"
        );
        let mut cameras_property_keys: Vec<_> = cameras_query["properties"]
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        cameras_property_keys.sort_unstable();
        assert_eq!(cameras_property_keys, vec!["cameraId", "cursor", "kind"]);
        assert_eq!(
            cameras_query["properties"]["cameraId"]["$ref"],
            "#/$defs/referenceId"
        );
        let camera_keys_query = &defs["cameraKeysQuery"];
        assert_eq!(
            camera_keys_query["properties"]["kind"]["const"],
            "camera-keys"
        );
        assert_eq!(camera_keys_query["additionalProperties"], false);
        assert_eq!(
            camera_keys_query["required"].as_array().unwrap(),
            &vec![json!("kind"), json!("cameraId")]
        );
        assert_eq!(
            camera_keys_query["properties"]["cameraId"]["$ref"],
            "#/$defs/referenceId"
        );
        assert_eq!(
            camera_keys_query["properties"]["clipId"]["$ref"],
            "#/$defs/referenceId"
        );
        assert_eq!(camera_keys_query["properties"]["frame"]["type"], "integer");
        assert_eq!(
            camera_keys_query["properties"]["cursor"]["$ref"],
            "#/$defs/inspectionCursor"
        );
        let lighting_query = &defs["lightingQuery"];
        assert_eq!(lighting_query["properties"]["kind"]["const"], "lighting");
        assert_eq!(lighting_query["additionalProperties"], false);
        assert_eq!(
            lighting_query["required"].as_array().unwrap(),
            &vec![json!("kind")]
        );
        assert_eq!(
            lighting_query["properties"]
                .as_object()
                .unwrap()
                .keys()
                .collect::<Vec<_>>(),
            vec!["kind"]
        );
        assert!(lighting_query["description"]
            .as_str()
            .unwrap()
            .contains("pointLights"));
        let screen_layout_query = &defs["screenLayoutQuery"];
        assert_eq!(
            screen_layout_query["properties"]["kind"]["const"],
            "screen-layout"
        );
        assert_eq!(screen_layout_query["additionalProperties"], false);
        assert_eq!(
            screen_layout_query["required"].as_array().unwrap(),
            &vec![json!("kind"), json!("nodeIds")]
        );
        assert_eq!(
            screen_layout_query["anyOf"],
            json!([{ "required": ["cameraId"] }, { "required": ["camera"] }])
        );
        assert_eq!(
            screen_layout_query["properties"]["nodeIds"]["minItems"],
            json!(1)
        );
        assert_eq!(
            screen_layout_query["properties"]["nodeIds"]["maxItems"],
            json!(64)
        );
        assert_eq!(
            screen_layout_query["properties"]["nodeIds"]["items"]["$ref"],
            "#/$defs/referenceId"
        );
        assert_eq!(
            screen_layout_query["properties"]["cameraId"]["$ref"],
            "#/$defs/referenceId"
        );
        assert_eq!(
            screen_layout_query["properties"]["camera"]["required"],
            json!(["position", "target"])
        );
        assert_eq!(
            screen_layout_query["properties"]["camera"]["additionalProperties"],
            false
        );
        assert_eq!(
            screen_layout_query["properties"]["width"]["default"],
            json!(512)
        );
        assert!(
            screen_layout_query["properties"]
                .as_object()
                .unwrap()
                .get("cursor")
                .is_none(),
            "screen-layout is a bounded single page with no cursor"
        );
        assert!(screen_layout_query["description"]
            .as_str()
            .unwrap()
            .contains("normalized"));
        let instances_query = &defs["instancesQuery"];
        assert_eq!(instances_query["properties"]["kind"]["const"], "instances");
        assert_eq!(instances_query["additionalProperties"], false);
        assert_eq!(
            instances_query["required"].as_array().unwrap(),
            &vec![json!("kind")]
        );
        assert_eq!(
            instances_query["properties"]["cursor"]["$ref"],
            "#/$defs/inspectionCursor"
        );
        assert!(instances_query["description"]
            .as_str()
            .unwrap()
            .contains("instances"));
        let face_paint_query = &defs["facePaintQuery"];
        assert_eq!(
            face_paint_query["properties"]["kind"]["const"],
            "face-paint"
        );
        assert_eq!(face_paint_query["additionalProperties"], false);
        assert_eq!(
            face_paint_query["required"].as_array().unwrap(),
            &vec![json!("kind")]
        );
        assert_eq!(
            face_paint_query["anyOf"],
            json!([{ "required": ["faceId"] }, { "required": ["faceRef"] }])
        );
        let face_ref = &face_paint_query["properties"]["faceRef"];
        assert_eq!(face_ref["additionalProperties"], false);
        assert_eq!(
            face_ref["required"].as_array().unwrap(),
            &vec![json!("partId"), json!("name")]
        );
        assert_eq!(
            face_ref["properties"]["partId"]["$ref"],
            "#/$defs/referenceId"
        );
        assert_eq!(face_ref["properties"]["name"]["type"], "string");
        assert_eq!(face_ref["properties"]["name"]["minLength"], json!(1));
        assert_eq!(face_ref["properties"]["name"]["maxLength"], json!(128));
        assert_eq!(face_ref["properties"]["name"]["pattern"], "\\S");
        let simplify_preview = &defs["simplifyPreviewQuery"];
        assert_eq!(
            simplify_preview["properties"]["kind"]["const"],
            "simplify-preview"
        );
        assert_eq!(simplify_preview["additionalProperties"], false);
        assert_eq!(
            simplify_preview["required"].as_array().unwrap(),
            &vec![json!("kind")]
        );
        assert_eq!(
            simplify_preview["properties"]["groupId"]["$ref"],
            "#/$defs/referenceId"
        );
        assert_eq!(
            simplify_preview["properties"]["partId"]["$ref"],
            "#/$defs/referenceId"
        );
        assert_eq!(
            simplify_preview["properties"]["includeDescendants"]["type"],
            "boolean"
        );
        assert_eq!(
            simplify_preview["properties"]["cursor"]["$ref"],
            "#/$defs/inspectionCursor"
        );
        // Input schema names each preview query; tool description names
        // both previews jointly ("... return read-only per-part counts").
        assert!(schema["description"]
            .as_str()
            .unwrap()
            .contains("simplify-preview query"));
        assert!(inspect["description"]
            .as_str()
            .unwrap()
            .contains("simplify-preview"));
        assert!(inspect["description"]
            .as_str()
            .unwrap()
            .contains("return read-only per-part counts"));
        let primitive_segments_preview = &defs["primitiveSegmentsPreviewQuery"];
        assert_eq!(
            primitive_segments_preview["properties"]["kind"]["const"],
            "primitive-segments-preview"
        );
        assert_eq!(primitive_segments_preview["additionalProperties"], false);
        assert_eq!(
            primitive_segments_preview["required"].as_array().unwrap(),
            &vec![json!("kind"), json!("segments")]
        );
        assert_eq!(
            primitive_segments_preview["properties"]["segments"]["enum"],
            json!([8, 16, 32])
        );
        assert_eq!(
            primitive_segments_preview["properties"]["groupId"]["$ref"],
            "#/$defs/referenceId"
        );
        assert_eq!(
            primitive_segments_preview["properties"]["partId"]["$ref"],
            "#/$defs/referenceId"
        );
        assert_eq!(
            primitive_segments_preview["properties"]["includeDescendants"]["type"],
            "boolean"
        );
        assert_eq!(
            primitive_segments_preview["properties"]["cursor"]["$ref"],
            "#/$defs/inspectionCursor"
        );
        assert!(schema["description"]
            .as_str()
            .unwrap()
            .contains("primitive-segments-preview query"));
        assert!(inspect["description"]
            .as_str()
            .unwrap()
            .contains("primitive-segments-preview"));
        assert!(inspect["description"]
            .as_str()
            .unwrap()
            .contains("predicted savings"));

        // Tool discovery serves the same schema through tool_catalog().
        let (_, tools) = tool_catalog();
        let discovered = tools
            .iter()
            .find(|tool| tool.name.as_ref() == INSPECT_SCENE)
            .expect("tool discovery must advertise inspect_scene");
        let discovered_schema = Value::Object((*discovered.input_schema).clone());
        assert_eq!(discovered_schema, *schema);
    }

    #[test]
    fn generated_apply_schema_matches_advertised_schema() {
        let generated: Value = serde_json::from_str(APPLY_EDITS_GENERATED_SCHEMA).unwrap();
        assert_eq!(
            generated["generatedFrom"],
            json!("src/scripting/editBatchDeclarations.ts")
        );
        assert_eq!(
            generated["commands"],
            json!([
                "add-part",
                "transform-part",
                "create-group",
                "reparent-node",
                "transform-group",
                "set-world-transform",
                "rotate-group",
                "rotate-node",
                "look-at",
                "offset-along-axis",
                "fit-between",
                "attach-to-node",
                "place-on-face",
                "distribute-along-axis",
                "rotate-around-point",
                "align-axis",
                "resize-part",
                "set-part",
                "set-pivot",
                "delete-part",
                "duplicate-part",
                "fill-face",
                "create-clip",
                "update-clip",
                "delete-clip",
                "set-key",
                "move-key",
                "delete-key",
                "set-property-key",
                "replace-property-keys",
                "delete-property-key",
                "delete-property-track",
                "create-lamp",
                "patch-lamp",
                "attach-lamp",
                "aim-lamp",
                "convert-legacy-light",
                "delete-lamp",
                "make-face-paintable",
                "draw-face-shape",
                "set-group-pivot",
                "capture-shared-rig",
                "clear-shared-rig",
                "bind-skin",
                "set-skin-weights",
                "bind-procedural-chain",
                "transfer-weights",
                "replace-component",
                "exchange-weighted-module",
                "close-loop",
                "repeat-node-tracks",
                "set-edge-length",
                "set-face-shading",
                "cut-face",
                "bevel-edge",
                "transform-parts",
                "group-parts",
                "weld-parts",
                "linear-array",
                "radial-array",
                "radial-group-array",
                "mirror-group",
                "scatter-parts",
                "create-arc",
                "lathe-profile",
                "sweep-profile",
                "recolor-faces",
                "remap-solid-palette",
                "paint-gradient",
                "paint-stripes",
                "create-material",
                "update-material",
                "delete-material",
                "assign-material",
                "detach-material",
                "animate-rotation",
                "animate-orbit",
                "animate-oscillate",
                "animate-pulse",
                "simplify-parts",
                "pack-parts",
                "set-primitive-segments",
                "move-vertices",
                "pull-face",
                "inset-face",
                "align-parts",
                "set-dimensions",
                "loft-profile",
                "create-paint-sheet",
                "set-metadata",
                "project-uv",
                "transform-uv",
                "set-asset-profile",
                "set-sheet-layout",
                "create-socket",
                "save-camera",
                "set-presentation",
                "draw-face-shapes",
                "paint-pattern",
                "industrial-panels",
                "duplicate-group",
                "instance-group",
                "make-unique",
                "refresh-instances",
                "set-instance-material-override",
                "set-instance-paint-override",
                "clear-instance-paint-override",
                "allocate-face-region",
                "randomize-vertices",
                "taper-part",
                "bend-part",
                "twist-part",
                "shear-part",
                "smooth-part",
                "displace-part",
                "subdivide-part",
                "shell-part",
                "conform-part",
                "bridge-loops",
                "connect-points",
                "distribute-details",
                "extrude-profile",
                "panelize-quad",
                "wrap-around",
                "add-mesh",
                "create-shape",
                "update-annular-recipe",
                "update-longitudinal-loft",
                "bake-recipe",
                "update-radial-assembly",
                "create-surface",
                "create-paired-control-surfaces",
                "delete-group",
                "bulk-edit-parts",
                "detail-preset",
                "snap-sockets",
                "generate-height-from-paint",
                "draw-height-shape",
                "set-relief-strength",
                "set-relief-enabled",
                "remove-relief",
                "set-camera-key",
                "replace-camera-keys",
                "move-camera-key",
                "delete-camera-key",
                "bind-camera",
                "detach-camera",
                "remap-clip-time",
                "create-bezier-route",
                "modify-bezier-route",
                "delete-bezier-route",
                "create-path-constraint",
                "modify-path-constraint",
                "delete-path-constraint",
                "create-camera-rig",
                "modify-camera-rig",
                "delete-camera-rig",
                "bake-camera-rig",
                "bake-path-constraints",
                "apply-art-profile",
                "create-supported-aperture",
                "bind-curved-armor",
                "reflow-curved-armor",
                "detach-curved-armor",
                "pin-curved-armor",
                "set-animation-layer-muted",
                "bake-animation-layers",
                "set-scalar-curve-handle"
            ])
        );
        let generated_schema = &generated["inputSchema"];

        let published: Value = serde_json::from_str(SCENE_TOOLS_SCHEMA).unwrap();
        let apply = published["tools"]
            .as_array()
            .unwrap()
            .iter()
            .find(|tool| tool["name"] == APPLY_EDITS)
            .expect("published catalog must advertise apply_edits");
        let advertised = &apply["inputSchema"];

        // The published catalog's apply_edits.inputSchema is the generated
        // schema verbatim (spliced in by the generator), covering the batch
        // envelope and all 168 commands (180 $defs entries).
        assert_eq!(
            *generated_schema, *advertised,
            "published apply_edits.inputSchema must be the generated schema"
        );
        let generated_defs = generated_schema["$defs"].as_object().unwrap();
        assert_eq!(generated_defs.len(), 180);

        // Bounded relief commands (7t3.8): generation scope, height
        // shapes, strength/enabled/remove on one page; no PNG fields.
        let generate_height = &generated_defs["generateHeightFromPaint"];
        assert_eq!(
            generate_height["properties"]["type"]["const"],
            json!("generate-height-from-paint")
        );
        assert_eq!(
            generate_height["properties"]["scope"]["enum"],
            json!(["page", "face", "rect"])
        );
        assert_eq!(
            generate_height["properties"]["strength"]["maximum"],
            json!(4)
        );
        let draw_height = &generated_defs["drawHeightShape"];
        assert_eq!(
            draw_height["oneOf"].as_array().unwrap().len(),
            2,
            "both coordinate spaces must be described"
        );
        assert_eq!(
            draw_height["oneOf"][0]["properties"]["value"]["maximum"],
            json!(255)
        );
        assert!(
            draw_height["oneOf"][0]["properties"].get("color").is_none(),
            "height shapes carry a grayscale value, never colour/PNG bytes"
        );
        for name in ["setReliefStrength", "setReliefEnabled", "removeRelief"] {
            let def = &generated_defs[name];
            assert!(
                def["properties"]["textureId"].is_object(),
                "{name} must target one paint page by textureId"
            );
        }
        assert_eq!(
            generated_defs["setReliefStrength"]["properties"]["strength"]["maximum"],
            json!(4)
        );

        // Camera key and binding commands (FL8.15): typed keys, explicit key
        // batches, move/delete and binding apply/detach with strict fields.
        let set_camera_key = &generated_defs["setCameraKey"];
        assert_eq!(
            set_camera_key["properties"]["type"]["const"],
            "set-camera-key"
        );
        assert_eq!(
            set_camera_key["required"].as_array().unwrap(),
            &vec![
                json!("type"),
                json!("cameraId"),
                json!("clipId"),
                json!("frame"),
                json!("eye"),
                json!("rotation"),
                json!("focus")
            ]
        );
        assert_eq!(
            set_camera_key["properties"]["coordinateSpace"]["enum"],
            json!(["world", "binding"])
        );
        assert_eq!(
            set_camera_key["properties"]["rotation"]["$ref"],
            "#/$defs/poseRotation"
        );
        let replace_camera_keys = &generated_defs["replaceCameraKeys"];
        assert_eq!(
            replace_camera_keys["properties"]["type"]["const"],
            "replace-camera-keys"
        );
        assert_eq!(
            replace_camera_keys["properties"]["keys"]["maxItems"],
            json!(256)
        );
        assert_eq!(
            replace_camera_keys["properties"]["keys"]["items"]["required"]
                .as_array()
                .unwrap(),
            &vec![
                json!("frame"),
                json!("eye"),
                json!("rotation"),
                json!("focus")
            ]
        );
        for name in [
            "moveCameraKey",
            "deleteCameraKey",
            "bindCamera",
            "detachCamera",
        ] {
            assert!(
                generated_defs[name]["properties"]["cameraId"].is_object(),
                "{name} must target one saved camera id"
            );
        }
        assert_eq!(
            generated_defs["bindCamera"]["anyOf"],
            json!([
                { "required": ["attachmentNodeId"] },
                { "required": ["aimNodeId"] }
            ])
        );
        assert!(generated_defs["setCameraKey"]["description"]
            .as_str()
            .unwrap()
            .contains("invalid-lens"));

        // M06 layer authoring commands: typed fields and default bake mode.
        assert_eq!(
            generated_defs["setAnimationLayerMuted"]["properties"]["type"]["const"],
            "set-animation-layer-muted"
        );
        assert_eq!(
            generated_defs["setAnimationLayerMuted"]["properties"]["muted"]["type"],
            "boolean"
        );
        assert_eq!(
            generated_defs["bakeAnimationLayers"]["properties"]["mode"]["enum"],
            json!(["replace", "new-clip"])
        );
        assert_eq!(
            generated_defs["bakeAnimationLayers"]["properties"]["maxKeys"]["maximum"],
            json!(1000000)
        );
        assert_eq!(
            generated_defs["setScalarCurveHandle"]["properties"]["which"]["enum"],
            json!(["in", "out"])
        );

        let animate_rotation = &generated_defs["animateRotation"];
        assert_eq!(
            animate_rotation["properties"]["type"]["const"],
            json!("animate-rotation")
        );
        assert_eq!(
            animate_rotation["required"].as_array().unwrap(),
            &vec![
                json!("type"),
                json!("clipId"),
                json!("nodeId"),
                json!("axis"),
                json!("turns"),
                json!("startFrame"),
                json!("endFrame")
            ]
        );
        assert_eq!(
            animate_rotation["properties"]["axis"]["enum"],
            json!(["x", "y", "z"])
        );
        assert_eq!(
            animate_rotation["properties"]["turns"]["maximum"],
            json!(512)
        );
        assert!(animate_rotation["description"]
            .as_str()
            .unwrap()
            .contains("animate-rotation-conflict"));
        let set_presentation = &generated_defs["setPresentation"];
        let ambient_variants = set_presentation["properties"]["ambient"]["oneOf"]
            .as_array()
            .unwrap();
        assert_eq!(
            ambient_variants[0]["required"].as_array().unwrap(),
            &vec![json!("color"), json!("intensity")]
        );
        assert_eq!(ambient_variants[0]["additionalProperties"], json!(false));
        assert_eq!(ambient_variants[1]["type"], json!("null"));
        let directional_variants = set_presentation["properties"]["directional"]["oneOf"]
            .as_array()
            .unwrap();
        assert_eq!(
            directional_variants[0]["required"].as_array().unwrap(),
            &vec![json!("color"), json!("intensity"), json!("direction")]
        );
        assert_eq!(
            directional_variants[0]["properties"]["direction"]["$ref"],
            "#/$defs/vec3"
        );
        assert_eq!(directional_variants[1]["type"], json!("null"));
        let grain_variants = set_presentation["properties"]["grain"]["oneOf"]
            .as_array()
            .unwrap();
        assert_eq!(
            grain_variants[0]["required"].as_array().unwrap(),
            &vec![json!("cellPx"), json!("strength"), json!("bands")]
        );
        assert_eq!(grain_variants[0]["additionalProperties"], json!(false));
        assert_eq!(
            grain_variants[0]["properties"]["cellPx"]["minimum"],
            json!(1)
        );
        assert_eq!(
            grain_variants[0]["properties"]["cellPx"]["maximum"],
            json!(6)
        );
        assert_eq!(
            grain_variants[0]["properties"]["strength"]["maximum"],
            json!(1)
        );
        assert_eq!(
            grain_variants[0]["properties"]["bands"]["type"],
            json!("integer")
        );
        assert_eq!(
            grain_variants[0]["properties"]["bands"]["minimum"],
            json!(2)
        );
        assert_eq!(
            grain_variants[0]["properties"]["bands"]["maximum"],
            json!(16)
        );
        assert_eq!(grain_variants[1]["type"], json!("null"));
        let space_variants = set_presentation["properties"]["directionSpace"]["oneOf"]
            .as_array()
            .unwrap();
        assert_eq!(space_variants[0]["enum"], json!(["world", "camera"]));
        assert_eq!(space_variants[1]["type"], json!("null"));
        assert!(set_presentation["description"]
            .as_str()
            .unwrap()
            .contains("ambient/directional lighting"));
        let animate_orbit = &generated_defs["animateOrbit"];
        assert_eq!(
            animate_orbit["properties"]["type"]["const"],
            json!("animate-orbit")
        );
        assert_eq!(
            animate_orbit["required"].as_array().unwrap(),
            &vec![
                json!("type"),
                json!("clipId"),
                json!("nodeIds"),
                json!("axis"),
                json!("pivot"),
                json!("cycles"),
                json!("startFrame"),
                json!("endFrame")
            ]
        );
        assert!(animate_orbit["description"]
            .as_str()
            .unwrap()
            .contains("animate-total-key-cap"));
        let animate_pulse = &generated_defs["animatePulse"];
        assert_eq!(
            animate_pulse["properties"]["type"]["const"],
            json!("animate-pulse")
        );
        assert!(animate_pulse["description"]
            .as_str()
            .unwrap()
            .contains("invalid-pulse-amplitude"));
        let simplify_parts = &generated_defs["simplifyParts"];
        assert_eq!(
            simplify_parts["properties"]["type"]["const"],
            json!("simplify-parts")
        );
        assert_eq!(
            simplify_parts["required"].as_array().unwrap(),
            &vec![json!("type"), json!("previewRevision")]
        );
        assert_eq!(
            simplify_parts["properties"]["previewRevision"]["maximum"],
            json!(9007199254740991u64)
        );
        assert!(
            simplify_parts["properties"]["previewRevision"]["description"]
                .as_str()
                .unwrap()
                .contains("stale-preview")
        );
        let set_primitive_segments = &generated_defs["setPrimitiveSegments"];
        assert_eq!(
            set_primitive_segments["properties"]["type"]["const"],
            json!("set-primitive-segments")
        );
        assert_eq!(
            set_primitive_segments["required"].as_array().unwrap(),
            &vec![json!("type"), json!("segments"), json!("previewRevision")]
        );
        assert_eq!(
            set_primitive_segments["properties"]["segments"]["enum"],
            json!([8, 16, 32])
        );
        assert_eq!(
            set_primitive_segments["properties"]["previewRevision"]["maximum"],
            json!(9007199254740991u64)
        );
        assert!(
            set_primitive_segments["properties"]["previewRevision"]["description"]
                .as_str()
                .unwrap()
                .contains("stale-preview")
        );
        let move_vertices = &generated_defs["moveVertices"];
        assert_eq!(
            move_vertices["properties"]["type"]["const"],
            json!("move-vertices")
        );
        assert_eq!(
            move_vertices["required"].as_array().unwrap(),
            &vec![
                json!("type"),
                json!("partId"),
                json!("vertexIds"),
                json!("delta")
            ]
        );
        assert_eq!(
            move_vertices["properties"]["partId"]["$ref"],
            json!("#/$defs/referenceId")
        );
        assert_eq!(
            move_vertices["properties"]["vertexIds"]["minItems"],
            json!(1)
        );
        assert_eq!(
            move_vertices["properties"]["vertexIds"]["maxItems"],
            json!(256)
        );
        assert_eq!(
            move_vertices["properties"]["vertexIds"]["items"]["$ref"],
            json!("#/$defs/referenceId")
        );
        assert_eq!(
            move_vertices["properties"]["delta"]["$ref"],
            json!("#/$defs/vec3")
        );
        assert!(move_vertices["description"]
            .as_str()
            .unwrap()
            .contains("part-locked"));
        let pull_face = &generated_defs["pullFace"];
        assert_eq!(pull_face["properties"]["type"]["const"], json!("pull-face"));
        assert_eq!(
            pull_face["required"].as_array().unwrap(),
            &vec![
                json!("type"),
                json!("partId"),
                json!("faceId"),
                json!("distance")
            ]
        );
        assert_eq!(
            pull_face["properties"]["faceId"]["$ref"],
            json!("#/$defs/referenceId")
        );
        assert_eq!(pull_face["properties"]["distance"]["type"], json!("number"));
        assert!(pull_face["description"]
            .as_str()
            .unwrap()
            .contains("paint-allocation-failed"));
        let inset_face = &generated_defs["insetFace"];
        assert_eq!(
            inset_face["properties"]["type"]["const"],
            json!("inset-face")
        );
        assert_eq!(
            inset_face["required"].as_array().unwrap(),
            &vec![json!("type"), json!("partId"), json!("faceId")]
        );
        assert_eq!(
            inset_face["properties"]["faceId"]["$ref"],
            json!("#/$defs/referenceId")
        );
        assert_eq!(inset_face["properties"].as_object().unwrap().len(), 3);
        assert!(inset_face["description"]
            .as_str()
            .unwrap()
            .contains("unsupported-geometry"));
        let align_parts = &generated_defs["alignParts"];
        assert_eq!(
            align_parts["properties"]["type"]["const"],
            json!("align-parts")
        );
        assert_eq!(
            align_parts["required"].as_array().unwrap(),
            &vec![
                json!("type"),
                json!("partIds"),
                json!("anchorId"),
                json!("axis")
            ]
        );
        assert_eq!(align_parts["properties"]["partIds"]["minItems"], json!(2));
        assert_eq!(align_parts["properties"]["partIds"]["maxItems"], json!(64));
        assert_eq!(
            align_parts["properties"]["axis"]["enum"],
            json!(["x", "y", "z"])
        );
        assert!(align_parts["description"]
            .as_str()
            .unwrap()
            .contains("singular-parent"));
        let set_dimensions = &generated_defs["setDimensions"];
        assert_eq!(
            set_dimensions["properties"]["type"]["const"],
            json!("set-dimensions")
        );
        assert_eq!(
            set_dimensions["required"].as_array().unwrap(),
            &vec![json!("type"), json!("partId"), json!("dimensions")]
        );
        assert_eq!(
            set_dimensions["properties"]["dimensions"]["additionalProperties"],
            json!(false)
        );
        assert_eq!(
            set_dimensions["properties"]["dimensions"]["anyOf"],
            json!([
                {"required": ["x"]},
                {"required": ["y"]},
                {"required": ["z"]}
            ])
        );
        assert_eq!(
            set_dimensions["properties"]["dimensions"]["properties"]["x"]["exclusiveMinimum"],
            json!(0)
        );
        assert!(set_dimensions["description"]
            .as_str()
            .unwrap()
            .contains("zero-extent"));
        let loft_profile = &generated_defs["loftProfile"];
        assert_eq!(
            loft_profile["properties"]["type"]["const"],
            json!("loft-profile")
        );
        assert_eq!(
            loft_profile["required"].as_array().unwrap(),
            &vec![json!("type"), json!("position"), json!("stations")]
        );
        assert_eq!(loft_profile["properties"]["stations"]["minItems"], json!(2));
        assert_eq!(
            loft_profile["properties"]["stations"]["maxItems"],
            json!(32)
        );
        // S02: station items are oneOf legacy {z, points} / parametric {at, width}.
        assert_eq!(
            loft_profile["properties"]["stations"]["items"]["anyOf"][0]["required"],
            json!(["z", "points"])
        );
        assert_eq!(
            loft_profile["properties"]["stations"]["items"]["anyOf"][0]["properties"]["points"]
                ["maxItems"],
            json!(32)
        );
        assert_eq!(
            loft_profile["properties"]["stations"]["items"]["anyOf"][1]["required"],
            json!(["at", "width"])
        );
        // S03: outline station variant + explicit cap fields.
        assert_eq!(
            loft_profile["properties"]["stations"]["items"]["anyOf"][2]["required"],
            json!(["at", "shape"])
        );
        assert_eq!(
            loft_profile["properties"]["profileMode"]["enum"],
            json!(["parametric", "outline"])
        );
        assert!(loft_profile["properties"]["capStart"]["anyOf"][0]["enum"]
            .as_array()
            .unwrap()
            .contains(&json!("flat")));
        assert!(
            loft_profile["properties"]["capEnd"]["anyOf"][1]["properties"]["steps"]["maximum"]
                .as_u64()
                .unwrap()
                == 8
        );
        assert!(loft_profile["description"]
            .as_str()
            .unwrap()
            .contains("NOT detected"));
        let create_paint_sheet = &generated_defs["createPaintSheet"];
        assert_eq!(
            create_paint_sheet["properties"]["type"]["const"],
            json!("create-paint-sheet")
        );
        assert_eq!(
            create_paint_sheet["required"].as_array().unwrap(),
            &vec![
                json!("type"),
                json!("textureId"),
                json!("name"),
                json!("partId"),
                json!("faceId"),
                json!("width"),
                json!("height"),
                json!("background")
            ]
        );
        assert_eq!(
            create_paint_sheet["properties"]["width"]["maximum"],
            json!(4096)
        );
        assert_eq!(
            create_paint_sheet["properties"]["textureId"]["$ref"],
            json!("#/$defs/stableId")
        );
        assert!(create_paint_sheet["description"]
            .as_str()
            .unwrap()
            .contains("already-mapped"));
        let set_metadata = &generated_defs["setMetadata"];
        assert_eq!(
            set_metadata["properties"]["type"]["const"],
            json!("set-metadata")
        );
        assert_eq!(
            set_metadata["required"].as_array().unwrap(),
            &vec![json!("type"), json!("nodeId"), json!("extras")]
        );
        assert_eq!(
            set_metadata["properties"]["nodeId"]["$ref"],
            json!("#/$defs/referenceId")
        );
        assert_eq!(
            set_metadata["properties"]["extras"]["oneOf"][1]["type"],
            json!("null")
        );
        assert_eq!(generated_defs["extrasRecord"]["type"], json!("object"));
        let project_uv = &generated_defs["projectUv"];
        assert_eq!(
            project_uv["properties"]["type"]["const"],
            json!("project-uv")
        );
        assert_eq!(
            project_uv["required"].as_array().unwrap(),
            &vec![
                json!("type"),
                json!("partId"),
                json!("faceIds"),
                json!("textureId"),
                json!("plane"),
                json!("rect")
            ]
        );
        assert_eq!(project_uv["properties"]["faceIds"]["maxItems"], json!(256));
        assert_eq!(
            project_uv["properties"]["plane"]["enum"],
            json!(["XY", "XZ", "ZY"])
        );
        assert_eq!(
            project_uv["properties"]["rect"]["required"],
            json!(["x", "y", "width", "height"])
        );
        assert!(project_uv["description"]
            .as_str()
            .unwrap()
            .contains("mismatched-sheet"));
        let transform_uv = &generated_defs["transformUv"];
        assert_eq!(
            transform_uv["properties"]["type"]["const"],
            json!("transform-uv")
        );
        assert_eq!(
            transform_uv["required"].as_array().unwrap(),
            &vec![
                json!("type"),
                json!("partId"),
                json!("faceIds"),
                json!("pivotPx"),
                json!("scale"),
                json!("quarterTurns"),
                json!("offsetPx")
            ]
        );
        assert_eq!(
            transform_uv["properties"]["scale"]["properties"]["x"]["exclusiveMinimum"],
            json!(0)
        );
        assert_eq!(
            transform_uv["properties"]["scale"]["properties"]["x"]["maximum"],
            json!(1000)
        );
        assert_eq!(
            transform_uv["properties"]["quarterTurns"]["type"],
            json!("integer")
        );
        assert!(transform_uv["description"]
            .as_str()
            .unwrap()
            .contains("uv-out-of-bounds"));
        let set_asset_profile = &generated_defs["setAssetProfile"];
        assert_eq!(
            set_asset_profile["properties"]["type"]["const"],
            json!("set-asset-profile")
        );
        assert_eq!(
            set_asset_profile["required"].as_array().unwrap(),
            &vec![
                json!("type"),
                json!("rootGroupId"),
                json!("assetId"),
                json!("family"),
                json!("units"),
                json!("up"),
                json!("forward"),
                json!("right"),
                json!("origin")
            ]
        );
        assert_eq!(
            set_asset_profile["properties"]["units"]["enum"],
            json!(["meters"])
        );
        assert_eq!(set_asset_profile["properties"]["up"]["enum"], json!(["+Y"]));
        assert_eq!(
            set_asset_profile["properties"]["forward"]["enum"],
            json!(["+X", "-X", "+Z", "-Z"])
        );
        let set_sheet_layout = &generated_defs["setSheetLayout"];
        assert_eq!(
            set_sheet_layout["properties"]["type"]["const"],
            json!("set-sheet-layout")
        );
        assert_eq!(
            set_sheet_layout["required"].as_array().unwrap(),
            &vec![
                json!("type"),
                json!("textureId"),
                json!("regions"),
                json!("locked")
            ]
        );
        assert_eq!(
            set_sheet_layout["properties"]["regions"]["maxItems"],
            json!(64)
        );
        assert!(set_sheet_layout["description"]
            .as_str()
            .unwrap()
            .contains("layout-locked"));
        let create_socket = &generated_defs["createSocket"];
        assert_eq!(
            create_socket["properties"]["type"]["const"],
            json!("create-socket")
        );
        assert_eq!(
            create_socket["required"].as_array().unwrap(),
            &vec![
                json!("type"),
                json!("parentGroupId"),
                json!("groupId"),
                json!("name"),
                json!("role"),
                json!("position"),
                json!("rotation")
            ]
        );
        assert_eq!(
            create_socket["properties"]["role"]["enum"],
            json!(["mount", "ground-contact", "hitch", "placement"])
        );
        let snap_sockets = &generated_defs["snapSockets"];
        assert_eq!(
            snap_sockets["properties"]["type"]["const"],
            json!("snap-sockets")
        );
        assert_eq!(
            snap_sockets["required"].as_array().unwrap(),
            &vec![
                json!("type"),
                json!("movingRootId"),
                json!("movingSocketId"),
                json!("targetSocketId"),
                json!("fitRevision")
            ]
        );
        let weld_parts = &generated_defs["weldParts"];
        assert_eq!(
            weld_parts["properties"]["type"]["const"],
            json!("weld-parts")
        );
        assert_eq!(
            weld_parts["required"].as_array().unwrap(),
            &vec![json!("type"), json!("partIds"), json!("destinationId")]
        );
        assert_eq!(
            weld_parts["properties"]["destinationId"]["$ref"],
            json!("#/$defs/referenceId")
        );
        assert_eq!(weld_parts["properties"]["partIds"]["minItems"], json!(1));
        assert!(weld_parts["description"]
            .as_str()
            .unwrap()
            .contains("single-sided"));

        let linear_array = &generated_defs["linearArray"];
        assert_eq!(
            linear_array["properties"]["type"]["const"],
            json!("linear-array")
        );
        assert_eq!(
            linear_array["required"].as_array().unwrap(),
            &vec![
                json!("type"),
                json!("partId"),
                json!("offset"),
                json!("count"),
                json!("idPrefix")
            ]
        );
        assert_eq!(
            linear_array["properties"]["partId"]["$ref"],
            json!("#/$defs/referenceId")
        );
        assert_eq!(
            linear_array["properties"]["offset"]["$ref"],
            json!("#/$defs/vec3")
        );
        assert_eq!(
            linear_array["properties"]["idPrefix"]["$ref"],
            json!("#/$defs/stableId")
        );
        assert_eq!(linear_array["properties"]["count"]["minimum"], json!(1));
        assert_eq!(linear_array["properties"]["count"]["maximum"], json!(256));
        assert_eq!(
            linear_array["properties"]["includeSource"]["type"],
            json!("boolean")
        );
        assert!(linear_array["description"]
            .as_str()
            .unwrap()
            .contains("expansion-budget-exceeded"));

        let radial_array = &generated_defs["radialArray"];
        assert_eq!(
            radial_array["properties"]["type"]["const"],
            json!("radial-array")
        );
        assert_eq!(
            radial_array["required"].as_array().unwrap(),
            &vec![
                json!("type"),
                json!("partId"),
                json!("axis"),
                json!("pivot"),
                json!("sweepDegrees"),
                json!("count"),
                json!("idPrefix")
            ]
        );
        assert_eq!(
            radial_array["properties"]["partId"]["$ref"],
            json!("#/$defs/referenceId")
        );
        assert_eq!(
            radial_array["properties"]["pivot"]["$ref"],
            json!("#/$defs/vec3")
        );
        assert_eq!(
            radial_array["properties"]["idPrefix"]["$ref"],
            json!("#/$defs/stableId")
        );
        assert_eq!(
            radial_array["properties"]["sweepDegrees"]["minimum"],
            json!(-360)
        );
        assert_eq!(
            radial_array["properties"]["sweepDegrees"]["maximum"],
            json!(360)
        );
        assert_eq!(radial_array["properties"]["count"]["minimum"], json!(1));
        assert_eq!(radial_array["properties"]["count"]["maximum"], json!(256));
        assert_eq!(
            radial_array["properties"]["alignRotation"]["type"],
            json!("boolean")
        );
        assert!(radial_array["description"]
            .as_str()
            .unwrap()
            .contains("expansion-budget-exceeded"));
        assert!(radial_array["description"]
            .as_str()
            .unwrap()
            .contains("seam"));

        let mirror_group = &generated_defs["mirrorGroup"];
        assert_eq!(
            mirror_group["properties"]["type"]["const"],
            json!("mirror-group")
        );
        assert_eq!(
            mirror_group["required"].as_array().unwrap(),
            &vec![
                json!("type"),
                json!("groupId"),
                json!("axis"),
                json!("idPrefix")
            ]
        );
        assert_eq!(
            mirror_group["properties"]["groupId"]["$ref"],
            json!("#/$defs/referenceId")
        );
        assert_eq!(
            mirror_group["properties"]["idPrefix"]["$ref"],
            json!("#/$defs/stableId")
        );
        assert_eq!(
            mirror_group["properties"]["name"]["$ref"],
            json!("#/$defs/clipName")
        );
        assert!(mirror_group["description"]
            .as_str()
            .unwrap()
            .contains("expansion-budget-exceeded"));
        assert!(mirror_group["description"]
            .as_str()
            .unwrap()
            .contains("Shared Rig"));
        assert!(mirror_group["description"]
            .as_str()
            .unwrap()
            .contains("parent space"));

        let scatter_parts = &generated_defs["scatterParts"];
        assert_eq!(
            scatter_parts["properties"]["type"]["const"],
            json!("scatter-parts")
        );
        assert_eq!(
            scatter_parts["required"].as_array().unwrap(),
            &vec![
                json!("type"),
                json!("partId"),
                json!("idPrefix"),
                json!("seed"),
                json!("bounds"),
                json!("count")
            ]
        );
        assert_eq!(
            scatter_parts["properties"]["partId"]["$ref"],
            json!("#/$defs/referenceId")
        );
        assert_eq!(
            scatter_parts["properties"]["idPrefix"]["$ref"],
            json!("#/$defs/stableId")
        );
        assert_eq!(
            scatter_parts["properties"]["seed"]["type"],
            json!("integer")
        );
        assert_eq!(scatter_parts["properties"]["seed"]["minimum"], json!(0));
        assert_eq!(
            scatter_parts["properties"]["seed"]["maximum"],
            json!(4294967295u64)
        );
        assert_eq!(
            scatter_parts["properties"]["bounds"]["properties"]["min"]["$ref"],
            json!("#/$defs/vec3")
        );
        assert_eq!(
            scatter_parts["properties"]["bounds"]["properties"]["max"]["$ref"],
            json!("#/$defs/vec3")
        );
        assert_eq!(scatter_parts["properties"]["count"]["maximum"], json!(256));
        assert_eq!(
            scatter_parts["properties"]["exclusions"]["maxItems"],
            json!(32)
        );
        assert!(scatter_parts["description"]
            .as_str()
            .unwrap()
            .contains("mulberry32"));
        assert!(scatter_parts["description"]
            .as_str()
            .unwrap()
            .contains("scatter-placement-failed"));
        assert!(scatter_parts["description"]
            .as_str()
            .unwrap()
            .contains("expansion-budget-exceeded"));

        let create_arc = &generated_defs["createArc"];
        assert_eq!(
            create_arc["properties"]["type"]["const"],
            json!("create-arc")
        );
        assert_eq!(
            create_arc["required"].as_array().unwrap(),
            &vec![
                json!("type"),
                json!("position"),
                json!("radius"),
                json!("tubeRadius"),
                json!("spanDegrees"),
                json!("arcSegments"),
                json!("tubeSegments")
            ]
        );
        assert_eq!(
            create_arc["properties"]["position"]["$ref"],
            json!("#/$defs/vec3")
        );
        assert_eq!(
            create_arc["properties"]["spanDegrees"]["minimum"],
            json!(-360)
        );
        assert_eq!(
            create_arc["properties"]["spanDegrees"]["maximum"],
            json!(360)
        );
        assert_eq!(
            create_arc["properties"]["arcSegments"]["maximum"],
            json!(256)
        );
        assert_eq!(
            create_arc["properties"]["tubeSegments"]["minimum"],
            json!(3)
        );
        assert_eq!(
            create_arc["properties"]["tubeSegments"]["maximum"],
            json!(64)
        );
        assert!(create_arc["description"]
            .as_str()
            .unwrap()
            .contains("expansion-budget-exceeded"));
        assert!(create_arc["description"].as_str().unwrap().contains("seam"));

        let lathe_profile = &generated_defs["latheProfile"];
        assert_eq!(
            lathe_profile["properties"]["type"]["const"],
            json!("lathe-profile")
        );
        assert_eq!(
            lathe_profile["required"].as_array().unwrap(),
            &vec![
                json!("type"),
                json!("position"),
                json!("profile"),
                json!("segments")
            ]
        );
        assert_eq!(
            lathe_profile["properties"]["position"]["$ref"],
            json!("#/$defs/vec3")
        );
        assert_eq!(lathe_profile["properties"]["segments"]["minimum"], json!(3));
        assert_eq!(
            lathe_profile["properties"]["segments"]["maximum"],
            json!(256)
        );
        assert_eq!(lathe_profile["properties"]["profile"]["minItems"], json!(2));
        assert_eq!(
            lathe_profile["properties"]["profile"]["maxItems"],
            json!(64)
        );
        assert!(lathe_profile["description"]
            .as_str()
            .unwrap()
            .contains("expansion-budget-exceeded"));
        assert!(lathe_profile["description"]
            .as_str()
            .unwrap()
            .contains("seam"));

        let sweep_profile = &generated_defs["sweepProfile"];
        assert_eq!(
            sweep_profile["properties"]["type"]["const"],
            json!("sweep-profile")
        );
        assert_eq!(
            sweep_profile["required"].as_array().unwrap(),
            &vec![
                json!("type"),
                json!("position"),
                json!("path"),
                json!("section")
            ]
        );
        assert_eq!(
            sweep_profile["properties"]["position"]["$ref"],
            json!("#/$defs/vec3")
        );
        assert_eq!(sweep_profile["properties"]["path"]["minItems"], json!(2));
        assert_eq!(sweep_profile["properties"]["path"]["maxItems"], json!(64));
        assert_eq!(sweep_profile["properties"]["section"]["minItems"], json!(3));
        assert_eq!(
            sweep_profile["properties"]["section"]["maxItems"],
            json!(32)
        );
        assert!(sweep_profile["description"]
            .as_str()
            .unwrap()
            .contains("expansion-budget-exceeded"));
        assert!(sweep_profile["description"]
            .as_str()
            .unwrap()
            .contains("parallel-transport"));
        assert!(sweep_profile["description"]
            .as_str()
            .unwrap()
            .contains("seam"));

        let recolor_faces = &generated_defs["recolorFaces"];
        assert_eq!(
            recolor_faces["properties"]["type"]["const"],
            json!("recolor-faces")
        );
        assert_eq!(
            recolor_faces["required"].as_array().unwrap(),
            &vec![json!("type"), json!("selector"), json!("color")]
        );
        assert_eq!(
            recolor_faces["properties"]["color"]["$ref"],
            json!("#/$defs/color")
        );
        let selector = &recolor_faces["properties"]["selector"];
        assert_eq!(selector["type"], json!("object"));
        assert_eq!(selector["additionalProperties"], json!(false));
        assert_eq!(selector["properties"]["faceIds"]["minItems"], json!(1));
        assert_eq!(selector["properties"]["faceIds"]["maxItems"], json!(4096));
        assert!(recolor_faces["description"]
            .as_str()
            .unwrap()
            .contains("face-selector-too-large"));
        assert!(recolor_faces["description"]
            .as_str()
            .unwrap()
            .contains("fill-face"));

        // Tool discovery advertises the same schema through the embedded catalog.
        let (_, tools) = tool_catalog();
        let discovered_apply = tools
            .iter()
            .find(|tool| tool.name.as_ref() == APPLY_EDITS)
            .expect("tool discovery must advertise apply_edits");
        let discovered_schema = Value::Object((*discovered_apply.input_schema).clone());
        assert_eq!(
            discovered_schema, *generated_schema,
            "discovered apply_edits schema must match the generated schema"
        );
    }

    #[test]
    fn apply_result_preserves_success_json_and_text() {
        let original = json_of(SUCCESS);
        let result = apply_result(original.clone());
        assert_eq!(structured(&result), &original);
        assert_eq!(result.is_error, Some(false));
        assert_eq!(text_of(&result), compact_json(&original));
    }

    #[test]
    fn apply_result_preserves_compact_success_block() {
        let original = json!({
            "ok": true,
            "revision": 8,
            "affected": { "partIds": ["part-box-r7-0"], "faceIds": [] },
            "label": null,
            "compact": {
                "revision": 8,
                "createdPartIds": ["part-box-r7-0"],
                "createdGroupIds": [],
                "createdClipIds": [],
                "removedPartIds": [],
                "removedGroupIds": [],
                "removedClipIds": [],
                "added": { "partCount": 1, "groupCount": 0, "faceCount": 6, "clipCount": 0 },
                "removed": { "partCount": 0, "groupCount": 0, "faceCount": 0, "clipCount": 0 },
                "faceDelta": 6,
                "totals": {
                    "partCount": 3,
                    "groupCount": 1,
                    "faceCount": 9,
                    "paintableFaceCount": 1,
                    "clipCount": 0
                },
                "truncated": false
            }
        });
        let result = apply_result(original.clone());
        assert_eq!(result.is_error, Some(false));
        assert_eq!(structured(&result), &original);
        assert_eq!(text_of(&result), compact_json(&original));
    }

    #[tokio::test]
    async fn apply_forwards_include_compact_result_unchanged() {
        let transport = Arc::new(RecordingTransport::default());
        let server = SceneServer::new(transport.clone());
        let batch = json!({
            "dslVersion": 1,
            "baseRevision": 7,
            "includeCompactResult": true,
            "commands": [{ "type": "delete-part", "partId": "part-b" }]
        });

        let result = server.apply_value(batch.as_object().unwrap().clone()).await;

        assert_eq!(transport.batch.lock().unwrap().as_ref(), Some(&batch));
        assert_eq!(result.is_error, Some(false));
    }

    #[test]
    fn apply_result_marks_stale_and_invalid_batches_as_tool_errors() {
        let stale_original = json_of(STALE);
        let stale = apply_result(stale_original.clone());
        assert_eq!(stale.is_error, Some(true));
        let stale_structured = structured(&stale);
        assert_eq!(stale_structured["ok"], stale_original["ok"]);
        assert_eq!(stale_structured["code"], stale_original["code"]);
        assert_eq!(stale_structured["revision"], stale_original["revision"]);
        assert_eq!(stale_structured["issues"], stale_original["issues"]);
        assert_eq!(stale_structured["path"], "baseRevision");
        assert!(stale_structured["guidance"]
            .as_str()
            .unwrap()
            .contains("inspect_scene"));
        assert_eq!(
            stale_structured["reference"],
            "inspect_scene {\"query\":{\"kind\":\"summary\"}}"
        );
        assert_eq!(text_of(&stale), compact_json(stale_structured));

        let invalid_original = json_of(INVALID);
        let invalid = apply_result(invalid_original.clone());
        assert_eq!(invalid.is_error, Some(true));
        assert_eq!(structured(&invalid), &invalid_original);
        assert_eq!(text_of(&invalid), compact_json(&invalid_original));
    }

    #[test]
    fn apply_result_preserves_issue_repair_guidance() {
        let original = json!({
            "ok": false,
            "code": "invalid-batch",
            "revision": 7,
            "issues": [{
                "code": "unknown-command",
                "path": "commands[0].type",
                "commandIndex": 0,
                "field": "type",
                "message": "unknown command type (use canonical)",
                "guidance": "Use the canonical command type \"add-part\" instead.",
                "suggestion": "add-part",
                "example": "{\"type\":\"add-part\",\"partId\":\"part-1\",\"primitive\":\"box\",\"position\":{\"x\":0,\"y\":0,\"z\":0}}",
                "reference": "get_modeling_reference {\"topic\":\"command\",\"name\":\"add-part\"}"
            }]
        });
        let result = apply_result(original.clone());
        assert_eq!(result.is_error, Some(true));
        assert_eq!(structured(&result), &original);
        assert_eq!(text_of(&result), compact_json(&original));
    }

    #[test]
    fn unexpected_edit_result_is_incompatible() {
        let result = apply_result(json!({ "revision": 7 }));
        assert_eq!(result.is_error, Some(true));
        assert_eq!(structured(&result)["code"], codes::INCOMPATIBLE);
    }

    #[test]
    fn render_result_returns_image_content_and_structured_dimensions() {
        let result = render_result(json!({
            "ok": true,
            "revision": 7,
            "width": 32,
            "height": 24,
            "png": "iVBORw0KGgo=",
        }));
        assert_eq!(result.is_error, Some(false));
        assert_eq!(
            structured(&result),
            &json!({ "ok": true, "revision": 7, "width": 32, "height": 24 })
        );
        match &result.content[0] {
            ContentBlock::Image(image) => {
                assert_eq!(image.mime_type, "image/png");
                assert_eq!(image.data, "iVBORw0KGgo=");
            }
            other => panic!("expected image content, got {other:?}"),
        }
    }

    #[test]
    fn render_result_passes_framing_through_and_rejects_malformed_framing() {
        let framed = render_result(json!({
            "ok": true,
            "revision": 7,
            "width": 32,
            "height": 24,
            "png": "iVBORw0KGgo=",
            "framing": {
                "center": [1.0, 2.0, 3.0],
                "distance": 9.5,
                "near": 0.19,
                "far": 40.0,
            },
        }));
        assert_eq!(framed.is_error, Some(false));
        assert_eq!(
            structured(&framed)["framing"]["center"],
            json!([1.0, 2.0, 3.0])
        );
        assert_eq!(structured(&framed)["framing"]["distance"], json!(9.5));

        let malformed = render_result(json!({
            "ok": true,
            "revision": 7,
            "width": 32,
            "height": 24,
            "png": "iVBORw0KGgo=",
            "framing": 3,
        }));
        assert_eq!(malformed.is_error, Some(true));
        assert_eq!(structured(&malformed)["code"], codes::INCOMPATIBLE);
    }

    #[test]
    fn render_result_passes_camera_and_raster_projection_through() {
        let camera = json!({
            "mode": "physical",
            "fovDegrees": 45,
            "aspect": 1.5,
            "position": { "x": 0, "y": 1, "z": 10 },
            "target": { "x": 0, "y": 0, "z": 0 },
            "up": { "x": 0, "y": 1, "z": 0 },
            "distance": 10,
            "near": 1,
            "far": 30,
        });
        let result = render_result(json!({
            "ok": true,
            "revision": 7,
            "width": 32,
            "height": 24,
            "png": "iVBORw0KGgo=",
            "rasterProjection": "perspective",
            "camera": camera,
        }));
        assert_eq!(result.is_error, Some(false));
        assert_eq!(structured(&result)["rasterProjection"], "perspective");
        assert_eq!(structured(&result)["camera"], camera);

        let by_id = render_result(json!({
            "ok": true,
            "revision": 7,
            "width": 32,
            "height": 24,
            "png": "iVBORw0KGgo=",
            "cameraId": "camera-front",
        }));
        assert_eq!(by_id.is_error, Some(false));
        assert_eq!(structured(&by_id)["cameraId"], "camera-front");

        let malformed_id = render_result(json!({
            "ok": true,
            "revision": 7,
            "width": 32,
            "height": 24,
            "png": "iVBORw0KGgo=",
            "cameraId": 3,
        }));
        assert_eq!(malformed_id.is_error, Some(true));
        assert_eq!(structured(&malformed_id)["code"], codes::INCOMPATIBLE);

        let malformed = render_result(json!({
            "ok": true,
            "revision": 7,
            "width": 32,
            "height": 24,
            "png": "iVBORw0KGgo=",
            "camera": 3,
        }));
        assert_eq!(malformed.is_error, Some(true));
        assert_eq!(structured(&malformed)["code"], codes::INCOMPATIBLE);
    }

    #[test]
    fn render_result_passes_outline_dither_and_antialias_through() {
        let result = render_result(json!({
            "ok": true,
            "revision": 7,
            "width": 32,
            "height": 24,
            "png": "iVBORw0KGgo=",
            "outline": true,
            "ditheredLighting": false,
            "antialias": true,
        }));
        assert_eq!(result.is_error, Some(false));
        assert_eq!(structured(&result)["outline"], json!(true));
        assert_eq!(structured(&result)["ditheredLighting"], json!(false));
        assert_eq!(structured(&result)["antialias"], json!(true));

        let visible = render_result(json!({
            "ok": true,
            "revision": 7,
            "width": 32,
            "height": 24,
            "png": "iVBORw0KGgo=",
            "visiblePixels": {
                "sampleWidth": 64,
                "sampleHeight": 64,
                "counts": { "part-front": 256, "part-rear": 128 }
            },
        }));
        assert_eq!(visible.is_error, Some(false));
        assert_eq!(
            structured(&visible)["visiblePixels"],
            json!({
                "sampleWidth": 64,
                "sampleHeight": 64,
                "counts": { "part-front": 256, "part-rear": 128 }
            })
        );
        let malformed_visible = render_result(json!({
            "ok": true,
            "revision": 7,
            "width": 32,
            "height": 24,
            "png": "iVBORw0KGgo=",
            "visiblePixels": 3,
        }));
        assert_eq!(malformed_visible.is_error, Some(true));
        assert_eq!(structured(&malformed_visible)["code"], codes::INCOMPATIBLE);

        for field in ["outline", "ditheredLighting", "antialias"] {
            let mut payload = json!({
                "ok": true,
                "revision": 7,
                "width": 32,
                "height": 24,
                "png": "iVBORw0KGgo=",
            });
            payload[field] = json!("yes");
            let malformed = render_result(payload);
            assert_eq!(malformed.is_error, Some(true), "{field} must reject");
            assert_eq!(structured(&malformed)["code"], codes::INCOMPATIBLE);
        }
    }

    #[test]
    fn render_result_passes_preview_digest_through() {
        let digest = "a".repeat(64);
        let result = render_result(json!({
            "ok": true,
            "revision": 7,
            "width": 32,
            "height": 24,
            "png": "iVBORw0KGgo=",
            "previewDigest": digest,
        }));
        assert_eq!(result.is_error, Some(false));
        assert_eq!(structured(&result)["previewDigest"], digest);

        let malformed = render_result(json!({
            "ok": true,
            "revision": 7,
            "width": 32,
            "height": 24,
            "png": "iVBORw0KGgo=",
            "previewDigest": 3,
        }));
        assert_eq!(malformed.is_error, Some(true));
        assert_eq!(structured(&malformed)["code"], codes::INCOMPATIBLE);
    }

    #[test]
    fn render_result_passes_preview_impacts_through() {
        let impacts = json!([
            {
                "commandIndex": 0,
                "type": "simplify-parts",
                "beforeTriangles": 20,
                "afterTriangles": 16,
                "savedTriangles": 4,
                "simplifiableCount": 2,
                "unchangedCount": 1,
                "skippedCount": 0
            },
            {
                "commandIndex": 1,
                "type": "bulk-edit-parts",
                "partCount": 4,
                "faceCount": 4,
                "mappedFaceCount": 1,
                "hiddenPartCount": 0,
                "lockedPartCount": 0
            }
        ]);
        let result = render_result(json!({
            "ok": true,
            "revision": 7,
            "width": 32,
            "height": 24,
            "png": "iVBORw0KGgo=",
            "previewImpacts": impacts,
        }));
        assert_eq!(result.is_error, Some(false));
        assert_eq!(structured(&result)["previewImpacts"], impacts);

        for bad in [
            json!([{"commandIndex": 0, "type": "unknown-command"}]),
            json!([{"commandIndex": "0", "type": "simplify-parts"}]),
            json!([3]),
            json!({"commandIndex": 0, "type": "simplify-parts"}),
        ] {
            let malformed = render_result(json!({
                "ok": true,
                "revision": 7,
                "width": 32,
                "height": 24,
                "png": "iVBORw0KGgo=",
                "previewImpacts": bad,
            }));
            assert_eq!(malformed.is_error, Some(true));
            assert_eq!(structured(&malformed)["code"], codes::INCOMPATIBLE);
        }
    }

    #[test]
    fn render_result_passes_isolated_node_ids_through() {
        let result = render_result(json!({
            "ok": true,
            "revision": 7,
            "width": 32,
            "height": 24,
            "png": "iVBORw0KGgo=",
            "isolatedNodeIds": ["g-frigate", "part-hull"],
        }));
        assert_eq!(result.is_error, Some(false));
        assert_eq!(
            structured(&result)["isolatedNodeIds"],
            json!(["g-frigate", "part-hull"])
        );

        for bad in [json!("g-frigate"), json!(["g-frigate", 3]), json!(3)] {
            let malformed = render_result(json!({
                "ok": true,
                "revision": 7,
                "width": 32,
                "height": 24,
                "png": "iVBORw0KGgo=",
                "isolatedNodeIds": bad,
            }));
            assert_eq!(malformed.is_error, Some(true), "{bad} must reject");
            assert_eq!(structured(&malformed)["code"], codes::INCOMPATIBLE);
        }
    }

    #[test]
    fn render_result_passes_contact_sheet_cells_and_columns_through() {
        let cells = json!([
            { "index": 0, "column": 0, "row": 0, "x": 0, "y": 0, "width": 64, "height": 64, "view": "front", "frame": 720 },
            { "index": 1, "column": 1, "row": 0, "x": 64, "y": 0, "width": 64, "height": 64, "cameraId": "camera-main" }
        ]);
        let result = render_result(json!({
            "ok": true,
            "revision": 7,
            "width": 128,
            "height": 64,
            "png": "iVBORw0KGgo=",
            "columns": 2,
            "cells": cells,
        }));
        assert_eq!(result.is_error, Some(false));
        assert_eq!(structured(&result)["columns"], json!(2));
        assert_eq!(structured(&result)["cells"], cells);
        assert_eq!(structured(&result)["width"], json!(128));

        for (field, bad) in [
            ("cells", json!(3)),
            ("cells", json!("x")),
            ("columns", json!("x")),
            ("columns", json!(true)),
        ] {
            {
                let bad = bad;
                let mut payload = json!({
                    "ok": true,
                    "revision": 7,
                    "width": 32,
                    "height": 24,
                    "png": "iVBORw0KGgo=",
                });
                payload[field] = bad;
                let malformed = render_result(payload);
                assert_eq!(malformed.is_error, Some(true), "{field} must reject");
                assert_eq!(structured(&malformed)["code"], codes::INCOMPATIBLE);
            }
        }
        let bad_cell = render_result(json!({
            "ok": true,
            "revision": 7,
            "width": 32,
            "height": 24,
            "png": "iVBORw0KGgo=",
            "cells": [3],
        }));
        assert_eq!(bad_cell.is_error, Some(true));
        assert_eq!(structured(&bad_cell)["code"], codes::INCOMPATIBLE);
    }

    #[test]
    fn render_result_passes_view_and_projection_matrices_through() {
        let view: Vec<f64> = (0..16).map(|index| index as f64 + 0.5).collect();
        let projection: Vec<f64> = (0..16).map(|index| -(index as f64)).collect();
        let result = render_result(json!({
            "ok": true,
            "revision": 7,
            "width": 32,
            "height": 24,
            "png": "iVBORw0KGgo=",
            "viewMatrix": view,
            "projectionMatrix": projection,
        }));
        assert_eq!(result.is_error, Some(false));
        assert_eq!(structured(&result)["viewMatrix"], json!(view));
        assert_eq!(structured(&result)["projectionMatrix"], json!(projection));

        for field in ["viewMatrix", "projectionMatrix"] {
            for bad in [
                json!(3),
                json!([1.0, 2.0]),
                Value::Array(vec![json!(0.0); 15]),
                Value::Array(vec![json!(0.0); 17]),
                {
                    let mut values: Vec<Value> = (0..16).map(|index| json!(index)).collect();
                    values[4] = json!("x");
                    Value::Array(values)
                },
                {
                    let mut values: Vec<Value> = (0..16).map(|index| json!(index)).collect();
                    values[4] = Value::Null;
                    Value::Array(values)
                },
            ] {
                let mut payload = json!({
                    "ok": true,
                    "revision": 7,
                    "width": 32,
                    "height": 24,
                    "png": "iVBORw0KGgo=",
                });
                payload[field] = bad;
                let malformed = render_result(payload);
                assert_eq!(malformed.is_error, Some(true), "{field} must reject");
                assert_eq!(structured(&malformed)["code"], codes::INCOMPATIBLE);
            }
        }
    }

    #[test]
    fn render_result_passes_fixed_camera_through() {
        let fixed_camera = json!({
            "mode": "explicit",
            "projection": "perspective",
            "position": { "x": 2, "y": 1, "z": 10 },
            "target": { "x": 2, "y": 1, "z": 0 },
            "up": { "x": 0, "y": 1, "z": 0 },
            "aspect": 1,
            "distance": 10,
            "near": 4.75,
            "far": 21,
            "fovDegrees": 40,
            "orthoHeight": null,
        });
        let result = render_result(json!({
            "ok": true,
            "revision": 7,
            "width": 32,
            "height": 24,
            "png": "iVBORw0KGgo=",
            "fixedCamera": fixed_camera,
        }));
        assert_eq!(result.is_error, Some(false));
        assert_eq!(structured(&result)["fixedCamera"], fixed_camera);

        // Absent fixedCamera stays absent (legacy results unchanged).
        let legacy = render_result(json!({
            "ok": true,
            "revision": 7,
            "width": 32,
            "height": 24,
            "png": "iVBORw0KGgo=",
        }));
        assert_eq!(legacy.is_error, Some(false));
        assert!(structured(&legacy)["fixedCamera"].is_null());

        let malformed = render_result(json!({
            "ok": true,
            "revision": 7,
            "width": 32,
            "height": 24,
            "png": "iVBORw0KGgo=",
            "fixedCamera": 3,
        }));
        assert_eq!(malformed.is_error, Some(true));
        assert_eq!(structured(&malformed)["code"], codes::INCOMPATIBLE);
    }

    #[test]
    fn render_result_passes_shot_plan_metadata_through() {
        let fixture: Value =
            serde_json::from_str(include_str!("../fixtures/render-shot-plan-result.json")).unwrap();
        let result = render_result(fixture.clone());
        assert_eq!(result.is_error, Some(false));
        let payload = structured(&result);
        for field in [
            "clipId",
            "gate",
            "sheet",
            "sourceFrames",
            "timing",
            "coverage",
            "settings",
            "cells",
        ] {
            assert_eq!(payload[field], fixture[field], "{field} passes through");
        }
        assert_eq!(payload["sourceFrames"], json!([0, 12]));
        assert_eq!(payload["gate"]["width"], 256);
        assert_eq!(payload["coverage"]["mismatchedClipCellIndices"], json!([]));
        assert_eq!(payload["cells"][1]["animated"], true);
        assert_eq!(payload["timing"]["totalDelayCs"], 100);

        for (field, bad) in [
            ("clipId", json!(3)),
            ("sourceFrames", json!([0, -1])),
            ("sourceFrames", json!("0,12")),
            ("gate", json!([256, 256])),
            ("sheet", json!("512x256")),
            ("timing", json!(12)),
            ("coverage", json!(true)),
            ("settings", json!([])),
        ] {
            let mut payload = fixture.clone();
            payload[field] = bad;
            let malformed = render_result(payload);
            assert_eq!(malformed.is_error, Some(true), "{field} must reject");
            assert_eq!(structured(&malformed)["code"], codes::INCOMPATIBLE);
        }
    }

    #[test]
    fn failed_or_malformed_render_is_a_stable_tool_error() {
        let failed = render_result(json!({
            "ok": false,
            "code": "stale-revision",
            "message": "Inspect the scene again.",
        }));
        assert_eq!(failed.is_error, Some(true));
        assert_eq!(structured(&failed)["code"], "stale-revision");

        let malformed = render_result(json!({ "ok": true, "revision": 7 }));
        assert_eq!(malformed.is_error, Some(true));
        assert_eq!(structured(&malformed)["code"], codes::INCOMPATIBLE);
        assert!(matches!(&malformed.content[0], ContentBlock::Text(_)));
    }

    fn exported_result() -> Value {
        json!({
            "ok": true,
            "revision": 7,
            "filename": "Export fixture.glb",
            "mediaType": "model/gltf-binary",
            "byteLength": 4,
            "glb": "Z2xURg==",
        })
    }

    #[test]
    fn export_result_returns_blob_resource_and_structured_metadata() {
        let result = export_result(exported_result());
        assert_eq!(result.is_error, Some(false));
        assert_eq!(
            structured(&result),
            &json!({
                "ok": true,
                "revision": 7,
                "filename": "Export fixture.glb",
                "mediaType": "model/gltf-binary",
                "byteLength": 4,
            }),
            "the base64 GLB must not be duplicated in structuredContent"
        );
        assert!(structured(&result).get("glb").is_none());
        match &result.content[0] {
            ContentBlock::Resource(resource) => match &resource.resource {
                ResourceContents::BlobResourceContents {
                    uri,
                    mime_type,
                    blob,
                    ..
                } => {
                    assert_eq!(uri, "modler://export/Export-fixture.glb");
                    assert_eq!(mime_type.as_deref(), Some("model/gltf-binary"));
                    assert_eq!(blob, "Z2xURg==");
                }
                other => panic!("expected blob resource, got {other:?}"),
            },
            other => panic!("expected resource content, got {other:?}"),
        }
    }

    #[test]
    fn export_result_passes_native_delivery_outcomes_without_bytes() {
        let pending = export_result(json!({
            "ok": true,
            "outcome": "pending",
            "revision": 7,
            "generation": "doc#1.0.4.0",
            "filename": "Colony.glb",
            "mediaType": "model/gltf-binary",
            "byteLength": 8_638_260,
            "requestId": "export-1",
        }));
        assert_eq!(pending.is_error, Some(false));
        assert_eq!(
            structured(&pending),
            &json!({
                "ok": true,
                "outcome": "pending",
                "revision": 7,
                "generation": "doc#1.0.4.0",
                "filename": "Colony.glb",
                "mediaType": "model/gltf-binary",
                "byteLength": 8_638_260,
                "requestId": "export-1",
            })
        );
        assert!(matches!(&pending.content[0], ContentBlock::Text(_)));
        assert!(structured(&pending).get("glb").is_none());

        let delivered = export_result(json!({
            "ok": true,
            "outcome": "delivered",
            "revision": 7,
            "generation": "doc#1.0.4.0",
            "filename": "Colony final.glb",
            "mediaType": "model/gltf-binary",
            "byteLength": 8_638_260,
            "requestId": "export-1",
        }));
        assert_eq!(delivered.is_error, Some(false));
        assert_eq!(structured(&delivered)["outcome"], "delivered");

        let busy = export_result(json!({
            "ok": true,
            "outcome": "busy",
            "revision": 7,
            "generation": "doc#1.0.4.0",
            "requestId": "open-2",
            "kind": "open",
        }));
        assert_eq!(busy.is_error, Some(false));
        assert_eq!(structured(&busy)["kind"], "open");

        let failed = export_result(json!({
            "ok": true,
            "outcome": "failed",
            "revision": 7,
            "generation": "doc#1.0.4.0",
            "filename": "Colony.glb",
            "mediaType": "model/gltf-binary",
            "byteLength": 8_638_260,
            "requestId": "export-1",
            "error": "Could not write /Users/secret/Colony.glb",
        }));
        assert_eq!(failed.is_error, Some(false));
        assert_eq!(
            structured(&failed)["error"],
            "The editor rejected the request.",
            "path-bearing host text must collapse to the shared fallback"
        );

        let path_name = export_result(json!({
            "ok": true,
            "outcome": "delivered",
            "revision": 7,
            "generation": "doc#1.0.4.0",
            "filename": "/Users/secret/Colony.glb",
            "mediaType": "model/gltf-binary",
            "byteLength": 8_638_260,
            "requestId": "export-1",
        }));
        assert_eq!(path_name.is_error, Some(true));
        assert_eq!(structured(&path_name)["code"], codes::INCOMPATIBLE);
    }

    #[test]
    fn failed_or_malformed_export_is_a_stable_tool_error() {
        let failed = export_result(json!({
            "ok": false,
            "code": "scene-too-large",
            "message": "The encoded GLB is too large.",
        }));
        assert_eq!(failed.is_error, Some(true));
        assert_eq!(structured(&failed)["code"], "scene-too-large");

        let missing = export_result(json!({ "ok": true, "revision": 7 }));
        assert_eq!(missing.is_error, Some(true));
        assert_eq!(structured(&missing)["code"], codes::INCOMPATIBLE);
        assert!(matches!(&missing.content[0], ContentBlock::Text(_)));

        let wrong_type = export_result(json!({
            "ok": true,
            "revision": 7,
            "filename": "scene.glb",
            "mediaType": "text/plain",
            "byteLength": 1,
            "glb": "AA==",
        }));
        assert_eq!(wrong_type.is_error, Some(true));
        assert_eq!(structured(&wrong_type)["code"], codes::INCOMPATIBLE);
    }

    #[tokio::test]
    async fn export_forwards_arguments_unchanged() {
        let transport = Arc::new(RecordingTransport::default());
        let server = SceneServer::new(transport.clone());
        let arguments = Map::from_iter([("baseRevision".to_owned(), json!(9))]);

        let result = server.export_value(arguments.clone()).await;

        assert_eq!(
            transport.export.lock().unwrap().as_ref(),
            Some(&Value::Object(arguments))
        );
        assert_eq!(result.is_error, Some(false));
        assert!(matches!(&result.content[0], ContentBlock::Resource(_)));
    }

    #[tokio::test]
    async fn export_root_group_forwards_verbatim_in_model_only() {
        let transport = Arc::new(RecordingTransport::default());
        let server = SceneServer::new(transport.clone());
        let arguments = Map::from_iter([
            ("baseRevision".to_owned(), json!(9)),
            ("mode".to_owned(), json!("model-only")),
            ("rootGroupId".to_owned(), json!("g-splitter")),
        ]);

        let result = server.export_value(arguments.clone()).await;

        assert_eq!(
            transport.export.lock().unwrap().as_ref(),
            Some(&Value::Object(arguments))
        );
        assert_eq!(result.is_error, Some(false));
    }

    #[tokio::test]
    async fn export_root_group_rejects_incompatible_shapes_before_forwarding() {
        let transport = Arc::new(RecordingTransport::default());
        let server = SceneServer::new(transport.clone());

        for arguments in [
            // Omitted mode defaults to the legacy bundled export.
            Map::from_iter([
                ("baseRevision".to_owned(), json!(9)),
                ("rootGroupId".to_owned(), json!("g-splitter")),
            ]),
            Map::from_iter([
                ("baseRevision".to_owned(), json!(9)),
                ("mode".to_owned(), json!("model-with-animations")),
                ("rootGroupId".to_owned(), json!("g-splitter")),
            ]),
            Map::from_iter([
                ("baseRevision".to_owned(), json!(9)),
                ("mode".to_owned(), json!("animation-library")),
                ("rootGroupId".to_owned(), json!("g-splitter")),
            ]),
            Map::from_iter([
                ("baseRevision".to_owned(), json!(9)),
                ("mode".to_owned(), json!("model-only")),
                ("rootGroupId".to_owned(), json!(42)),
            ]),
            Map::from_iter([
                ("baseRevision".to_owned(), json!(9)),
                ("mode".to_owned(), json!("model-only")),
                ("rootGroupId".to_owned(), json!("  ")),
            ]),
        ] {
            let result = server.export_value(arguments).await;
            assert_eq!(result.is_error, Some(true));
            assert_eq!(structured(&result)["code"], "invalid-arguments");
        }
        assert!(transport.export.lock().unwrap().is_none());
    }

    #[tokio::test]
    async fn save_forwards_validated_arguments_and_passes_the_outcome_verbatim() {
        let transport = Arc::new(RecordingTransport::default());
        let server = SceneServer::new(transport.clone());
        let arguments = Map::from_iter([("baseRevision".to_owned(), json!(9))]);

        let result = server.save_value(arguments.clone()).await;

        assert_eq!(
            transport.save.lock().unwrap().as_ref(),
            Some(&Value::Object(arguments))
        );
        assert_eq!(result.is_error, Some(false));
        assert_eq!(
            structured(&result),
            &json!({
                "ok": true,
                "outcome": "saved",
                "revision": 7,
                "generation": "project#1.1.session.0",
                "dirty": false,
                "savedRevision": 7,
            })
        );
    }

    #[tokio::test]
    async fn save_rejects_invalid_arguments_before_forwarding() {
        let transport = Arc::new(RecordingTransport::default());
        let server = SceneServer::new(transport.clone());

        for arguments in [
            Map::new(),
            Map::from_iter([("baseRevision".to_owned(), json!(-1))]),
            Map::from_iter([("baseRevision".to_owned(), json!(1.5))]),
            Map::from_iter([
                ("baseRevision".to_owned(), json!(0)),
                ("path".to_owned(), json!("/tmp/model.lowpoly")),
            ]),
        ] {
            let result = server.save_value(arguments).await;
            assert_eq!(result.is_error, Some(true));
            assert_eq!(structured(&result)["code"], "invalid-arguments");
        }
        assert!(transport.save.lock().unwrap().is_none());
    }

    #[tokio::test]
    async fn new_project_forwards_validated_arguments_and_passes_outcome_verbatim() {
        let transport = Arc::new(RecordingTransport::default());
        let server = SceneServer::new(transport.clone());
        let arguments = Map::from_iter([
            ("baseRevision".to_owned(), json!(7)),
            ("template".to_owned(), json!("prop-starter")),
        ]);

        let result = server.new_value(arguments.clone()).await;

        assert_eq!(
            transport.new_project.lock().unwrap().as_ref(),
            Some(&Value::Object(arguments))
        );
        assert_eq!(result.is_error, Some(false));
        assert_eq!(
            structured(&result),
            &json!({
                "ok": true,
                "outcome": "created",
                "revision": 8,
                "generation": "project#1.2.session.1",
                "template": "prop-starter",
                "dirty": false,
                "savedRevision": 8,
            })
        );
    }

    #[tokio::test]
    async fn new_project_rejects_invalid_arguments_before_forwarding() {
        let transport = Arc::new(RecordingTransport::default());
        let server = SceneServer::new(transport.clone());

        for arguments in [
            Map::new(),
            Map::from_iter([("baseRevision".to_owned(), json!(7))]),
            Map::from_iter([("template".to_owned(), json!("blank"))]),
            Map::from_iter([
                ("baseRevision".to_owned(), json!(7)),
                ("template".to_owned(), json!("nope")),
            ]),
            Map::from_iter([
                ("baseRevision".to_owned(), json!(7)),
                ("template".to_owned(), json!("blank")),
                ("force".to_owned(), json!(true)),
            ]),
            Map::from_iter([
                ("baseRevision".to_owned(), json!(7)),
                ("template".to_owned(), json!("blank")),
                ("path".to_owned(), json!("/tmp/model.lowpoly")),
            ]),
            Map::from_iter([
                ("baseRevision".to_owned(), json!(-1)),
                ("template".to_owned(), json!("blank")),
            ]),
        ] {
            let result = server.new_value(arguments).await;
            assert_eq!(result.is_error, Some(true));
            assert_eq!(structured(&result)["code"], "invalid-arguments");
        }
        assert!(transport.new_project.lock().unwrap().is_none());
    }

    #[test]
    fn new_project_failures_pass_through_and_malformed_outcomes_are_incompatible() {
        let stale = new_project_result(json!({
            "ok": false,
            "code": "stale-revision",
            "message": "Inspect the scene and retry with the current revision.",
        }));
        assert_eq!(stale.is_error, Some(true));
        assert_eq!(structured(&stale)["code"], "stale-revision");

        let confirmation = new_project_result(json!({
            "ok": true,
            "outcome": "confirmation-required",
            "revision": 7,
            "generation": "project#1.1.session.0",
            "template": "blank",
            "dirty": true,
        }));
        assert_eq!(confirmation.is_error, Some(false));

        let malformed = new_project_result(json!({ "ok": true, "outcome": "created" }));
        assert_eq!(malformed.is_error, Some(true));
        assert_eq!(structured(&malformed)["code"], codes::INCOMPATIBLE);

        let wrong_template = new_project_result(json!({
            "ok": true,
            "outcome": "created",
            "revision": 8,
            "generation": "project#1.2.session.1",
            "template": "nope",
        }));
        assert_eq!(wrong_template.is_error, Some(true));
        assert_eq!(structured(&wrong_template)["code"], codes::INCOMPATIBLE);
    }

    #[tokio::test]
    async fn open_project_forwards_validated_arguments_and_passes_pending_verbatim() {
        let transport = Arc::new(RecordingTransport::default());
        let server = SceneServer::new(transport.clone());
        let arguments = Map::from_iter([("baseRevision".to_owned(), json!(7))]);

        let result = server.open_value(arguments.clone()).await;

        assert_eq!(
            transport.open_project.lock().unwrap().as_ref(),
            Some(&Value::Object(arguments))
        );
        assert_eq!(result.is_error, Some(false));
        assert_eq!(
            structured(&result),
            &json!({
                "ok": true,
                "outcome": "pending",
                "revision": 7,
                "generation": "project#1.1.session.0",
                "dirty": false,
                "requestId": "open-1",
            })
        );
        // No path ever crosses: the forwarded payload and the result
        // carry no filename/path keys.
        let forwarded = transport.open_project.lock().unwrap().clone().unwrap();
        assert!(forwarded.get("path").is_none());
        assert!(forwarded.get("filename").is_none());
        assert!(structured(&result).get("filename").is_none());
    }

    #[tokio::test]
    async fn open_project_rejects_invalid_arguments_before_forwarding() {
        let transport = Arc::new(RecordingTransport::default());
        let server = SceneServer::new(transport.clone());

        for arguments in [
            Map::new(),
            Map::from_iter([("requestId".to_owned(), json!("open-1"))]),
            Map::from_iter([
                ("baseRevision".to_owned(), json!(7)),
                ("requestId".to_owned(), json!(42)),
            ]),
            Map::from_iter([
                ("baseRevision".to_owned(), json!(7)),
                ("requestId".to_owned(), json!("")),
            ]),
            Map::from_iter([
                ("baseRevision".to_owned(), json!(7)),
                ("path".to_owned(), json!("/tmp/model.lowpoly")),
            ]),
            Map::from_iter([("baseRevision".to_owned(), json!(-1))]),
        ] {
            let result = server.open_value(arguments).await;
            assert_eq!(result.is_error, Some(true));
            assert_eq!(structured(&result)["code"], "invalid-arguments");
        }
        assert!(transport.open_project.lock().unwrap().is_none());
    }

    #[test]
    fn open_project_failures_pass_through_and_malformed_outcomes_are_incompatible() {
        let stale = open_project_result(json!({
            "ok": false,
            "code": "stale-revision",
            "message": "Inspect the scene and retry with the current revision.",
        }));
        assert_eq!(stale.is_error, Some(true));
        assert_eq!(structured(&stale)["code"], "stale-revision");

        let opened = open_project_result(json!({
            "ok": true,
            "outcome": "opened",
            "revision": 8,
            "generation": "project#1.2.session.1",
            "dirty": false,
            "savedRevision": 8,
        }));
        assert_eq!(opened.is_error, Some(false));

        let malformed = open_project_result(json!({ "ok": true, "outcome": "opened" }));
        assert_eq!(malformed.is_error, Some(true));
        assert_eq!(structured(&malformed)["code"], codes::INCOMPATIBLE);
    }

    #[tokio::test]
    async fn import_model_forwards_validated_arguments_and_passes_pending_verbatim() {
        let transport = Arc::new(RecordingTransport::default());
        let server = SceneServer::new(transport.clone());
        let arguments = Map::from_iter([("baseRevision".to_owned(), json!(7))]);

        let result = server.import_value(arguments.clone()).await;

        assert_eq!(
            transport.import_model.lock().unwrap().as_ref(),
            Some(&Value::Object(arguments))
        );
        assert_eq!(result.is_error, Some(false));
        assert_eq!(structured(&result)["outcome"], "pending");
        assert_eq!(structured(&result)["requestId"], "import-1");
        // No path ever crosses: forwarded payload and result are path-free.
        let forwarded = transport.import_model.lock().unwrap().clone().unwrap();
        assert!(forwarded.get("path").is_none());
        assert!(structured(&result).get("filename").is_none());
    }

    #[tokio::test]
    async fn import_model_rejects_invalid_arguments_before_forwarding() {
        let transport = Arc::new(RecordingTransport::default());
        let server = SceneServer::new(transport.clone());

        for arguments in [
            Map::new(),
            Map::from_iter([("requestId".to_owned(), json!("import-1"))]),
            Map::from_iter([
                ("baseRevision".to_owned(), json!(7)),
                ("requestId".to_owned(), json!(42)),
            ]),
            Map::from_iter([
                ("baseRevision".to_owned(), json!(7)),
                ("path".to_owned(), json!("/tmp/model.glb")),
            ]),
            Map::from_iter([("baseRevision".to_owned(), json!(-1))]),
        ] {
            let result = server.import_value(arguments).await;
            assert_eq!(result.is_error, Some(true));
            assert_eq!(structured(&result)["code"], "invalid-arguments");
        }
        assert!(transport.import_model.lock().unwrap().is_none());
    }

    #[test]
    fn import_model_failures_pass_through_and_malformed_outcomes_are_incompatible() {
        let stale = import_model_result(json!({
            "ok": false,
            "code": "stale-revision",
            "message": "Inspect the scene and retry with the current revision.",
        }));
        assert_eq!(stale.is_error, Some(true));
        assert_eq!(structured(&stale)["code"], "stale-revision");

        let imported = import_model_result(json!({
            "ok": true,
            "outcome": "imported",
            "kind": "import",
            "revision": 8,
            "generation": "project#1.2.session.1",
            "dirty": true,
            "rootId": "import-1-root",
            "counts": { "parts": 4, "groups": 1, "faces": 4, "textures": 0, "materials": 1 },
            "warnings": [],
            "totalWarnings": 0,
        }));
        assert_eq!(imported.is_error, Some(false));

        let malformed = import_model_result(json!({ "ok": true, "outcome": "imported" }));
        assert_eq!(malformed.is_error, Some(true));
        assert_eq!(structured(&malformed)["code"], codes::INCOMPATIBLE);
    }

    #[tokio::test]
    async fn insert_component_forwards_validated_arguments_and_passes_pending_verbatim() {
        let transport = Arc::new(RecordingTransport::default());
        let server = SceneServer::new(transport.clone());
        let arguments = Map::from_iter([("baseRevision".to_owned(), json!(7))]);

        let result = server.insert_value(arguments.clone()).await;

        assert_eq!(
            transport.insert_component.lock().unwrap().as_ref(),
            Some(&Value::Object(arguments))
        );
        assert_eq!(result.is_error, Some(false));
        assert_eq!(structured(&result)["outcome"], "pending");
        assert_eq!(structured(&result)["requestId"], "component-1");
        let forwarded = transport.insert_component.lock().unwrap().clone().unwrap();
        assert!(forwarded.get("path").is_none());
        assert!(structured(&result).get("filename").is_none());
    }

    #[tokio::test]
    async fn assign_normal_map_forwards_validated_arguments_and_passes_pending_verbatim() {
        let transport = Arc::new(RecordingTransport::default());
        let server = SceneServer::new(transport.clone());
        let arguments = Map::from_iter([
            ("baseRevision".to_owned(), json!(7)),
            ("textureId".to_owned(), json!("page")),
            ("directXInput".to_owned(), json!(true)),
            ("strength".to_owned(), json!(1.5)),
        ]);

        let result = server.assign_value(arguments.clone()).await;

        assert_eq!(
            transport.assign_normal_map.lock().unwrap().as_ref(),
            Some(&Value::Object(arguments))
        );
        assert_eq!(result.is_error, Some(false));
        assert_eq!(structured(&result)["outcome"], "pending");
        assert_eq!(structured(&result)["requestId"], "normal-map-1");
        let forwarded = transport.assign_normal_map.lock().unwrap().clone().unwrap();
        assert!(forwarded.get("path").is_none());
        assert!(forwarded.get("bytes").is_none());
        assert!(structured(&result).get("filename").is_none());
    }

    #[tokio::test]
    async fn assign_normal_map_rejects_invalid_arguments_before_forwarding() {
        let transport = Arc::new(RecordingTransport::default());
        let server = SceneServer::new(transport.clone());

        for arguments in [
            Map::new(),
            Map::from_iter([("baseRevision".to_owned(), json!(7))]),
            Map::from_iter([
                ("baseRevision".to_owned(), json!(7)),
                ("textureId".to_owned(), json!("page")),
                ("path".to_owned(), json!("/tmp/normal.png")),
            ]),
            Map::from_iter([
                ("baseRevision".to_owned(), json!(7)),
                ("textureId".to_owned(), json!("page")),
                ("bytes".to_owned(), json!([1, 2, 3])),
            ]),
            Map::from_iter([
                ("baseRevision".to_owned(), json!(7)),
                ("textureId".to_owned(), json!("page")),
                ("strength".to_owned(), json!(5)),
            ]),
            Map::from_iter([
                ("baseRevision".to_owned(), json!(7)),
                ("textureId".to_owned(), json!("")),
            ]),
            Map::from_iter([
                ("baseRevision".to_owned(), json!(7)),
                ("requestId".to_owned(), json!("normal-map-1")),
                ("textureId".to_owned(), json!("page")),
            ]),
        ] {
            let result = server.assign_value(arguments).await;
            assert_eq!(result.is_error, Some(true));
            assert_eq!(structured(&result)["code"], "invalid-arguments");
        }
        assert!(transport.assign_normal_map.lock().unwrap().is_none());
    }

    #[test]
    fn assign_normal_map_failures_pass_through_and_malformed_outcomes_are_incompatible() {
        let stale = assign_normal_map_result(json!({
            "ok": false,
            "code": "stale-revision",
            "message": "Inspect the scene and retry with the current revision.",
        }));
        assert_eq!(stale.is_error, Some(true));
        assert_eq!(structured(&stale)["code"], "stale-revision");

        let assigned = assign_normal_map_result(json!({
            "ok": true,
            "outcome": "assigned",
            "kind": "normal-map",
            "revision": 8,
            "generation": "project#1.2.session.1",
            "dirty": true,
            "textureId": "page",
            "width": 8,
            "height": 8,
            "directXInput": true,
            "strength": 1.5,
            "enabled": true,
        }));
        assert_eq!(assigned.is_error, Some(false));

        let malformed = assign_normal_map_result(json!({ "ok": true, "outcome": "assigned" }));
        assert_eq!(malformed.is_error, Some(true));
        assert_eq!(structured(&malformed)["code"], codes::INCOMPATIBLE);
    }

    #[tokio::test]
    async fn insert_component_rejects_invalid_arguments_before_forwarding() {
        let transport = Arc::new(RecordingTransport::default());
        let server = SceneServer::new(transport.clone());

        for arguments in [
            Map::new(),
            Map::from_iter([("requestId".to_owned(), json!("component-1"))]),
            Map::from_iter([
                ("baseRevision".to_owned(), json!(7)),
                ("requestId".to_owned(), json!(42)),
            ]),
            Map::from_iter([
                ("baseRevision".to_owned(), json!(7)),
                ("path".to_owned(), json!("/tmp/wheel.lowpoly")),
            ]),
        ] {
            let result = server.insert_value(arguments).await;
            assert_eq!(result.is_error, Some(true));
            assert_eq!(structured(&result)["code"], "invalid-arguments");
        }
        assert!(transport.insert_component.lock().unwrap().is_none());
    }

    #[test]
    fn insert_component_failures_pass_through_and_malformed_outcomes_are_incompatible() {
        let stale = insert_component_result(json!({
            "ok": false,
            "code": "stale-revision",
            "message": "Inspect the scene and retry with the current revision.",
        }));
        assert_eq!(stale.is_error, Some(true));
        assert_eq!(structured(&stale)["code"], "stale-revision");

        let inserted = insert_component_result(json!({
            "ok": true,
            "outcome": "inserted",
            "kind": "component",
            "revision": 8,
            "generation": "project#1.2.session.1",
            "dirty": true,
            "rootId": "component-1-root",
            "counts": { "groups": 3, "parts": 2, "faces": 12, "textures": 2, "materials": 2 },
            "warnings": [],
            "totalWarnings": 0,
        }));
        assert_eq!(inserted.is_error, Some(false));

        let malformed = insert_component_result(json!({ "ok": true, "outcome": "inserted" }));
        assert_eq!(malformed.is_error, Some(true));
        assert_eq!(structured(&malformed)["code"], codes::INCOMPATIBLE);
    }

    #[test]
    fn save_failures_pass_through_and_malformed_outcomes_are_incompatible() {
        let stale = save_result(json!({
            "ok": false,
            "code": "stale-revision",
            "message": "Inspect the scene and retry with the current revision.",
        }));
        assert_eq!(stale.is_error, Some(true));
        assert_eq!(structured(&stale)["code"], "stale-revision");

        let malformed = save_result(json!({ "ok": true, "revision": 7 }));
        assert_eq!(malformed.is_error, Some(true));
        assert_eq!(structured(&malformed)["code"], codes::INCOMPATIBLE);
    }

    fn snapshot_result_fixture() -> Value {
        json!({
            "ok": true,
            "revision": 7,
            "generation": "project#1.1.session.0",
            "filename": "Snapshot fixture.lowpoly",
            "mediaType": "application/zip",
            "byteLength": 4,
            "bytes": "UEsDBA==",
        })
    }

    #[test]
    fn snapshot_result_returns_blob_resource_and_structured_metadata() {
        let result = snapshot_result(snapshot_result_fixture());
        assert_eq!(result.is_error, Some(false));
        assert_eq!(
            structured(&result),
            &json!({
                "ok": true,
                "revision": 7,
                "generation": "project#1.1.session.0",
                "filename": "Snapshot fixture.lowpoly",
                "mediaType": "application/zip",
                "byteLength": 4,
            }),
            "the base64 archive must not be duplicated in structuredContent"
        );
        assert!(structured(&result).get("bytes").is_none());
        match &result.content[0] {
            ContentBlock::Resource(resource) => match &resource.resource {
                ResourceContents::BlobResourceContents {
                    uri,
                    mime_type,
                    blob,
                    ..
                } => {
                    assert_eq!(uri, "modler://snapshot/Snapshot-fixture.lowpoly");
                    assert_eq!(mime_type.as_deref(), Some("application/zip"));
                    assert_eq!(blob, "UEsDBA==");
                }
                other => panic!("expected blob resource, got {other:?}"),
            },
            other => panic!("expected resource content, got {other:?}"),
        }
    }

    #[test]
    fn failed_or_malformed_snapshot_is_a_stable_tool_error() {
        let failed = snapshot_result(json!({
            "ok": false,
            "code": "stale-revision",
            "message": "Inspect the scene and retry with the current revision.",
        }));
        assert_eq!(failed.is_error, Some(true));
        assert_eq!(structured(&failed)["code"], "stale-revision");

        let mut wrong_type = snapshot_result_fixture();
        wrong_type["mediaType"] = json!("model/gltf-binary");
        let wrong = snapshot_result(wrong_type);
        assert_eq!(wrong.is_error, Some(true));
        assert_eq!(structured(&wrong)["code"], codes::INCOMPATIBLE);
    }

    #[tokio::test]
    async fn snapshot_forwards_validated_arguments_unchanged() {
        let transport = Arc::new(RecordingTransport::default());
        let server = SceneServer::new(transport.clone());
        let arguments = Map::from_iter([("baseRevision".to_owned(), json!(9))]);

        let result = server.snapshot_value(arguments.clone()).await;

        assert_eq!(
            transport.snapshot.lock().unwrap().as_ref(),
            Some(&Value::Object(arguments))
        );
        assert_eq!(result.is_error, Some(false));
        assert!(matches!(&result.content[0], ContentBlock::Resource(_)));

        let rejected = server.snapshot_value(Map::new()).await;
        assert_eq!(structured(&rejected)["code"], "invalid-arguments");
    }

    #[test]
    fn gif_job_polls_emit_metadata_and_only_one_copy_of_each_blob() {
        let status = json!({
            "ok": true, "revision": 4, "requestId": "gif-demo", "format": "gif",
            "outcome": "pending", "completed": 0, "total": 24
        });
        assert_eq!(structured(&export_result(status.clone())), &status);
        for (offset, next, mime) in [
            (0, Value::Null, "image/gif"),
            (0, json!(3), "application/octet-stream"),
            (3, Value::Null, "application/octet-stream"),
        ] {
            let mut ready = status.clone();
            ready.as_object_mut().unwrap().extend(
                json!({
                    "outcome": "ready", "completed": 24, "artifactIndex": 0,
                    "offset": offset, "nextOffset": next, "filename": "sheet.gif",
                    "mediaType": "image/gif", "byteLength": 6, "gif": "R0lG"
                })
                .as_object()
                .unwrap()
                .clone(),
            );
            let result = export_result(ready);
            assert!(structured(&result).get("gif").is_none());
            let content = serde_json::to_value(&result.content).unwrap();
            assert_eq!(content[0]["resource"]["mimeType"], mime);
            assert_eq!(content[0]["resource"]["blob"], "R0lG");
        }
    }

    #[test]
    fn embedded_schema_advertises_export_modes_and_library_clip_selection() {
        let value: Value = serde_json::from_str(SCENE_TOOLS_SCHEMA).unwrap();
        let exported = value["tools"]
            .as_array()
            .unwrap()
            .iter()
            .find(|tool| tool["name"] == EXPORT_SCENE)
            .expect("published catalog must advertise export_scene");
        let schema = &exported["inputSchema"];
        assert!(exported["description"]
            .as_str()
            .unwrap()
            .contains("animation-library"));
        assert!(schema["description"].as_str().unwrap().contains("clipIds"));
        let properties = schema["properties"].as_object().unwrap();
        let mut keys: Vec<_> = properties.keys().map(String::as_str).collect();
        keys.sort_unstable();
        // Key order depends on serde_json preserve_order feature
        // unification (workspace builds enable it), so compare sorted.
        assert_eq!(
            keys,
            vec![
                "artifactIndex",
                "background",
                "baseRevision",
                "cameraIds",
                "cancel",
                "clipIds",
                "format",
                "frameStep",
                "height",
                "mode",
                "offset",
                "output",
                "repeat",
                "requestId",
                "rootGroupId",
                "width",
            ]
        );
        assert_eq!(
            schema["required"].as_array().unwrap(),
            &vec![json!("baseRevision")]
        );
        assert_eq!(schema["additionalProperties"], false);
        let mode = &properties["mode"];
        assert_eq!(mode["type"], "string");
        assert_eq!(
            mode["enum"],
            json!(["model-with-animations", "model-only", "animation-library"])
        );
        let clip_ids = &properties["clipIds"];
        assert_eq!(clip_ids["type"], "array");
        assert_eq!(clip_ids["minItems"], 1);
        assert_eq!(clip_ids["items"]["type"], "string");
        assert_eq!(clip_ids["items"]["minLength"], 1);
        assert_eq!(clip_ids["items"]["pattern"], "\\S");
        assert_eq!(properties["requestId"]["type"], "string");
        assert_eq!(properties["requestId"]["minLength"], 1);
        assert_eq!(properties["requestId"]["maxLength"], 128);
        assert!(exported["description"]
            .as_str()
            .unwrap()
            .contains("native save picker"));

        // Tool discovery serves the same schema through tool_catalog().
        let (_, tools) = tool_catalog();
        let discovered = tools
            .iter()
            .find(|tool| tool.name.as_ref() == EXPORT_SCENE)
            .expect("tool discovery must advertise export_scene");
        let discovered_schema = Value::Object((*discovered.input_schema).clone());
        assert_eq!(discovered_schema, *schema);
    }

    #[tokio::test]
    async fn export_forwards_each_mode_unchanged() {
        let transport = Arc::new(RecordingTransport::default());
        let server = SceneServer::new(transport.clone());

        for arguments in [
            json!({ "baseRevision": 9, "mode": "model-with-animations" }),
            json!({ "baseRevision": 9, "mode": "model-only" }),
            json!({
                "baseRevision": 9,
                "mode": "animation-library",
                "clipIds": ["clip-drive", "clip-open-door"]
            }),
        ] {
            let object = arguments.as_object().unwrap().clone();
            let result = server.export_value(object).await;
            assert_eq!(
                transport.export.lock().unwrap().as_ref(),
                Some(&arguments),
                "export_scene arguments must reach the transport unmodified"
            );
            assert_eq!(result.is_error, Some(false));
            assert!(matches!(&result.content[0], ContentBlock::Resource(_)));
        }
    }

    #[tokio::test]
    async fn render_forwards_arguments_unchanged() {
        let transport = Arc::new(RecordingTransport::default());
        let server = SceneServer::new(transport.clone());
        let arguments = Map::from_iter([
            ("baseRevision".to_owned(), json!(9)),
            ("width".to_owned(), json!(128)),
            ("height".to_owned(), json!(64)),
            ("yawDegrees".to_owned(), json!(45)),
            ("tiltDegrees".to_owned(), json!(-20)),
            ("clipId".to_owned(), json!("clip-flame")),
            ("frame".to_owned(), json!(12)),
            ("targetPartIds".to_owned(), json!(["part-sign"])),
            ("targetGroupIds".to_owned(), json!(["group-sign"])),
            ("padding".to_owned(), json!(0.25)),
            ("zoom".to_owned(), json!(2)),
            ("view".to_owned(), json!("three-quarter")),
        ]);

        let result = server.render_value(arguments.clone()).await;

        assert_eq!(
            transport.render.lock().unwrap().as_ref(),
            Some(&Value::Object(arguments))
        );
        assert_eq!(result.is_error, Some(false));
        assert!(matches!(&result.content[0], ContentBlock::Image(_)));
    }

    #[tokio::test]
    async fn compact_render_preview_translates_forwards_and_shapes_image_metadata() {
        let transport = Arc::new(RecordingTransport::default());
        let mut fixture = json_of(include_str!("../fixtures/render-preview-result.json"));
        fixture["isolatedNodeIds"] = json!(["g-frigate"]);
        *transport.render_reply.lock().unwrap() = Some(fixture);
        let server = SceneServer::with_profile(transport.clone(), CatalogProfile::Compact);
        let arguments = json!({
            "baseRevision": 7,
            "views": ["front", "side", "three-quarter"],
            "columns": 3,
            "targetGroupIds": ["g-frigate"],
            "isolateNodeIds": ["g-frigate"],
            "padding": 0.15,
            "zoom": 1.25
        });
        let result = server
            .dispatch(RENDER_PREVIEW, arguments.as_object().unwrap().clone())
            .await
            .unwrap();
        let call = complete_result(result);
        assert_eq!(call.is_error, Some(false));
        assert_eq!(
            transport.render.lock().unwrap().as_ref(),
            Some(&json!({
                "baseRevision": 7,
                "width": 256,
                "height": 256,
                "views": [
                    { "view": "front" },
                    { "view": "left" },
                    { "view": "three-quarter" }
                ],
                "columns": 3,
                "targetGroupIds": ["g-frigate"],
                "isolateNodeIds": ["g-frigate"],
                "padding": 0.15,
                "zoom": 1.25,
                "cameraMode": "physical"
            })),
            "render_preview translates into one native render_scene contact-sheet request"
        );
        let metadata = structured(&call);
        assert_eq!(metadata["ok"], true);
        assert_eq!(metadata["revision"], 7);
        assert_eq!(metadata["width"], 768);
        assert_eq!(metadata["height"], 256);
        assert_eq!(metadata["columns"], 3);
        assert_eq!(metadata["views"], json!(["front", "side", "three-quarter"]));
        assert_eq!(metadata["isolatedNodeIds"], json!(["g-frigate"]));
        assert_eq!(metadata["framing"]["center"], json!([1.25, 2.5, -0.75]));
        assert_eq!(metadata["cells"][1]["label"], "side");
        assert_eq!(metadata["cells"][1]["view"], "left");
        assert_eq!(metadata["cells"][1]["renderHeadingDegrees"], -90);
        assert!(metadata["cells"][0].get("viewMatrix").is_none());
        assert!(metadata.get("png").is_none());
        match &call.content[0] {
            ContentBlock::Image(image) => {
                assert_eq!(image.mime_type, "image/png");
                assert!(!image.data.is_empty());
            }
            other => panic!("expected image content, got {other:?}"),
        }
        match &call.content[1] {
            ContentBlock::Text(text) => {
                assert_eq!(text.text, compact_json(metadata));
                assert!(text.text.len() <= 4096);
            }
            other => panic!("expected compact metadata text, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn compact_render_preview_forwards_shot_plan_cells_and_returns_plan_metadata() {
        let transport = Arc::new(RecordingTransport::default());
        let fixture: Value =
            serde_json::from_str(include_str!("../fixtures/render-shot-plan-result.json")).unwrap();
        *transport.render_reply.lock().unwrap() = Some(fixture);
        let server = SceneServer::with_profile(transport.clone(), CatalogProfile::Compact);
        let result = server
            .dispatch(
                RENDER_PREVIEW,
                json!({
                    "baseRevision": 7,
                    "width": 256,
                    "height": 256,
                    "columns": 2,
                    "cells": [
                        { "cameraId": "garden-view", "frame": 0 },
                        { "cameraId": "escort-cam", "frame": 12, "animated": true }
                    ],
                    "clipId": "clip-escort",
                    "fps": 12,
                    "repeat": true,
                    "paletteBudget": "low",
                    "dither": true
                })
                .as_object()
                .unwrap()
                .clone(),
            )
            .await
            .unwrap();
        let call = complete_result(result);
        assert_eq!(call.is_error, Some(false));
        assert_eq!(
            transport.render.lock().unwrap().as_ref().unwrap()["views"],
            json!([
                { "cameraId": "garden-view", "frame": 0 },
                { "cameraId": "escort-cam", "frame": 12, "animated": true }
            ])
        );
        let forwarded = transport.render.lock().unwrap().clone().unwrap();
        assert_eq!(forwarded["clipId"], "clip-escort");
        assert_eq!(forwarded["fps"], 12);
        assert_eq!(forwarded["repeat"], true);
        assert_eq!(forwarded["paletteBudget"], "low");
        assert_eq!(forwarded["dither"], true);
        let metadata = structured(&call);
        assert_eq!(metadata["clipId"], "clip-escort");
        assert_eq!(metadata["gate"], json!({ "width": 256, "height": 256 }));
        assert_eq!(metadata["sourceFrames"], json!([0, 12]));
        assert_eq!(metadata["timing"]["totalDelayCs"], 100);
        assert_eq!(metadata["coverage"]["matchedCellCount"], 2);
        assert_eq!(metadata["settings"]["frameCount"], 12);
        assert_eq!(metadata["cells"][1]["frame"], 12);
        assert_eq!(metadata["cells"][1]["animated"], true);
        assert_eq!(
            metadata["cells"][0]["viewMatrix"].as_array().unwrap().len(),
            16
        );
        assert_eq!(
            metadata["cells"][1]["projectionMatrix"]
                .as_array()
                .unwrap()
                .len(),
            16
        );
        assert!(metadata.get("png").is_none());
    }

    #[tokio::test]
    async fn compact_render_preview_preserves_stale_and_unavailable_errors() {
        let transport = Arc::new(RecordingTransport::default());
        let server = SceneServer::with_profile(transport.clone(), CatalogProfile::Compact);
        let stale = json!({
            "ok": false,
            "code": "stale-revision",
            "message": "baseRevision 7 does not match the current revision."
        });
        *transport.render_reply.lock().unwrap() = Some(stale.clone());
        let result = server
            .dispatch(
                RENDER_PREVIEW,
                json!({ "baseRevision": 7 }).as_object().unwrap().clone(),
            )
            .await
            .unwrap();
        let call = complete_result(result);
        assert_eq!(call.is_error, Some(true));
        assert_eq!(structured(&call), &stale);
        assert_eq!(text_of(&call), compact_json(&stale));

        let message = "Modler is not running. Open a project to use scene tools.";
        *transport.render_reply.lock().unwrap() = None;
        *transport.render_error.lock().unwrap() =
            Some(SceneTransportError::new(codes::APP_UNAVAILABLE, message));
        let result = server
            .dispatch(
                RENDER_PREVIEW,
                json!({ "baseRevision": 7 }).as_object().unwrap().clone(),
            )
            .await
            .unwrap();
        let call = complete_result(result);
        assert_eq!(call.is_error, Some(true));
        assert_eq!(structured(&call)["code"], codes::APP_UNAVAILABLE);
        assert_eq!(structured(&call)["message"], message);
        assert_eq!(text_of(&call), compact_json(structured(&call)));
    }

    #[tokio::test]
    async fn compact_render_preview_validates_and_stays_compact_only() {
        let transport = Arc::new(RecordingTransport::default());
        let compact = SceneServer::with_profile(transport.clone(), CatalogProfile::Compact);
        for (arguments, path) in [
            (json!({ "baseRevision": 7, "width": 512 }), "columns"),
            (json!({ "baseRevision": -1 }), "baseRevision"),
            (json!({ "baseRevision": 7, "views": ["ortho"] }), "views"),
            (json!({ "baseRevision": 7, "nope": true }), "arguments"),
        ] {
            let result = compact
                .dispatch(RENDER_PREVIEW, arguments.as_object().unwrap().clone())
                .await
                .unwrap();
            let call = complete_result(result);
            assert_eq!(call.is_error, Some(true));
            assert_eq!(structured(&call)["code"], "invalid-arguments");
            assert_eq!(structured(&call)["details"]["path"], path);
        }
        assert!(transport.render.lock().unwrap().is_none());

        let full = SceneServer::with_profile(transport.clone(), CatalogProfile::Full);
        let error = full
            .dispatch(
                RENDER_PREVIEW,
                json!({ "baseRevision": 7 }).as_object().unwrap().clone(),
            )
            .await
            .expect_err("full profile does not advertise compact-only render_preview");
        assert!(error.message.contains("unknown tool"));
        assert!(transport.render.lock().unwrap().is_none());
    }

    #[tokio::test]
    async fn render_projection_fields_forward_verbatim_when_valid() {
        let transport = Arc::new(RecordingTransport::default());
        let server = SceneServer::new(transport.clone());
        for arguments in [
            Map::from_iter([
                ("baseRevision".to_owned(), json!(9)),
                ("projection".to_owned(), json!("orthographic")),
            ]),
            Map::from_iter([
                ("baseRevision".to_owned(), json!(9)),
                ("projection".to_owned(), json!("perspective")),
                ("fovDegrees".to_owned(), json!(30)),
            ]),
            Map::from_iter([
                ("baseRevision".to_owned(), json!(9)),
                ("fovDegrees".to_owned(), json!(60.5)),
            ]),
        ] {
            let result = server.render_value(arguments.clone()).await;
            assert_eq!(result.is_error, Some(false));
            assert_eq!(
                transport.render.lock().unwrap().as_ref(),
                Some(&Value::Object(arguments))
            );
        }
    }

    #[tokio::test]
    async fn render_projection_rejects_invalid_fields_before_forwarding() {
        let transport = Arc::new(RecordingTransport::default());
        let server = SceneServer::new(transport.clone());

        for (arguments, expected_path) in [
            (
                Map::from_iter([
                    ("baseRevision".to_owned(), json!(9)),
                    ("projection".to_owned(), json!("isometric")),
                ]),
                "projection",
            ),
            (
                Map::from_iter([
                    ("baseRevision".to_owned(), json!(9)),
                    ("projection".to_owned(), json!(3)),
                ]),
                "projection",
            ),
            (
                Map::from_iter([
                    ("baseRevision".to_owned(), json!(9)),
                    ("fovDegrees".to_owned(), json!(0)),
                ]),
                "fovDegrees",
            ),
            (
                Map::from_iter([
                    ("baseRevision".to_owned(), json!(9)),
                    ("fovDegrees".to_owned(), json!(180)),
                ]),
                "fovDegrees",
            ),
            (
                Map::from_iter([
                    ("baseRevision".to_owned(), json!(9)),
                    ("fovDegrees".to_owned(), json!(-10)),
                ]),
                "fovDegrees",
            ),
            (
                Map::from_iter([
                    ("baseRevision".to_owned(), json!(9)),
                    ("projection".to_owned(), json!("orthographic")),
                    ("fovDegrees".to_owned(), json!(45)),
                ]),
                "fovDegrees",
            ),
        ] {
            let result = server.render_value(arguments).await;
            assert_eq!(result.is_error, Some(true));
            let value = structured(&result);
            assert_eq!(value["code"], "invalid-arguments");
            assert_eq!(value["details"]["path"], expected_path);
            assert_eq!(value["details"]["reason"], "invalid-field");
            let message = value["message"].as_str().unwrap();
            let guidance = value["details"]["guidance"].as_str().unwrap();
            if expected_path == "projection" {
                assert!(message.contains("perspective, orthographic"), "{message}");
                assert!(message.contains("{\"baseRevision\":0,\"projection\":\"perspective\"}"));
                assert!(guidance.contains("perspective, orthographic"));
            } else {
                assert!(message.contains("fovDegrees"), "{message}");
                assert!(guidance.contains("fovDegrees"));
                assert!(message.contains(r#""baseRevision":0"#), "{message}");
            }
            let serialized = compact_json(value);
            assert!(!serialized.contains("isometric"), "{serialized}");
        }
        assert!(transport.render.lock().unwrap().is_none());
    }

    #[test]
    fn render_result_passes_orthographic_framing_fields_through() {
        let framed = render_result(json!({
            "ok": true,
            "revision": 7,
            "width": 32,
            "height": 24,
            "png": "iVBORw0KGgo=",
            "framing": {
                "projection": "orthographic",
                "center": [0.0, 0.5, 0.0],
                "frustumWidth": 6.25,
                "frustumHeight": 4.5,
                "orthoScale": 5.12,
                "pixelsPerUnit": 5.12,
            },
        }));
        assert_eq!(framed.is_error, Some(false));
        let framing = &structured(&framed)["framing"];
        assert_eq!(framing["projection"], "orthographic");
        assert_eq!(framing["frustumWidth"], json!(6.25));
        assert_eq!(framing["orthoScale"], json!(5.12));
        assert_eq!(framing["pixelsPerUnit"], json!(5.12));
    }

    #[test]
    fn transport_errors_stay_outside_edit_result_shape() {
        let result = transport_error_result(SceneTransportError::new(
            codes::BUSY,
            "The editor has an active transaction.",
        ));
        assert_eq!(result.is_error, Some(true));
        let value = structured(&result);
        assert_eq!(value["code"], codes::BUSY);
        assert!(value.get("ok").is_none());
        assert!(value.get("revision").is_none());
    }

    #[test]
    fn edit_outcome_unknown_guides_inspection_without_replay() {
        let secret = "lost reply at /Users/example-user/secret-token-xyz";
        let result = transport_error_result(SceneTransportError::new(
            codes::EDIT_OUTCOME_UNKNOWN,
            secret,
        ));
        assert_eq!(result.is_error, Some(true));
        let value = structured(&result);
        assert_eq!(value["code"], codes::EDIT_OUTCOME_UNKNOWN);
        assert_eq!(value["message"], modler_scene_ipc::GENERIC_ERROR_MESSAGE);
        let guidance = value["guidance"].as_str().unwrap();
        assert!(guidance.contains("do not replay"), "{guidance}");
        assert!(guidance.contains("inspect_scene"), "{guidance}");
        assert_eq!(value["reference"], "inspect_scene {}");
        assert!(value.get("ok").is_none());
        assert!(value.get("revision").is_none());
        let serialized = compact_json(value);
        assert!(!serialized.contains("secret-token-xyz"), "{serialized}");
        assert!(!serialized.contains("example-user"), "{serialized}");
    }

    #[test]
    fn transport_errors_never_surface_secret_laden_messages() {
        let secret = "failure at /Users/example-user/secret-token-xyz\u{1}value";
        let result = transport_error_result(SceneTransportError::new("invalid-arguments", secret));
        assert_eq!(result.is_error, Some(true));
        let value = structured(&result).clone();
        assert_eq!(value["code"], "invalid-arguments");
        let serialized = compact_json(&value);
        assert!(!serialized.contains("secret-token-xyz"), "{serialized}");
        assert!(!serialized.contains("example-user"), "{serialized}");
        assert!(!serialized.contains('\u{1}'), "{serialized}");

        let safe = transport_error_result(SceneTransportError::new(
            codes::BUSY,
            "The editor has an active transaction.",
        ));
        assert_eq!(
            structured(&safe)["message"],
            "The editor has an active transaction."
        );
    }

    #[tokio::test]
    async fn apply_forwards_unknown_and_missing_fields_unchanged() {
        let transport = Arc::new(RecordingTransport::default());
        let server = SceneServer::new(transport.clone());
        let mut arguments = Map::new();
        arguments.insert("dslVersion".to_owned(), json!(1));
        arguments.insert("baseRevision".to_owned(), json!(7));
        arguments.insert("extraneous".to_owned(), json!({ "nested": true }));
        arguments.insert("commands".to_owned(), json!([]));

        let result = server.apply_value(arguments.clone()).await;

        assert_eq!(
            transport.batch.lock().unwrap().as_ref(),
            Some(&Value::Object(arguments))
        );
        assert_eq!(result.is_error, Some(false));
    }

    #[tokio::test]
    async fn inspect_forwards_exactly_one_query_object() {
        let transport = Arc::new(RecordingTransport::default());
        let server = SceneServer::new(transport.clone());

        let full = server.inspect_value(Map::new()).await;
        assert_eq!(full.is_error, Some(false));
        assert_eq!(*transport.query.lock().unwrap(), Some(None));

        let query = Map::from_iter([
            ("kind".to_owned(), json!("keys")),
            ("clipId".to_owned(), json!("clip-a")),
        ]);
        let arguments = Map::from_iter([("query".to_owned(), Value::Object(query.clone()))]);
        let detail = server.inspect_value(arguments).await;
        assert_eq!(detail.is_error, Some(false));
        assert_eq!(
            *transport.query.lock().unwrap(),
            Some(Some(Value::Object(query)))
        );
    }

    #[tokio::test]
    async fn inspect_forwards_shared_rig_and_eligibility_queries_unchanged() {
        let transport = Arc::new(RecordingTransport::default());
        let server = SceneServer::new(transport.clone());

        for query in [
            json!({ "kind": "summary" }),
            json!({
                "kind": "summary",
                "cursor": { "revision": 7, "offset": 64 }
            }),
            json!({
                "kind": "shared-rig",
                "cursor": { "revision": 7, "offset": 64 }
            }),
            json!({
                "kind": "clips",
                "includeLibraryEligibility": true
            }),
            json!({
                "kind": "parts",
                "groupId": "group-building",
                "fields": ["name", "position"]
            }),
            json!({
                "kind": "faces",
                "partId": "part-wall",
                "fields": ["baseColor"],
                "cursor": { "revision": 7, "offset": 64 }
            }),
            json!({
                "kind": "weld-preview",
                "baseRevision": 7,
                "command": {
                    "type": "weld-parts",
                    "partIds": ["part-a", "part-b"],
                    "destinationId": "part-a"
                }
            }),
        ] {
            let arguments = Map::from_iter([("query".to_owned(), query.clone())]);
            let result = server.inspect_value(arguments).await;
            assert_eq!(result.is_error, Some(false));
            assert_eq!(*transport.query.lock().unwrap(), Some(Some(query)));
        }
    }

    #[tokio::test]
    async fn camera_key_binding_batches_and_scoped_queries_forward_unchanged() {
        let transport = Arc::new(RecordingTransport::default());
        let server = SceneServer::new(transport.clone());

        for query in [
            json!({ "kind": "cameras", "cameraId": "garden-view" }),
            json!({
                "kind": "camera-keys",
                "cameraId": "garden-view",
                "clipId": "clip-walk",
                "frame": 12
            }),
            json!({
                "kind": "camera-keys",
                "cameraId": "garden-view",
                "clipId": "clip-walk",
                "cursor": { "revision": 1, "offset": 64 }
            }),
        ] {
            let arguments = Map::from_iter([("query".to_owned(), query.clone())]);
            let result = server.inspect_value(arguments).await;
            assert_eq!(result.is_error, Some(false));
            assert_eq!(*transport.query.lock().unwrap(), Some(Some(query)));
        }

        let batch = json!({
            "dslVersion": 1,
            "baseRevision": 7,
            "label": "camera key/binding batch",
            "commands": [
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
                    "type": "replace-camera-keys",
                    "cameraId": "garden-view",
                    "clipId": "clip-walk",
                    "startFrame": 0,
                    "endFrame": 24,
                    "keys": [{
                        "frame": 24,
                        "eye": { "x": 6, "y": 2, "z": 10 },
                        "rotation": { "x": 0, "y": 0, "z": 0, "w": 1 },
                        "focus": 10,
                        "fovDegrees": 60
                    }]
                },
                {
                    "type": "move-camera-key",
                    "cameraId": "garden-view",
                    "clipId": "clip-walk",
                    "fromFrame": 24,
                    "toFrame": 12
                },
                {
                    "type": "delete-camera-key",
                    "cameraId": "garden-view",
                    "clipId": "clip-walk",
                    "frame": 0
                },
                {
                    "type": "bind-camera",
                    "cameraId": "garden-view",
                    "attachmentNodeId": "nereid",
                    "attachmentOffset": { "x": 0, "y": 1, "z": 2 }
                },
                {
                    "type": "detach-camera",
                    "cameraId": "garden-view",
                    "clipId": "clip-walk",
                    "frame": 12
                }
            ]
        });
        let result = complete_result(
            server
                .dispatch(APPLY_EDITS, batch.as_object().unwrap().clone())
                .await
                .expect("camera batch dispatches"),
        );
        assert_eq!(result.is_error, Some(false));
        assert_eq!(transport.batch.lock().unwrap().as_ref(), Some(&batch));
    }

    #[tokio::test]
    async fn inspect_rejects_extra_or_non_object_arguments_without_transport_call() {
        let transport = Arc::new(RecordingTransport::default());
        let server = SceneServer::new(transport.clone());

        for arguments in [
            Map::from_iter([("extra".to_owned(), json!(true))]),
            Map::from_iter([
                ("query".to_owned(), json!({ "kind": "clips" })),
                ("extra".to_owned(), json!(true)),
            ]),
            Map::from_iter([("query".to_owned(), Value::Null)]),
            Map::from_iter([("query".to_owned(), json!(1))]),
        ] {
            let result = server.inspect_value(arguments).await;
            let value = structured(&result);
            assert_eq!(value["code"], "invalid-arguments");
            assert_eq!(result.is_error, Some(true));
            assert_eq!(value["details"]["path"], "query");
            assert!(value["message"].as_str().unwrap().contains("Example:"));
            assert!(value["details"]["guidance"]
                .as_str()
                .unwrap()
                .contains("get_modeling_reference"));
        }
        assert!(transport.query.lock().unwrap().is_none());
    }

    #[tokio::test]
    async fn character_workflow_is_discoverable_in_both_profiles() {
        for profile in [CatalogProfile::Full, CatalogProfile::Compact] {
            let server = SceneServer::with_profile(Arc::new(DetachedTransport), profile);
            let result = reference_command(
                &server,
                json!({"topic":"intent","intent":"character silhouette attachment proportions"}),
            )
            .await;
            let value = structured(&result);
            let entry = &value["matches"][0];
            assert_eq!(entry["command"], "create-group", "{value}");
            assert!(entry["when"].as_str().unwrap().contains("attachment roots"));
        }
    }

    #[tokio::test]
    async fn detached_transport_reports_app_unavailable() {
        let server = SceneServer::new(Arc::new(DetachedTransport));

        let result = server.inspect_value(Map::new()).await;
        assert_eq!(result.is_error, Some(true));
        assert_eq!(structured(&result)["code"], codes::APP_UNAVAILABLE);
    }

    #[tokio::test]
    async fn fixture_transport_serves_each_checked_in_mode() {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures");
        let success = FixtureTransport::from_fixtures_dir(&dir, "transport-success.json").unwrap();
        let inspected = success.inspect(None).await.unwrap();
        assert_eq!(inspected, json_of(SCENE));
        assert_eq!(success.apply(json!({})).await.unwrap(), json_of(SUCCESS));
        assert_eq!(
            success
                .render(json!({ "baseRevision": 7 }))
                .await
                .unwrap_err()
                .code,
            codes::APP_UNAVAILABLE
        );

        let render = FixtureTransport::from_fixtures_dir(&dir, "transport-render.json").unwrap();
        assert_eq!(
            render
                .render(json!({ "baseRevision": 7, "width": 16, "height": 16 }))
                .await
                .unwrap(),
            json_of(include_str!("../fixtures/render-result.json"))
        );

        let export = FixtureTransport::from_fixtures_dir(&dir, "transport-export.json").unwrap();
        assert_eq!(
            export.export(json!({ "baseRevision": 7 })).await.unwrap(),
            json_of(include_str!("../fixtures/export-result.json"))
        );

        let stale = FixtureTransport::from_fixtures_dir(&dir, "transport-stale.json").unwrap();
        assert_eq!(stale.apply(json!({})).await.unwrap(), json_of(STALE));

        let invalid = FixtureTransport::from_fixtures_dir(&dir, "transport-invalid.json").unwrap();
        assert_eq!(invalid.apply(json!({})).await.unwrap(), json_of(INVALID));

        let busy = FixtureTransport::from_fixtures_dir(&dir, "transport-busy.json").unwrap();
        let error = busy.apply(json!({})).await.unwrap_err();
        assert_eq!(error.code, codes::BUSY);

        let timeout = FixtureTransport::from_fixtures_dir(&dir, "transport-timeout.json").unwrap();
        assert_eq!(
            timeout.inspect(None).await.unwrap_err().code,
            codes::SCENE_TOO_LARGE
        );
        assert_eq!(
            timeout.apply(json!({})).await.unwrap_err().code,
            codes::TIMEOUT
        );
    }

    fn complete_result(response: CallToolResponse) -> CallToolResult {
        match response {
            CallToolResponse::Complete(result) => result,
            other => panic!("expected complete tool response, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn modeling_reference_index_enumerates_generated_commands_once_offline() {
        let generated: Value = serde_json::from_str(APPLY_EDITS_GENERATED_SCHEMA).unwrap();
        let expected: Vec<String> = generated["commands"]
            .as_array()
            .unwrap()
            .iter()
            .map(|command| command.as_str().unwrap().to_owned())
            .collect();
        assert_eq!(expected.len(), 168);
        assert!(expected.iter().any(|name| name == "animate-rotation"));

        // Detached transport: no app is running, so this only passes when the
        // reference is served from the embedded schema in-process.
        let server = SceneServer::new(Arc::new(DetachedTransport));
        let mut names: Vec<String> = Vec::new();
        let mut cursor: Option<String> = None;
        let mut pages = 0usize;
        loop {
            pages += 1;
            assert!(pages <= 8, "index paging must terminate");
            let mut arguments = json!({ "topic": "index" });
            if let Some(cursor) = &cursor {
                arguments["cursor"] = json!(cursor);
            }
            let response = server
                .dispatch(
                    "get_modeling_reference",
                    arguments.as_object().unwrap().clone(),
                )
                .await
                .expect("offline modeling reference must dispatch without an app");
            let result = complete_result(response);
            assert_eq!(result.is_error, Some(false));
            let page = structured(&result).clone();
            assert_eq!(page["ok"], true);
            assert_eq!(page["topic"], "index");
            assert_eq!(page["total"], json!(expected.len()));
            assert!(
                page["catalogVersion"].as_u64().is_some(),
                "cursor must be bindable to a catalog version: {page}"
            );
            assert!(
                compact_json(&page).len() <= 16 * 1024,
                "reference page exceeds the 16 KiB bound"
            );
            let rows = page["commands"].as_array().unwrap();
            assert!(!rows.is_empty(), "index must not return an empty page");
            for row in rows {
                let category = row["category"].as_str().unwrap();
                assert!(!category.trim().is_empty(), "row needs a category: {row}");
                assert_ne!(category, "edit", "row category unclassified: {row}");
                let purpose = row["purpose"].as_str().unwrap();
                assert!(!purpose.trim().is_empty(), "row needs a purpose: {row}");
                assert_ne!(
                    purpose, "Applies the edit command.",
                    "row purpose is the unclassified fallback: {row}"
                );
                assert!(
                    !purpose.contains('\n'),
                    "row purpose must be one line: {row}"
                );
                names.push(row["name"].as_str().unwrap().to_owned());
            }
            match &page["nextCursor"] {
                Value::Null => break,
                Value::String(next) => cursor = Some(next.clone()),
                other => panic!("nextCursor must be a string or null, got {other:?}"),
            }
        }
        assert!(pages > 1, "index must be paged, got {pages} page(s)");
        assert_eq!(names, expected);
    }

    #[tokio::test]
    async fn modeling_reference_rejects_forged_cursors_without_echoing_input() {
        let server = SceneServer::new(Arc::new(DetachedTransport));
        let first = complete_result(
            server
                .dispatch(
                    "get_modeling_reference",
                    json!({ "topic": "index" }).as_object().unwrap().clone(),
                )
                .await
                .expect("index first page must dispatch"),
        );
        let valid_cursor = structured(&first)["nextCursor"]
            .as_str()
            .expect("first index page must mint a cursor")
            .to_owned();

        let mut forged = valid_cursor.clone();
        forged.push('x');
        let sentinel = "forged-sentinel-text";
        for arguments in [
            json!({ "topic": "index", "cursor": forged }),
            json!({ "topic": "index", "cursor": sentinel }),
            json!({ "topic": sentinel }),
            json!({ "topic": "index", sentinel: true }),
            json!({ "topic": "command" }),
        ] {
            let result = complete_result(
                server
                    .dispatch(
                        "get_modeling_reference",
                        arguments.as_object().unwrap().clone(),
                    )
                    .await
                    .expect("invalid reference requests are tool errors, not dispatch errors"),
            );
            assert_eq!(result.is_error, Some(true), "arguments: {arguments}");
            assert_eq!(structured(&result)["code"], "invalid-arguments");
            assert!(
                !text_of(&result).contains(sentinel),
                "reference errors must never echo arbitrary request text: {}",
                text_of(&result)
            );
            assert!(
                !text_of(&result).contains(&valid_cursor),
                "reference errors must never echo the supplied cursor"
            );
        }

        // Tampered offset, cross-topic and wrong-version cursors are forged
        // even though each field is individually well-formed.
        let fingerprint = reference_fingerprint(&reference_index_rows());
        let mut tampered_parts: Vec<&str> = valid_cursor.split(':').collect();
        let offset: usize = tampered_parts[2].parse().unwrap();
        let tampered_offset = (offset + 1).to_string();
        tampered_parts[2] = &tampered_offset;
        for forged in [
            tampered_parts.join(":"),
            reference_cursor("command", offset, fingerprint),
            valid_cursor.replacen('v', "v999", 1),
        ] {
            let result = complete_result(
                server
                    .dispatch(
                        "get_modeling_reference",
                        json!({ "topic": "index", "cursor": forged })
                            .as_object()
                            .unwrap()
                            .clone(),
                    )
                    .await
                    .expect("forged cursors are tool errors, not dispatch errors"),
            );
            assert_eq!(result.is_error, Some(true), "cursor: {forged}");
            assert_eq!(structured(&result)["code"], "invalid-arguments");
            assert!(!text_of(&result).contains(&forged));
        }
    }

    async fn reference_command(server: &SceneServer, arguments: Value) -> CallToolResult {
        complete_result(
            server
                .dispatch(
                    "get_modeling_reference",
                    arguments.as_object().unwrap().clone(),
                )
                .await
                .expect("modeling reference requests are tool results, not dispatch errors"),
        )
    }

    #[tokio::test]
    async fn presentation_reference_advertises_output_camera_independently() {
        let server = SceneServer::new(Arc::new(DetachedTransport));
        let result = reference_command(
            &server,
            json!({"topic":"command","name":"set-presentation"}),
        )
        .await;
        let variant = &structured(&result)["variants"][0];
        assert!(variant["properties"]["outputCameraId"].is_object());
        assert!(variant["anyOf"]
            .as_array()
            .unwrap()
            .contains(&json!({"required":["outputCameraId"]})));
    }

    #[tokio::test]
    async fn modeling_reference_command_describes_add_part_and_draw_face_shape() {
        let server = SceneServer::new(Arc::new(DetachedTransport));

        let add =
            reference_command(&server, json!({ "topic": "command", "name": "add-part" })).await;
        assert_eq!(add.is_error, Some(false));
        let add = structured(&add).clone();
        assert_eq!(add["ok"], true);
        assert_eq!(add["topic"], "command");
        assert_eq!(add["name"], "add-part");
        assert_eq!(add["category"], "part");
        assert!(add["purpose"].as_str().unwrap().trim().len() > 0);
        let variants = add["variants"].as_array().unwrap();
        assert_eq!(variants.len(), 1);
        let required = variants[0]["required"].as_array().unwrap();
        for key in ["type", "primitive", "position"] {
            assert!(required.contains(&json!(key)), "add-part required {key}");
        }
        let properties = &variants[0]["properties"];
        assert_eq!(
            properties["primitive"]["enum"],
            json!([
                "box",
                "chamfered-box",
                "plane",
                "cylinder",
                "tube",
                "sphere",
                "wedge",
                "pyramid",
                "car-body"
            ])
        );
        assert_eq!(properties["segments"]["enum"], json!([8, 16, 32]));
        let defaults = add["defaults"].as_array().unwrap();
        let segments = defaults
            .iter()
            .find(|entry| entry["field"] == "segments")
            .expect("add-part defaults must name segments");
        assert!(segments["note"].as_str().unwrap().contains("Defaults to 8"));
        let definitions = add["definitions"].as_object().unwrap();
        assert!(definitions.contains_key("vec3"), "add-part resolves vec3");
        assert!(definitions.contains_key("positiveScale"));
        assert!(
            !definitions.contains_key("facePoint"),
            "add-part must not resolve unrelated facePoint definitions"
        );
        assert!(!definitions.contains_key("imagePoint"));
        assert!(
            compact_json(&add).len() <= 16 * 1024,
            "add-part detail exceeds the 16 KiB bound"
        );

        let draw = reference_command(
            &server,
            json!({ "topic": "command", "name": "draw-face-shape" }),
        )
        .await;
        assert_eq!(draw.is_error, Some(false));
        let draw = structured(&draw).clone();
        assert_eq!(draw["name"], "draw-face-shape");
        let variants = draw["variants"].as_array().unwrap();
        assert_eq!(
            variants.len(),
            2,
            "both coordinate spaces must be described"
        );
        assert_eq!(variants[0]["properties"]["space"]["const"], "image");
        assert_eq!(
            variants[0]["properties"]["start"]["$ref"],
            "#/$defs/imagePoint"
        );
        assert_eq!(
            variants[0]["properties"]["end"]["$ref"],
            "#/$defs/imagePoint"
        );
        assert_eq!(variants[1]["properties"]["space"]["const"], "face");
        assert_eq!(
            variants[1]["properties"]["start"]["$ref"],
            "#/$defs/facePoint"
        );
        assert_eq!(
            variants[1]["properties"]["end"]["$ref"],
            "#/$defs/facePoint"
        );
        let image_required = variants[0]["required"].as_array().unwrap();
        let face_required = variants[1]["required"].as_array().unwrap();
        assert!(!image_required.contains(&json!("space")));
        assert!(face_required.contains(&json!("space")));
        let kind_enum = variants[0]["properties"]["kind"]["enum"].clone();
        assert_eq!(
            kind_enum,
            json!(["line", "rectangle", "filled-rectangle", "filled-ellipse"])
        );
        let defaults = draw["defaults"].as_array().unwrap();
        assert!(
            defaults.iter().any(|entry| entry["field"] == "space"),
            "draw-face-shape defaults must name space: {defaults:?}"
        );
        let definitions = draw["definitions"].as_object().unwrap();
        for key in ["imagePoint", "facePoint", "color", "referenceId"] {
            assert!(
                definitions.contains_key(key),
                "draw-face-shape resolves {key}"
            );
        }
        assert!(
            !definitions.contains_key("vec3"),
            "draw-face-shape must not resolve unrelated vec3 definitions"
        );
        assert!(
            compact_json(&draw).len() <= 16 * 1024,
            "draw-face-shape detail exceeds the 16 KiB bound"
        );
    }

    #[tokio::test]
    async fn modeling_reference_command_unknown_name_suggests_nearest_without_echoing() {
        let server = SceneServer::new(Arc::new(DetachedTransport));
        let near =
            reference_command(&server, json!({ "topic": "command", "name": "add-prt" })).await;
        assert_eq!(near.is_error, Some(true));
        let near_value = structured(&near).clone();
        assert_eq!(near_value["code"], "unknown-command");
        assert_eq!(near_value["suggestion"], "add-part");
        assert!(
            !text_of(&near).contains("add-prt"),
            "unknown-command errors must never echo arbitrary request text"
        );

        let secret = "/Users/example-user/secret-token-xyz";
        let far = reference_command(&server, json!({ "topic": "command", "name": secret })).await;
        assert_eq!(far.is_error, Some(true));
        let far_value = structured(&far).clone();
        assert_eq!(far_value["code"], "unknown-command");
        assert_eq!(far_value["suggestion"], Value::Null);
        assert!(!text_of(&far).contains("secret-token-xyz"));
        assert!(!text_of(&far).contains("example-user"));
        assert!(!compact_json(&far_value).contains("secret-token-xyz"));
    }

    #[tokio::test]
    async fn modeling_reference_command_is_bounded_for_every_command() {
        let generated: Value = serde_json::from_str(APPLY_EDITS_GENERATED_SCHEMA).unwrap();
        let canonical: Vec<String> = generated["commands"]
            .as_array()
            .unwrap()
            .iter()
            .map(|command| command.as_str().unwrap().to_owned())
            .collect();
        let server = SceneServer::new(Arc::new(DetachedTransport));
        for name in &canonical {
            let result =
                reference_command(&server, json!({ "topic": "command", "name": name })).await;
            assert_eq!(result.is_error, Some(false), "command {name}");
            let value = structured(&result).clone();
            assert_eq!(value["name"], json!(name));
            assert!(
                compact_json(&value).len() <= 16 * 1024,
                "command detail for {name} exceeds the 16 KiB bound"
            );
        }
    }

    #[tokio::test]
    async fn modeling_reference_command_exposes_create_shape_variants_and_budgets() {
        let server = SceneServer::new(Arc::new(DetachedTransport));
        let result = reference_command(
            &server,
            json!({ "topic": "command", "name": "create-shape" }),
        )
        .await;
        assert_eq!(result.is_error, Some(false));
        let value = structured(&result).clone();
        assert!(
            compact_json(&value).len() <= 16 * 1024,
            "create-shape detail {} bytes exceeds the 16 KiB bound",
            compact_json(&value).len()
        );
        let text = compact_json(&value);
        // Nested variants are discoverable from the command reference alone.
        for variant in [
            "superellipsoid",
            "capsule",
            "dome",
            "ogive",
            "frustum",
            "rounded-box",
            "corner-wedge",
            "airfoil",
            "helix",
            "annular-sector",
        ] {
            assert!(text.contains(variant), "reference exposes {variant}");
        }
        // Numeric conventions and budget guidance ride along.
        for guidance in [
            "degrees",
            "expansion-budget-exceeded",
            "MAX_EXPANSION_FACES_PER_COMMAND",
            "MAX_EXPANSION_WORK_PER_BATCH",
        ] {
            assert!(text.contains(guidance), "reference carries {guidance}");
        }
        // The torus pointer stays in the command reference.
        let arc =
            reference_command(&server, json!({ "topic": "command", "name": "create-arc" })).await;
        assert_eq!(arc.is_error, Some(false));
        let arc_text = compact_json(&structured(&arc));
        assert!(
            arc_text.contains("spanDegrees"),
            "create-arc reference published"
        );
    }

    #[tokio::test]
    async fn modeling_reference_command_rejects_bad_arguments_without_echoing() {
        let server = SceneServer::new(Arc::new(DetachedTransport));
        let long_secret = format!("/Users/example-user/secret-token-xyz-{}", "x".repeat(140));
        for arguments in [
            json!({ "topic": "command" }),
            json!({ "topic": "command", "name": 7 }),
            json!({ "topic": "command", "name": "" }),
            json!({ "topic": "command", "name": "add-part", "cursor": "abc" }),
            json!({ "topic": "command", "name": "add-part", "extra": true }),
            json!({ "topic": "command", "name": long_secret }),
        ] {
            let result = reference_command(&server, arguments.clone()).await;
            assert_eq!(result.is_error, Some(true), "arguments: {arguments}");
            assert_eq!(structured(&result)["code"], "invalid-arguments");
            assert!(
                !text_of(&result).contains("secret-token-xyz"),
                "invalid-arguments errors must never echo arbitrary request text"
            );
            assert!(!text_of(&result).contains("example-user"));
        }
    }

    fn round6(value: f64) -> f64 {
        (value * 1_000_000.0).round() / 1_000_000.0
    }

    /// Test-side transcription of the canonical primitive vertex layouts
    /// (src/editor/primitives.ts), independent of the implementation.
    fn expected_primitive_vertices(kind: &str) -> Vec<[f64; 3]> {
        let ring = |index: usize, segments: usize, radius: f64, y: f64| {
            let angle = index as f64 / segments as f64 * std::f64::consts::TAU;
            [angle.sin() * radius, y, angle.cos() * radius]
        };
        let unit_base: [[f64; 3]; 4] = [
            [-0.5, -0.5, -0.5],
            [0.5, -0.5, -0.5],
            [0.5, -0.5, 0.5],
            [-0.5, -0.5, 0.5],
        ];
        match kind {
            "plane" => vec![
                [-0.5, 0.0, 0.5],
                [0.5, 0.0, 0.5],
                [0.5, 0.0, -0.5],
                [-0.5, 0.0, -0.5],
            ],
            "cylinder" => (0..8)
                .flat_map(|i| [ring(i, 8, 0.5, -0.5), ring(i, 8, 0.5, 0.5)])
                .collect(),
            "wedge" => [
                unit_base.as_slice(),
                &[[-0.5, 0.5, -0.5], [0.5, 0.5, -0.5]][..],
            ]
            .concat(),
            "pyramid" => [unit_base.as_slice(), &[[0.0, 0.5, 0.0]][..]].concat(),
            "car-body" => {
                let mut vertices = Vec::new();
                for z in [-0.73, -0.5, 0.16, 0.73] {
                    vertices.push([-0.34, -0.32, z]);
                    vertices.push([0.34, -0.32, z]);
                    vertices.push([-0.4, 0.06, z]);
                    vertices.push([0.4, 0.06, z]);
                }
                vertices.push([-0.27, 0.35, -0.36]);
                vertices.push([0.27, 0.35, -0.36]);
                vertices.push([-0.27, 0.35, -0.055]);
                vertices.push([0.27, 0.35, -0.055]);
                vertices
            }
            other => panic!("unexpected kind {other}"),
        }
    }

    fn expected_bounds(kind: &str) -> Value {
        let vertices = expected_primitive_vertices(kind);
        let mut min = [f64::INFINITY; 3];
        let mut max = [f64::NEG_INFINITY; 3];
        for vertex in &vertices {
            for axis in 0..3 {
                min[axis] = min[axis].min(vertex[axis]);
                max[axis] = max[axis].max(vertex[axis]);
            }
        }
        json!({
            "min": { "x": round6(min[0]), "y": round6(min[1]), "z": round6(min[2]) },
            "max": { "x": round6(max[0]), "y": round6(max[1]), "z": round6(max[2]) },
        })
    }

    #[tokio::test]
    async fn modeling_reference_primitives_matches_constructed_vertices() {
        let server = SceneServer::new(Arc::new(DetachedTransport));
        let result = reference_command(&server, json!({ "topic": "primitives" })).await;
        assert_eq!(result.is_error, Some(false));
        let value = structured(&result).clone();
        assert_eq!(value["ok"], true);
        assert_eq!(value["topic"], "primitives");
        assert!(
            compact_json(&value).len() <= 16 * 1024,
            "primitives detail exceeds the 16 KiB bound"
        );

        let conventions = &value["conventions"];
        assert_eq!(conventions["units"], "meters");
        assert_eq!(conventions["up"], "+Y");
        assert_eq!(conventions["front"], "+Z");
        assert_eq!(conventions["quaternionOrder"], "XYZW");
        assert_eq!(conventions["frameRateFps"], json!(24));
        assert_eq!(
            conventions["pivot"]["default"],
            json!({ "x": 0, "y": 0, "z": 0 })
        );
        assert_eq!(conventions["uv"]["origin"], "upper-left");
        assert_eq!(conventions["uv"]["u"], "right");
        assert_eq!(conventions["uv"]["v"], "down");
        assert_eq!(
            conventions["compactTools"],
            json!([
                "create_part",
                "assemble",
                "repeat",
                "style_parts",
                "build_assembly",
                "render_preview",
                "inspect_object",
                "review_model"
            ])
        );
        assert_eq!(conventions["advancedFallback"], "apply_edits");

        let generated: Value = serde_json::from_str(APPLY_EDITS_GENERATED_SCHEMA).unwrap();
        let kinds: Vec<&str> = generated["inputSchema"]["$defs"]["addPart"]["properties"]
            ["primitive"]["enum"]
            .as_array()
            .unwrap()
            .iter()
            .map(|kind| kind.as_str().unwrap())
            .collect();
        let primitives = value["primitives"].as_array().unwrap();
        let names: Vec<&str> = primitives
            .iter()
            .map(|entry| entry["name"].as_str().unwrap())
            .collect();
        assert_eq!(
            names, kinds,
            "one entry per native primitive kind, in order"
        );

        for kind in ["cylinder", "wedge", "plane", "car-body", "pyramid"] {
            let entry = primitives
                .iter()
                .find(|entry| entry["name"] == kind)
                .expect("primitive entry present");
            assert_eq!(
                entry["sampleBounds"],
                expected_bounds(kind),
                "{kind} sample bounds must match constructed vertices"
            );
            let bounds = expected_bounds(kind);
            let size = json!({
                "x": round6(bounds["max"]["x"].as_f64().unwrap() - bounds["min"]["x"].as_f64().unwrap()),
                "y": round6(bounds["max"]["y"].as_f64().unwrap() - bounds["min"]["y"].as_f64().unwrap()),
                "z": round6(bounds["max"]["z"].as_f64().unwrap() - bounds["min"]["z"].as_f64().unwrap()),
            });
            assert_eq!(entry["nativeSize"], size, "{kind} native size");
            assert_eq!(entry["uvOrientation"]["origin"], "upper-left");
            assert_eq!(entry["uvOrientation"]["u"], "right");
            assert_eq!(entry["uvOrientation"]["v"], "down");
            assert_eq!(entry["uvOrientation"]["initialMapping"], "unmapped");
            assert_eq!(
                entry["faceCount"],
                json!(entry["faces"].as_array().unwrap().len())
            );
        }

        let faces_of = |kind: &str| -> Vec<String> {
            primitives
                .iter()
                .find(|entry| entry["name"] == kind)
                .unwrap()["faces"]
                .as_array()
                .unwrap()
                .iter()
                .map(|face| face.as_str().unwrap().to_owned())
                .collect()
        };
        assert_eq!(
            faces_of("box"),
            ["bottom", "top", "front", "back", "right", "left"]
        );
        assert_eq!(faces_of("plane"), ["top"]);
        assert!(faces_of("wedge").contains(&"slope".to_owned()));
        assert!(faces_of("pyramid").contains(&"front".to_owned()));
        let car_faces = faces_of("car-body");
        for face in [
            "front",
            "hood",
            "roof",
            "windshield",
            "rear-window",
            "front-bottom",
        ] {
            assert!(car_faces.contains(&face.to_owned()), "car-body face {face}");
        }

        // Cylinder axis + octagonal default, against constructed vertices.
        let cylinder = primitives
            .iter()
            .find(|entry| entry["name"] == "cylinder")
            .unwrap();
        assert_eq!(cylinder["axis"], "Y");
        assert_eq!(cylinder["defaultSegments"], json!(8));
        assert_eq!(cylinder["segmentValues"], json!([8, 16, 32]));
        let cylinder_faces = faces_of("cylinder");
        let side_faces: Vec<&String> = cylinder_faces
            .iter()
            .filter(|face| face.starts_with("side-"))
            .collect();
        assert_eq!(
            side_faces.len(),
            8,
            "octagonal default has eight side faces"
        );
        let ring_positions: std::collections::BTreeSet<(i64, i64)> =
            expected_primitive_vertices("cylinder")
                .iter()
                .map(|vertex| {
                    (
                        (vertex[0] * 1_000_000.0).round() as i64,
                        (vertex[2] * 1_000_000.0).round() as i64,
                    )
                })
                .collect();
        assert_eq!(ring_positions.len(), 8, "eight distinct ring positions");
        let box_entry = primitives
            .iter()
            .find(|entry| entry["name"] == "box")
            .unwrap();
        assert_eq!(box_entry["defaultSegments"], Value::Null);
        assert_eq!(box_entry["segmentValues"], Value::Null);
    }

    #[tokio::test]
    async fn modeling_reference_primitives_rejects_bad_arguments_without_echoing() {
        let server = SceneServer::new(Arc::new(DetachedTransport));
        for arguments in [
            json!({ "topic": "primitives", "name": "add-part" }),
            json!({ "topic": "primitives", "cursor": "abc" }),
            json!({ "topic": "primitives", "name": "/Users/example-user/secret-token-xyz" }),
            json!({ "topic": "primitive" }),
        ] {
            let result = reference_command(&server, arguments.clone()).await;
            assert_eq!(result.is_error, Some(true), "arguments: {arguments}");
            assert_eq!(structured(&result)["code"], "invalid-arguments");
            assert!(!text_of(&result).contains("secret-token-xyz"));
            assert!(!text_of(&result).contains("example-user"));
        }
    }

    fn catalog_query_variant(kind: &str) -> Value {
        let catalog: Value = serde_json::from_str(SCENE_TOOLS_SCHEMA).unwrap();
        let defs = catalog["tools"]
            .as_array()
            .unwrap()
            .iter()
            .find(|tool| tool["name"] == INSPECT_SCENE)
            .unwrap()["inputSchema"]["$defs"]
            .as_object()
            .unwrap();
        defs.values()
            .find(|definition| definition["properties"]["kind"]["const"] == kind)
            .unwrap_or_else(|| panic!("catalog must carry inspection variant {kind}"))
            .clone()
    }

    fn catalog_available_query_kinds() -> Vec<String> {
        let catalog: Value = serde_json::from_str(SCENE_TOOLS_SCHEMA).unwrap();
        let inspect = catalog["tools"]
            .as_array()
            .unwrap()
            .iter()
            .find(|tool| tool["name"] == INSPECT_SCENE)
            .unwrap();
        let defs = inspect["inputSchema"]["$defs"].as_object().unwrap();
        inspect["inputSchema"]["properties"]["query"]["oneOf"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|reference| {
                reference["$ref"]
                    .as_str()
                    .and_then(|text| text.strip_prefix("#/$defs/"))
                    .and_then(|name| defs.get(name))
                    .and_then(|definition| definition["properties"]["kind"]["const"].as_str())
                    .map(str::to_owned)
            })
            .collect()
    }

    #[tokio::test]
    async fn modeling_reference_query_publishes_complete_recipe_for_every_advertised_kind() {
        let server = SceneServer::new(Arc::new(DetachedTransport));
        let available = catalog_available_query_kinds();
        assert_eq!(
            available.len(),
            52,
            "every advertised query kind is covered"
        );
        let examples_registry: Value = serde_json::from_str(QUERY_RECIPE_EXAMPLES).unwrap();
        let fixture = json_of(include_str!("../fixtures/inspection-queries.json"));
        let valid_fixtures = fixture["valid"].as_array().unwrap();

        for kind in &available {
            let result =
                reference_command(&server, json!({ "topic": "query", "kind": kind })).await;
            assert_eq!(result.is_error, Some(false), "kind {kind}: {result:?}");
            let value = structured(&result).clone();
            assert_eq!(value["ok"], true);
            assert_eq!(value["topic"], "query");
            assert_eq!(value["kind"], json!(kind));
            assert!(
                compact_json(&value).len() <= 16 * 1024,
                "{kind} recipe exceeds the 16 KiB bound ({} bytes)",
                compact_json(&value).len()
            );
            assert!(value["title"].as_str().unwrap().len() > 0, "{kind} title");
            assert!(
                value["summary"].as_str().unwrap().len() > 0,
                "{kind} summary"
            );

            let variant = catalog_query_variant(kind);
            let properties = variant["properties"].as_object().unwrap();
            let required: Vec<&str> = variant["required"]
                .as_array()
                .unwrap()
                .iter()
                .map(|field| field.as_str().unwrap())
                .filter(|field| *field != "kind")
                .collect();
            let own_required: Vec<&str> = value["required"]
                .as_array()
                .unwrap()
                .iter()
                .map(|field| field.as_str().unwrap())
                .collect();
            assert_eq!(own_required, required, "{kind} required keys");
            let optional: Vec<&str> = value["optional"]
                .as_array()
                .unwrap()
                .iter()
                .map(|field| field.as_str().unwrap())
                .collect();
            for field in &optional {
                assert!(properties.contains_key(*field), "{kind} optional {field}");
                assert!(
                    !required.contains(field),
                    "{kind} optional {field} required"
                );
            }
            for field in properties.keys() {
                if field == "kind" {
                    continue;
                }
                assert!(
                    required.contains(&field.as_str()) || optional.contains(&field.as_str()),
                    "{kind} field {field} classified"
                );
                assert!(
                    value["fields"][field].is_object(),
                    "{kind} field {field} summary"
                );
            }
            assert!(
                value["definitions"].is_object(),
                "{kind} resolved definitions object"
            );
            let result_fields: Vec<&str> = value["resultFields"]
                .as_array()
                .unwrap()
                .iter()
                .map(|field| field.as_str().unwrap())
                .collect();
            assert!(!result_fields.is_empty(), "{kind} resultFields");
            let mut unique = result_fields.clone();
            unique.sort_unstable();
            unique.dedup();
            assert_eq!(
                unique.len(),
                result_fields.len(),
                "{kind} resultFields unique"
            );
            assert!(
                !result_fields.iter().any(|field| *field == "limit"),
                "{kind} result fields must not invent limit"
            );
            for rule in ["units", "scope", "continuation"] {
                let text = value["rules"][rule].as_str().unwrap();
                assert!(
                    text.len() > 20,
                    "{kind} rules.{rule} must explain the contract"
                );
            }
            assert!(
                value["rules"]["notes"]
                    .as_array()
                    .is_some_and(|notes| !notes.is_empty()),
                "{kind} notes"
            );
            if kind == "cameras" {
                let scope = value["rules"]["scope"].as_str().unwrap();
                let notes = value["rules"]["notes"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|note| note.as_str().unwrap())
                    .collect::<Vec<_>>()
                    .join(" ");
                for field in ["isOutput", "locked", "shift", "near", "far"] {
                    assert!(scope.contains(field), "cameras scope missing {field}");
                    assert!(notes.contains(field), "cameras notes missing {field}");
                }
            }

            let example = &value["example"];
            let example_registry_entry = &examples_registry["examples"][kind];
            assert_eq!(
                example["query"], example_registry_entry["query"],
                "{kind} query"
            );
            assert_eq!(
                example["result"], example_registry_entry["result"],
                "{kind} result"
            );
            let example_query = example["query"].as_object().unwrap();
            assert!(
                !example_query.contains_key("limit"),
                "{kind} example has no limit"
            );
            for field in example_query.keys() {
                assert!(
                    properties.contains_key(field),
                    "{kind} example field {field} must exist in the variant"
                );
            }
            assert_eq!(example_query["kind"], json!(kind));
            for field in required {
                assert!(
                    example_query.contains_key(field),
                    "{kind} example supplies required {field}"
                );
            }
            let result_keys = example["result"].as_object().unwrap();
            assert_eq!(
                result_keys["kind"],
                json!(kind),
                "{kind} example result kind"
            );
            for field in result_keys.keys() {
                assert!(
                    result_fields.contains(&field.as_str()),
                    "{kind} example result field {field} must be a published result field"
                );
            }
            let example_fixture = format!("recipe-{kind}-example");
            assert!(
                valid_fixtures
                    .iter()
                    .any(|fixture| fixture["name"] == json!(example_fixture)
                        && fixture["query"] == example["query"]),
                "{kind} example must be the checked-in valid fixture {example_fixture}"
            );

            if let Some(paging) = example.get("paging") {
                let next_query = &paging["nextQuery"];
                let mut expected = example_query.clone();
                expected.insert("cursor".to_owned(), json!({ "revision": 3, "offset": 64 }));
                assert_eq!(
                    next_query,
                    &Value::Object(expected),
                    "{kind} nextQuery must change only cursor"
                );
                let next_fixture = format!("recipe-{kind}-next-page");
                assert!(
                    valid_fixtures
                        .iter()
                        .any(|fixture| fixture["name"] == json!(next_fixture)
                            && fixture["query"] == *next_query),
                    "{kind} nextQuery must be the checked-in valid fixture {next_fixture}"
                );
                assert!(
                    paging["note"]
                        .as_str()
                        .unwrap()
                        .contains("nextCursor verbatim"),
                    "{kind} paging note explains cursor reuse"
                );
            } else {
                assert!(
                    !value["rules"]["continuation"]
                        .as_str()
                        .unwrap()
                        .starts_with("Reuse nextCursor"),
                    "{kind} non-paginated recipe must not advertise paging"
                );
            }

            let projection = &value["projection"];
            if kind == "parts" || kind == "faces" {
                let allowed: Vec<&str> = projection["allowed"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|field| field.as_str().unwrap())
                    .collect();
                let schema_allowed: Vec<&str> = properties["fields"]["items"]["enum"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|field| field.as_str().unwrap())
                    .collect();
                assert_eq!(allowed, schema_allowed, "{kind} projection allowlist");
                let always: Vec<&str> = projection["alwaysReturned"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|field| field.as_str().unwrap())
                    .collect();
                if kind == "parts" {
                    assert_eq!(always, ["id"]);
                } else {
                    assert_eq!(always, ["id", "partId"]);
                }
                assert!(projection["detail"].as_str().unwrap().len() > 20);
            } else {
                assert!(projection.is_null(), "{kind} has no field projection");
            }
        }

        let summary =
            reference_command(&server, json!({ "topic": "query", "kind": "summary" })).await;
        let summary_value = structured(&summary);
        assert!(summary_value["rules"]["continuation"]
            .as_str()
            .unwrap()
            .contains("nextCursor verbatim"));
        assert_eq!(
            summary_value["example"]["query"],
            json!({ "kind": "summary" })
        );

        let face_paint =
            reference_command(&server, json!({ "topic": "query", "kind": "face-paint" })).await;
        let face_value = structured(&face_paint);
        assert!(
            face_value["fields"]["faceRef"].is_object(),
            "face-paint recipe derives faceRef from the catalog variant"
        );
        assert_eq!(
            face_value["fields"]["faceRef"]["required"],
            json!(["partId", "name"])
        );
        assert_eq!(
            face_value["example"]["query"],
            json!({ "kind": "face-paint", "faceId": "part-sign-face-front" })
        );
        assert_eq!(face_value["example"]["result"]["texture"]["slot"], json!(2));

        let preflight = reference_command(
            &server,
            json!({ "topic": "query", "kind": "edit-batch-preflight" }),
        )
        .await;
        let preflight_value = structured(&preflight);
        let notes = preflight_value["rules"]["notes"]
            .as_array()
            .unwrap()
            .iter()
            .map(|note| note.as_str().unwrap())
            .collect::<Vec<_>>()
            .join(" ");
        assert!(notes.contains("read-only query"));
        assert!(notes.contains("apply_edits"));
        assert!(notes.contains("unchanged commands or chunks"));
        assert_eq!(
            preflight_value["example"]["query"]["commands"][0]["type"],
            json!("create-group")
        );
        assert!(preflight_value["example"]["query"]
            .get("dslVersion")
            .is_none());
        assert!(preflight_value["example"]["query"].get("kind").is_some());
    }

    #[tokio::test]
    async fn modeling_reference_query_discovery_is_bounded_paged_and_cursor_scoped() {
        let server = SceneServer::new(Arc::new(DetachedTransport));
        let available = catalog_available_query_kinds();
        let mut kinds: Vec<String> = Vec::new();
        let mut cursor: Option<String> = None;
        let mut pages = 0usize;
        let mut page_cursors: Vec<String> = Vec::new();
        loop {
            pages += 1;
            assert!(pages <= 8, "query discovery paging must terminate");
            let arguments = match &cursor {
                None => json!({ "topic": "query" }),
                Some(cursor) => json!({ "topic": "query", "cursor": cursor }),
            };
            let result = reference_command(&server, arguments.clone()).await;
            assert_eq!(result.is_error, Some(false), "arguments: {arguments}");
            let page = structured(&result).clone();
            assert_eq!(page["ok"], true);
            assert_eq!(page["topic"], "query");
            assert_eq!(page["total"], json!(available.len()));
            assert_eq!(page["kindCount"], json!(available.len()));
            assert_eq!(page["availableKinds"], json!(available));
            assert!(
                compact_json(&page).len() <= 16 * 1024,
                "query discovery page exceeds the 16 KiB bound"
            );
            let rows = page["recipes"].as_array().unwrap();
            assert!(!rows.is_empty());
            assert!(rows.len() <= REFERENCE_QUERY_DISCOVERY_PAGE_ROWS);
            for row in rows {
                let kind = row["kind"].as_str().unwrap().to_owned();
                assert!(available.contains(&kind));
                assert_eq!(
                    row["detailLookup"],
                    json!({ "topic": "query", "kind": kind })
                );
                assert!(row["title"].as_str().unwrap().len() > 0);
                assert!(row["summary"].as_str().unwrap().len() > 0);
                assert!(row["required"].is_array());
                assert!(row["optional"].is_array());
                assert!(row["paginated"].is_boolean());
                kinds.push(kind);
            }
            match &page["nextCursor"] {
                Value::Null => break,
                Value::String(next) => {
                    if let Some(previous) = &cursor {
                        page_cursors.push(previous.clone());
                    }
                    cursor = Some(next.clone());
                }
                other => panic!("nextCursor must be a string or null, got {other:?}"),
            }
        }
        assert!(pages > 1, "discovery must be paged");
        assert_eq!(
            kinds, available,
            "discovery lists each advertised kind once in order"
        );

        // Reusing a returned discovery cursor is deterministic and returns the
        // same next page without changing the cursor.
        let first_cursor = &page_cursors[0];
        let reused_a =
            reference_command(&server, json!({ "topic": "query", "cursor": first_cursor })).await;
        let reused_b =
            reference_command(&server, json!({ "topic": "query", "cursor": first_cursor })).await;
        assert_eq!(structured(&reused_a), structured(&reused_b));

        // A discovery cursor is only valid for query discovery, not detail or
        // the index topic; an index cursor is not valid for query discovery.
        for arguments in [
            json!({ "topic": "query", "kind": "summary", "cursor": first_cursor }),
            json!({ "topic": "index", "cursor": first_cursor }),
        ] {
            let result = reference_command(&server, arguments.clone()).await;
            assert_eq!(result.is_error, Some(true), "arguments: {arguments}");
            assert_eq!(structured(&result)["code"], "invalid-arguments");
            assert!(!text_of(&result).contains(first_cursor));
        }
        let index_page = reference_command(&server, json!({ "topic": "index" })).await;
        let index_cursor = structured(&index_page)["nextCursor"].as_str().unwrap();
        let crossed =
            reference_command(&server, json!({ "topic": "query", "cursor": index_cursor })).await;
        assert_eq!(crossed.is_error, Some(true));
        assert_eq!(structured(&crossed)["code"], "invalid-arguments");
        assert!(!text_of(&crossed).contains(index_cursor));

        let mut forged = first_cursor.clone();
        forged.push('x');
        let rejected =
            reference_command(&server, json!({ "topic": "query", "cursor": forged })).await;
        assert_eq!(rejected.is_error, Some(true));
        assert_eq!(structured(&rejected)["code"], "invalid-arguments");
        assert!(!text_of(&rejected).contains(&forged));
    }

    #[tokio::test]
    async fn modeling_reference_query_unknown_kind_suggests_without_echoing() {
        let server = SceneServer::new(Arc::new(DetachedTransport));
        let near = reference_command(&server, json!({ "topic": "query", "kind": "summry" })).await;
        assert_eq!(near.is_error, Some(true));
        let value = structured(&near);
        assert_eq!(value["code"], "unknown-kind");
        assert_eq!(value["suggestion"], json!("summary"));
        assert!(!text_of(&near).contains("summry"));

        let secret = "/Users/example-user/secret-token-xyz";
        let far = reference_command(&server, json!({ "topic": "query", "kind": secret })).await;
        assert_eq!(far.is_error, Some(true));
        assert_eq!(structured(&far)["code"], "unknown-kind");
        assert!(structured(&far)["suggestion"].is_null());
        assert!(!text_of(&far).contains("secret-token-xyz"));
        assert!(!text_of(&far).contains("example-user"));
    }

    #[tokio::test]
    async fn modeling_reference_query_rejects_bad_arguments_without_echoing() {
        let server = SceneServer::new(Arc::new(DetachedTransport));
        for arguments in [
            json!({ "topic": "query", "name": "add-part" }),
            json!({ "topic": "query", "limit": 5 }),
            json!({ "topic": "query", "cursor": "abc" }),
            json!({ "topic": "query", "kind": "" }),
            json!({ "topic": "query", "kind": 7 }),
            json!({ "topic": "query", "kind": "summary", "extra": true }),
            json!({ "topic": "query", "kind": "summary", "cursor": "abc" }),
            json!({ "topic": "query", "name": "/Users/example-user/secret-token-xyz" }),
            json!({ "topic": "queries" }),
        ] {
            let result = reference_command(&server, arguments.clone()).await;
            assert_eq!(result.is_error, Some(true), "arguments: {arguments}");
            assert_eq!(structured(&result)["code"], "invalid-arguments");
            assert!(!text_of(&result).contains("secret-token-xyz"));
            assert!(!text_of(&result).contains("example-user"));
        }
    }

    #[tokio::test]
    async fn modeling_reference_examples_lists_registry_and_covers_required_families() {
        let server = SceneServer::new(Arc::new(DetachedTransport));
        let result = reference_command(&server, json!({ "topic": "examples" })).await;
        assert_eq!(result.is_error, Some(false));
        let value = structured(&result).clone();
        assert_eq!(value["topic"], "examples");
        assert!(
            compact_json(&value).len() <= 16 * 1024,
            "example list exceeds the 16 KiB bound"
        );
        let examples = value["examples"].as_array().unwrap();
        assert_eq!(examples.len(), 41, "registry covers the required families");
        assert!(
            value["usage"].as_str().is_some_and(|usage| {
                usage.contains("baseRevision")
                    && usage.contains("example-")
                    && usage.contains("create_part")
                    && usage.contains("advanced fallback")
            }),
            "registry explains which ids and revision to substitute and points at compact wrappers: {value}"
        );
        let names: Vec<&str> = examples
            .iter()
            .map(|example| example["name"].as_str().unwrap())
            .collect();
        assert!(names.contains(&"rotate-child-group"));
        assert!(names.contains(&"paint-cylinder-side"));
        assert!(names.contains(&"emissive-engine"));
        assert!(names.contains(&"unlit-bolts"));
        assert!(names.contains(&"translucent-glass"));
        assert!(names.contains(&"indexed-shell-panel"));
        assert!(names.contains(&"subdivide-bend-rail"));
        assert!(names.contains(&"native-hull-conduit"));
        for recipe in [
            "dimensioned-cabinet",
            "lamp-on-table-face",
            "fit-brace-between-posts",
            "mirror-wing-detail",
            "radial-bolts-ring",
            "painted-panel-fill",
            "window-pattern-wall",
            "gradient-and-stripes-panels",
            "material-coat-update",
            "pose-world-rotate-lookat",
            "tapered-enclosure",
            "lofted-shell",
            "swept-trim",
            "swept-trim-blocked-view",
            "swept-trim-corrected-view",
        ] {
            assert!(names.contains(&recipe), "registry lists {recipe}");
        }
        for gallery in [
            "gallery-superellipsoid",
            "gallery-capsule",
            "gallery-dome",
            "gallery-ogive",
            "gallery-frustum",
            "gallery-rounded-box",
            "gallery-corner-wedge",
            "gallery-airfoil",
            "gallery-helix",
            "gallery-annular-sector",
            "gallery-torus",
        ] {
            assert!(names.contains(&gallery), "registry lists {gallery}");
        }
        let covered: std::collections::BTreeSet<String> = examples
            .iter()
            .flat_map(|example| {
                example["commandTypes"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|kind| kind.as_str().unwrap().to_owned())
                    .collect::<Vec<String>>()
            })
            .collect();
        for required in [
            "linear-array",
            "loft-profile",
            "sweep-profile",
            "animate-orbit",
            "create-material",
            "assign-material",
            "make-face-paintable",
            "draw-face-shape",
            "animate-rotation",
            "add-mesh",
            "add-part",
            "subdivide-part",
            "bend-part",
            "twist-part",
            "create-shape",
            "create-arc",
            "set-dimensions",
            "taper-part",
            "resize-part",
            "place-on-face",
            "fit-between",
            "mirror-group",
            "radial-array",
            "fill-face",
            "paint-pattern",
            "paint-gradient",
            "paint-stripes",
            "update-material",
            "set-world-transform",
            "rotate-node",
            "look-at",
        ] {
            assert!(covered.contains(required), "registry covers {required}");
        }
        for example in examples {
            assert!(!example["title"].as_str().unwrap().trim().is_empty());
            assert!(!example["description"].as_str().unwrap().trim().is_empty());
            assert!(!example["commandTypes"].as_array().unwrap().is_empty());
        }
    }

    #[tokio::test]
    async fn modeling_reference_examples_fetches_rotation_example_and_executes_on_named_clip() {
        let transport = Arc::new(RecordingTransport::default());
        let server = SceneServer::new(transport.clone());
        let fetched = reference_command(
            &server,
            json!({ "topic": "examples", "name": "rotate-child-group" }),
        )
        .await;
        assert_eq!(fetched.is_error, Some(false));
        let example = structured(&fetched).clone();
        assert_eq!(example["name"], "rotate-child-group");
        assert!(
            compact_json(&example).len() <= 16 * 1024,
            "named example exceeds the 16 KiB bound"
        );
        let batch = example["batch"].clone();
        assert_eq!(batch["dslVersion"], json!(1));
        let commands = batch["commands"].as_array().unwrap();
        let types: Vec<&str> = commands
            .iter()
            .map(|command| command["type"].as_str().unwrap())
            .collect();
        assert_eq!(
            types,
            [
                "create-group",
                "create-group",
                "add-part",
                "create-clip",
                "animate-rotation"
            ]
        );
        let spin = commands
            .iter()
            .find(|command| command["type"] == "animate-rotation")
            .unwrap();
        assert_eq!(spin["clipId"], "example-spin");
        assert_eq!(spin["nodeId"], "example-forearm");
        assert_eq!(spin["axis"], "y");

        let applied = complete_result(
            server
                .dispatch("apply_edits", batch.as_object().unwrap().clone())
                .await
                .expect("example batch must dispatch"),
        );
        assert_eq!(applied.is_error, Some(false));
        let recorded = transport.batch.lock().unwrap().clone().unwrap();
        assert_eq!(
            recorded, batch,
            "transport executes the fetched batch verbatim"
        );
    }

    #[tokio::test]
    async fn modeling_reference_examples_fetches_indexed_shell_panel() {
        let server = SceneServer::new(Arc::new(DetachedTransport));
        let fetched = reference_command(
            &server,
            json!({ "topic": "examples", "name": "indexed-shell-panel" }),
        )
        .await;
        assert_eq!(fetched.is_error, Some(false));
        let example = structured(&fetched).clone();
        assert_eq!(example["name"], "indexed-shell-panel");
        let commands = example["batch"]["commands"].as_array().unwrap();
        assert_eq!(commands.len(), 1);
        let command = &commands[0];
        assert_eq!(command["type"], "add-mesh");
        assert_eq!(command["vertices"].as_array().unwrap().len(), 4);
        let faces = command["faces"].as_array().unwrap();
        assert_eq!(faces.len(), 2);
        assert_eq!(faces[0]["indices"], json!([0, 1, 2]));
        assert_eq!(faces[1]["indices"], json!([0, 2, 3]));
    }

    #[tokio::test]
    async fn modeling_reference_examples_fetches_subdivide_bend_rail() {
        let server = SceneServer::new(Arc::new(DetachedTransport));
        let fetched = reference_command(
            &server,
            json!({ "topic": "examples", "name": "subdivide-bend-rail" }),
        )
        .await;
        assert_eq!(fetched.is_error, Some(false));
        let example = structured(&fetched).clone();
        assert_eq!(example["name"], "subdivide-bend-rail");
        assert!(compact_json(&example).len() <= 16 * 1024, "{example}");
        let commands = example["batch"]["commands"].as_array().unwrap();
        let types: Vec<&str> = commands
            .iter()
            .map(|command| command["type"].as_str().unwrap())
            .collect();
        assert_eq!(types, ["add-part", "subdivide-part", "bend-part"]);
        for command in commands {
            assert_eq!(command["partId"], json!("example-rail"), "{command}");
        }
        assert_eq!(commands[0]["primitive"], json!("box"));
        assert_eq!(commands[1]["axis"], json!("x"));
        assert_eq!(commands[1]["segments"], json!(8));
        assert_eq!(commands[2]["axis"], json!("x"));
        assert_eq!(commands[2]["transverseAxis"], json!("y"));
        assert_eq!(commands[2]["angleDegrees"], json!(60));
        assert!(
            example["description"]
                .as_str()
                .unwrap()
                .contains("previewBatch"),
            "recipe documents the preview path"
        );
    }

    #[tokio::test]
    async fn modeling_reference_examples_fetches_native_hull_conduit() {
        let server = SceneServer::new(Arc::new(DetachedTransport));
        let fetched = reference_command(
            &server,
            json!({ "topic": "examples", "name": "native-hull-conduit" }),
        )
        .await;
        assert_eq!(fetched.is_error, Some(false));
        let example = structured(&fetched).clone();
        assert_eq!(example["name"], "native-hull-conduit");
        assert!(compact_json(&example).len() <= 16 * 1024, "{example}");
        let batch = example["batch"].clone();
        assert!(
            compact_json(&batch).len() < 2048,
            "main minified batch stays under 2 KiB, got {} bytes",
            compact_json(&batch).len()
        );
        let commands = batch["commands"].as_array().unwrap();
        let types: Vec<&str> = commands
            .iter()
            .map(|command| command["type"].as_str().unwrap())
            .collect();
        assert_eq!(types, ["loft-profile", "sweep-profile", "twist-part"]);
        let loft = &commands[0];
        assert_eq!(loft["partId"], json!("hull"));
        assert_eq!(loft["profileMode"], json!("parametric"));
        assert_eq!(loft["segments"], json!(24));
        assert_eq!(loft["subdivisions"], json!(12));
        let stations = loft["stations"].as_array().unwrap();
        assert_eq!(stations.len(), 5);
        assert_eq!(stations[4]["width"], json!(4));
        assert_eq!(stations[4]["offsetY"], json!(4));
        let sweep = &commands[1];
        assert_eq!(sweep["partId"], json!("conduit"));
        assert_eq!(sweep["pathInterpolation"], json!("catmull-rom"));
        assert_eq!(sweep["steps"], json!(24));
        assert_eq!(sweep["section"].as_array().unwrap().len(), 6);
        assert_eq!(commands[2]["partId"], json!("conduit"));
        assert_eq!(commands[2]["axis"], json!("z"));
        assert_eq!(commands[2]["angleDegrees"], json!(8));
        // Compact authoring only: no expanded mesh arrays ride along.
        let text = compact_json(&batch);
        assert!(!text.contains("\"vertices\""), "{text}");
        assert!(!text.contains("\"points\""), "{text}");
        assert!(
            example["description"]
                .as_str()
                .unwrap()
                .contains("previewBatch"),
            "recipe documents the preview path"
        );
    }

    #[tokio::test]
    async fn modeling_reference_examples_fetches_shape_gallery() {
        let server = SceneServer::new(Arc::new(DetachedTransport));
        let shapes = [
            "superellipsoid",
            "capsule",
            "dome",
            "ogive",
            "frustum",
            "rounded-box",
            "corner-wedge",
            "airfoil",
            "helix",
            "annular-sector",
        ];
        let mut seen: Vec<String> = Vec::new();
        for shape in shapes {
            let name = format!("gallery-{shape}");
            let fetched =
                reference_command(&server, json!({ "topic": "examples", "name": name })).await;
            assert_eq!(fetched.is_error, Some(false), "{name}");
            let example = structured(&fetched).clone();
            assert_eq!(example["name"], name);
            assert!(compact_json(&example).len() <= 16 * 1024, "{name}");
            assert_eq!(example["batch"]["dslVersion"], json!(1));
            let commands = example["batch"]["commands"].as_array().unwrap();
            assert_eq!(commands.len(), 1, "{name}");
            let command = &commands[0];
            assert_eq!(command["type"], json!("create-shape"), "{name}");
            assert_eq!(command["shape"], json!(shape), "{name}");
            assert_eq!(command["partId"], json!(name), "{name}");
            assert!(command["position"].is_object(), "{name}");
            seen.push(shape.to_owned());
        }
        assert_eq!(seen.len(), 10, "every create-shape variant is fetchable");
        // The existing torus stays create-arc: no torus command, no helix field.
        let fetched = reference_command(
            &server,
            json!({ "topic": "examples", "name": "gallery-torus" }),
        )
        .await;
        assert_eq!(fetched.is_error, Some(false));
        let example = structured(&fetched).clone();
        assert!(compact_json(&example).len() <= 16 * 1024, "{example}");
        let commands = example["batch"]["commands"].as_array().unwrap();
        assert_eq!(commands.len(), 1);
        let torus = &commands[0];
        assert_eq!(torus["type"], json!("create-arc"));
        assert_eq!(torus["partId"], json!("gallery-torus"));
        assert_eq!(torus["spanDegrees"], json!(360));
        assert!(torus.get("shape").is_none(), "{torus}");
        assert!(
            example["description"]
                .as_str()
                .unwrap()
                .contains("previewBatch"),
            "gallery documents the preview path"
        );
    }

    #[tokio::test]
    async fn modeling_reference_examples_fetches_material_recipes() {
        let server = SceneServer::new(Arc::new(DetachedTransport));
        for (name, material_id, field) in [
            ("emissive-engine", "example-engine-glow", "emissive"),
            ("unlit-bolts", "example-bolt-metal", "unlit"),
            ("translucent-glass", "example-glass", "alphaMode"),
        ] {
            let fetched =
                reference_command(&server, json!({ "topic": "examples", "name": name })).await;
            assert_eq!(fetched.is_error, Some(false), "{name}");
            let example = structured(&fetched).clone();
            assert_eq!(example["name"], name);
            assert!(compact_json(&example).len() <= 16 * 1024, "{name}");
            let commands = example["batch"]["commands"].as_array().unwrap();
            let types: Vec<&str> = commands
                .iter()
                .map(|command| command["type"].as_str().unwrap())
                .collect();
            assert_eq!(
                types,
                ["add-part", "create-material", "assign-material"],
                "{name}"
            );
            let create = commands
                .iter()
                .find(|command| command["type"] == "create-material")
                .unwrap();
            assert_eq!(create["materialId"], material_id, "{name}");
            assert!(
                create.get(field).is_some_and(|value| !value.is_null()),
                "{name}"
            );
            let assign = commands
                .iter()
                .find(|command| command["type"] == "assign-material")
                .unwrap();
            assert_eq!(assign["materialId"], material_id, "{name}");
        }
    }

    #[tokio::test]
    async fn modeling_reference_examples_unknown_and_bad_arguments_never_echo() {
        let server = SceneServer::new(Arc::new(DetachedTransport));
        let near = reference_command(
            &server,
            json!({ "topic": "examples", "name": "rotate-child-grp" }),
        )
        .await;
        assert_eq!(near.is_error, Some(true));
        let near_value = structured(&near).clone();
        assert_eq!(near_value["code"], "unknown-example");
        assert_eq!(near_value["suggestion"], "rotate-child-group");
        assert!(!text_of(&near).contains("rotate-child-grp"));

        let secret = "/Users/example-user/secret-token-xyz";
        for arguments in [
            json!({ "topic": "examples", "name": secret }),
            json!({ "topic": "examples", "name": "rotate-child-group", "limit": 5 }),
            json!({ "topic": "examples", "name": "" }),
            json!({ "topic": "examples", "name": 7 }),
            json!({ "topic": "examples", "cursor": "abc" }),
        ] {
            let result = reference_command(&server, arguments.clone()).await;
            assert_eq!(result.is_error, Some(true), "arguments: {arguments}");
            assert!(!text_of(&result).contains("secret-token-xyz"));
            assert!(!text_of(&result).contains("example-user"));
            if arguments["name"] == json!(secret) {
                assert_eq!(structured(&result)["suggestion"], Value::Null);
            }
        }
    }

    #[tokio::test]
    async fn modeling_reference_examples_every_named_example_is_bounded_with_canonical_types() {
        let generated: Value = serde_json::from_str(APPLY_EDITS_GENERATED_SCHEMA).unwrap();
        let canonical: std::collections::BTreeSet<String> = generated["commands"]
            .as_array()
            .unwrap()
            .iter()
            .map(|command| command.as_str().unwrap().to_owned())
            .collect();
        let server = SceneServer::new(Arc::new(DetachedTransport));
        let listed = reference_command(&server, json!({ "topic": "examples" })).await;
        let names: Vec<String> = structured(&listed)["examples"]
            .as_array()
            .unwrap()
            .iter()
            .map(|example| example["name"].as_str().unwrap().to_owned())
            .collect();
        for name in &names {
            let fetched =
                reference_command(&server, json!({ "topic": "examples", "name": name })).await;
            assert_eq!(fetched.is_error, Some(false), "example {name}");
            let value = structured(&fetched).clone();
            assert!(
                compact_json(&value).len() <= 16 * 1024,
                "example {name} exceeds the 16 KiB bound"
            );
            for command in value["batch"]["commands"].as_array().unwrap() {
                let kind = command["type"].as_str().unwrap();
                assert!(
                    canonical.contains(kind),
                    "example {name} command {kind} canonical"
                );
            }
        }
    }

    fn reference_test_value_matches(
        value: &Value,
        schema: &Value,
        defs: &Map<String, Value>,
        depth: usize,
    ) -> bool {
        if depth > 40 {
            return false;
        }
        let Some(object) = schema.as_object() else {
            return true;
        };
        if let Some(reference) = object.get("$ref").and_then(Value::as_str) {
            let Some(name) = reference.strip_prefix("#/$defs/") else {
                return false;
            };
            return defs.get(name).is_some_and(|definition| {
                reference_test_value_matches(value, definition, defs, depth + 1)
            });
        }
        for key in ["oneOf", "anyOf"] {
            if let Some(variants) = object.get(key).and_then(Value::as_array) {
                if !variants
                    .iter()
                    .any(|variant| reference_test_value_matches(value, variant, defs, depth + 1))
                {
                    return false;
                }
            }
        }
        if let Some(negative) = object.get("not") {
            if reference_test_value_matches(value, negative, defs, depth + 1) {
                return false;
            }
        }
        if let Some(constant) = object.get("const") {
            if value != constant {
                return false;
            }
        }
        if let Some(allowed) = object.get("enum").and_then(Value::as_array) {
            if !allowed.iter().any(|entry| entry == value) {
                return false;
            }
        }
        let type_name = object.get("type").and_then(Value::as_str);
        let has_properties = object.contains_key("properties");
        if type_name == Some("object") || (type_name.is_none() && has_properties) {
            let Some(map) = value.as_object() else {
                return false;
            };
            if let Some(required) = object.get("required").and_then(Value::as_array) {
                if required
                    .iter()
                    .filter_map(Value::as_str)
                    .any(|field| !map.contains_key(field))
                {
                    return false;
                }
            }
            let properties = object.get("properties").and_then(Value::as_object);
            for (key, item) in map {
                if let Some(property_schema) = properties.and_then(|props| props.get(key)) {
                    if !reference_test_value_matches(item, property_schema, defs, depth + 1) {
                        return false;
                    }
                } else if object.get("additionalProperties") == Some(&json!(false)) {
                    return false;
                }
            }
            return true;
        }
        match type_name {
            Some("array") => {
                let Some(items) = value.as_array() else {
                    return false;
                };
                if let Some(minimum) = object.get("minItems").and_then(Value::as_u64) {
                    if items.len() < minimum as usize {
                        return false;
                    }
                }
                if let Some(maximum) = object.get("maxItems").and_then(Value::as_u64) {
                    if items.len() > maximum as usize {
                        return false;
                    }
                }
                if let Some(item_schema) = object.get("items") {
                    return items.iter().all(|item| {
                        reference_test_value_matches(item, item_schema, defs, depth + 1)
                    });
                }
                true
            }
            Some("string") => {
                let Some(text) = value.as_str() else {
                    return false;
                };
                if let Some(minimum) = object.get("minLength").and_then(Value::as_u64) {
                    if text.chars().count() < minimum as usize {
                        return false;
                    }
                }
                if let Some(maximum) = object.get("maxLength").and_then(Value::as_u64) {
                    if text.chars().count() > maximum as usize {
                        return false;
                    }
                }
                true
            }
            Some("integer") => {
                let Some(number) = value.as_f64() else {
                    return false;
                };
                if !number.is_finite() || number.fract() != 0.0 {
                    return false;
                }
                if let Some(minimum) = object.get("minimum").and_then(Value::as_f64) {
                    if number < minimum {
                        return false;
                    }
                }
                if let Some(maximum) = object.get("maximum").and_then(Value::as_f64) {
                    if number > maximum {
                        return false;
                    }
                }
                true
            }
            Some("number") => {
                let Some(number) = value.as_f64() else {
                    return false;
                };
                if !number.is_finite() {
                    return false;
                }
                if let Some(minimum) = object.get("minimum").and_then(Value::as_f64) {
                    if number < minimum {
                        return false;
                    }
                }
                if let Some(maximum) = object.get("maximum").and_then(Value::as_f64) {
                    if number > maximum {
                        return false;
                    }
                }
                if let Some(minimum) = object.get("exclusiveMinimum").and_then(Value::as_f64) {
                    if number <= minimum {
                        return false;
                    }
                }
                true
            }
            Some("boolean") => value.is_boolean(),
            Some(_) => true,
            None => true,
        }
    }

    fn reference_test_command_matches(generated: &Value, minimal: &Value) -> bool {
        let Some(command) = minimal.get("type").and_then(Value::as_str) else {
            return false;
        };
        let Some(defs) = generated["inputSchema"]["$defs"].as_object() else {
            return false;
        };
        let mut candidates: Vec<&Value> = Vec::new();
        for definition in defs.values() {
            if definition["properties"]["type"]["const"].as_str() == Some(command) {
                candidates.push(definition);
            }
            if let Some(one_of) = definition["oneOf"].as_array() {
                let matching: Vec<&Value> = one_of
                    .iter()
                    .filter(|variant| {
                        variant["properties"]["type"]["const"].as_str() == Some(command)
                    })
                    .collect();
                if !matching.is_empty() && matching.len() == one_of.len() {
                    candidates.extend(matching);
                }
            }
        }
        candidates
            .iter()
            .any(|candidate| reference_test_value_matches(minimal, candidate, defs, 0))
    }

    #[test]
    fn modeling_reference_intent_catalog_is_canonical_and_minimal_commands_validate() {
        let generated: Value = serde_json::from_str(APPLY_EDITS_GENERATED_SCHEMA).unwrap();
        let canonical: std::collections::BTreeSet<String> = generated["commands"]
            .as_array()
            .unwrap()
            .iter()
            .map(|command| command.as_str().unwrap().to_owned())
            .collect();
        let registry = json_of(MODELING_EXAMPLES_REGISTRY);
        let example_names: std::collections::BTreeSet<String> = registry["examples"]
            .as_array()
            .unwrap()
            .iter()
            .map(|example| example["name"].as_str().unwrap().to_owned())
            .collect();
        for alias in REFERENCE_COMMAND_ALIASES {
            assert!(
                canonical.contains(alias.canonical),
                "alias {} targets canonical command {}",
                alias.alias,
                alias.canonical
            );
            assert_ne!(alias.alias, alias.canonical);
            assert!(
                !alias.note.trim().is_empty(),
                "alias {} needs a note",
                alias.alias
            );
        }
        for entry in REFERENCE_INTENTS {
            assert!(
                canonical.contains(entry.command),
                "intent command {} must be canonical",
                entry.command
            );
            assert!(!entry.phrases.is_empty(), "{} needs phrases", entry.command);
            assert!(
                !entry.keywords.is_empty(),
                "{} needs keywords",
                entry.command
            );
            assert!(
                !entry.when.trim().is_empty(),
                "{} needs when guidance",
                entry.command
            );
            if let Some(example) = entry.example {
                assert!(
                    example_names.contains(example),
                    "{} example {example} must exist in the registry",
                    entry.command
                );
            }
            let minimal = reference_curated_json(entry.minimal);
            assert_eq!(minimal["type"], json!(entry.command));
            assert!(
                reference_test_command_matches(&generated, &minimal),
                "{} minimal command must validate against the generated schema: {minimal}",
                entry.command
            );
            for prerequisite in entry.prerequisites {
                assert!(
                    canonical.contains(prerequisite.command),
                    "{} prerequisite {} must be canonical",
                    entry.command,
                    prerequisite.command
                );
                let minimal = reference_curated_json(prerequisite.minimal);
                assert_eq!(minimal["type"], json!(prerequisite.command));
                assert!(
                    reference_test_command_matches(&generated, &minimal),
                    "{} prerequisite minimal command must validate: {minimal}",
                    entry.command
                );
            }
        }
    }

    #[tokio::test]
    async fn modeling_reference_intent_routes_curated_phrases_offline() {
        let server = SceneServer::new(Arc::new(DetachedTransport));

        let roof = reference_command(
            &server,
            json!({ "topic": "intent", "intent": "put a roof on a building" }),
        )
        .await;
        assert_eq!(roof.is_error, Some(false));
        let roof_value = structured(&roof).clone();
        assert_eq!(roof_value["ok"], true);
        assert_eq!(roof_value["topic"], "intent");
        assert_eq!(roof_value["status"], "matched");
        assert!(
            compact_json(&roof_value).len() <= 16 * 1024,
            "intent response exceeds the 16 KiB bound"
        );
        let roof_matches = roof_value["matches"].as_array().unwrap();
        assert!(!roof_matches.is_empty() && roof_matches.len() <= 4);
        assert_eq!(roof_matches[0]["command"], "place-on-face");
        assert_eq!(roof_matches[0]["minimal"]["type"], "place-on-face");
        assert_eq!(
            roof_matches[0]["detailLookup"],
            json!({ "topic": "command", "name": "place-on-face" })
        );
        assert!(!roof_matches[0]["when"].as_str().unwrap().trim().is_empty());

        let row = reference_command(
            &server,
            json!({ "topic": "intent", "intent": "make a row" }),
        )
        .await;
        assert_eq!(row.is_error, Some(false));
        let row_value = structured(&row).clone();
        assert_eq!(row_value["status"], "matched");
        let row_matches = row_value["matches"].as_array().unwrap();
        assert!(row_matches.len() <= 4);
        assert_eq!(row_matches[0]["command"], "linear-array");
        assert_eq!(row_matches[0]["minimal"]["type"], "linear-array");
        assert_eq!(row_matches[0]["example"], "linear-array-row");
        assert_eq!(
            row_matches[0]["exampleLookup"],
            json!({ "topic": "examples", "name": "linear-array-row" })
        );
        assert!(
            compact_json(&row_value).len() <= 16 * 1024,
            "intent response exceeds the 16 KiB bound"
        );

        let spin = reference_command(
            &server,
            json!({ "topic": "intent", "intent": "spin a group" }),
        )
        .await;
        assert_eq!(spin.is_error, Some(false));
        let spin_value = structured(&spin).clone();
        assert_eq!(spin_value["status"], "matched");
        let spin_matches = spin_value["matches"].as_array().unwrap();
        let spin_commands: Vec<&str> = spin_matches
            .iter()
            .map(|entry| entry["command"].as_str().unwrap())
            .collect();
        assert!(
            spin_commands
                .iter()
                .any(|command| matches!(*command, "rotate-group" | "transform-group")),
            "spin must offer a static choice: {spin_commands:?}"
        );
        assert!(
            spin_commands.contains(&"animate-rotation"),
            "spin must offer an animated choice: {spin_commands:?}"
        );
        for entry in spin_matches {
            assert_eq!(entry["minimal"]["type"], entry["command"]);
            assert_eq!(
                entry["detailLookup"]["topic"], "command",
                "every hit has a direct detail lookup"
            );
        }
        let animated = spin_matches
            .iter()
            .find(|entry| entry["command"] == "animate-rotation")
            .unwrap();
        assert_eq!(animated["example"], "rotate-child-group");
        let prerequisites = animated["prerequisites"].as_array().unwrap();
        assert!(prerequisites
            .iter()
            .any(|prerequisite| prerequisite["command"] == "create-clip"));
        assert!(
            compact_json(&spin_value).len() <= 16 * 1024,
            "intent response exceeds the 16 KiB bound"
        );
    }

    #[tokio::test]
    async fn modeling_reference_command_aliases_resolve_and_include_paint_prerequisites() {
        let server = SceneServer::new(Arc::new(DetachedTransport));
        for (alias, canonical) in [
            ("add-box", "add-part"),
            ("move-part", "transform-part"),
            ("rotate-part", "rotate-node"),
            ("paint-face", "fill-face"),
        ] {
            let detail =
                reference_command(&server, json!({ "topic": "command", "name": alias })).await;
            assert_eq!(detail.is_error, Some(false), "alias {alias}");
            let value = structured(&detail).clone();
            assert_eq!(value["name"], canonical, "alias {alias}");
            assert_eq!(value["alias"]["name"], alias);
            assert_eq!(value["alias"]["canonical"], canonical);
            assert!(!value["alias"]["note"].as_str().unwrap().trim().is_empty());
            assert!(
                compact_json(&value).len() <= 16 * 1024,
                "alias detail {alias} exceeds the 16 KiB bound"
            );

            let intent =
                reference_command(&server, json!({ "topic": "intent", "intent": alias })).await;
            assert_eq!(intent.is_error, Some(false), "intent alias {alias}");
            let value = structured(&intent).clone();
            let matches = value["matches"].as_array().unwrap();
            assert_eq!(matches[0]["command"], canonical, "intent alias {alias}");
            assert_eq!(matches[0]["minimal"]["type"], canonical);
        }

        let paint =
            reference_command(&server, json!({ "topic": "command", "name": "paint-face" })).await;
        let paint_text = compact_json(structured(&paint));
        assert!(paint_text.contains("make-face-paintable"), "{paint_text}");
        assert!(paint_text.contains("prerequisites"), "{paint_text}");
        let paint_value = structured(&paint).clone();
        let prerequisites = paint_value["prerequisites"].as_array().unwrap();
        assert!(prerequisites
            .iter()
            .any(|entry| entry["command"] == "make-face-paintable"
                && entry["minimal"]["type"] == "make-face-paintable"));

        let intent = reference_command(
            &server,
            json!({ "topic": "intent", "intent": "paint-face" }),
        )
        .await;
        let intent_value = structured(&intent).clone();
        let fill = &intent_value["matches"][0];
        assert_eq!(fill["command"], "fill-face");
        assert!(fill["prerequisites"]
            .as_array()
            .unwrap()
            .iter()
            .any(|entry| entry["command"] == "make-face-paintable"));
    }

    #[tokio::test]
    async fn modeling_reference_intent_unknown_and_ambiguous_are_bounded_without_echo() {
        let server = SceneServer::new(Arc::new(DetachedTransport));
        let sentinel = "/Users/example-user/secret-token-xyz";
        for input in [sentinel, "do something nice", "zxqv plonk"] {
            let result =
                reference_command(&server, json!({ "topic": "intent", "intent": input })).await;
            assert_eq!(result.is_error, Some(false), "unknown intent {input}");
            let value = structured(&result).clone();
            assert_eq!(value["ok"], true);
            assert_eq!(value["topic"], "intent");
            assert_eq!(value["status"], "unknown");
            assert_eq!(value["matches"], json!([]));
            let calls = value["fallback"]["calls"].as_array().unwrap();
            assert!(calls.len() <= 4, "fallback calls must stay bounded");
            assert!(calls.iter().any(|call| call["topic"] == "index"));
            assert!(calls.iter().any(|call| call["topic"] == "examples"));
            let text = text_of(&result);
            assert!(!text.contains("secret-token-xyz"), "{text}");
            assert!(!text.contains("example-user"), "{text}");
            assert!(!text.contains("plonk"), "{text}");
            assert!(text.len() <= 16 * 1024, "unknown response exceeds bound");
        }

        let ambiguous =
            reference_command(&server, json!({ "topic": "intent", "intent": "move-xqzv" })).await;
        assert_eq!(ambiguous.is_error, Some(false));
        let value = structured(&ambiguous).clone();
        assert_eq!(value["status"], "ambiguous");
        let matches = value["matches"].as_array().unwrap();
        assert!(matches.len() <= 4 && !matches.is_empty());
        assert!(
            compact_json(&value).len() <= 16 * 1024,
            "ambiguous response exceeds bound"
        );
        let text = text_of(&ambiguous);
        assert!(
            !text.contains("xqzv"),
            "ambiguous response must not echo input"
        );
        for entry in matches {
            assert!(
                entry["minimal"].is_object() || entry["example"].is_string(),
                "every ambiguous hit needs a minimal input or example: {entry}"
            );
        }
    }

    #[tokio::test]
    async fn modeling_reference_intent_rejects_bad_arguments_without_echoing() {
        let server = SceneServer::new(Arc::new(DetachedTransport));
        let long_secret = format!("/Users/example-user/secret-token-xyz-{}", "x".repeat(140));
        for arguments in [
            json!({ "topic": "intent" }),
            json!({ "topic": "intent", "intent": 7 }),
            json!({ "topic": "intent", "intent": "" }),
            json!({ "topic": "intent", "intent": "   " }),
            json!({ "topic": "intent", "intent": long_secret }),
            json!({ "topic": "intent", "intent": "add-box", "name": "add-part" }),
            json!({ "topic": "intent", "intent": "add-box", "cursor": "abc" }),
            json!({ "topic": "intent", "intent": "add-box", "extra": true }),
            json!({ "topic": "intents", "intent": "add-box" }),
        ] {
            let result = reference_command(&server, arguments.clone()).await;
            assert_eq!(result.is_error, Some(true), "arguments: {arguments}");
            assert_eq!(structured(&result)["code"], "invalid-arguments");
            assert!(!text_of(&result).contains("secret-token-xyz"));
            assert!(!text_of(&result).contains("example-user"));
        }
        let boundary = reference_command(
            &server,
            json!({ "topic": "intent", "intent": "x".repeat(128) }),
        )
        .await;
        assert_eq!(boundary.is_error, Some(false));
        assert!(compact_json(structured(&boundary)).len() <= 16 * 1024);
        let over = reference_command(
            &server,
            json!({ "topic": "intent", "intent": "x".repeat(129) }),
        )
        .await;
        assert_eq!(over.is_error, Some(true));
        assert_eq!(structured(&over)["code"], "invalid-arguments");
    }

    #[tokio::test]
    async fn modeling_reference_intent_every_curated_route_is_bounded_and_has_minimal_or_example() {
        let server = SceneServer::with_profile(Arc::new(DetachedTransport), CatalogProfile::Full);
        let mut queries: Vec<String> = Vec::new();
        for entry in REFERENCE_INTENTS {
            queries.extend(entry.phrases.iter().map(|phrase| (*phrase).to_owned()));
        }
        for alias in REFERENCE_COMMAND_ALIASES {
            queries.push(alias.alias.to_owned());
        }
        for query in queries {
            let result =
                reference_command(&server, json!({ "topic": "intent", "intent": query })).await;
            assert_eq!(result.is_error, Some(false), "query {query}");
            let value = structured(&result).clone();
            assert_eq!(value["topic"], "intent");
            assert!(
                compact_json(&value).len() <= 16 * 1024,
                "query {query} exceeds the 16 KiB bound"
            );
            let matches = value["matches"].as_array().unwrap();
            assert!(
                matches.len() <= 4,
                "query {query} returned too many matches"
            );
            assert!(
                value["status"] == "matched" || value["status"] == "ambiguous",
                "curated query {query} should find a route: {value}"
            );
            assert!(
                matches.iter().any(|entry| entry["kind"] == "command"),
                "curated query {query} keeps a command route: {value}"
            );
            for entry in matches {
                match entry["kind"].as_str().unwrap_or("command") {
                    "command" => {
                        assert_eq!(entry["minimal"]["type"], entry["command"], "query {query}");
                        assert_eq!(
                            entry["detailLookup"],
                            json!({ "topic": "command", "name": entry["command"] }),
                            "query {query}"
                        );
                    }
                    "tool" => {
                        assert_eq!(entry["type"], "tool", "query {query}");
                        assert_eq!(entry["nextCall"]["tool"], entry["tool"]);
                        assert!(entry["arguments"].is_object(), "query {query}");
                    }
                    "query" => {
                        assert_eq!(entry["type"], "query", "query {query}");
                        assert_eq!(
                            entry["detailLookup"],
                            json!({ "topic": "query", "kind": entry["query"] }),
                            "query {query}"
                        );
                    }
                    "recipe" => {
                        assert_eq!(entry["type"], "recipe", "query {query}");
                        assert_eq!(
                            entry["detailLookup"],
                            json!({ "topic": "examples", "name": entry["recipe"] }),
                            "query {query}"
                        );
                    }
                    other => panic!("unknown typed match kind {other} for query {query}"),
                }
            }
        }
    }

    #[tokio::test]
    async fn modeling_reference_intent_routes_typed_tools_queries_and_recipes_offline() {
        let server = SceneServer::new(Arc::new(DetachedTransport));

        let recorded = reference_command(
            &server,
            json!({ "topic": "intent", "intent": "normal map bake surface normals" }),
        )
        .await;
        assert_eq!(recorded.is_error, Some(false));
        let value = structured(&recorded).clone();
        assert_eq!(value["status"], "matched");
        assert!(compact_json(&value).len() <= 16 * 1024);
        let first = &value["matches"][0];
        assert_eq!(first["kind"], "tool");
        assert_eq!(first["type"], "tool");
        assert_eq!(first["tool"], BAKE_SURFACE_NORMALS);
        assert_eq!(first["name"], BAKE_SURFACE_NORMALS);
        assert_eq!(first["nextCall"]["tool"], BAKE_SURFACE_NORMALS);
        assert_eq!(first["nextCall"]["arguments"]["action"], "start");
        assert!(first["minimal"].is_object());
        assert!(first["matched"].as_str().is_some());
        let repeated = reference_command(
            &server,
            json!({ "topic": "intent", "intent": "normal map bake surface normals" }),
        )
        .await;
        assert_eq!(structured(&repeated), &value, "ranking is deterministic");

        for name in EXPECTED_TOOL_NAMES {
            let result =
                reference_command(&server, json!({ "topic": "intent", "intent": name })).await;
            assert_eq!(result.is_error, Some(false), "tool {name}");
            let value = structured(&result).clone();
            assert!(compact_json(&value).len() <= 16 * 1024, "tool {name} bound");
            let matches = value["matches"].as_array().unwrap();
            assert!(!matches.is_empty(), "tool {name}");
            assert_eq!(matches[0]["kind"], "tool", "tool {name} must rank first");
            assert_eq!(matches[0]["tool"], json!(name));
            assert_eq!(matches[0]["nextCall"]["tool"], json!(name));
            assert!(matches[0]["nextCall"]["arguments"].is_object());
        }

        for (alias, canonical) in [
            ("bake normals", BAKE_SURFACE_NORMALS),
            ("normal map bake", BAKE_SURFACE_NORMALS),
            ("export glb", EXPORT_SCENE),
            ("take a picture", RENDER_SCENE),
            ("modeling reference", GET_MODELING_REFERENCE),
        ] {
            let result =
                reference_command(&server, json!({ "topic": "intent", "intent": alias })).await;
            assert_eq!(result.is_error, Some(false), "alias {alias}");
            let value = structured(&result).clone();
            assert_eq!(value["matches"][0]["kind"], "tool", "alias {alias}");
            assert_eq!(value["matches"][0]["tool"], canonical, "alias {alias}");
        }

        for (query, kind) in [
            ("contact graph", "contact-graph"),
            ("scoped diagnostics", "scoped-diagnostics"),
            ("find intersections", "intersections"),
            ("mesh topology", "part-topology"),
            ("what changed", "changes"),
        ] {
            let result =
                reference_command(&server, json!({ "topic": "intent", "intent": query })).await;
            assert_eq!(result.is_error, Some(false), "query {query}");
            let value = structured(&result).clone();
            assert_eq!(value["matches"][0]["kind"], "query", "query {query}");
            assert_eq!(value["matches"][0]["query"], kind, "query {query}");
            assert_eq!(
                value["matches"][0]["detailLookup"],
                json!({ "topic": "query", "kind": kind }),
                "query {query}"
            );
            assert_eq!(value["matches"][0]["nextCall"]["tool"], INSPECT_SCENE);
            assert!(compact_json(&value).len() <= 16 * 1024);
        }

        for (query, recipe) in [
            ("loft-rail", "loft-rail"),
            ("sweep-beam", "sweep-beam"),
            ("mirror-wing-detail", "mirror-wing-detail"),
            ("loft a rail through three stations", "loft-rail"),
            ("tapered enclosure", "tapered-enclosure"),
            ("lofted shell", "lofted-shell"),
            ("swept trim", "swept-trim"),
            ("swept trim blocked view", "swept-trim-blocked-view"),
            ("blocked view", "swept-trim-blocked-view"),
            ("swept trim corrected view", "swept-trim-corrected-view"),
            ("corrected view", "swept-trim-corrected-view"),
        ] {
            let result =
                reference_command(&server, json!({ "topic": "intent", "intent": query })).await;
            assert_eq!(result.is_error, Some(false), "recipe {query}");
            let value = structured(&result).clone();
            assert_eq!(value["matches"][0]["kind"], "recipe", "recipe {query}");
            assert_eq!(value["matches"][0]["recipe"], recipe, "recipe {query}");
            assert_eq!(
                value["matches"][0]["detailLookup"],
                json!({ "topic": "examples", "name": recipe }),
                "recipe {query}"
            );
            assert_eq!(
                value["matches"][0]["nextCall"]["arguments"],
                json!({ "topic": "examples", "name": recipe })
            );
            assert!(compact_json(&value).len() <= 16 * 1024);
        }

        let command_alias =
            reference_command(&server, json!({ "topic": "intent", "intent": "add-box" })).await;
        let command_value = structured(&command_alias).clone();
        assert_eq!(command_value["matches"][0]["kind"], "command");
        assert_eq!(command_value["matches"][0]["command"], "add-part");
        assert_eq!(command_value["matches"][0]["minimal"]["type"], "add-part");
    }

    #[tokio::test]
    async fn modeling_reference_intent_respects_profile_tool_catalog() {
        let full = SceneServer::with_profile(Arc::new(DetachedTransport), CatalogProfile::Full);
        let compact =
            SceneServer::with_profile(Arc::new(DetachedTransport), CatalogProfile::Compact);

        let compact_only = [
            CREATE_PART,
            REPEAT,
            ASSEMBLE,
            STYLE_PARTS,
            BUILD_ASSEMBLY,
            RENDER_PREVIEW,
            INSPECT_OBJECT,
            REVIEW_MODEL,
        ];
        for name in compact_only {
            let result =
                reference_command(&full, json!({ "topic": "intent", "intent": name })).await;
            assert_eq!(result.is_error, Some(false), "full intent {name}");
            let value = structured(&result).clone();
            assert!(
                compact_json(&value).len() <= 16 * 1024,
                "full compact-only query {name} bound"
            );
            if let Some(matches) = value["matches"].as_array() {
                for entry in matches {
                    assert!(
                        !(entry["kind"] == "tool"
                            && compact_only.contains(&entry["tool"].as_str().unwrap())),
                        "full profile leaked compact tool {name}: {value}"
                    );
                }
            }

            let compact_result =
                reference_command(&compact, json!({ "topic": "intent", "intent": name })).await;
            assert_eq!(
                compact_result.is_error,
                Some(false),
                "compact intent {name}"
            );
            let compact_value = structured(&compact_result).clone();
            assert!(
                compact_json(&compact_value).len() <= 16 * 1024,
                "compact query {name} bound"
            );
            assert_eq!(
                compact_value["matches"][0]["kind"], "tool",
                "compact tool {name} must rank first"
            );
            assert_eq!(compact_value["matches"][0]["tool"], json!(name));
            assert!(compact_value["matches"][0]["nextCall"]["arguments"].is_object());
        }

        for name in EXPECTED_TOOL_NAMES {
            let result =
                reference_command(&compact, json!({ "topic": "intent", "intent": name })).await;
            let value = structured(&result).clone();
            assert_eq!(value["matches"][0]["kind"], "tool", "compact tool {name}");
            assert_eq!(value["matches"][0]["tool"], json!(name));
        }

        let compact_phrase = reference_command(
            &compact,
            json!({ "topic": "intent", "intent": "normal map bake surface normals" }),
        )
        .await;
        let compact_phrase_value = structured(&compact_phrase).clone();
        assert_eq!(compact_phrase_value["status"], "matched");
        assert_eq!(compact_phrase_value["matches"][0]["kind"], "tool");
        assert_eq!(
            compact_phrase_value["matches"][0]["tool"],
            BAKE_SURFACE_NORMALS
        );
        assert!(
            compact_json(&compact_phrase_value).len() <= 16 * 1024,
            "compact recorded intent must stay bounded"
        );

        for name in compact_only {
            let command_arguments = json!({ "topic": "command", "name": name });
            if name == CREATE_PART {
                // The existing curated command alias `create-part` normalizes
                // to the same text and keeps resolving to add-part.
                let full_alias = reference_command(&full, command_arguments.clone()).await;
                assert_eq!(full_alias.is_error, Some(false));
                assert_eq!(structured(&full_alias)["name"], "add-part");
                let compact_alias = reference_command(&compact, command_arguments.clone()).await;
                assert_eq!(compact_alias.is_error, Some(false));
                assert_eq!(structured(&compact_alias)["name"], "add-part");
            }
            for arguments in [
                json!({ "topic": "query", "kind": name }),
                json!({ "topic": "examples", "name": name }),
            ] {
                let full_result = reference_command(&full, arguments.clone()).await;
                let full_value = structured(&full_result).clone();
                assert!(
                    !(full_value["kindSuggestion"]["kind"] == "tool"),
                    "full profile must not suggest compact tool {name}: {full_value}"
                );
                if let Some(tool) = full_value["kindSuggestion"]["tool"].as_str() {
                    assert!(
                        !compact_only.contains(&tool),
                        "full profile leaked compact tool {tool}: {full_value}"
                    );
                }
                let compact_result = reference_command(&compact, arguments.clone()).await;
                let compact_value = structured(&compact_result).clone();
                assert_eq!(
                    compact_value["kindSuggestion"]["kind"], "tool",
                    "compact profile suggests {name}: {compact_value}"
                );
                assert_eq!(compact_value["kindSuggestion"]["tool"], json!(name));
                assert_eq!(compact_value["suggestedKind"], "tool");
                assert_eq!(compact_value["suggestedTool"], json!(name));
                assert_eq!(
                    compact_value["nextCall"]["tool"],
                    json!(name),
                    "next call executes {name}"
                );
                assert!(compact_value["nextCall"]["arguments"].is_object());
            }
        }
    }

    #[test]
    fn modeling_reference_intent_metadata_covers_tools_queries_and_recipes() {
        let mut tool_names: Vec<&str> = REFERENCE_TOOL_INTENTS
            .iter()
            .map(|intent| intent.name)
            .collect();
        let raw_count = tool_names.len();
        tool_names.sort_unstable();
        tool_names.dedup();
        assert_eq!(raw_count, tool_names.len(), "tool intents are unique");
        for intent in REFERENCE_TOOL_INTENTS {
            assert!(!intent.aliases.is_empty(), "{} aliases", intent.name);
            assert!(!intent.phrases.is_empty(), "{} phrases", intent.name);
            assert!(!intent.keywords.is_empty(), "{} keywords", intent.name);
            assert!(!intent.when.trim().is_empty(), "{} when", intent.name);
            assert!(
                reference_curated_json(intent.arguments).is_object(),
                "{} minimal arguments must be an object",
                intent.name
            );
            assert!(
                EXPECTED_TOOL_NAMES.contains(&intent.name)
                    || COMPACT_TOOL_NAMES.contains(&intent.name),
                "{} must be advertised by a profile",
                intent.name
            );
        }
        for name in COMPACT_TOOL_NAMES {
            assert!(
                reference_tool_intent(name).is_some(),
                "compact tool {name} needs curated intent metadata"
            );
        }
        for name in EXPECTED_TOOL_NAMES {
            assert!(
                reference_tool_intent(name).is_some(),
                "full tool {name} needs curated intent metadata"
            );
        }
        for row in reference_profile_tool_rows(CatalogProfile::Full) {
            assert!(EXPECTED_TOOL_NAMES.contains(&row.name.as_str()));
        }
        for row in reference_profile_tool_rows(CatalogProfile::Compact) {
            assert!(COMPACT_TOOL_NAMES.contains(&row.name.as_str()));
        }
        let query_rows = reference_query_rows();
        assert_eq!(query_rows.len(), 52);
        for row in &query_rows {
            assert!(
                reference_query_intent(&row.kind).is_some(),
                "query kind {} needs curated intent metadata",
                row.kind
            );
            assert!(!row.title.trim().is_empty());
            assert!(!row.summary.trim().is_empty());
            assert!(
                row.example.is_object(),
                "{} needs a query example",
                row.kind
            );
        }
        let recipes = reference_recipe_rows();
        assert!(!recipes.is_empty());
        for row in recipes {
            assert!(!row.title.trim().is_empty());
            assert!(!row.purpose.trim().is_empty());
        }
    }

    #[tokio::test]
    async fn modeling_reference_wrong_topic_points_to_correct_kind_without_echo() {
        let server = SceneServer::with_profile(Arc::new(DetachedTransport), CatalogProfile::Full);
        for (arguments, canonical, topic) in [
            (
                json!({ "topic": "command", "name": BAKE_SURFACE_NORMALS }),
                BAKE_SURFACE_NORMALS,
                Value::Null,
            ),
            (
                json!({ "topic": "query", "kind": BAKE_SURFACE_NORMALS }),
                BAKE_SURFACE_NORMALS,
                Value::Null,
            ),
            (
                json!({ "topic": "examples", "name": BAKE_SURFACE_NORMALS }),
                BAKE_SURFACE_NORMALS,
                Value::Null,
            ),
        ] {
            let result = reference_command(&server, arguments.clone()).await;
            assert_eq!(result.is_error, Some(true), "arguments {arguments}");
            let value = structured(&result).clone();
            assert_eq!(value["kindSuggestion"]["kind"], "tool", "{arguments}");
            assert_eq!(value["kindSuggestion"]["tool"], canonical, "{arguments}");
            assert_eq!(value["suggestedKind"], "tool", "{arguments}");
            assert_eq!(value["suggestedTopic"], topic, "{arguments}");
            assert_eq!(value["suggestedTool"], canonical, "{arguments}");
            assert_eq!(value["nextCall"]["tool"], canonical, "{arguments}");
            assert!(value["nextCall"]["arguments"].is_object(), "{arguments}");
            assert!(compact_json(&value).len() <= 16 * 1024, "{arguments}");
        }

        let query_guess =
            reference_command(&server, json!({ "topic": "command", "name": "summary" })).await;
        assert_eq!(query_guess.is_error, Some(true));
        let query_value = structured(&query_guess).clone();
        assert_eq!(query_value["code"], "unknown-command");
        assert_eq!(query_value["kindSuggestion"]["kind"], "query");
        assert_eq!(query_value["kindSuggestion"]["query"], "summary");
        assert_eq!(query_value["suggestedKind"], "query");
        assert_eq!(query_value["suggestedTopic"], "query");
        assert_eq!(
            query_value["nextCall"]["arguments"],
            json!({ "topic": "query", "kind": "summary" })
        );

        let recipe_guess =
            reference_command(&server, json!({ "topic": "command", "name": "loft-rail" })).await;
        let recipe_value = structured(&recipe_guess).clone();
        assert_eq!(recipe_value["kindSuggestion"]["kind"], "recipe");
        assert_eq!(recipe_value["kindSuggestion"]["recipe"], "loft-rail");
        assert_eq!(recipe_value["suggestedTopic"], "examples");
        assert_eq!(
            recipe_value["nextCall"]["arguments"],
            json!({ "topic": "examples", "name": "loft-rail" })
        );

        let command_guess =
            reference_command(&server, json!({ "topic": "query", "kind": "add-part" })).await;
        let command_value = structured(&command_guess).clone();
        assert_eq!(command_value["code"], "unknown-kind");
        assert_eq!(command_value["kindSuggestion"]["kind"], "command");
        assert_eq!(command_value["kindSuggestion"]["command"], "add-part");
        assert_eq!(command_value["suggestedTopic"], "command");
        assert_eq!(
            command_value["nextCall"]["arguments"],
            json!({ "topic": "command", "name": "add-part" })
        );

        for (arguments, kind) in [
            (json!({ "topic": "examples", "name": "summary" }), "query"),
            (
                json!({ "topic": "examples", "name": "add-part" }),
                "command",
            ),
            (json!({ "topic": "query", "kind": "loft-rail" }), "recipe"),
            (
                json!({ "topic": "command", "name": "bake-surface-normals" }),
                "tool",
            ),
        ] {
            let result = reference_command(&server, arguments.clone()).await;
            assert_eq!(result.is_error, Some(true), "{arguments}");
            let value = structured(&result).clone();
            assert_eq!(
                value["kindSuggestion"]["kind"], kind,
                "{arguments}: {value}"
            );
            assert_eq!(value["suggestedKind"], kind, "{arguments}");
            assert!(value["nextCall"].is_object(), "{arguments}");
            assert!(compact_json(&value).len() <= 16 * 1024, "{arguments}");
        }

        // Existing exact command aliases keep resolving as commands.
        for (alias, canonical) in [
            ("add-box", "add-part"),
            ("move-part", "transform-part"),
            ("paint-face", "fill-face"),
        ] {
            let result =
                reference_command(&server, json!({ "topic": "command", "name": alias })).await;
            assert_eq!(result.is_error, Some(false), "alias {alias}");
            let value = structured(&result).clone();
            assert_eq!(value["name"], canonical);
        }

        let sentinel = "/Users/example-user/secret-token-xyz";
        for arguments in [
            json!({ "topic": "command", "name": sentinel }),
            json!({ "topic": "query", "kind": sentinel }),
            json!({ "topic": "examples", "name": sentinel }),
        ] {
            let result = reference_command(&server, arguments.clone()).await;
            assert_eq!(result.is_error, Some(true), "{arguments}");
            let value = structured(&result).clone();
            assert!(value["kindSuggestion"].is_null(), "{arguments}");
            assert!(value["suggestedKind"].is_null(), "{arguments}");
            assert!(value["nextCall"].is_null(), "{arguments}");
            let text = text_of(&result);
            assert!(!text.contains("secret-token-xyz"), "{arguments}");
            assert!(!text.contains("example-user"), "{arguments}");
        }
    }

    #[test]
    fn initialize_publishes_stable_compact_build_identity_metadata() {
        let catalog: Value = serde_json::from_str(SCENE_TOOLS_SCHEMA).unwrap();
        let first = build_identity_for_catalog("debug", &catalog);
        let second = build_identity_for_catalog("debug", &catalog);
        assert_eq!(
            first, second,
            "repeated builds of identical input are stable"
        );
        assert_eq!(first.profile, "debug");
        assert_eq!(first.catalog_fingerprint.len(), 16);
        assert_eq!(first.build_id.len(), 16);
        assert!(first
            .catalog_fingerprint
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)));
        assert!(first
            .build_id
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)));
        assert_eq!(
            embedded_build_identity().catalog_fingerprint,
            expected_catalog_fingerprint()
        );
        for value in [&first.build_id, &first.profile, &first.catalog_fingerprint] {
            assert!(!value.contains('/'), "identity must not leak paths");
            assert!(!value.contains("lowpoly-modler-dtw"), "no ticket ids");
        }

        let release = build_identity_for_catalog("release", &catalog);
        assert_eq!(release.catalog_fingerprint, first.catalog_fingerprint);
        assert_ne!(release.build_id, first.build_id);

        let mut changed = catalog.clone();
        changed["tools"][0]["inputSchema"]["description"] = json!("changed constraint");
        let mutated = build_identity_for_catalog("debug", &changed);
        assert_ne!(mutated.catalog_fingerprint, first.catalog_fingerprint);
        assert_ne!(mutated.build_id, first.build_id);

        // Key order in the parsed catalog does not alter the fingerprint.
        let reordered: Value = serde_json::from_str(&canonical_json_for_test(&catalog)).unwrap();
        assert_eq!(
            build_identity_for_catalog("debug", &reordered),
            first,
            "canonical hashing ignores JSON object key order"
        );

        let server = SceneServer::with_profile(Arc::new(DetachedTransport), CatalogProfile::Full);
        let info = server.get_info();
        let meta = info.meta.expect("initialize carries extension metadata");
        let published: BuildIdentity =
            serde_json::from_value(meta[BUILD_IDENTITY_META_KEY].clone()).unwrap();
        assert_eq!(published, embedded_build_identity());
        assert_eq!(
            info.server_info.version,
            env!("CARGO_PKG_VERSION"),
            "package version alone does not distinguish helpers"
        );
    }

    fn canonical_json_for_test(value: &Value) -> String {
        match value {
            Value::Object(map) => {
                let mut keys: Vec<&String> = map.keys().collect();
                keys.sort();
                let mut out = String::from("{");
                for (index, key) in keys.iter().enumerate() {
                    if index > 0 {
                        out.push(',');
                    }
                    out.push_str(&serde_json::to_string(key).unwrap());
                    out.push(':');
                    out.push_str(&canonical_json_for_test(&map[*key]));
                }
                out.push('}');
                out
            }
            Value::Array(items) => {
                let mut out = String::from("[");
                for (index, item) in items.iter().enumerate() {
                    if index > 0 {
                        out.push(',');
                    }
                    out.push_str(&canonical_json_for_test(item));
                }
                out.push(']');
                out
            }
            other => other.to_string(),
        }
    }

    #[test]
    fn server_instructions_are_short_guide_with_workflow_and_reference_lookup() {
        let instructions = SERVER_INSTRUCTIONS;
        assert!(
            instructions.len() <= 1400,
            "short guide must stay bounded, got {} bytes",
            instructions.len()
        );
        for marker in [
            "summary first",
            "revision",
            "+Y up",
            "+Z front",
            "parent-local",
            "XYZW",
            "get_modeling_reference",
            "topic=primitives",
            "topic=query",
            "topic=examples",
            "blockout",
            "silhouette",
            "paint",
            "motion",
            "delivery",
            "Render early",
            "two views",
            "silhouette before surface detail",
            "unsaved",
            "project-replaced",
            "query-free",
            "identity",
            "reacquire",
            "Never replay",
            "prior ids",
            "remember:true",
            "ifUnchanged",
            "role or project changes",
        ] {
            assert!(instructions.contains(marker), "guide must mention {marker}");
        }
        for marker in [
            "never infers revision",
            "never retries",
            "no path",
            "read-only",
        ] {
            assert!(instructions.contains(marker), "guide keeps rule: {marker}");
        }
        let schema: Value = serde_json::from_str(SCENE_TOOLS_SCHEMA).unwrap();
        let props = &schema["tools"][0]["inputSchema"]["properties"];
        assert_eq!(props["remember"]["const"], true);
        assert_eq!(props["ifUnchanged"]["minLength"], 1);
        assert_eq!(props["ifUnchanged"]["maxLength"], 64);
        assert_eq!(props["ifUnchanged"]["pattern"], "^[A-Za-z0-9_-]+$");
        for marker in [
            "scoped parts/faces",
            "selection has counts only",
            "resolve selected ids",
            "stale-revision",
            "uncertain writes",
            "make-face-paintable",
            "fill-face",
            "undoable batch",
            "final contact",
        ] {
            assert!(
                instructions.contains(marker),
                "guide teaches compact reads: {marker}"
            );
        }
    }

    #[test]
    fn compact_server_instructions_teach_compact_workflow_and_fallback() {
        let instructions = COMPACT_SERVER_INSTRUCTIONS;
        assert!(
            instructions.len() <= 1400,
            "compact guide must stay bounded, got {} bytes",
            instructions.len()
        );
        for marker in [
            "summary first",
            "revision",
            "+Y up",
            "+Z front",
            "parent-local",
            "XYZW",
            "get_modeling_reference",
            "topic=primitives",
            "topic=query",
            "topic=examples",
            "blockout",
            "silhouette",
            "paint",
            "delivery",
            "Render early",
            "two views",
            "silhouette before surface detail",
            "unsaved",
            "project-replaced",
            "query-free",
            "identity",
            "reacquire",
            "never replay",
            "prior ids",
            "never infers",
            "never retries",
            "no path",
            "read-only",
            "scoped parts/faces",
            "summary selection has counts only",
            "resolve selected ids",
            "stale-revision",
            "uncertain writes",
            "make-face-paintable",
            "fill-face",
            "undoable batch",
            "final contact",
            "create_part",
            "assemble",
            "repeat",
            "style_parts",
            "build_assembly",
            "render_preview",
            "inspect_object",
            "review_model",
            "visibilityChecks",
            "captureBaseline",
            "compareTo",
            "baselineId",
            "focusIds/detailPairs",
            "text-only",
            "includePreview:true",
            "advanced fallback",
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
                "compact guide missing {marker}"
            );
        }
    }

    #[test]
    fn scene_instructions_align_with_compact_workflow_and_recovery() {
        let acp = include_str!("../../../src/acp/scene-instructions.md");
        let acp_lower = acp.to_ascii_lowercase();
        assert!(
            acp.len() <= 7_500,
            "ACP scene instructions must stay shortened, got {} bytes",
            acp.len()
        );
        // The old blanket-full-read instructions must not return.
        assert!(!acp.contains("Start each scene task with `inspect_scene({})`"));
        assert!(!acp.contains("Inspect the full scene with `inspect_scene({})`"));
        for marker in [
            "inspect_scene({query:{kind:\"summary\"}})",
            "scoped",
            "instead of a blanket",
            "full read",
            "kind:\"parts\"",
            "kind:\"faces\"",
            "fields",
            "nextcursor",
            "never guess ids",
            "counts only",
            "resolve the selected ids",
            "read-only",
            "baserevision",
            "kind:\"changes\"",
            "sincerevision",
            "generation",
            "resyncrequired",
            "changed generation",
            "never reuse cached rows or prior ids",
            "never cache across a project replacement",
            "get_modeling_reference",
            "reference is unavailable",
            "tool schemas and validation errors",
            "topic=primitives",
            "topic=query",
            "topic=examples",
            "topic=intent",
            "scale and palette",
            "silhouette before surface detail",
            "two views",
            "render early",
            "repetition and detail",
            "final contact and appearance checks",
            "make-face-paintable",
            "fill-face",
            "one undoable",
            "advanced fallback",
            "targeted review and correction loop",
            "important features",
            "small set of views",
            "correct one supported issue",
            "remeasure",
            "simple edits",
            "paint and animation survived",
            "incomplete or missing coverage",
            "numeric deltas never prove visual improvement",
            "specialist_review",
            "read-only reviewer",
            "owner roles",
            "the reviewer never writes",
            "weld-preview",
            "explicit authorization",
            "preview grants no authority",
            "never replay an interrupted destructive write",
            "bake_surface_normals",
            "posepolicy:\"rigid-rest\"",
            "keyed lineage",
            "stale-revision",
            "uncertain",
            "never automatically replay",
            "never replay the stale batch",
            "access is denied",
            "consent is missing",
            "scene is unavailable",
            "tell the user what blocked the request",
            "verify the result",
            "create_part",
            "assemble",
            "repeat",
            "style_parts",
            "build_assembly",
            "render_preview",
            "inspect_object",
            "review_model",
            "text-only",
            "includepreview:true",
            "capturebaseline",
            "compareto",
            "baselineid",
            "focusids",
            "detailpairs",
            "remember:true",
            "ifunchanged",
            "role/project changes",
        ] {
            assert!(
                acp_lower.contains(marker),
                "ACP scene instructions missing guidance: {marker}"
            );
        }
        for marker in [
            "make-face-paintable",
            "fill-face",
            "undoable batch",
            "final contact",
            "get_modeling_reference",
            "never replay",
            "scoped parts/faces",
        ] {
            assert!(
                SERVER_INSTRUCTIONS.contains(marker),
                "server creation guide missing aligned marker: {marker}"
            );
        }
    }

    #[test]
    fn recovery_guidance_is_consistent_across_instructions_and_docs() {
        let docs = include_str!("../../../../docs/desktop-mcp.md");
        let start = docs
            .find("### Recover after a project replacement")
            .expect("docs carry the replacement recovery section");
        let rest = &docs[start..];
        let end = rest.find("\n### ").unwrap_or(rest.len());
        let section = &rest[..end];
        for marker in [
            "inspect_scene({})",
            "summary",
            "identity",
            "never replayed",
            "resyncRequired",
        ] {
            assert!(
                section.contains(marker),
                "docs recovery section mentions {marker}"
            );
        }
        for marker in ["query-free", "identity", "reacquire", "prior ids"] {
            assert!(
                SERVER_INSTRUCTIONS.contains(marker),
                "server guide aligned marker: {marker}"
            );
            assert!(
                COMPACT_SERVER_INSTRUCTIONS.contains(marker),
                "compact server guide aligned marker: {marker}"
            );
        }
    }

    fn assert_no_nested_schema_combinators(value: &Value, path: &str) {
        match value {
            Value::Object(map) => {
                for forbidden in ["$ref", "oneOf", "anyOf", "$defs"] {
                    assert!(
                        !map.contains_key(forbidden),
                        "compact schema at {path} must not use {forbidden}"
                    );
                }
                for (key, child) in map {
                    assert_no_nested_schema_combinators(child, &format!("{path}.{key}"));
                }
            }
            Value::Array(items) => {
                for (index, item) in items.iter().enumerate() {
                    assert_no_nested_schema_combinators(item, &format!("{path}[{index}]"));
                }
            }
            _ => {}
        }
    }

    fn strip_schema_combinators(value: &Value) -> Value {
        match value {
            Value::Object(map) => {
                let mut out = Map::new();
                for (key, child) in map {
                    if matches!(key.as_str(), "$ref" | "oneOf" | "anyOf" | "$defs") {
                        continue;
                    }
                    out.insert(key.clone(), strip_schema_combinators(child));
                }
                Value::Object(out)
            }
            Value::Array(items) => {
                Value::Array(items.iter().map(strip_schema_combinators).collect())
            }
            other => other.clone(),
        }
    }

    #[test]
    fn compact_catalog_is_explicit_inline_and_smaller_than_full() {
        let full: Value = serde_json::from_str(SCENE_TOOLS_SCHEMA).unwrap();
        let compact: Value = serde_json::from_str(COMPACT_TOOLS_SCHEMA).unwrap();
        assert_eq!(compact["serverName"], "lowpoly-modler");
        assert_eq!(compact["serverName"], full["serverName"]);
        let full_tools = full["tools"].as_array().unwrap();
        let compact_tools = compact["tools"].as_array().unwrap();
        let names: Vec<_> = compact_tools
            .iter()
            .map(|tool| tool["name"].as_str().unwrap().to_owned())
            .collect();
        assert_eq!(names, COMPACT_TOOL_NAMES);
        let full_names: Vec<_> = full_tools
            .iter()
            .map(|tool| tool["name"].as_str().unwrap().to_owned())
            .collect();
        assert_eq!(full_names, EXPECTED_TOOL_NAMES);
        assert_eq!(full_tools.len(), 15);
        assert_eq!(compact_tools.len(), COMPACT_TOOL_NAMES.len());
        assert_eq!(
            compact_tools.len(),
            full_tools.len() + 8,
            "compact catalog keeps every full tool plus explicit compact-only additions"
        );
        assert_eq!(&names[..full_tools.len()], full_names.as_slice());
        assert_eq!(
            &names[full_tools.len()..],
            [
                CREATE_PART,
                REPEAT,
                ASSEMBLE,
                STYLE_PARTS,
                BUILD_ASSEMBLY,
                RENDER_PREVIEW,
                INSPECT_OBJECT,
                REVIEW_MODEL
            ]
        );
        assert_eq!(names[full_tools.len()], CREATE_PART);
        assert_eq!(names[full_tools.len() + 1], REPEAT);
        assert_eq!(names[full_tools.len() + 2], ASSEMBLE);
        assert_eq!(names[full_tools.len() + 3], STYLE_PARTS);
        assert_eq!(names[full_tools.len() + 4], BUILD_ASSEMBLY);
        assert!(
            COMPACT_TOOLS_SCHEMA.len() < SCENE_TOOLS_SCHEMA.len() / 4,
            "compact catalog artifact must be much smaller (compact {} vs full {})",
            COMPACT_TOOLS_SCHEMA.len(),
            SCENE_TOOLS_SCHEMA.len()
        );

        for (index, full_tool) in full_tools.iter().enumerate() {
            let compact_tool = &compact_tools[index];
            let name = compact_tool["name"].as_str().unwrap();
            assert_eq!(full_tool["name"], compact_tool["name"]);
            assert_eq!(
                compact_tool["annotations"], full_tool["annotations"],
                "{name} keeps the full tool annotations"
            );
            assert_eq!(compact_tool["title"], full_tool["title"]);
            let compact_desc = compact_tool["description"].as_str().unwrap();
            let full_desc = full_tool["description"].as_str().unwrap();
            assert!(
                compact_desc.len() < full_desc.len(),
                "{name} description must be shorter"
            );
            assert!(
                compact_desc.len() <= 500,
                "{name} compact description stays bounded, got {}",
                compact_desc.len()
            );
            let schema = &compact_tool["inputSchema"];
            assert_no_nested_schema_combinators(schema, name);
            assert_eq!(schema["type"], "object");
            let compact_schema_len = schema.to_string().len();
            let full_schema_len = full_tool["inputSchema"].to_string().len();
            assert!(
                compact_schema_len < full_schema_len,
                "{name} compact inputSchema must be smaller ({compact_schema_len} vs {full_schema_len})"
            );
            let examples = schema["examples"].as_array().expect("schema examples");
            assert_eq!(examples.len(), 1, "{name} has one minimal request sample");
            assert!(
                examples[0].is_object(),
                "{name} example is an argument object"
            );
        }

        let create_part = compact_tools
            .iter()
            .find(|tool| tool["name"] == CREATE_PART)
            .expect("compact catalog advertises create_part");
        assert_eq!(
            create_part["title"],
            "Create a primitive part with dimensions"
        );
        assert_eq!(create_part["annotations"]["readOnlyHint"], false);
        assert_eq!(create_part["annotations"]["destructiveHint"], false);
        let create_desc = create_part["description"].as_str().unwrap();
        assert!(create_desc.len() <= 420);
        let create_schema = &create_part["inputSchema"];
        assert_no_nested_schema_combinators(create_schema, CREATE_PART);
        assert_eq!(create_schema["type"], "object");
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
            assert!(
                create_schema["properties"][field].is_object(),
                "create_part schema missing {field}"
            );
        }
        let placement = &create_schema["properties"]["placement"];
        assert_eq!(placement["required"], json!(["relativeTo"]));
        for field in ["relativeTo", "face", "side", "align", "gap", "axis"] {
            assert!(
                placement["properties"][field].is_object(),
                "create_part placement missing {field}"
            );
        }
        assert_eq!(
            placement["properties"]["side"]["enum"],
            json!([
                "on-top",
                "on-bottom",
                "on-front",
                "on-back",
                "on-left",
                "on-right"
            ])
        );
        assert_eq!(
            placement["properties"]["align"]["items"]["enum"],
            json!(["x", "y", "z"])
        );
        assert_eq!(placement["properties"]["gap"]["minimum"], json!(0));

        let assemble = compact_tools
            .iter()
            .find(|tool| tool["name"] == ASSEMBLE)
            .expect("compact catalog advertises assemble");
        assert_eq!(
            assemble["title"],
            "Place, attach, span, connect or mirror parts"
        );
        assert_eq!(assemble["annotations"]["readOnlyHint"], false);
        assert_eq!(assemble["annotations"]["destructiveHint"], false);
        let assemble_desc = assemble["description"].as_str().unwrap();
        assert!(assemble_desc.len() <= 420);
        let assemble_schema = &assemble["inputSchema"];
        assert_no_nested_schema_combinators(assemble_schema, ASSEMBLE);
        assert_eq!(assemble_schema["type"], "object");
        assert_eq!(assemble_schema["required"], json!(["baseRevision"]));
        assert_eq!(
            assemble_schema["properties"]["mode"]["enum"],
            json!(["placement", "attach", "fit", "connect", "mirror"])
        );
        assert!(assemble_schema["properties"]["placement"]["properties"]["face"].is_object());
        assert_eq!(
            create_schema["properties"]["dimensions"]["properties"]["x"]["exclusiveMinimum"],
            json!(0)
        );
        assert_eq!(
            create_schema["properties"]["rotationOrder"]["enum"],
            json!(["XYZ", "XZY", "YXZ", "YZX", "ZXY", "ZYX"])
        );
        let create_example = &create_schema["examples"][0];
        assert!(create_example["baseRevision"].as_u64().is_some());
        assert_eq!(create_example["partId"], "crate-1");
        assert_eq!(create_example["primitive"], "box");
        assert!(create_example["dimensions"].is_object());

        // Full catalog identity stays byte-compatible: create_part is not
        // advertised by the released full profile.
        assert!(!full_names.iter().any(|name| name.as_str() == CREATE_PART));
        assert!(!full_names.iter().any(|name| name.as_str() == STYLE_PARTS));
        let style_parts = compact_tools
            .iter()
            .find(|tool| tool["name"] == STYLE_PARTS)
            .expect("compact catalog advertises style_parts");
        assert_eq!(
            style_parts["title"],
            "Style parts, faces, materials and detail"
        );
        assert_eq!(style_parts["annotations"]["readOnlyHint"], false);
        assert_eq!(style_parts["annotations"]["destructiveHint"], false);
        let style_desc = style_parts["description"].as_str().unwrap();
        assert!(
            style_desc.len() <= 420,
            "style_parts description {}",
            style_desc.len()
        );
        let style_schema = &style_parts["inputSchema"];
        assert_no_nested_schema_combinators(style_schema, STYLE_PARTS);
        assert_eq!(style_schema["type"], "object");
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
            "columns",
            "rows",
            "pitch",
            "width",
            "axis",
            "border",
            "cross",
            "materialId",
            "materialName",
            "materialAction",
            "preset",
            "outputGroupId",
            "idPrefix",
            "seed",
            "density",
            "maxCount",
            "scale",
            "clearance",
        ] {
            assert!(
                style_schema["properties"][field].is_object(),
                "style_parts schema missing {field}"
            );
        }
        let style_example = &style_schema["examples"][0];
        assert!(style_example["baseRevision"].as_u64().is_some());
        assert_eq!(style_example["style"], "stripes");
        assert!(style_example["faceIds"].is_array());
        assert!(style_example["palette"].is_array());

        let repeat = compact_tools
            .iter()
            .find(|tool| tool["name"] == REPEAT)
            .expect("compact catalog advertises repeat");
        assert_eq!(
            repeat["title"],
            "Repeat a part or group as a row, ring or mirror"
        );
        assert_eq!(repeat["annotations"]["readOnlyHint"], false);
        assert_eq!(repeat["annotations"]["destructiveHint"], false);
        let repeat_desc = repeat["description"].as_str().unwrap();
        assert!(repeat_desc.len() <= 420);
        let repeat_schema = &repeat["inputSchema"];
        assert_no_nested_schema_combinators(repeat_schema, REPEAT);
        assert_eq!(repeat_schema["type"], "object");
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
            assert!(
                repeat_schema["properties"][field].is_object(),
                "repeat schema missing {field}"
            );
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
        assert_eq!(
            repeat_schema["properties"]["sweepDegrees"]["minimum"],
            json!(-360)
        );
        assert_eq!(
            repeat_schema["properties"]["sweepDegrees"]["maximum"],
            json!(360)
        );
        let repeat_example = &repeat_schema["examples"][0];
        assert!(repeat_example["baseRevision"].as_u64().is_some());
        assert_eq!(repeat_example["kind"], "linear");
        assert_eq!(repeat_example["partId"], "post-1");
        assert_eq!(repeat_example["count"], 4);
        assert!(repeat_example["offset"].is_object());

        let render_scene = compact_tools
            .iter()
            .find(|tool| tool["name"] == RENDER_SCENE)
            .expect("compact catalog advertises render_scene");
        let render_scene_properties = render_scene["inputSchema"]["properties"]
            .as_object()
            .expect("render_scene properties");
        assert!(
            !render_scene_properties.contains_key("cells"),
            "compact render_scene must not advertise unsupported cells (views only)"
        );
        assert_eq!(
            render_scene_properties
                .keys()
                .filter(|key| key.as_str() == "clipId")
                .count(),
            1,
            "render_scene advertises clipId once"
        );

        let preview = compact_tools
            .iter()
            .find(|tool| tool["name"] == RENDER_PREVIEW)
            .expect("compact catalog advertises render_preview");
        assert_eq!(preview["name"], RENDER_PREVIEW);
        assert_eq!(preview["annotations"]["readOnlyHint"], true);
        assert_eq!(preview["annotations"]["destructiveHint"], false);
        assert_eq!(preview["annotations"]["idempotentHint"], true);
        assert_eq!(preview["annotations"]["openWorldHint"], false);
        let preview_desc = preview["description"].as_str().unwrap();
        assert!(
            preview_desc.len() <= 420,
            "render_preview compact description stays bounded, got {}",
            preview_desc.len()
        );
        let preview_schema = &preview["inputSchema"];
        assert_no_nested_schema_combinators(preview_schema, RENDER_PREVIEW);
        assert_eq!(preview_schema["type"], "object");
        assert_eq!(preview_schema["additionalProperties"], false);
        assert_eq!(
            preview_schema["required"].as_array().unwrap(),
            &vec![json!("baseRevision")]
        );
        for field in [
            "baseRevision",
            "width",
            "height",
            "views",
            "columns",
            "targetPartIds",
            "targetGroupIds",
            "padding",
            "zoom",
            "isolateNodeIds",
            "candidates",
        ] {
            assert!(
                preview_schema["properties"][field].is_object(),
                "render_preview missing {field}"
            );
        }
        assert_eq!(
            preview_schema["properties"]["candidates"]["minItems"],
            json!(2)
        );
        assert_eq!(
            preview_schema["properties"]["candidates"]["maxItems"],
            json!(3)
        );
        assert_eq!(
            preview_schema["properties"]["candidates"]["items"]["required"],
            json!(["id", "previewBatch"])
        );
        assert_eq!(
            preview_schema["properties"]["views"]["items"]["enum"],
            json!([
                "front",
                "side",
                "left",
                "right",
                "three-quarter",
                "back",
                "top"
            ])
        );
        assert!(preview_schema.to_string().len() <= 4096);
        let preview_examples = preview_schema["examples"]
            .as_array()
            .expect("schema examples");
        assert_eq!(preview_examples.len(), 1);
        assert_eq!(preview_examples[0]["baseRevision"], 7);
        // Compact-only additions stay out of the full catalog.
        assert!(!full_names
            .iter()
            .any(|name| name.as_str() == RENDER_PREVIEW));
        let inspect_object = compact_tools
            .iter()
            .find(|tool| tool["name"] == INSPECT_OBJECT)
            .expect("compact catalog advertises inspect_object");
        assert_eq!(inspect_object["annotations"]["readOnlyHint"], true);
        assert_eq!(inspect_object["annotations"]["destructiveHint"], false);
        let inspect_desc = inspect_object["description"].as_str().unwrap();
        assert!(inspect_desc.len() <= 420);
        assert_no_nested_schema_combinators(&inspect_object["inputSchema"], INSPECT_OBJECT);
        assert_eq!(inspect_object["inputSchema"]["type"], "object");
        assert_eq!(inspect_object["inputSchema"]["additionalProperties"], false);
        let inspect_props = inspect_object["inputSchema"]["properties"]
            .as_object()
            .unwrap();
        assert!(inspect_props.contains_key("nodeId"));
        assert!(inspect_props.contains_key("selection"));
        assert!(inspect_props.contains_key("baseRevision"));
        assert_eq!(
            inspect_object["inputSchema"]["examples"][0],
            json!({ "nodeId": "part-1" })
        );
        assert!(!full_names
            .iter()
            .any(|name| name.as_str() == INSPECT_OBJECT));
        assert!(!full_names.iter().any(|name| name.as_str() == ASSEMBLE));
        let review_model = compact_tools
            .iter()
            .find(|tool| tool["name"] == REVIEW_MODEL)
            .expect("compact catalog advertises review_model");
        assert_eq!(review_model["annotations"]["readOnlyHint"], true);
        assert_eq!(review_model["annotations"]["destructiveHint"], false);
        let review_desc = review_model["description"].as_str().unwrap();
        assert!(review_desc.len() <= 420);
        assert_no_nested_schema_combinators(&review_model["inputSchema"], REVIEW_MODEL);
        assert_eq!(review_model["inputSchema"]["type"], "object");
        assert_eq!(review_model["inputSchema"]["additionalProperties"], false);
        assert_eq!(
            review_model["inputSchema"]["required"],
            json!(["baseRevision"])
        );
        let review_props = review_model["inputSchema"]["properties"]
            .as_object()
            .unwrap();
        for field in [
            "baseRevision",
            "captureBaseline",
            "compareTo",
            "includePreview",
            "views",
            "gapTolerance",
            "nearGap",
            "target",
            "visibilityChecks",
            "focusIds",
            "detailPairs",
            "candidates",
            "protectedIds",
            "acceptedViews",
            "finishIntent",
            "reviewLimits",
            "affectedIds",
        ] {
            assert!(
                review_props.contains_key(field),
                "review_model missing {field}"
            );
        }
        assert_eq!(review_props["protectedIds"]["maxItems"], json!(16));
        assert_eq!(review_props["acceptedViews"]["maxItems"], json!(9));
        assert_eq!(review_props["finishIntent"]["maxLength"], json!(512));
        assert_eq!(
            review_props["reviewLimits"]["properties"]["maxReviewRounds"]["maximum"],
            json!(8)
        );
        assert_eq!(review_props["affectedIds"]["maxItems"], json!(12));
        assert_eq!(
            review_props["candidates"]["items"]["required"],
            json!(["id", "previewBatch"])
        );
        assert_eq!(review_props["captureBaseline"]["type"], json!("boolean"));
        assert_eq!(review_props["compareTo"]["type"], json!("string"));
        assert_eq!(review_props["compareTo"]["maxLength"], json!(256));
        assert_eq!(review_props["focusIds"]["maxItems"], json!(16));
        assert_eq!(review_props["detailPairs"]["maxItems"], json!(16));
        assert_eq!(
            review_props["detailPairs"]["items"]["additionalProperties"],
            json!(false)
        );
        assert_eq!(
            review_props["detailPairs"]["items"]["required"],
            json!(["detailId", "supportId"])
        );
        let visibility_checks = &review_props["visibilityChecks"];
        assert_eq!(visibility_checks["type"], json!("array"));
        assert_eq!(visibility_checks["minItems"], json!(1));
        assert_eq!(visibility_checks["maxItems"], json!(16));
        let visibility_item = &visibility_checks["items"];
        assert_no_nested_schema_combinators(visibility_item, REVIEW_MODEL);
        assert_eq!(visibility_item["additionalProperties"], json!(false));
        assert_eq!(visibility_item["required"], json!(["targetIds"]));
        for field in ["cameraId", "view", "targetIds", "clipId", "frame"] {
            assert!(
                visibility_item["properties"][field].is_object(),
                "review_model visibilityChecks item missing {field}"
            );
        }
        assert_eq!(
            visibility_item["properties"]["view"]["enum"],
            json!(["front", "back", "left", "right", "three-quarter", "top"])
        );
        assert_eq!(
            visibility_item["properties"]["targetIds"]["maxItems"],
            json!(16)
        );
        assert_eq!(
            review_model["inputSchema"]["examples"][0],
            json!({ "baseRevision": 7 })
        );
        assert!(!full_names.iter().any(|name| name.as_str() == REVIEW_MODEL));

        let apply_compact = compact_tools
            .iter()
            .find(|tool| tool["name"] == APPLY_EDITS)
            .unwrap();
        let apply_schema = &apply_compact["inputSchema"];
        let stripped = strip_schema_combinators(apply_schema);
        assert_eq!(
            stripped, *apply_schema,
            "compact apply_edits schema loses nothing when combinators are dropped"
        );
        let required: Vec<_> = stripped["required"]
            .as_array()
            .unwrap()
            .iter()
            .map(|value| value.as_str().unwrap())
            .collect();
        assert_eq!(required, ["dslVersion", "baseRevision"]);
        assert_eq!(stripped["properties"]["chunks"]["maxItems"], 4);
        let command_required: Vec<_> = stripped["properties"]["commands"]["items"]["required"]
            .as_array()
            .unwrap()
            .iter()
            .map(|value| value.as_str().unwrap())
            .collect();
        assert_eq!(command_required, ["type"]);
        let sample = &stripped["examples"][0];
        assert_eq!(sample["dslVersion"], 1);
        assert!(sample["baseRevision"].as_u64().is_some());
        assert!(sample["commands"][0]["type"].is_string());

        // The compact command enum stays exactly the generated command set.
        let full_apply = diagnose::expected_apply_edits_schema();
        let full_caps = diagnose::extract_capabilities(&full_apply);
        let compact_caps = diagnose::extract_capabilities(apply_schema);
        assert_eq!(compact_caps.command_types, full_caps.command_types);
        assert_eq!(compact_caps.command_count, full_caps.command_count);
        assert_eq!(full_caps.command_count, 168);
    }

    #[test]
    fn compact_build_identity_exposes_selected_catalog_profile() {
        let full = embedded_build_identity_for(CatalogProfile::Full);
        let compact = embedded_build_identity_for(CatalogProfile::Compact);
        assert_eq!(full.catalog_profile, "full");
        assert_eq!(compact.catalog_profile, "compact");
        assert_eq!(full.profile, compact.profile);
        assert_eq!(
            full.catalog_fingerprint,
            expected_catalog_fingerprint_for(CatalogProfile::Full)
        );
        assert_eq!(
            compact.catalog_fingerprint,
            expected_catalog_fingerprint_for(CatalogProfile::Compact)
        );
        assert_ne!(full.catalog_fingerprint, compact.catalog_fingerprint);
        assert_ne!(full.build_id, compact.build_id);
        assert_eq!(
            embedded_build_identity_for(CatalogProfile::Compact),
            compact
        );

        let compact_catalog: Value = serde_json::from_str(COMPACT_TOOLS_SCHEMA).unwrap();
        let direct =
            build_identity_for_catalog_profile("debug", CatalogProfile::Compact, &compact_catalog);
        assert_eq!(direct.catalog_profile, "compact");
        assert_eq!(
            direct.catalog_fingerprint,
            catalog_fingerprint(&compact_catalog)
        );

        let server =
            SceneServer::with_profile(Arc::new(DetachedTransport), CatalogProfile::Compact);
        let info = server.get_info();
        let meta = info.meta.expect("compact initialize carries metadata");
        let published: BuildIdentity =
            serde_json::from_value(meta[BUILD_IDENTITY_META_KEY].clone()).unwrap();
        assert_eq!(published, compact);
        assert_eq!(published.catalog_profile, "compact");
    }

    #[tokio::test]
    async fn compact_apply_forwards_unsafe_batch_unchanged_to_canonical_validation() {
        let transport = Arc::new(RecordingTransport::default());
        *transport.reply.lock().unwrap() = Some(json_of(INVALID));
        let server = SceneServer::with_profile(transport.clone(), CatalogProfile::Compact);
        let unsafe_batch = json!({
            "dslVersion": 1,
            "baseRevision": 7,
            "commands": [{ "type": "delete-part", "partId": "part-sign" }],
            "force": true,
            "path": "/tmp/unsafe.lowpoly"
        });
        let result = server
            .dispatch(APPLY_EDITS, unsafe_batch.as_object().unwrap().clone())
            .await
            .unwrap();
        assert_eq!(
            transport.batch.lock().unwrap().as_ref(),
            Some(&unsafe_batch),
            "compact catalog never rewrites or lightens the canonical batch"
        );
        let result = complete_result(result);
        assert_eq!(result.is_error, Some(true));
        assert_eq!(
            result.structured_content.as_ref().unwrap()["code"],
            "invalid-batch"
        );
    }

    async fn dispatch_create_part(server: &SceneServer, arguments: Value) -> CallToolResult {
        let response = server
            .dispatch(CREATE_PART, arguments.as_object().unwrap().clone())
            .await
            .unwrap();
        complete_result(response)
    }

    async fn dispatch_assemble(server: &SceneServer, arguments: Value) -> CallToolResult {
        let response = server
            .dispatch(ASSEMBLE, arguments.as_object().unwrap().clone())
            .await
            .unwrap();
        complete_result(response)
    }

    async fn dispatch_style_parts(server: &SceneServer, arguments: Value) -> CallToolResult {
        let response = server
            .dispatch(STYLE_PARTS, arguments.as_object().unwrap().clone())
            .await
            .unwrap();
        complete_result(response)
    }

    #[tokio::test]
    async fn compact_create_part_compiles_box_to_exact_native_batch() {
        let transport = Arc::new(RecordingTransport::default());
        let server = SceneServer::with_profile(transport.clone(), CatalogProfile::Compact);
        let result = dispatch_create_part(
            &server,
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
        )
        .await;
        assert_eq!(result.is_error, Some(false));
        assert_eq!(structured(&result), &json_of(SUCCESS));
        let expected = json!({
            "dslVersion": 1,
            "baseRevision": 7,
            "commands": [
                {
                    "type": "add-part",
                    "primitive": "box",
                    "position": { "x": 1.0, "y": 0.5, "z": -2.0 },
                    "partId": "crate-1",
                    "rotation": { "x": 0.0, "y": 0.0, "z": 0.0, "w": 1.0 },
                    "name": "Crate",
                    "baseColor": [200, 150, 60, 255],
                    "parentGroupId": "group-cargo"
                },
                {
                    "type": "set-dimensions",
                    "partId": "crate-1",
                    "dimensions": { "x": 1.2, "y": 0.8, "z": 1.0 }
                }
            ]
        });
        assert_eq!(
            transport.batch.lock().unwrap().as_ref(),
            Some(&expected),
            "create_part compiles to add-part plus set-dimensions"
        );
    }

    #[tokio::test]
    async fn compact_create_part_uses_native_extents_and_rgba() {
        let transport = Arc::new(RecordingTransport::default());
        let server = SceneServer::with_profile(transport.clone(), CatalogProfile::Compact);
        let result = dispatch_create_part(
            &server,
            json!({
                "baseRevision": 3,
                "partId": "vehicle-body",
                "primitive": "car-body",
                "dimensions": { "x": 1.6, "y": 1.34, "z": 2.92 },
                "color": [10, 20, 30, 255]
            }),
        )
        .await;
        assert_eq!(result.is_error, Some(false));
        let expected = json!({
            "dslVersion": 1,
            "baseRevision": 3,
            "commands": [
                {
                    "type": "add-part",
                    "primitive": "car-body",
                    "position": { "x": 0.0, "y": 0.0, "z": 0.0 },
                    "partId": "vehicle-body",
                    "baseColor": [10, 20, 30, 255]
                },
                {
                    "type": "set-dimensions",
                    "partId": "vehicle-body",
                    "dimensions": { "x": 1.6, "y": 1.34, "z": 2.92 }
                }
            ]
        });
        assert_eq!(transport.batch.lock().unwrap().as_ref(), Some(&expected));

        // Flat plane succeeds when only its nonzero native axes are sized.
        let plane_transport = Arc::new(RecordingTransport::default());
        let plane_server =
            SceneServer::with_profile(plane_transport.clone(), CatalogProfile::Compact);
        let plane = dispatch_create_part(
            &plane_server,
            json!({
                "baseRevision": 3,
                "partId": "ground-plane",
                "primitive": "plane",
                "dimensions": { "x": 2, "y": 1, "z": 2 }
            }),
        )
        .await;
        let plane_text = text_of(&plane);
        assert_eq!(plane.is_error, Some(true));
        let plane_structured = structured(&plane);
        assert_eq!(plane_structured["code"], "invalid-arguments");
        assert_eq!(plane_structured["details"]["path"], "dimensions.y");
        assert!(plane_structured["details"]["guidance"]
            .as_str()
            .unwrap()
            .contains("zero native extent"));
        assert!(!plane_text.contains("1.23456"));
        assert!(plane_transport.batch.lock().unwrap().is_none());

        let flat_ok_transport = Arc::new(RecordingTransport::default());
        let flat_ok_server =
            SceneServer::with_profile(flat_ok_transport.clone(), CatalogProfile::Compact);
        let flat_ok = dispatch_create_part(
            &flat_ok_server,
            json!({
                "baseRevision": 3,
                "partId": "ground-plane",
                "primitive": "plane",
                "dimensions": { "x": 2, "z": 2 }
            }),
        )
        .await;
        assert_eq!(flat_ok.is_error, Some(false));
        let forwarded = flat_ok_transport.batch.lock().unwrap().clone().unwrap();
        assert_eq!(
            forwarded["commands"][1]["dimensions"],
            json!({ "x": 2.0, "z": 2.0 })
        );
    }

    #[tokio::test]
    async fn compact_create_part_rotated_child_uses_explicit_euler_order() {
        let transport = Arc::new(RecordingTransport::default());
        let server = SceneServer::with_profile(transport.clone(), CatalogProfile::Compact);
        let result = dispatch_create_part(
            &server,
            json!({
                "baseRevision": 7,
                "partId": "roof-child",
                "primitive": "wedge",
                "dimensions": { "x": 2, "y": 1, "z": 3 },
                "position": { "x": 0.5, "y": 1, "z": -0.25 },
                "parentGroupId": "group-building",
                "rotationDegrees": { "x": 0, "y": 90, "z": 0 },
                "rotationOrder": "XYZ"
            }),
        )
        .await;
        assert_eq!(result.is_error, Some(false));
        let forwarded = transport.batch.lock().unwrap().clone().unwrap();
        assert_eq!(forwarded["baseRevision"], 7);
        assert_eq!(forwarded["commands"][0]["type"], "add-part");
        assert_eq!(forwarded["commands"][0]["partId"], "roof-child");
        assert_eq!(forwarded["commands"][0]["primitive"], "wedge");
        assert_eq!(forwarded["commands"][0]["parentGroupId"], "group-building");
        assert_eq!(
            forwarded["commands"][0]["position"],
            json!({ "x": 0.5, "y": 1.0, "z": -0.25 })
        );
        let rotation = forwarded["commands"][0]["rotation"].as_object().unwrap();
        let y = rotation["y"].as_f64().unwrap();
        let w = rotation["w"].as_f64().unwrap();
        assert!((y - std::f64::consts::FRAC_1_SQRT_2).abs() < 1e-12);
        assert!((w - std::f64::consts::FRAC_1_SQRT_2).abs() < 1e-12);
        assert!(rotation["x"].as_f64().unwrap().abs() < 1e-12);
        assert!(rotation["z"].as_f64().unwrap().abs() < 1e-12);
        assert_eq!(
            forwarded["commands"][1],
            json!({
                "type": "set-dimensions",
                "partId": "roof-child",
                "dimensions": { "x": 2.0, "y": 1.0, "z": 3.0 }
            })
        );

        // Every advertised order yields a finite unit quaternion.
        for order in ["XYZ", "XZY", "YXZ", "YZX", "ZXY", "ZYX"] {
            let quaternion = compact_adapter::euler_degrees_to_quaternion(
                [10.0, 20.0, 30.0],
                order,
                "rotationDegrees",
                "guidance",
            )
            .unwrap();
            let norm = (quaternion[0] * quaternion[0]
                + quaternion[1] * quaternion[1]
                + quaternion[2] * quaternion[2]
                + quaternion[3] * quaternion[3])
                .sqrt();
            assert!((norm - 1.0).abs() < 1e-12, "{order} norm {norm}");
        }
    }

    #[tokio::test]
    async fn compact_create_part_rejects_invalid_arguments_without_forwarding() {
        let transport = Arc::new(RecordingTransport::default());
        let server = SceneServer::with_profile(transport.clone(), CatalogProfile::Compact);
        let cases = [
            (
                json!({
                    "baseRevision": 7,
                    "partId": "part-plane",
                    "primitive": "plane",
                    "dimensions": { "x": 2, "y": 1.23456, "z": 2 }
                }),
                "dimensions.y",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "partId": "part-zero",
                    "primitive": "box",
                    "dimensions": { "x": 0 }
                }),
                "dimensions.x",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "partId": "part-empty",
                    "primitive": "box",
                    "dimensions": {}
                }),
                "dimensions",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "partId": "part-unknown-dim",
                    "primitive": "box",
                    "dimensions": { "x": 1, "w": 2 }
                }),
                "dimensions",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "partId": "secret-id",
                    "primitive": "secret-primitive",
                    "dimensions": { "x": 1 }
                }),
                "primitive",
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
                    "partId": "part-rot",
                    "primitive": "box",
                    "dimensions": { "x": 1 },
                    "rotationOrder": "XYZ"
                }),
                "rotationOrder",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "partId": "part-rot",
                    "primitive": "box",
                    "dimensions": { "x": 1 },
                    "rotationDegrees": { "x": 0, "y": 45, "z": 0 },
                    "rotationOrder": "ABC"
                }),
                "rotationOrder",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "partId": "part-color",
                    "primitive": "box",
                    "dimensions": { "x": 1 },
                    "color": "#12345"
                }),
                "color",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "partId": "bad id!",
                    "primitive": "box",
                    "dimensions": { "x": 1 }
                }),
                "partId",
            ),
            (
                json!({
                    "baseRevision": -1,
                    "partId": "part-rev",
                    "primitive": "box",
                    "dimensions": { "x": 1 }
                }),
                "baseRevision",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "partId": "part-name",
                    "primitive": "box",
                    "dimensions": { "x": 1 },
                    "name": "   "
                }),
                "name",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "partId": "part-extra",
                    "primitive": "box",
                    "dimensions": { "x": 1 },
                    "secret-field": "secret-value"
                }),
                "arguments",
            ),
        ];
        for (arguments, path) in cases {
            let result = dispatch_create_part(&server, arguments.clone()).await;
            assert_eq!(result.is_error, Some(true), "{arguments}");
            let value = structured(&result);
            assert_eq!(value["code"], "invalid-arguments", "{arguments}");
            assert_eq!(value["details"]["path"], path, "{arguments}");
            let text = text_of(&result);
            assert!(!text.contains("secret"), "no input echo in {text}");
            assert!(!text.contains("1.23456"), "no input echo in {text}");
        }
        assert!(
            transport.batch.lock().unwrap().is_none(),
            "pre-apply rejections never forward a batch"
        );
    }

    #[tokio::test]
    async fn compact_create_part_forwards_native_validation_failure_unchanged() {
        let transport = Arc::new(RecordingTransport::default());
        let duplicate = json!({
            "ok": false,
            "code": "invalid-batch",
            "revision": 7,
            "issues": [{
                "code": "duplicate-id",
                "path": "commands[0].partId",
                "commandIndex": 0,
                "field": "partId",
                "message": "duplicate id \"taken\""
            }]
        });
        *transport.reply.lock().unwrap() = Some(duplicate.clone());
        let server = SceneServer::with_profile(transport.clone(), CatalogProfile::Compact);
        let result = dispatch_create_part(
            &server,
            json!({
                "baseRevision": 7,
                "partId": "taken",
                "primitive": "box",
                "dimensions": { "x": 1 }
            }),
        )
        .await;
        assert_eq!(result.is_error, Some(true));
        assert_eq!(structured(&result), &duplicate);
        assert_eq!(text_of(&result), compact_json(&duplicate));
        let forwarded = transport.batch.lock().unwrap().clone().unwrap();
        assert_eq!(forwarded["commands"][0]["partId"], "taken");

        *transport.reply.lock().unwrap() = Some(json_of(STALE));
        let stale = dispatch_create_part(
            &server,
            json!({
                "baseRevision": 7,
                "partId": "fresh",
                "primitive": "box",
                "dimensions": { "x": 1 }
            }),
        )
        .await;
        assert_eq!(stale.is_error, Some(true));
        let stale_value = structured(&stale);
        assert_eq!(stale_value["code"], "stale-revision");
        assert_eq!(stale_value["path"], "baseRevision");
        assert!(stale_value["guidance"]
            .as_str()
            .unwrap()
            .contains("inspect_scene"));
    }

    #[tokio::test]
    async fn compact_create_part_compiles_placement_into_same_atomic_batch() {
        let transport = Arc::new(RecordingTransport::default());
        let server = SceneServer::with_profile(transport.clone(), CatalogProfile::Compact);
        let result = dispatch_create_part(
            &server,
            json!({
                "baseRevision": 7,
                "partId": "roof-1",
                "primitive": "box",
                "dimensions": { "x": 2, "y": 1, "z": 2 },
                "color": "#884422",
                "placement": {
                    "relativeTo": "building-1",
                    "face": "top"
                }
            }),
        )
        .await;
        assert_eq!(result.is_error, Some(false));
        assert_eq!(structured(&result), &json_of(SUCCESS));
        let expected = json!({
            "dslVersion": 1,
            "baseRevision": 7,
            "commands": [
                {
                    "type": "add-part",
                    "primitive": "box",
                    "position": { "x": 0.0, "y": 0.0, "z": 0.0 },
                    "partId": "roof-1",
                    "baseColor": [136, 68, 34, 255]
                },
                {
                    "type": "set-dimensions",
                    "partId": "roof-1",
                    "dimensions": { "x": 2.0, "y": 1.0, "z": 2.0 }
                },
                {
                    "type": "place-on-face",
                    "nodeId": "roof-1",
                    "faceRef": { "partId": "building-1", "name": "top" }
                },
                {
                    "type": "align-parts",
                    "partIds": ["roof-1", "building-1"],
                    "anchorId": "building-1",
                    "axis": "x"
                },
                {
                    "type": "align-parts",
                    "partIds": ["roof-1", "building-1"],
                    "anchorId": "building-1",
                    "axis": "z"
                }
            ]
        });
        assert_eq!(
            transport.batch.lock().unwrap().as_ref(),
            Some(&expected),
            "placement resolves the new part id inside the creation batch"
        );
    }

    #[tokio::test]
    async fn compact_assemble_compiles_side_alias_align_and_clearance() {
        let transport = Arc::new(RecordingTransport::default());
        let server = SceneServer::with_profile(transport.clone(), CatalogProfile::Compact);
        let result = dispatch_assemble(
            &server,
            json!({
                "baseRevision": 3,
                "partId": "cap-1",
                "placement": {
                    "relativeTo": "building-1",
                    "side": "on-top",
                    "align": ["x", "z"],
                    "gap": 0.25,
                    "axis": { "x": 0, "y": -1, "z": 0 }
                }
            }),
        )
        .await;
        assert_eq!(result.is_error, Some(false));
        assert_eq!(structured(&result), &json_of(SUCCESS));
        let expected = json!({
            "dslVersion": 1,
            "baseRevision": 3,
            "commands": [
                {
                    "type": "place-on-face",
                    "nodeId": "cap-1",
                    "faceRef": { "partId": "building-1", "name": "top" },
                    "gap": 0.25,
                    "axis": { "x": 0.0, "y": -1.0, "z": 0.0 }
                },
                {
                    "type": "align-parts",
                    "partIds": ["cap-1", "building-1"],
                    "anchorId": "building-1",
                    "axis": "x"
                },
                {
                    "type": "align-parts",
                    "partIds": ["cap-1", "building-1"],
                    "anchorId": "building-1",
                    "axis": "z"
                }
            ]
        });
        assert_eq!(transport.batch.lock().unwrap().as_ref(), Some(&expected));

        // Anchor-only placement compiles to align commands without a face move.
        let anchor = dispatch_assemble(
            &server,
            json!({
                "baseRevision": 3,
                "partId": "cap-1",
                "placement": { "relativeTo": "building-1", "align": ["y"] }
            }),
        )
        .await;
        assert_eq!(anchor.is_error, Some(false));
        assert_eq!(
            transport.batch.lock().unwrap().as_ref(),
            Some(&json!({
                "dslVersion": 1,
                "baseRevision": 3,
                "commands": [{
                    "type": "align-parts",
                    "partIds": ["cap-1", "building-1"],
                    "anchorId": "building-1",
                    "axis": "y"
                }]
            }))
        );
    }

    #[tokio::test]
    async fn compact_placement_rejects_ambiguous_or_overconstrained_arguments_without_forwarding() {
        let transport = Arc::new(RecordingTransport::default());
        let server = SceneServer::with_profile(transport.clone(), CatalogProfile::Compact);
        let create_cases = [
            (
                json!({
                    "baseRevision": 7,
                    "partId": "roof",
                    "primitive": "box",
                    "dimensions": { "x": 1 },
                    "position": { "x": 999.5, "y": 0, "z": 0 },
                    "placement": { "relativeTo": "building" }
                }),
                "placement",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "partId": "roof",
                    "primitive": "box",
                    "dimensions": { "x": 1 },
                    "rotationDegrees": { "x": 0, "y": 15, "z": 0 },
                    "rotationOrder": "XYZ",
                    "placement": { "relativeTo": "building", "face": "top" }
                }),
                "placement",
            ),
        ];
        for (arguments, path) in create_cases {
            let result = dispatch_create_part(&server, arguments).await;
            assert_eq!(result.is_error, Some(true));
            let value = structured(&result);
            assert_eq!(value["code"], "invalid-arguments");
            assert_eq!(value["details"]["path"], path);
            assert!(!text_of(&result).contains("999.5"));
        }
        let assemble_cases = [
            (
                json!({
                    "baseRevision": 7,
                    "partId": "cap",
                    "placement": {
                        "relativeTo": "building",
                        "face": "top",
                        "side": "on-top"
                    }
                }),
                "placement",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "partId": "cap",
                    "placement": {
                        "relativeTo": "building",
                        "face": "top",
                        "align": ["x", "y", "z"]
                    }
                }),
                "placement.align",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "partId": "cap",
                    "placement": {
                        "relativeTo": "building",
                        "align": ["x"],
                        "gap": 0.5
                    }
                }),
                "placement.gap",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "partId": "cap",
                    "placement": { "relativeTo": "building" }
                }),
                "placement",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "partId": "cap",
                    "placement": {
                        "relativeTo": "building",
                        "side": "on-sideways"
                    }
                }),
                "placement.side",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "partId": "cap",
                    "placement": {
                        "relativeTo": "building",
                        "face": "top",
                        "gap": -1
                    }
                }),
                "placement.gap",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "partId": "cap",
                    "placement": {
                        "relativeTo": "building",
                        "face": "top",
                        "axis": { "x": 0, "y": 0, "z": 0 }
                    }
                }),
                "placement.axis",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "partId": "cap",
                    "placement": {
                        "relativeTo": "building",
                        "face": "top",
                        "secret": "token"
                    }
                }),
                "placement",
            ),
        ];
        for (arguments, path) in assemble_cases {
            let result = dispatch_assemble(&server, arguments).await;
            assert_eq!(result.is_error, Some(true));
            let value = structured(&result);
            assert_eq!(value["code"], "invalid-arguments", "{value}");
            assert_eq!(value["details"]["path"], path);
            assert!(!text_of(&result).contains("token"));
        }
        assert!(
            transport.batch.lock().unwrap().is_none(),
            "pre-apply rejections never forward a batch"
        );
    }

    async fn compact_style_parts_compiles_color_and_material_batches() {
        let transport = Arc::new(RecordingTransport::default());
        let server = SceneServer::with_profile(transport.clone(), CatalogProfile::Compact);
        let result = dispatch_style_parts(
            &server,
            json!({
                "baseRevision": 7,
                "style": "color",
                "partIds": ["crate-1", "crate-2"],
                "color": "#c8963c"
            }),
        )
        .await;
        assert_eq!(result.is_error, Some(false));
        let expected_batch = json!({
            "dslVersion": 1,
            "baseRevision": 7,
            "commands": [
                {"type": "set-part", "partId": "crate-1", "baseColor": [200, 150, 60, 255]},
                {"type": "set-part", "partId": "crate-2", "baseColor": [200, 150, 60, 255]}
            ]
        });
        assert_eq!(
            transport.batch.lock().unwrap().as_ref(),
            Some(&expected_batch)
        );
        let value = structured(&result);
        assert_eq!(value["style"]["kind"], "color");
        assert_eq!(value["style"]["commands"], 2);
        assert_eq!(value["style"]["counts"], json!({"parts": 3, "faces": 1}));
        assert_eq!(text_of(&result), compact_json(value));

        let group_transport = Arc::new(RecordingTransport::default());
        let group_server =
            SceneServer::with_profile(group_transport.clone(), CatalogProfile::Compact);
        let group = dispatch_style_parts(
            &group_server,
            json!({
                "baseRevision": 7,
                "style": "color",
                "groupId": "group-cargo",
                "includeDescendants": true,
                "color": [10, 20, 30, 255]
            }),
        )
        .await;
        assert_eq!(group.is_error, Some(false));
        assert_eq!(
            group_transport.batch.lock().unwrap().as_ref(),
            Some(&json!({
                "dslVersion": 1,
                "baseRevision": 7,
                "commands": [{
                    "type": "recolor-faces",
                    "selector": {"groupId": "group-cargo", "includeDescendants": true},
                    "color": [10, 20, 30, 255]
                }]
            }))
        );

        let face_ref_transport = Arc::new(RecordingTransport::default());
        let face_ref_server =
            SceneServer::with_profile(face_ref_transport.clone(), CatalogProfile::Compact);
        let face_ref = dispatch_style_parts(
            &face_ref_server,
            json!({
                "baseRevision": 7,
                "style": "color",
                "faceRefs": [{"partId": "crate-1", "name": "front"}],
                "color": "#ffffff"
            }),
        )
        .await;
        assert_eq!(face_ref.is_error, Some(false));
        assert_eq!(
            face_ref_transport.batch.lock().unwrap().as_ref(),
            Some(&json!({
                "dslVersion": 1,
                "baseRevision": 7,
                "commands": [
                    {
                        "type": "make-face-paintable",
                        "faceRef": {"partId": "crate-1", "name": "front"}
                    },
                    {
                        "type": "fill-face",
                        "faceRef": {"partId": "crate-1", "name": "front"},
                        "color": [255, 255, 255, 255]
                    }
                ]
            }))
        );

        // Named material create + assignment on repeated explicit parts.
        let material_transport = Arc::new(RecordingTransport::default());
        let material_server =
            SceneServer::with_profile(material_transport.clone(), CatalogProfile::Compact);
        let created = dispatch_style_parts(
            &material_server,
            json!({
                "baseRevision": 7,
                "style": "material",
                "materialAction": "create",
                "materialId": "mat-trim",
                "materialName": "Trim",
                "color": "#2d3138",
                "partIds": ["crate-1", "crate-2"]
            }),
        )
        .await;
        assert_eq!(created.is_error, Some(false));
        assert_eq!(
            material_transport.batch.lock().unwrap().as_ref(),
            Some(&json!({
                "dslVersion": 1,
                "baseRevision": 7,
                "commands": [
                    {
                        "type": "create-material",
                        "materialId": "mat-trim",
                        "name": "Trim",
                        "color": [45, 49, 56, 255]
                    },
                    {
                        "type": "assign-material",
                        "selector": {"partId": "crate-1"},
                        "materialId": "mat-trim"
                    },
                    {
                        "type": "assign-material",
                        "selector": {"partId": "crate-2"},
                        "materialId": "mat-trim"
                    }
                ]
            }))
        );
        let created_value = structured(&created);
        assert_eq!(created_value["style"]["kind"], "material");
        assert_eq!(created_value["style"]["commands"], 3);

        // Named material reuse assigns without creating or updating.
        let reuse_transport = Arc::new(RecordingTransport::default());
        let reuse_server =
            SceneServer::with_profile(reuse_transport.clone(), CatalogProfile::Compact);
        let reused = dispatch_style_parts(
            &reuse_server,
            json!({
                "baseRevision": 7,
                "style": "material",
                "materialId": "mat-trim",
                "partIds": ["crate-3"]
            }),
        )
        .await;
        assert_eq!(reused.is_error, Some(false));
        assert_eq!(
            reuse_transport.batch.lock().unwrap().as_ref(),
            Some(&json!({
                "dslVersion": 1,
                "baseRevision": 7,
                "commands": [{
                    "type": "assign-material",
                    "selector": {"partId": "crate-3"},
                    "materialId": "mat-trim"
                }]
            }))
        );

        // Material update patches then assigns named faces by stored ids.
        let update_transport = Arc::new(RecordingTransport::default());
        let update_server =
            SceneServer::with_profile(update_transport.clone(), CatalogProfile::Compact);
        let updated = dispatch_style_parts(
            &update_server,
            json!({
                "baseRevision": 7,
                "style": "material",
                "materialAction": "update",
                "materialId": "mat-trim",
                "materialName": "Trim Paint",
                "color": [90, 100, 110, 255],
                "faceIds": ["crate-1-face-front"]
            }),
        )
        .await;
        assert_eq!(updated.is_error, Some(false));
        assert_eq!(
            update_transport.batch.lock().unwrap().as_ref(),
            Some(&json!({
                "dslVersion": 1,
                "baseRevision": 7,
                "commands": [
                    {
                        "type": "update-material",
                        "materialId": "mat-trim",
                        "name": "Trim Paint",
                        "color": [90, 100, 110, 255]
                    },
                    {
                        "type": "assign-material",
                        "selector": {"faceIds": ["crate-1-face-front"]},
                        "materialId": "mat-trim"
                    }
                ]
            }))
        );
    }

    #[tokio::test]
    async fn compact_style_parts_compiles_mapped_paint_and_detail_batches() {
        // Stripes on initially unmapped faceIds plan make-face-paintable first.
        let stripe_transport = Arc::new(RecordingTransport::default());
        let stripe_server =
            SceneServer::with_profile(stripe_transport.clone(), CatalogProfile::Compact);
        let stripes = dispatch_style_parts(
            &stripe_server,
            json!({
                "baseRevision": 7,
                "style": "stripes",
                "faceIds": ["crate-1-face-front"],
                "palette": ["#c8963c", [45, 49, 56, 255]],
                "direction": {"x": 0, "y": 1, "z": 0},
                "period": 0.5
            }),
        )
        .await;
        assert_eq!(stripes.is_error, Some(false));
        assert_eq!(
            stripe_transport.batch.lock().unwrap().as_ref(),
            Some(&json!({
                "dslVersion": 1,
                "baseRevision": 7,
                "commands": [
                    {"type": "make-face-paintable", "faceId": "crate-1-face-front"},
                    {
                        "type": "paint-stripes",
                        "selector": {"faceIds": ["crate-1-face-front"]},
                        "direction": {"x": 0.0, "y": 1.0, "z": 0.0},
                        "colors": [[200, 150, 60, 255], [45, 49, 56, 255]],
                        "period": 0.5
                    }
                ]
            }))
        );

        let gradient_transport = Arc::new(RecordingTransport::default());
        let gradient_server =
            SceneServer::with_profile(gradient_transport.clone(), CatalogProfile::Compact);
        let gradient = dispatch_style_parts(
            &gradient_server,
            json!({
                "baseRevision": 7,
                "style": "gradient",
                "faceIds": ["crate-1-face-front", "crate-1-face-top"],
                "palette": ["#000000", "#ffffff"]
            }),
        )
        .await;
        assert_eq!(gradient.is_error, Some(false));
        assert_eq!(
            gradient_transport.batch.lock().unwrap().as_ref(),
            Some(&json!({
                "dslVersion": 1,
                "baseRevision": 7,
                "commands": [
                    {"type": "make-face-paintable", "faceId": "crate-1-face-front"},
                    {"type": "make-face-paintable", "faceId": "crate-1-face-top"},
                    {
                        "type": "paint-gradient",
                        "selector": {"faceIds": ["crate-1-face-front", "crate-1-face-top"]},
                        "direction": {"x": 1.0, "y": 0.0, "z": 0.0},
                        "stops": [
                            {"offset": 0.0, "color": [0, 0, 0, 255]},
                            {"offset": 1.0, "color": [255, 255, 255, 255]}
                        ]
                    }
                ]
            }))
        );

        // Pattern with named faces maps then paints each named target.
        let pattern_transport = Arc::new(RecordingTransport::default());
        let pattern_server =
            SceneServer::with_profile(pattern_transport.clone(), CatalogProfile::Compact);
        let pattern = dispatch_style_parts(
            &pattern_server,
            json!({
                "baseRevision": 7,
                "style": "pattern",
                "faceRefs": [{"partId": "crate-1", "name": "front"}],
                "pattern": "window-grid",
                "color": "#c8963c",
                "columns": 3,
                "rows": 2
            }),
        )
        .await;
        assert_eq!(pattern.is_error, Some(false));
        assert_eq!(
            pattern_transport.batch.lock().unwrap().as_ref(),
            Some(&json!({
                "dslVersion": 1,
                "baseRevision": 7,
                "commands": [
                    {
                        "type": "make-face-paintable",
                        "faceRef": {"partId": "crate-1", "name": "front"}
                    },
                    {
                        "type": "paint-pattern",
                        "faceRef": {"partId": "crate-1", "name": "front"},
                        "pattern": "window-grid",
                        "color": [200, 150, 60, 255],
                        "columns": 3,
                        "rows": 2
                    }
                ]
            }))
        );

        let panels_transport = Arc::new(RecordingTransport::default());
        let panels_server =
            SceneServer::with_profile(panels_transport.clone(), CatalogProfile::Compact);
        let panels = dispatch_style_parts(
            &panels_server,
            json!({
                "baseRevision": 7,
                "style": "panels",
                "faceIds": ["crate-1-face-front"],
                "palette": ["#a0a0a0", "#404040"],
                "seed": 19,
                "density": 0.5,
                "pitch": 16
            }),
        )
        .await;
        assert_eq!(panels.is_error, Some(false));
        assert_eq!(
            panels_transport.batch.lock().unwrap().as_ref(),
            Some(&json!({
                "dslVersion": 1,
                "baseRevision": 7,
                "commands": [
                    {"type": "make-face-paintable", "faceId": "crate-1-face-front"},
                    {
                        "type": "industrial-panels",
                        "selector": {"faceIds": ["crate-1-face-front"]},
                        "seed": 19,
                        "density": 0.5,
                        "palette": [[160, 160, 160, 255], [64, 64, 64, 255]],
                        "pitch": 16
                    }
                ]
            }))
        );

        let detail_transport = Arc::new(RecordingTransport::default());
        let detail_server =
            SceneServer::with_profile(detail_transport.clone(), CatalogProfile::Compact);
        let detail = dispatch_style_parts(
            &detail_server,
            json!({
                "baseRevision": 7,
                "style": "detail",
                "faceIds": ["crate-1-face-front"],
                "preset": "vent",
                "outputGroupId": "detail-group",
                "idPrefix": "detail",
                "seed": 19,
                "density": 0.12,
                "maxCount": 8,
                "scale": 1,
                "clearance": 0.1,
                "color": "#c8963c"
            }),
        )
        .await;
        assert_eq!(detail.is_error, Some(false));
        assert_eq!(
            detail_transport.batch.lock().unwrap().as_ref(),
            Some(&json!({
                "dslVersion": 1,
                "baseRevision": 7,
                "commands": [{
                    "type": "detail-preset",
                    "preset": "vent",
                    "groupId": "detail-group",
                    "idPrefix": "detail",
                    "seed": 19,
                    "density": 0.12,
                    "maxCount": 8,
                    "scale": 1.0,
                    "clearance": 0.1,
                    "baseColor": [200, 150, 60, 255],
                    "faceIds": ["crate-1-face-front"]
                }]
            }))
        );
    }

    #[tokio::test]
    async fn compact_style_parts_rejects_invalid_arguments_without_forwarding() {
        let transport = Arc::new(RecordingTransport::default());
        let server = SceneServer::with_profile(transport.clone(), CatalogProfile::Compact);
        let too_many: Vec<String> = (0..33).map(|index| format!("face-{index}")).collect();
        let cases = [
            (
                json!({"baseRevision": 7, "style": "color", "color": "#ffffff"}),
                "target",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "style": "color",
                    "partIds": ["crate-1"],
                    "faceIds": ["crate-1-face-front"],
                    "color": "#ffffff"
                }),
                "target",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "style": "color",
                    "partIds": ["crate-1"],
                    "includeDescendants": true,
                    "color": "#ffffff"
                }),
                "includeDescendants",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "style": "secret-style",
                    "partIds": ["crate-1"]
                }),
                "style",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "style": "color",
                    "partIds": ["crate-1"],
                    "color": "not-a-colour-secret"
                }),
                "color",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "style": "stripes",
                    "faceIds": too_many,
                    "palette": ["#000000", "#ffffff"],
                    "period": 0.5
                }),
                "faceIds",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "style": "stripes",
                    "faceIds": ["crate-1-face-front"],
                    "palette": ["#000000"],
                    "period": 0.5
                }),
                "palette",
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
                    "style": "gradient",
                    "partIds": ["crate-1"],
                    "palette": ["#000000", "#ffffff"]
                }),
                "target",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "style": "material",
                    "materialId": "mat-trim",
                    "materialName": "Trim",
                    "partIds": ["crate-1"]
                }),
                "materialAction",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "style": "material",
                    "materialAction": "create",
                    "materialId": "mat-trim",
                    "color": "#ffffff",
                    "partIds": ["crate-1"]
                }),
                "materialName",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "style": "material",
                    "materialId": "mat-trim",
                    "faceRefs": [{"partId": "crate-1", "name": "front"}]
                }),
                "faceRefs",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "style": "pattern",
                    "faceIds": ["crate-1-face-front"],
                    "pattern": "secret-pattern",
                    "color": "#ffffff"
                }),
                "pattern",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "style": "detail",
                    "partIds": ["crate-1"],
                    "preset": "vent",
                    "outputGroupId": "detail-group",
                    "idPrefix": "detail",
                    "seed": 1,
                    "density": 0
                }),
                "density",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "style": "detail",
                    "faceRefs": [{"partId": "crate-1", "name": "front"}],
                    "preset": "vent",
                    "outputGroupId": "detail-group",
                    "idPrefix": "detail",
                    "seed": 1,
                    "density": 0.5
                }),
                "faceRefs",
            ),
            (
                json!({
                    "baseRevision": -1,
                    "style": "color",
                    "partIds": ["crate-1"],
                    "color": "#ffffff"
                }),
                "baseRevision",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "style": "color",
                    "partIds": ["crate-1"],
                    "color": "#ffffff",
                    "secret-field": "secret-value"
                }),
                "arguments",
            ),
        ];
        for (arguments, path) in cases {
            let result = dispatch_style_parts(&server, arguments.clone()).await;
            assert_eq!(result.is_error, Some(true), "{arguments}");
            let value = structured(&result);
            assert_eq!(value["code"], "invalid-arguments", "{arguments}");
            assert_eq!(value["details"]["path"], path, "{arguments}");
            let text = text_of(&result);
            assert!(!text.contains("secret"), "no input echo in {text}");
        }
        assert!(
            transport.batch.lock().unwrap().is_none(),
            "pre-apply rejections never forward a batch"
        );
    }

    #[tokio::test]
    async fn compact_style_parts_forwards_native_validation_failure_unchanged() {
        let transport = Arc::new(RecordingTransport::default());
        let locked = json!({
            "ok": false,
            "code": "invalid-batch",
            "revision": 7,
            "issues": [{
                "code": "part-locked",
                "path": "commands[0].partId",
                "commandIndex": 0,
                "field": "partId",
                "message": "part \"crate-1\" is locked"
            }]
        });
        *transport.reply.lock().unwrap() = Some(locked.clone());
        let server = SceneServer::with_profile(transport.clone(), CatalogProfile::Compact);
        let result = dispatch_style_parts(
            &server,
            json!({
                "baseRevision": 7,
                "style": "color",
                "partIds": ["crate-1"],
                "color": "#ffffff"
            }),
        )
        .await;
        assert_eq!(result.is_error, Some(true));
        assert_eq!(structured(&result), &locked);
        assert_eq!(text_of(&result), compact_json(&locked));
        let forwarded = transport.batch.lock().unwrap().clone().unwrap();
        assert_eq!(forwarded["commands"][0]["partId"], "crate-1");

        *transport.reply.lock().unwrap() = Some(json_of(STALE));
        let stale = dispatch_style_parts(
            &server,
            json!({
                "baseRevision": 7,
                "style": "color",
                "partIds": ["crate-1"],
                "color": "#ffffff"
            }),
        )
        .await;
        assert_eq!(stale.is_error, Some(true));
        let stale_value = structured(&stale);
        assert_eq!(stale_value["code"], "stale-revision");
        assert_eq!(stale_value["path"], "baseRevision");
        assert!(stale_value["guidance"]
            .as_str()
            .unwrap()
            .contains("inspect_scene"));
        assert!(stale_value.get("style").is_none());
    }

    #[tokio::test]
    async fn compact_only_create_part_and_assemble_are_hidden_from_full_dispatch() {
        let transport = Arc::new(RecordingTransport::default());
        let server = SceneServer::with_profile(transport.clone(), CatalogProfile::Full);
        let create = server
            .dispatch(
                CREATE_PART,
                json!({
                    "baseRevision": 7,
                    "partId": "part-box",
                    "primitive": "box",
                    "dimensions": { "x": 1 }
                })
                .as_object()
                .unwrap()
                .clone(),
            )
            .await
            .unwrap_err();
        assert!(create.message.contains("unknown tool"));
        let assemble = server
            .dispatch(
                ASSEMBLE,
                json!({
                    "baseRevision": 7,
                    "partId": "cap",
                    "placement": { "relativeTo": "building", "align": ["x"] }
                })
                .as_object()
                .unwrap()
                .clone(),
            )
            .await
            .unwrap_err();
        assert!(assemble.message.contains("unknown tool"));
        let style_parts = server
            .dispatch(
                STYLE_PARTS,
                json!({
                    "baseRevision": 7,
                    "style": "color",
                    "partIds": ["part-1"],
                    "color": [255, 255, 255, 255]
                })
                .as_object()
                .unwrap()
                .clone(),
            )
            .await
            .unwrap_err();
        assert!(style_parts.message.contains("unknown tool"));
        assert!(transport.batch.lock().unwrap().is_none());
    }

    #[tokio::test]
    async fn compact_assemble_compiles_attach_fit_connect_and_mirror_modes() {
        let transport = Arc::new(RecordingTransport::default());
        let server = SceneServer::with_profile(transport.clone(), CatalogProfile::Compact);

        // Legacy placement still compiles exactly as before (no compact result).
        let placement = dispatch_assemble(
            &server,
            json!({
                "baseRevision": 3,
                "partId": "cap-1",
                "placement": { "relativeTo": "building-1", "face": "top" }
            }),
        )
        .await;
        assert_eq!(placement.is_error, Some(false));
        let forwarded = transport.batch.lock().unwrap().clone().unwrap();
        assert!(forwarded.get("includeCompactResult").is_none());
        assert_eq!(forwarded["commands"][0]["type"], "place-on-face");

        // Explicit placement mode matches the legacy request shape.
        let explicit = dispatch_assemble(
            &server,
            json!({
                "baseRevision": 3,
                "mode": "placement",
                "partId": "cap-1",
                "placement": { "relativeTo": "building-1", "align": ["y"] }
            }),
        )
        .await;
        assert_eq!(explicit.is_error, Some(false));
        let forwarded = transport.batch.lock().unwrap().clone().unwrap();
        assert_eq!(
            forwarded,
            json!({
                "dslVersion": 1,
                "baseRevision": 3,
                "commands": [{
                    "type": "align-parts",
                    "partIds": ["cap-1", "building-1"],
                    "anchorId": "building-1",
                    "axis": "y"
                }]
            })
        );

        // Attach without offset defaults to placement-preserving reparent.
        let attach = dispatch_assemble(
            &server,
            json!({
                "baseRevision": 3,
                "mode": "attach",
                "nodeId": "part-antenna",
                "parentGroupId": "group-hull"
            }),
        )
        .await;
        assert_eq!(attach.is_error, Some(false));
        assert_eq!(
            transport.batch.lock().unwrap().as_ref(),
            Some(&json!({
                "dslVersion": 1,
                "baseRevision": 3,
                "commands": [{
                    "type": "reparent-node",
                    "nodeId": "part-antenna",
                    "parentGroupId": "group-hull"
                }]
            }))
        );

        // Explicit offset or preserveWorld:false uses native attach-to-node.
        let attach_offset = dispatch_assemble(
            &server,
            json!({
                "baseRevision": 3,
                "mode": "attach",
                "nodeId": "part-antenna",
                "parentGroupId": "group-hull",
                "offset": { "x": 1, "y": 0.5, "z": 0 }
            }),
        )
        .await;
        assert_eq!(attach_offset.is_error, Some(false));
        assert_eq!(
            transport.batch.lock().unwrap().as_ref(),
            Some(&json!({
                "dslVersion": 1,
                "baseRevision": 3,
                "commands": [{
                    "type": "attach-to-node",
                    "nodeId": "part-antenna",
                    "parentGroupId": "group-hull",
                    "offset": { "x": 1.0, "y": 0.5, "z": 0.0 }
                }]
            }))
        );
        let attach_local = dispatch_assemble(
            &server,
            json!({
                "baseRevision": 3,
                "mode": "attach",
                "nodeId": "group-pod",
                "parentGroupId": "group-hull",
                "preserveWorld": false
            }),
        )
        .await;
        assert_eq!(attach_local.is_error, Some(false));
        assert_eq!(
            transport.batch.lock().unwrap().as_ref(),
            Some(&json!({
                "dslVersion": 1,
                "baseRevision": 3,
                "commands": [{
                    "type": "attach-to-node",
                    "nodeId": "group-pod",
                    "parentGroupId": "group-hull",
                    "preserveWorld": false
                }]
            }))
        );

        // Fit a centered part between two world endpoints.
        let fit = dispatch_assemble(
            &server,
            json!({
                "baseRevision": 3,
                "mode": "fit",
                "partId": "beam-1",
                "axis": "x",
                "from": { "x": -2, "y": 1, "z": 0 },
                "to": { "x": 2, "y": 1, "z": 0 }
            }),
        )
        .await;
        assert_eq!(fit.is_error, Some(false));
        assert_eq!(
            transport.batch.lock().unwrap().as_ref(),
            Some(&json!({
                "dslVersion": 1,
                "baseRevision": 3,
                "commands": [{
                    "type": "fit-between",
                    "nodeId": "beam-1",
                    "axis": { "x": 1.0, "y": 0.0, "z": 0.0 },
                    "from": { "x": -2.0, "y": 1.0, "z": 0.0 },
                    "to": { "x": 2.0, "y": 1.0, "z": 0.0 }
                }]
            }))
        );
        let fit_signed = dispatch_assemble(
            &server,
            json!({
                "baseRevision": 3,
                "mode": "fit",
                "partId": "beam-1",
                "axis": "-z",
                "from": { "x": 0, "y": 0, "z": 0 },
                "to": { "x": 0, "y": 2, "z": 0 }
            }),
        )
        .await;
        assert_eq!(fit_signed.is_error, Some(false));
        assert_eq!(
            transport.batch.lock().unwrap().as_ref().unwrap()["commands"][0]["axis"],
            json!({ "x": 0.0, "y": 0.0, "z": -1.0 })
        );

        // Connect creates a strut with compact counts and resolved id.
        let connect = dispatch_assemble(
            &server,
            json!({
                "baseRevision": 5,
                "mode": "connect",
                "partId": "strut-1",
                "primitive": "cylinder",
                "from": { "x": 0, "y": 0, "z": 0 },
                "to": { "x": 0, "y": 3, "z": 0 },
                "size": 0.25,
                "segments": 16,
                "parentGroupId": "group-frame",
                "name": "Strut",
                "color": "#c8963c"
            }),
        )
        .await;
        assert_eq!(connect.is_error, Some(false));
        assert_eq!(
            transport.batch.lock().unwrap().as_ref(),
            Some(&json!({
                "dslVersion": 1,
                "baseRevision": 5,
                "includeCompactResult": true,
                "commands": [{
                    "type": "connect-points",
                    "primitive": "cylinder",
                    "partId": "strut-1",
                    "from": { "x": 0.0, "y": 0.0, "z": 0.0 },
                    "to": { "x": 0.0, "y": 3.0, "z": 0.0 },
                    "size": 0.25,
                    "segments": 16,
                    "parentGroupId": "group-frame",
                    "name": "Strut",
                    "baseColor": [200, 150, 60, 255]
                }]
            }))
        );

        // Mirror a group and a part through the shared native helpers.
        let mirror_group = dispatch_assemble(
            &server,
            json!({
                "baseRevision": 2,
                "mode": "mirror",
                "groupId": "group-wing",
                "axis": "x",
                "idPrefix": "mir",
                "name": "Right wing"
            }),
        )
        .await;
        assert_eq!(mirror_group.is_error, Some(false));
        let forwarded = transport.batch.lock().unwrap().clone().unwrap();
        assert_eq!(forwarded["includeCompactResult"], true);
        assert_eq!(
            forwarded["commands"][0],
            compact_adapter::mirror_group_command("group-wing", "x", "mir", Some("Right wing"))
        );
        let mirror_part = dispatch_assemble(
            &server,
            json!({
                "baseRevision": 2,
                "mode": "mirror",
                "partId": "post-1",
                "axis": "z",
                "idPrefix": "mir"
            }),
        )
        .await;
        assert_eq!(mirror_part.is_error, Some(false));
        let forwarded = transport.batch.lock().unwrap().clone().unwrap();
        assert_eq!(forwarded["includeCompactResult"], true);
        assert_eq!(
            forwarded["commands"][0],
            compact_adapter::mirror_part_command("post-1", "z", "mir", None)
        );
    }

    #[tokio::test]
    async fn compact_assemble_rejects_ambiguous_modes_cycles_and_degenerate_spans_without_forwarding(
    ) {
        let transport = Arc::new(RecordingTransport::default());
        let server = SceneServer::with_profile(transport.clone(), CatalogProfile::Compact);
        let cases = [
            (
                json!({ "baseRevision": 7, "mode": "spiral", "partId": "a" }),
                "mode",
            ),
            (
                json!({ "baseRevision": 7, "mode": 3, "partId": "a" }),
                "mode",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "nodeId": "part-antenna",
                    "parentGroupId": "group-hull"
                }),
                "arguments",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "mode": "fit",
                    "partId": "beam-1",
                    "axis": "x",
                    "from": { "x": 0, "y": 0, "z": 0 },
                    "to": { "x": 1, "y": 0, "z": 0 },
                    "placement": { "relativeTo": "building-1", "align": ["y"] }
                }),
                "placement",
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
                    "mode": "mirror",
                    "partId": "post-1",
                    "axis": "x",
                    "idPrefix": "mir",
                    "from": { "x": 0, "y": 0, "z": 0 }
                }),
                "from",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "mode": "mirror",
                    "partId": "post-1",
                    "axis": "y"
                }),
                "idPrefix",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "mode": "mirror",
                    "partId": "post-1",
                    "axis": "diagonal",
                    "idPrefix": "mir"
                }),
                "axis",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "mode": "mirror",
                    "partId": "post-1",
                    "axis": "x",
                    "idPrefix": "bad prefix"
                }),
                "idPrefix",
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
                    "mode": "attach",
                    "nodeId": "part-antenna",
                    "parentGroupId": "group-hull",
                    "preserveWorld": "yes"
                }),
                "preserveWorld",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "mode": "attach",
                    "nodeId": "part-antenna",
                    "parentGroupId": "group-hull",
                    "offset": { "x": 0, "y": 0 }
                }),
                "offset",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "mode": "attach",
                    "nodeId": "part-antenna",
                    "parentGroupId": "group-hull",
                    "secret": "token"
                }),
                "arguments",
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
                    "mode": "fit",
                    "partId": "beam-1",
                    "axis": "diagonal",
                    "from": { "x": 0, "y": 0, "z": 0 },
                    "to": { "x": 1, "y": 0, "z": 0 }
                }),
                "axis",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "mode": "fit",
                    "partId": "beam-1",
                    "axis": { "x": 1, "y": 0, "z": 0 },
                    "from": { "x": 0, "y": 0, "z": 0 },
                    "to": { "x": 1, "y": 0, "z": 0 }
                }),
                "axis",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "mode": "connect",
                    "partId": "strut-1",
                    "primitive": "box",
                    "from": { "x": 0, "y": 0, "z": 0 },
                    "to": { "x": 0, "y": 0, "z": 0 },
                    "size": 0.2
                }),
                "to",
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
                    "mode": "connect",
                    "partId": "strut-1",
                    "primitive": "cylinder",
                    "from": { "x": 0, "y": 0, "z": 0 },
                    "to": { "x": 0, "y": 2, "z": 0 },
                    "size": 0.2,
                    "segments": 12
                }),
                "segments",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "mode": "connect",
                    "partId": "strut-1",
                    "primitive": "cone",
                    "from": { "x": 0, "y": 0, "z": 0 },
                    "to": { "x": 0, "y": 2, "z": 0 },
                    "size": 0.2
                }),
                "primitive",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "mode": "connect",
                    "partId": "strut-1",
                    "primitive": "box",
                    "from": { "x": 0, "y": 0, "z": 0 },
                    "to": { "x": 0, "y": 2, "z": 0 },
                    "size": 0
                }),
                "size",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "mode": "connect",
                    "partId": "bad id",
                    "primitive": "box",
                    "from": { "x": 0, "y": 0, "z": 0 },
                    "to": { "x": 0, "y": 2, "z": 0 },
                    "size": 0.2
                }),
                "partId",
            ),
        ];
        for (arguments, path) in cases {
            let result = dispatch_assemble(&server, arguments.clone()).await;
            assert_eq!(result.is_error, Some(true), "{arguments}");
            let value = structured(&result);
            assert_eq!(value["code"], "invalid-arguments", "{arguments}");
            assert_eq!(value["details"]["path"], path, "{arguments}");
            let text = text_of(&result);
            assert!(!text.contains("secret"), "no input echo in {text}");
            assert!(!text.contains("diagonal"), "no input echo in {text}");
        }
        assert!(
            transport.batch.lock().unwrap().is_none(),
            "pre-apply rejections never forward a batch"
        );
    }

    async fn dispatch_repeat(server: &SceneServer, arguments: Value) -> CallToolResult {
        let response = server
            .dispatch(REPEAT, arguments.as_object().unwrap().clone())
            .await
            .unwrap();
        complete_result(response)
    }

    #[tokio::test]
    async fn compact_repeat_compiles_linear_row_to_exact_native_batch() {
        let transport = Arc::new(RecordingTransport::default());
        let server = SceneServer::with_profile(transport.clone(), CatalogProfile::Compact);
        let result = dispatch_repeat(
            &server,
            json!({
                "baseRevision": 7,
                "kind": "linear",
                "partId": "post-1",
                "count": 4,
                "offset": { "x": 2, "y": 0, "z": 0 },
                "idPrefix": "posts"
            }),
        )
        .await;
        assert_eq!(result.is_error, Some(false));
        assert_eq!(structured(&result), &json_of(SUCCESS));
        let expected = json!({
            "dslVersion": 1,
            "baseRevision": 7,
            "includeCompactResult": true,
            "commands": [{
                "type": "linear-array",
                "partId": "post-1",
                "offset": { "x": 2.0, "y": 0.0, "z": 0.0 },
                "count": 4,
                "idPrefix": "posts"
            }]
        });
        assert_eq!(
            transport.batch.lock().unwrap().as_ref(),
            Some(&expected),
            "linear repeat compiles to one linear-array command"
        );

        let explicit = Arc::new(RecordingTransport::default());
        let explicit_server = SceneServer::with_profile(explicit.clone(), CatalogProfile::Compact);
        let result = dispatch_repeat(
            &explicit_server,
            json!({
                "baseRevision": 7,
                "kind": "linear",
                "partId": "post-1",
                "count": 2,
                "offset": { "x": 0, "y": 0, "z": 0 },
                "idPrefix": "stack",
                "includeSource": false
            }),
        )
        .await;
        assert_eq!(result.is_error, Some(false));
        let forwarded = explicit.batch.lock().unwrap().clone().unwrap();
        assert_eq!(
            forwarded["commands"],
            json!([{
                "type": "linear-array",
                "partId": "post-1",
                "offset": { "x": 0.0, "y": 0.0, "z": 0.0 },
                "count": 2,
                "idPrefix": "stack",
                "includeSource": false
            }])
        );
    }

    #[tokio::test]
    async fn compact_repeat_compiles_radial_ring_and_group_ring() {
        let transport = Arc::new(RecordingTransport::default());
        let server = SceneServer::with_profile(transport.clone(), CatalogProfile::Compact);
        let result = dispatch_repeat(
            &server,
            json!({
                "baseRevision": 4,
                "kind": "radial",
                "partId": "panel-1",
                "count": 8,
                "idPrefix": "ring",
                "axis": "y",
                "pivot": { "x": 0, "y": 0, "z": 0 },
                "sweepDegrees": 360,
                "phaseDegrees": 15,
                "alignRotation": false,
                "includeSource": false
            }),
        )
        .await;
        assert_eq!(result.is_error, Some(false));
        let forwarded = transport.batch.lock().unwrap().clone().unwrap();
        assert_eq!(forwarded["baseRevision"], 4);
        assert_eq!(forwarded["includeCompactResult"], true);
        assert_eq!(
            forwarded["commands"],
            json!([{
                "type": "radial-array",
                "partId": "panel-1",
                "axis": "y",
                "pivot": { "x": 0.0, "y": 0.0, "z": 0.0 },
                "sweepDegrees": 360.0,
                "count": 8,
                "idPrefix": "ring",
                "phaseDegrees": 15.0,
                "alignRotation": false,
                "includeSource": false
            }])
        );

        let group_transport = Arc::new(RecordingTransport::default());
        let group_server =
            SceneServer::with_profile(group_transport.clone(), CatalogProfile::Compact);
        let result = dispatch_repeat(
            &group_server,
            json!({
                "baseRevision": 4,
                "kind": "radial",
                "groupId": "group-panel",
                "count": 6,
                "idPrefix": "spokes",
                "axis": "z",
                "pivot": { "x": 0, "y": 1, "z": 0 },
                "sweepDegrees": 360
            }),
        )
        .await;
        assert_eq!(result.is_error, Some(false));
        let forwarded = group_transport.batch.lock().unwrap().clone().unwrap();
        assert_eq!(
            forwarded["commands"],
            json!([{
                "type": "radial-group-array",
                "groupId": "group-panel",
                "axis": "z",
                "pivot": { "x": 0.0, "y": 1.0, "z": 0.0 },
                "sweepDegrees": 360.0,
                "count": 6,
                "idPrefix": "spokes"
            }])
        );
    }

    #[tokio::test]
    async fn compact_repeat_compiles_mirror_through_shared_native_helpers() {
        let transport = Arc::new(RecordingTransport::default());
        let server = SceneServer::with_profile(transport.clone(), CatalogProfile::Compact);
        let result = dispatch_repeat(
            &server,
            json!({
                "baseRevision": 2,
                "kind": "mirror",
                "groupId": "group-wing",
                "axis": "x",
                "idPrefix": "mir",
                "name": "Right wing"
            }),
        )
        .await;
        assert_eq!(result.is_error, Some(false));
        let forwarded = transport.batch.lock().unwrap().clone().unwrap();
        assert_eq!(forwarded["includeCompactResult"], true);
        assert_eq!(
            forwarded["commands"],
            json!([{
                "type": "mirror-group",
                "groupId": "group-wing",
                "axis": "x",
                "idPrefix": "mir",
                "name": "Right wing"
            }])
        );
        assert_eq!(
            forwarded["commands"][0],
            compact_adapter::mirror_group_command("group-wing", "x", "mir", Some("Right wing"))
        );

        let part_transport = Arc::new(RecordingTransport::default());
        let part_server =
            SceneServer::with_profile(part_transport.clone(), CatalogProfile::Compact);
        let result = dispatch_repeat(
            &part_server,
            json!({
                "baseRevision": 2,
                "kind": "mirror",
                "partId": "post-1",
                "axis": "z",
                "idPrefix": "mir"
            }),
        )
        .await;
        assert_eq!(result.is_error, Some(false));
        let forwarded = part_transport.batch.lock().unwrap().clone().unwrap();
        assert_eq!(
            forwarded["commands"],
            json!([{
                "type": "duplicate-part",
                "partId": "post-1",
                "newPartId": "mir-post-1",
                "mirrorAxis": "z"
            }])
        );
        assert_eq!(
            forwarded["commands"][0],
            compact_adapter::mirror_part_command("post-1", "z", "mir", None)
        );
    }

    #[tokio::test]
    async fn compact_repeat_preserves_native_compact_result_shaping() {
        let transport = Arc::new(RecordingTransport::default());
        let reply = json!({
            "ok": true,
            "revision": 8,
            "affected": {
                "partIds": ["posts-1", "posts-2", "posts-3"],
                "faceIds": []
            },
            "label": null,
            "compact": {
                "revision": 8,
                "createdPartIds": ["posts-1", "posts-2", "posts-3"],
                "createdGroupIds": [],
                "createdClipIds": [],
                "removedPartIds": [],
                "removedGroupIds": [],
                "removedClipIds": [],
                "added": { "partCount": 3, "groupCount": 0, "faceCount": 18, "clipCount": 0 },
                "removed": { "partCount": 0, "groupCount": 0, "faceCount": 0, "clipCount": 0 },
                "faceDelta": 18,
                "totals": { "partCount": 4, "groupCount": 0, "faceCount": 24, "clipCount": 0 },
                "truncated": false
            }
        });
        *transport.reply.lock().unwrap() = Some(reply.clone());
        let server = SceneServer::with_profile(transport.clone(), CatalogProfile::Compact);
        let result = dispatch_repeat(
            &server,
            json!({
                "baseRevision": 7,
                "kind": "linear",
                "partId": "post-1",
                "count": 4,
                "offset": { "x": 2, "y": 0, "z": 0 },
                "idPrefix": "posts"
            }),
        )
        .await;
        assert_eq!(result.is_error, Some(false));
        assert_eq!(structured(&result), &reply);
        assert_eq!(text_of(&result), compact_json(&reply));
        assert_eq!(
            structured(&result)["compact"]["added"]["partCount"],
            json!(3)
        );
        assert_eq!(
            structured(&result)["compact"]["createdPartIds"],
            json!(["posts-1", "posts-2", "posts-3"])
        );
    }

    #[tokio::test]
    async fn compact_repeat_rejects_invalid_arguments_without_forwarding() {
        let transport = Arc::new(RecordingTransport::default());
        let server = SceneServer::with_profile(transport.clone(), CatalogProfile::Compact);
        let base = json!({
            "baseRevision": 7,
            "kind": "linear",
            "partId": "post-1",
            "count": 4,
            "offset": { "x": 2, "y": 0, "z": 0 },
            "idPrefix": "posts"
        });
        let mutate = |changes: Value, remove: &str| {
            let mut value = base.clone();
            let object = value.as_object_mut().unwrap();
            if let Some(changes) = changes.as_object() {
                for (key, entry) in changes {
                    object.insert(key.clone(), entry.clone());
                }
            }
            object.remove(remove);
            value
        };
        let cases = [
            (mutate(json!({}), "kind"), "kind"),
            (mutate(json!({"kind": "spiral"}), ""), "kind"),
            (mutate(json!({}), "offset"), "offset"),
            (mutate(json!({}), "count"), "count"),
            (mutate(json!({"count": 0}), ""), "count"),
            (mutate(json!({"count": 257}), ""), "count"),
            (mutate(json!({"count": 1.5}), ""), "count"),
            (mutate(json!({"count": "4"}), ""), "count"),
            (mutate(json!({"offset": {"x": 1, "y": 0}}), ""), "offset"),
            (
                mutate(json!({"offset": {"x": "1.23456", "y": 0, "z": 0}}), ""),
                "offset",
            ),
            (mutate(json!({"groupId": "group-1"}), ""), "groupId"),
            (mutate(json!({"axis": "y"}), ""), "axis"),
            (mutate(json!({"includeSource": "yes"}), ""), "includeSource"),
            (mutate(json!({"idPrefix": "bad prefix"}), ""), "idPrefix"),
            (
                mutate(json!({"secret-field": "secret-value"}), ""),
                "arguments",
            ),
            (mutate(json!({"baseRevision": -1}), ""), "baseRevision"),
            (
                json!({
                    "baseRevision": 7,
                    "kind": "radial",
                    "groupId": "group-1",
                    "count": 8,
                    "idPrefix": "ring",
                    "pivot": { "x": 0, "y": 0, "z": 0 },
                    "sweepDegrees": 360
                }),
                "axis",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "kind": "radial",
                    "partId": "panel-1",
                    "count": 8,
                    "idPrefix": "ring",
                    "axis": "w",
                    "pivot": { "x": 0, "y": 0, "z": 0 },
                    "sweepDegrees": 360
                }),
                "axis",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "kind": "radial",
                    "partId": "panel-1",
                    "count": 8,
                    "idPrefix": "ring",
                    "axis": "y",
                    "pivot": { "x": 0, "y": 0, "z": 0 },
                    "sweepDegrees": 360.5
                }),
                "sweepDegrees",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "kind": "radial",
                    "partId": "panel-1",
                    "count": 8,
                    "idPrefix": "ring",
                    "axis": "y",
                    "pivot": { "x": 0, "y": 0, "z": 0 },
                    "sweepDegrees": "360"
                }),
                "sweepDegrees",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "kind": "radial",
                    "partId": "panel-1",
                    "count": 8,
                    "idPrefix": "ring",
                    "axis": "y",
                    "sweepDegrees": 360
                }),
                "pivot",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "kind": "radial",
                    "partId": "panel-1",
                    "count": 8,
                    "idPrefix": "ring",
                    "axis": "y",
                    "pivot": { "x": 0, "y": 0, "z": 0 },
                    "sweepDegrees": 360,
                    "phaseDegrees": "x"
                }),
                "phaseDegrees",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "kind": "radial",
                    "partId": "panel-1",
                    "count": 8,
                    "idPrefix": "ring",
                    "axis": "y",
                    "pivot": { "x": 0, "y": 0, "z": 0 },
                    "sweepDegrees": 360,
                    "alignRotation": 1
                }),
                "alignRotation",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "kind": "radial",
                    "partId": "panel-1",
                    "groupId": "group-1",
                    "count": 8,
                    "idPrefix": "ring",
                    "axis": "y",
                    "pivot": { "x": 0, "y": 0, "z": 0 },
                    "sweepDegrees": 360
                }),
                "groupId",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "kind": "radial",
                    "count": 8,
                    "idPrefix": "ring",
                    "axis": "y",
                    "pivot": { "x": 0, "y": 0, "z": 0 },
                    "sweepDegrees": 360
                }),
                "partId",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "kind": "radial",
                    "partId": "panel-1",
                    "count": 8,
                    "idPrefix": "ring",
                    "axis": "y",
                    "pivot": { "x": 0, "y": 0, "z": 0 },
                    "sweepDegrees": 360,
                    "name": "Ring"
                }),
                "name",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "kind": "mirror",
                    "groupId": "group-1",
                    "axis": "x",
                    "idPrefix": "mir",
                    "count": 4
                }),
                "count",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "kind": "mirror",
                    "groupId": "group-1",
                    "idPrefix": "mir"
                }),
                "axis",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "kind": "mirror",
                    "groupId": "group-1",
                    "axis": "x",
                    "idPrefix": "mir",
                    "name": "   "
                }),
                "name",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "kind": "mirror",
                    "axis": "x",
                    "idPrefix": "mir"
                }),
                "partId",
            ),
        ];
        for (arguments, path) in cases {
            let result = dispatch_repeat(&server, arguments.clone()).await;
            assert_eq!(result.is_error, Some(true), "{arguments}");
            let value = structured(&result);
            assert_eq!(value["code"], "invalid-arguments", "{arguments}");
            assert_eq!(value["details"]["path"], path, "{arguments}");
            let text = text_of(&result);
            assert!(!text.contains("secret"), "no input echo in {text}");
            assert!(!text.contains("1.23456"), "no input echo in {text}");
        }
        assert!(
            transport.batch.lock().unwrap().is_none(),
            "pre-apply rejections never forward a batch"
        );
    }

    #[tokio::test]
    async fn compact_repeat_forwards_native_preflight_cost_and_stale_unchanged() {
        let transport = Arc::new(RecordingTransport::default());
        let budget = json!({
            "ok": false,
            "code": "invalid-batch",
            "revision": 7,
            "issues": [{
                "code": "expansion-budget-exceeded",
                "path": "commands[0].count",
                "commandIndex": 0,
                "field": "count",
                "message": "linear-array would generate 4100 faces, exceeding the per-command cap of 4096"
            }]
        });
        *transport.reply.lock().unwrap() = Some(budget.clone());
        let server = SceneServer::with_profile(transport.clone(), CatalogProfile::Compact);
        let result = dispatch_repeat(
            &server,
            json!({
                "baseRevision": 7,
                "kind": "linear",
                "partId": "post-1",
                "count": 5,
                "offset": { "x": 2, "y": 0, "z": 0 },
                "idPrefix": "posts"
            }),
        )
        .await;
        assert_eq!(result.is_error, Some(true));
        assert_eq!(structured(&result), &budget);
        assert_eq!(text_of(&result), compact_json(&budget));
        assert!(structured(&result)["issues"][0]["message"]
            .as_str()
            .unwrap()
            .contains("4100 faces"));
        let forwarded = transport.batch.lock().unwrap().clone().unwrap();
        assert_eq!(forwarded["commands"][0]["count"], 5);

        *transport.reply.lock().unwrap() = Some(json_of(STALE));
        let stale = dispatch_repeat(
            &server,
            json!({
                "baseRevision": 7,
                "kind": "mirror",
                "groupId": "group-1",
                "axis": "x",
                "idPrefix": "mir"
            }),
        )
        .await;
        assert_eq!(stale.is_error, Some(true));
        let stale_value = structured(&stale);
        assert_eq!(stale_value["code"], "stale-revision");
        assert_eq!(stale_value["path"], "baseRevision");
        assert!(stale_value["guidance"]
            .as_str()
            .unwrap()
            .contains("inspect_scene"));
    }

    #[tokio::test]
    async fn compact_only_repeat_is_hidden_from_full_dispatch() {
        let transport = Arc::new(RecordingTransport::default());
        let server = SceneServer::with_profile(transport.clone(), CatalogProfile::Full);
        let error = server
            .dispatch(
                REPEAT,
                json!({
                    "baseRevision": 7,
                    "kind": "linear",
                    "partId": "post-1",
                    "count": 4,
                    "offset": { "x": 2, "y": 0, "z": 0 },
                    "idPrefix": "posts"
                })
                .as_object()
                .unwrap()
                .clone(),
            )
            .await
            .unwrap_err();
        assert!(error.message.contains("unknown tool"));
        assert!(transport.batch.lock().unwrap().is_none());

        let style_error = server
            .dispatch(
                STYLE_PARTS,
                json!({
                    "baseRevision": 7,
                    "style": "color",
                    "partIds": ["part-box"],
                    "color": "#ffffff"
                })
                .as_object()
                .unwrap()
                .clone(),
            )
            .await
            .unwrap_err();
        assert!(style_error.message.contains("unknown tool"));
        assert!(transport.batch.lock().unwrap().is_none());
    }

    async fn dispatch_build_assembly(server: &SceneServer, arguments: Value) -> CallToolResult {
        let response = server
            .dispatch(
                BUILD_ASSEMBLY,
                arguments.as_object().expect("arguments object").clone(),
            )
            .await
            .unwrap();
        complete_result(response)
    }

    fn build_assembly_grouped_request() -> Value {
        json!({
            "baseRevision": 7,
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
                    "style": "color",
                    "partIds": ["base", "case"],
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
                },
                {
                    "op": "style",
                    "style": "material",
                    "materialAction": "reuse",
                    "materialId": "mat-trim",
                    "partIds": ["base"]
                },
                {
                    "op": "create_part",
                    "partId": "detail",
                    "parentGroupId": "kiosk",
                    "primitive": "box",
                    "dimensions": { "x": 0.2, "y": 0.2, "z": 0.2 },
                    "position": { "x": 0.6, "y": 0.6, "z": 0 },
                    "colorRef": "trim"
                },
                {
                    "op": "repeat",
                    "kind": "mirror",
                    "partId": "detail",
                    "axis": "x",
                    "idPrefix": "mir"
                }
            ]
        })
    }

    #[tokio::test]
    async fn compact_build_assembly_compiles_grouped_assembly_to_exact_native_batch() {
        let transport = Arc::new(RecordingTransport::default());
        let server = SceneServer::with_profile(transport.clone(), CatalogProfile::Compact);
        let result = dispatch_build_assembly(&server, build_assembly_grouped_request()).await;
        assert_eq!(result.is_error, Some(false));
        let expected = json!({
            "dslVersion": 1,
            "baseRevision": 7,
            "includeCompactResult": true,
            "commands": [
                { "type": "create-group", "groupId": "kiosk", "name": "Kiosk" },
                {
                    "type": "add-part",
                    "primitive": "box",
                    "position": { "x": 0.0, "y": 0.1, "z": 0.0 },
                    "partId": "base",
                    "baseColor": [85, 96, 112, 255],
                    "parentGroupId": "kiosk"
                },
                {
                    "type": "set-dimensions",
                    "partId": "base",
                    "dimensions": { "x": 2.0, "y": 0.2, "z": 1.0 }
                },
                {
                    "type": "add-part",
                    "primitive": "box",
                    "position": { "x": 0.0, "y": 0.0, "z": 0.0 },
                    "partId": "case",
                    "baseColor": [85, 96, 112, 255],
                    "parentGroupId": "kiosk"
                },
                {
                    "type": "set-dimensions",
                    "partId": "case",
                    "dimensions": { "x": 1.8, "y": 1.0, "z": 0.8 }
                },
                {
                    "type": "place-on-face",
                    "nodeId": "case",
                    "faceRef": { "partId": "base", "name": "top" }
                },
                {
                    "type": "align-parts",
                    "partIds": ["case", "base"],
                    "anchorId": "base",
                    "axis": "x"
                },
                {
                    "type": "align-parts",
                    "partIds": ["case", "base"],
                    "anchorId": "base",
                    "axis": "z"
                },
                { "type": "set-part", "partId": "base", "baseColor": [85, 96, 112, 255] },
                { "type": "set-part", "partId": "case", "baseColor": [85, 96, 112, 255] },
                {
                    "type": "create-material",
                    "materialId": "mat-trim",
                    "name": "Trim",
                    "color": [45, 49, 56, 255]
                },
                {
                    "type": "assign-material",
                    "selector": { "partId": "case" },
                    "materialId": "mat-trim"
                },
                {
                    "type": "assign-material",
                    "selector": { "partId": "base" },
                    "materialId": "mat-trim"
                },
                {
                    "type": "add-part",
                    "primitive": "box",
                    "position": { "x": 0.6, "y": 0.6, "z": 0.0 },
                    "partId": "detail",
                    "baseColor": [45, 49, 56, 255],
                    "parentGroupId": "kiosk"
                },
                {
                    "type": "set-dimensions",
                    "partId": "detail",
                    "dimensions": { "x": 0.2, "y": 0.2, "z": 0.2 }
                },
                {
                    "type": "duplicate-part",
                    "partId": "detail",
                    "newPartId": "mir-detail",
                    "mirrorAxis": "x"
                }
            ]
        });
        assert_eq!(
            transport.batch.lock().unwrap().as_ref(),
            Some(&expected),
            "ordered steps expand to the exact equivalent DSL batch"
        );
        let structured_value = structured(&result);
        assert_eq!(structured_value["assembly"]["steps"], 8);
        assert_eq!(structured_value["assembly"]["commands"], 16);
        assert_eq!(
            structured_value["assembly"]["declared"],
            json!({
                "partIds": ["base", "case", "detail"],
                "groupIds": ["kiosk"],
                "materialIds": ["mat-trim"]
            })
        );
        assert_eq!(
            structured_value["assembly"]["counts"],
            json!({ "parts": 3, "faces": 1 })
        );

        // The pure compiler emits the same batch as the transport received.
        let direct = compact_build_assembly::compile_build_assembly(
            build_assembly_grouped_request().as_object().unwrap(),
        )
        .unwrap();
        assert_eq!(direct.batch, expected);
        assert_eq!(direct.command_count(), 16);
        assert_eq!(direct.step_count(), 8);
    }

    #[tokio::test]
    async fn compact_build_assembly_preflight_is_read_only_and_maps_paths() {
        let transport = Arc::new(RecordingTransport::default());
        let preflight = json!({
            "kind": "edit-batch-preflight",
            "ok": true,
            "complete": true,
            "revision": 7,
            "commandCount": 3,
            "limits": { "maxCommands": 64 },
            "before": { "partCount": 0, "groupCount": 0 },
            "planned": { "partCount": 1, "groupCount": 1 },
            "expansion": { "generatedParts": 0, "generatedFaces": 0, "generatedVertices": 0, "work": 0 },
            "modifierWork": 0,
            "affected": { "partCount": 1, "faceCount": 6, "groupCount": 1 }
        });
        *transport.inspect_reply.lock().unwrap() = Some(preflight.clone());
        let server = SceneServer::with_profile(transport.clone(), CatalogProfile::Compact);
        let request = json!({
            "baseRevision": 7,
            "preflight": true,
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
        let result = dispatch_build_assembly(&server, request.clone()).await;
        assert_eq!(result.is_error, Some(false));
        assert!(
            transport.batch.lock().unwrap().is_none(),
            "preflight never applies"
        );
        let query = transport.query.lock().unwrap().clone().flatten().unwrap();
        assert_eq!(query["kind"], "edit-batch-preflight");
        assert_eq!(query["baseRevision"], 7);
        assert!(query.get("dslVersion").is_none());
        assert_eq!(query["commands"].as_array().unwrap().len(), 3);
        assert_eq!(query["commands"][0]["type"], "create-group");
        let structured_value = structured(&result);
        assert_eq!(structured_value["ok"], true);
        assert_eq!(structured_value["planned"]["partCount"], 1);
        assert_eq!(structured_value["assembly"]["steps"], 2);
        assert_eq!(structured_value["assembly"]["commands"], 3);
        assert_eq!(
            structured_value["assembly"]["declared"],
            json!({ "partIds": ["base"], "groupIds": ["kiosk"] })
        );

        // A failing native preflight maps its command issue path back to the step.
        let rejected = json!({
            "kind": "edit-batch-preflight",
            "ok": false,
            "complete": false,
            "code": "invalid-batch",
            "revision": 7,
            "commandCount": 3,
            "issues": [{
                "code": "part-locked",
                "path": "commands[2].partId",
                "commandIndex": 2,
                "field": "partId",
                "message": "part \"base\" is locked"
            }]
        });
        *transport.inspect_reply.lock().unwrap() = Some(rejected);
        *transport.query.lock().unwrap() = None;
        let result = dispatch_build_assembly(&server, request.clone()).await;
        assert_eq!(result.is_error, Some(true));
        assert!(
            transport.batch.lock().unwrap().is_none(),
            "failed preflight never applies"
        );
        let structured_value = structured(&result);
        assert_eq!(structured_value["code"], "invalid-batch");
        assert_eq!(structured_value["issues"][0]["path"], "steps[1].partId");
        assert_eq!(structured_value["issues"][0]["commandIndex"], 2);
    }

    #[tokio::test]
    async fn compact_build_assembly_maps_native_lock_and_stale_results_to_steps() {
        let transport = Arc::new(RecordingTransport::default());
        let server = SceneServer::with_profile(transport.clone(), CatalogProfile::Compact);
        let request = json!({
            "baseRevision": 7,
            "steps": [
                {
                    "op": "create_part",
                    "partId": "base",
                    "primitive": "box",
                    "dimensions": { "x": 2, "y": 0.2, "z": 1 }
                }
            ]
        });
        *transport.reply.lock().unwrap() = Some(json!({
            "ok": false,
            "code": "invalid-batch",
            "revision": 7,
            "issues": [{
                "code": "part-locked",
                "path": "commands[1].partId",
                "commandIndex": 1,
                "field": "partId",
                "message": "part \"base\" is locked"
            }]
        }));
        let locked = dispatch_build_assembly(&server, request.clone()).await;
        assert_eq!(locked.is_error, Some(true));
        let locked_value = structured(&locked);
        assert_eq!(locked_value["code"], "invalid-batch");
        assert_eq!(locked_value["issues"][0]["code"], "part-locked");
        assert_eq!(locked_value["issues"][0]["path"], "steps[0].partId");
        assert!(locked_value.get("assembly").is_none());

        *transport.reply.lock().unwrap() = Some(json_of(STALE));
        let stale = dispatch_build_assembly(&server, request).await;
        assert_eq!(stale.is_error, Some(true));
        let stale_value = structured(&stale);
        assert_eq!(stale_value["code"], "stale-revision");
        assert_eq!(stale_value["revision"], 9);
        assert_eq!(stale_value["path"], "baseRevision");
        assert!(stale_value["guidance"]
            .as_str()
            .unwrap()
            .contains("inspect_scene"));
    }

    #[tokio::test]
    async fn compact_build_assembly_rejects_invalid_steps_with_step_indexed_guidance() {
        let transport = Arc::new(RecordingTransport::default());
        let server = SceneServer::with_profile(transport.clone(), CatalogProfile::Compact);
        let mut many_commands = Vec::new();
        for index in 0..33 {
            many_commands.push(json!({
                "op": "create_part",
                "partId": format!("p{index}"),
                "primitive": "box",
                "dimensions": { "x": 1, "y": 1, "z": 1 }
            }));
        }
        let mut many_steps = Vec::new();
        for index in 0..65 {
            many_steps.push(json!({
                "op": "group",
                "groupId": format!("g{index}"),
                "name": format!("G {index}")
            }));
        }
        let cases = [
            (json!({ "baseRevision": 7, "commands": [] }), "commands"),
            (
                json!({
                    "baseRevision": 7,
                    "steps": [{ "op": "apply_edits" }]
                }),
                "steps[0].op",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "steps": [{ "op": "group", "groupId": "g", "name": "G", "commands": [] }]
                }),
                "steps[0].commands",
            ),
            (
                json!({ "baseRevision": 7, "steps": [{ "op": "weld" }] }),
                "steps[0].op",
            ),
            (json!({ "baseRevision": 7, "steps": [42] }), "steps[0]"),
            (json!({ "baseRevision": 7, "steps": [{}] }), "steps[0].op"),
            (
                json!({
                    "baseRevision": 7,
                    "steps": [{
                        "op": "create_part",
                        "partId": "base",
                        "primitive": "box",
                        "dimensions": { "x": 1, "y": 1, "z": 1 },
                        "placement": { "relativeTo": "case", "face": "top" }
                    }, {
                        "op": "create_part",
                        "partId": "case",
                        "primitive": "box",
                        "dimensions": { "x": 1, "y": 1, "z": 1 }
                    }]
                }),
                "steps[0].placement.relativeTo",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "steps": [
                        {
                            "op": "style",
                            "style": "material",
                            "materialId": "mat-trim",
                            "partIds": ["base"]
                        },
                        {
                            "op": "style",
                            "style": "material",
                            "materialAction": "create",
                            "materialId": "mat-trim",
                            "materialName": "Trim",
                            "color": "#2d3138",
                            "partIds": ["base"]
                        }
                    ]
                }),
                "steps[0].materialId",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "steps": [
                        {
                            "op": "create_part",
                            "partId": "dup",
                            "primitive": "box",
                            "dimensions": { "x": 1, "y": 1, "z": 1 }
                        },
                        {
                            "op": "create_part",
                            "partId": "dup",
                            "primitive": "box",
                            "dimensions": { "x": 1, "y": 1, "z": 1 }
                        }
                    ]
                }),
                "steps[1].partId",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "palette": { "case": "#556070" },
                    "steps": [{
                        "op": "create_part",
                        "partId": "base",
                        "primitive": "box",
                        "dimensions": { "x": 1, "y": 1, "z": 1 },
                        "color": "#ffffff",
                        "colorRef": "case"
                    }]
                }),
                "steps[0].colorRef",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "palette": { "case": "#556070" },
                    "steps": [{
                        "op": "create_part",
                        "partId": "base",
                        "primitive": "box",
                        "dimensions": { "x": 1, "y": 1, "z": 1 },
                        "colorRef": "missing"
                    }]
                }),
                "steps[0].colorRef",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "steps": [{
                        "op": "create_part",
                        "partId": "base",
                        "primitive": "box",
                        "dimensions": { "x": 1, "y": 1, "z": 1 },
                        "placement": { "relativeTo": "base", "face": "top" }
                    }]
                }),
                "steps[0].placement.relativeTo",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "steps": [{
                        "op": "create_part",
                        "partId": "base",
                        "primitive": "not-a-shape",
                        "dimensions": { "x": 1, "y": 1, "z": 1 }
                    }]
                }),
                "steps[0].primitive",
            ),
            (
                json!({
                    "baseRevision": 7,
                    "steps": [{
                        "op": "group",
                        "baseRevision": 7,
                        "groupId": "g",
                        "name": "G"
                    }]
                }),
                "steps[0].baseRevision",
            ),
            (
                json!({ "baseRevision": 7, "steps": many_commands }),
                "steps[32]",
            ),
            (json!({ "baseRevision": 7, "steps": many_steps }), "steps"),
        ];
        for (arguments, expected_path) in cases {
            let result = dispatch_build_assembly(&server, arguments.clone()).await;
            assert_eq!(result.is_error, Some(true), "{arguments}");
            let value = structured(&result);
            assert_eq!(value["code"], "invalid-arguments", "{arguments}");
            assert_eq!(
                value["details"]["path"], expected_path,
                "{arguments}: {value}"
            );
            let guidance = value["details"]["guidance"]
                .as_str()
                .expect("invalid argument carries fixed guidance");
            assert!(!guidance.is_empty(), "{arguments}");
        }
        assert!(
            transport.batch.lock().unwrap().is_none(),
            "pre-apply validation rejections never forward a batch"
        );

        // Exactly 64 expanded commands still compile (inclusive ceiling).
        let mut boundary = Vec::new();
        for index in 0..32 {
            boundary.push(json!({
                "op": "create_part",
                "partId": format!("p{index}"),
                "primitive": "box",
                "dimensions": { "x": 1, "y": 1, "z": 1 }
            }));
        }
        let plan = compact_build_assembly::compile_build_assembly(
            json!({ "baseRevision": 7, "steps": boundary })
                .as_object()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(plan.command_count(), 64);
    }

    #[tokio::test]
    async fn compact_build_assembly_is_hidden_from_full_profile() {
        let transport = Arc::new(RecordingTransport::default());
        let server = SceneServer::with_profile(transport.clone(), CatalogProfile::Full);
        let error = server
            .dispatch(
                BUILD_ASSEMBLY,
                json!({
                    "baseRevision": 7,
                    "steps": [{ "op": "group", "groupId": "g", "name": "G" }]
                })
                .as_object()
                .unwrap()
                .clone(),
            )
            .await
            .unwrap_err();
        assert!(error.message.contains("unknown tool"));
        assert!(transport.batch.lock().unwrap().is_none());
    }

    fn workflow_fixture(name: &str) -> Value {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("fixtures")
            .join(name);
        let text = std::fs::read_to_string(&path)
            .unwrap_or_else(|error| panic!("fixture {name} is checked in: {error}"));
        serde_json::from_str(&text).unwrap_or_else(|error| panic!("fixture {name} parses: {error}"))
    }

    fn fixture_at_revision(mut value: Value, revision: u64) -> Value {
        match &mut value {
            Value::Object(map) => {
                if map.contains_key("revision") {
                    map.insert("revision".to_owned(), json!(revision));
                }
                for nested in map.values_mut() {
                    *nested = fixture_at_revision(std::mem::take(nested), revision);
                }
            }
            Value::Array(items) => {
                for item in items {
                    *item = fixture_at_revision(std::mem::take(item), revision);
                }
            }
            _ => {}
        }
        value
    }

    #[derive(Default)]
    struct WorkflowTransport {
        inspect_script: Mutex<VecDeque<(Value, Value)>>,
        inspect_log: Mutex<Vec<Value>>,
        apply_replies: Mutex<VecDeque<Value>>,
        applied_batches: Mutex<Vec<Value>>,
        render_log: Mutex<Vec<Value>>,
        export_log: Mutex<Vec<Value>>,
        save_log: Mutex<Vec<Value>>,
        snapshot_log: Mutex<Vec<Value>>,
    }

    impl WorkflowTransport {
        fn push_inspect(&self, query: Value, response: Value) {
            self.inspect_script
                .lock()
                .unwrap()
                .push_back((query, response));
        }

        fn push_apply(&self, response: Value) {
            self.apply_replies.lock().unwrap().push_back(response);
        }
    }

    fn apply_success(revision: u64, affected: Value) -> Value {
        json!({
            "ok": true,
            "revision": revision,
            "affected": affected,
            "label": null,
        })
    }

    impl SceneTransport for WorkflowTransport {
        fn inspect(
            &self,
            query: Option<Map<String, Value>>,
        ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
            Box::pin(async move {
                let actual = query.map(Value::Object).unwrap_or(Value::Null);
                self.inspect_log.lock().unwrap().push(actual.clone());
                let mut script = self.inspect_script.lock().unwrap();
                let (expected, response) = match script.pop_front() {
                    Some(entry) => entry,
                    None => {
                        return Err(SceneTransportError::new(
                            codes::INCOMPATIBLE,
                            "The workflow transport has no scripted inspect response.",
                        ))
                    }
                };
                if actual != expected {
                    return Err(SceneTransportError::new(
                        codes::INCOMPATIBLE,
                        "The workflow transport recorded an unexpected inspect query.",
                    ));
                }
                Ok(response)
            })
        }

        fn apply(&self, batch: Value) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
            Box::pin(async move {
                self.applied_batches.lock().unwrap().push(batch);
                let reply = self.apply_replies.lock().unwrap().pop_front();
                reply.ok_or_else(|| {
                    SceneTransportError::new(
                        codes::INCOMPATIBLE,
                        "The workflow transport has no scripted apply response.",
                    )
                })
            })
        }

        fn render(
            &self,
            request: Value,
        ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
            Box::pin(async move {
                self.render_log.lock().unwrap().push(request.clone());
                let revision = request
                    .get("baseRevision")
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                Ok(fixture_at_revision(
                    workflow_fixture("render-preview-result.json"),
                    revision,
                ))
            })
        }

        fn export(
            &self,
            request: Value,
        ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
            Box::pin(async move {
                self.export_log.lock().unwrap().push(request.clone());
                let revision = request
                    .get("baseRevision")
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                Ok(fixture_at_revision(
                    workflow_fixture("export-result.json"),
                    revision,
                ))
            })
        }

        fn save_project(
            &self,
            request: Value,
        ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
            Box::pin(async move {
                self.save_log.lock().unwrap().push(request.clone());
                let revision = request
                    .get("baseRevision")
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                Ok(json!({
                    "ok": true,
                    "outcome": "saved",
                    "revision": revision,
                    "generation": "project#1.1.session.0",
                    "dirty": false,
                    "savedRevision": revision,
                }))
            })
        }

        fn snapshot_project(
            &self,
            request: Value,
        ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
            Box::pin(async move {
                self.snapshot_log.lock().unwrap().push(request.clone());
                let revision = request
                    .get("baseRevision")
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                Ok(json!({
                    "ok": true,
                    "revision": revision,
                    "generation": "project#1.1.session.0",
                    "filename": "Compact workflow.lowpoly",
                    "mediaType": "application/zip",
                    "byteLength": 4,
                    "bytes": "UEsDBA==",
                }))
            })
        }

        fn new_project(
            &self,
            _request: Value,
        ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
            Box::pin(async {
                Err(SceneTransportError::new(
                    codes::INCOMPATIBLE,
                    "unexpected new_project",
                ))
            })
        }

        fn open_project(
            &self,
            _request: Value,
        ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
            Box::pin(async {
                Err(SceneTransportError::new(
                    codes::INCOMPATIBLE,
                    "unexpected open_project",
                ))
            })
        }

        fn import_model(
            &self,
            _request: Value,
        ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
            Box::pin(async {
                Err(SceneTransportError::new(
                    codes::INCOMPATIBLE,
                    "unexpected import_model",
                ))
            })
        }

        fn insert_component(
            &self,
            _request: Value,
        ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
            Box::pin(async {
                Err(SceneTransportError::new(
                    codes::INCOMPATIBLE,
                    "unexpected insert_component",
                ))
            })
        }

        fn assign_normal_map(
            &self,
            _request: Value,
        ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
            Box::pin(async {
                Err(SceneTransportError::new(
                    codes::INCOMPATIBLE,
                    "unexpected assign_normal_map",
                ))
            })
        }
    }

    async fn workflow_call(server: &SceneServer, name: &str, arguments: Value) -> CallToolResult {
        complete_result(
            server
                .dispatch(name, arguments.as_object().unwrap().clone())
                .await
                .unwrap_or_else(|error| panic!("{name} dispatch failed: {error:?}")),
        )
    }

    fn workflow_review_script(transport: &WorkflowTransport, revision: u64) {
        let mut contact = Map::new();
        contact.insert("kind".to_owned(), json!("contact-graph"));
        contact.insert("tolerance".to_owned(), json!(0.0));
        contact.insert("nearGap".to_owned(), json!(0.05));
        for (query, fixture) in [
            (json!({ "kind": "summary" }), "review-model-summary.json"),
            (
                json!({ "kind": "intersections" }),
                "review-model-intersections-empty.json",
            ),
            (Value::Object(contact), "review-model-contact-correct.json"),
            (json!({ "kind": "geometry" }), "review-model-geometry.json"),
            (
                json!({ "kind": "materials" }),
                "review-model-materials.json",
            ),
            (
                json!({ "kind": "parts", "fields": [] }),
                "review-model-parts.json",
            ),
            (
                json!({ "kind": "spatial", "nodeId": "part-base" }),
                "review-model-spatial-base.json",
            ),
            (
                json!({ "kind": "spatial", "nodeId": "part-post" }),
                "review-model-spatial-post.json",
            ),
            (
                json!({ "kind": "spatial", "nodeId": "part-cap" }),
                "review-model-spatial-cap-correct.json",
            ),
        ] {
            transport.push_inspect(
                query,
                fixture_at_revision(workflow_fixture(fixture), revision),
            );
        }
    }

    #[tokio::test]
    async fn compact_end_to_end_workflow_propagates_revisions_reviews_recovers_and_delivers() {
        let transport = Arc::new(WorkflowTransport::default());
        let server = SceneServer::with_profile(transport.clone(), CatalogProfile::Compact);

        // Summary first: revision 7 and totals.
        transport.push_inspect(
            json!({ "kind": "summary" }),
            fixture_at_revision(workflow_fixture("review-model-summary.json"), 7),
        );
        let summary = workflow_call(
            &server,
            INSPECT_SCENE,
            json!({ "query": { "kind": "summary" } }),
        )
        .await;
        assert_eq!(summary.is_error, Some(false));
        assert!(text_of(&summary).contains("revision: 7"));
        let mut revision = 7;

        // build_assembly: named group plus ordered atomic steps.
        transport.push_apply(apply_success(
            revision + 1,
            json!({"groupIds": ["group-root"]}),
        ));
        let group = workflow_call(
            &server,
            BUILD_ASSEMBLY,
            json!({
                "baseRevision": revision,
                "steps": [
                    { "op": "group", "groupId": "group-root", "name": "Root" }
                ],
            }),
        )
        .await;
        assert_eq!(group.is_error, Some(false));
        assert_eq!(structured(&group)["assembly"]["steps"], 1);
        assert_eq!(structured(&group)["assembly"]["commands"], 1);
        revision = structured(&group)["revision"].as_u64().unwrap();
        assert_eq!(revision, 8);

        // create_part: sized primitives with stable ids.
        for (part_id, primitive, dimensions, position, expected_revision) in [
            (
                "part-base",
                "box",
                json!({"x": 4.0, "y": 0.5, "z": 4.0}),
                json!({"x": 0.0, "y": 0.25, "z": 0.0}),
                9u64,
            ),
            (
                "part-post",
                "cylinder",
                json!({"x": 1.0, "y": 1.5, "z": 1.0}),
                json!({"x": 0.0, "y": 1.25, "z": 0.0}),
                10,
            ),
            (
                "part-cap",
                "box",
                json!({"x": 1.5, "y": 0.3, "z": 1.5}),
                json!({"x": 0.0, "y": 2.15, "z": 0.0}),
                11,
            ),
            (
                "part-beam",
                "box",
                json!({"x": 1.0, "y": 1.0, "z": 1.0}),
                json!({"x": 2.0, "y": 0.5, "z": 0.0}),
                12,
            ),
        ] {
            transport.push_apply(apply_success(
                expected_revision,
                json!({ "partIds": [part_id] }),
            ));
            let created = workflow_call(
                &server,
                CREATE_PART,
                json!({
                    "baseRevision": revision,
                    "partId": part_id,
                    "primitive": primitive,
                    "dimensions": dimensions,
                    "position": position,
                    "parentGroupId": "group-root",
                }),
            )
            .await;
            assert_eq!(created.is_error, Some(false), "{part_id}");
            assert_eq!(structured(&created)["revision"], expected_revision);
            assert_eq!(revision, expected_revision - 1);
            revision = expected_revision;
        }

        // assemble: placement, attach, fit, connect and mirror.
        let assemble_cases: Vec<(Value, &str, u64)> = vec![
            (
                json!({
                    "baseRevision": revision,
                    "partId": "part-cap",
                    "placement": { "relativeTo": "part-post", "face": "top" }
                }),
                "place-on-face",
                13,
            ),
            (
                json!({
                    "baseRevision": 13,
                    "mode": "attach",
                    "nodeId": "part-beam",
                    "parentGroupId": "group-root"
                }),
                "reparent-node",
                14,
            ),
            (
                json!({
                    "baseRevision": 14,
                    "mode": "fit",
                    "partId": "part-beam",
                    "axis": "x",
                    "from": { "x": -2.0, "y": 0.5, "z": 2.0 },
                    "to": { "x": 2.0, "y": 0.5, "z": 2.0 }
                }),
                "fit-between",
                15,
            ),
            (
                json!({
                    "baseRevision": 15,
                    "mode": "connect",
                    "partId": "part-strut",
                    "primitive": "box",
                    "from": { "x": 0.0, "y": 0.0, "z": 0.0 },
                    "to": { "x": 0.0, "y": 2.0, "z": 0.0 },
                    "size": 0.2
                }),
                "connect-points",
                16,
            ),
            (
                json!({
                    "baseRevision": 16,
                    "mode": "mirror",
                    "partId": "part-post",
                    "axis": "x",
                    "idPrefix": "mir"
                }),
                "duplicate-part",
                17,
            ),
        ];
        for (arguments, expected_command, expected_revision) in assemble_cases {
            transport.push_apply(apply_success(
                expected_revision,
                json!({ "partIds": ["part-cap"] }),
            ));
            let assembled = workflow_call(&server, ASSEMBLE, arguments).await;
            assert_eq!(assembled.is_error, Some(false), "{expected_command}");
            assert_eq!(structured(&assembled)["revision"], expected_revision);
            let forwarded = transport
                .applied_batches
                .lock()
                .unwrap()
                .last()
                .unwrap()
                .clone();
            assert_eq!(forwarded["commands"][0]["type"], expected_command);
            revision = expected_revision;
        }

        // repeat: linear row from the placed post.
        transport.push_apply(apply_success(
            18,
            json!({ "partIds": ["posts-1", "posts-2"] }),
        ));
        let repeated = workflow_call(
            &server,
            REPEAT,
            json!({
                "baseRevision": revision,
                "kind": "linear",
                "partId": "part-post",
                "count": 3,
                "offset": { "x": 1.5, "y": 0.0, "z": 0.0 },
                "idPrefix": "posts"
            }),
        )
        .await;
        assert_eq!(repeated.is_error, Some(false));
        assert_eq!(structured(&repeated)["revision"], 18);
        revision = 18;

        // style_parts: solid palette, named material create, mapped stripes.
        transport.push_apply(apply_success(
            19,
            json!({ "partIds": ["part-base", "part-post", "posts-1", "posts-2"] }),
        ));
        let colored = workflow_call(
            &server,
            STYLE_PARTS,
            json!({
                "baseRevision": revision,
                "style": "color",
                "partIds": ["part-base", "part-post", "posts-1", "posts-2"],
                "color": "#c8963c"
            }),
        )
        .await;
        assert_eq!(colored.is_error, Some(false));
        assert_eq!(structured(&colored)["style"]["kind"], "color");
        assert_eq!(structured(&colored)["revision"], 19);
        revision = 19;

        transport.push_apply(apply_success(
            20,
            json!({ "faceIds": ["part-base-face-front"], "materialIds": ["mat-trim"] }),
        ));
        let material = workflow_call(
            &server,
            STYLE_PARTS,
            json!({
                "baseRevision": revision,
                "style": "material",
                "materialAction": "create",
                "materialId": "mat-trim",
                "materialName": "Trim",
                "color": "#2d3138",
                "faceIds": ["part-base-face-front"]
            }),
        )
        .await;
        assert_eq!(material.is_error, Some(false));
        assert_eq!(structured(&material)["revision"], 20);
        revision = 20;

        transport.push_apply(apply_success(
            21,
            json!({ "faceIds": ["part-cap-face-front"] }),
        ));
        let stripes = workflow_call(
            &server,
            STYLE_PARTS,
            json!({
                "baseRevision": revision,
                "style": "stripes",
                "faceIds": ["part-cap-face-front"],
                "palette": ["#c8963c", "#2d3138"],
                "period": 0.5
            }),
        )
        .await;
        assert_eq!(stripes.is_error, Some(false));
        assert_eq!(structured(&stripes)["style"]["kind"], "stripes");
        assert_eq!(structured(&stripes)["revision"], 21);
        revision = 21;
        {
            let batches = transport.applied_batches.lock().unwrap();
            let last = batches.last().unwrap();
            let types: Vec<&str> = last["commands"]
                .as_array()
                .unwrap()
                .iter()
                .map(|command| command["type"].as_str().unwrap())
                .collect();
            assert_eq!(types, ["make-face-paintable", "paint-stripes"]);
        }

        // render_preview: multi-angle contact sheet metadata at the pinned revision.
        let preview = workflow_call(
            &server,
            RENDER_PREVIEW,
            json!({
                "baseRevision": revision,
                "views": ["front", "side", "three-quarter"],
                "targetGroupIds": ["group-root"],
                "padding": 0.15
            }),
        )
        .await;
        assert_eq!(preview.is_error, Some(false));
        assert!(matches!(preview.content[0], ContentBlock::Image(_)));
        assert_eq!(structured(&preview)["revision"], revision);
        assert_eq!(
            structured(&preview)["views"],
            json!(["front", "side", "three-quarter"])
        );
        assert_eq!(structured(&preview)["cells"].as_array().unwrap().len(), 3);
        assert!(compact_json(structured(&preview)).len() <= 4096);
        assert_eq!(
            transport.render_log.lock().unwrap().last().unwrap()["baseRevision"],
            revision
        );

        // inspect_object: targeted spatial + contact checks for one node.
        transport.push_inspect(
            json!({ "kind": "spatial", "nodeId": "part-post" }),
            fixture_at_revision(
                workflow_fixture("inspect-object-post-spatial.json"),
                revision,
            ),
        );
        transport.push_inspect(
            json!({ "kind": "contact-graph" }),
            fixture_at_revision(
                workflow_fixture("inspect-object-post-contact.json"),
                revision,
            ),
        );
        let object = workflow_call(
            &server,
            INSPECT_OBJECT,
            json!({ "nodeId": "part-post", "baseRevision": revision }),
        )
        .await;
        assert_eq!(object.is_error, Some(false));
        assert_eq!(structured(&object)["revision"], revision);
        assert_eq!(structured(&object)["object"]["bounds"]["height"], 2.0);
        assert_eq!(
            structured(&object)["contact"]["touchingIds"],
            json!(["part-cap"])
        );
        assert!(structured(&object).get("vertices").is_none());

        // review_model text-only: findings plus measured target comparison, no image.
        workflow_review_script(&transport, revision);
        let review = workflow_call(
            &server,
            REVIEW_MODEL,
            json!({
                "baseRevision": revision,
                "target": { "height": 2.3, "absoluteTolerance": 0.02, "relativeTolerance": 0.0 }
            }),
        )
        .await;
        assert_eq!(review.is_error, Some(false));
        assert_eq!(review.content.len(), 1);
        match &review.content[0] {
            ContentBlock::Text(text) => {
                assert!(text.text.len() <= 4096);
                let summary: Value = serde_json::from_str(&text.text).unwrap();
                assert_eq!(summary["revision"], revision);
                assert_eq!(summary["coverage"]["spatial"], json!([3, 3]));
                assert_eq!(summary["omittedFindings"], 0);
                assert!(!summary["next"].as_array().unwrap().is_empty());
            }
            other => panic!("expected bounded review text, got {other:?}"),
        }
        assert_eq!(structured(&review)["revision"], revision);
        assert_eq!(structured(&review)["preview"]["included"], false);
        assert_eq!(
            structured(&review)["facts"]["targetComparison"]["status"],
            "pass"
        );

        // Correction via assemble, then fallback apply_edits for a command the
        // wrapper does not expose; revisions advance one step per batch.
        transport.push_apply(apply_success(22, json!({ "partIds": ["part-cap"] })));
        let corrected = workflow_call(
            &server,
            ASSEMBLE,
            json!({
                "baseRevision": revision,
                "partId": "part-cap",
                "placement": { "relativeTo": "part-post", "face": "top", "gap": 0.0 }
            }),
        )
        .await;
        assert_eq!(corrected.is_error, Some(false));
        assert_eq!(structured(&corrected)["revision"], 22);
        revision = 22;

        transport.push_apply(apply_success(23, json!({ "partIds": ["part-beam"] })));
        let fallback = workflow_call(
            &server,
            APPLY_EDITS,
            json!({
                "dslVersion": 1,
                "baseRevision": revision,
                "label": "Tighten beam scale",
                "commands": [{
                    "type": "set-dimensions",
                    "partId": "part-beam",
                    "dimensions": { "x": 4.0, "y": 0.4, "z": 0.4 }
                }]
            }),
        )
        .await;
        assert_eq!(fallback.is_error, Some(false));
        assert_eq!(structured(&fallback)["revision"], 23);
        revision = 23;

        // Stale pin rejects unchanged, then a fresh summary recovers identity/revision.
        transport.push_apply(json!({
            "ok": false,
            "code": "stale-revision",
            "revision": revision,
            "issues": []
        }));
        let stale = workflow_call(
            &server,
            APPLY_EDITS,
            json!({
                "dslVersion": 1,
                "baseRevision": 22,
                "commands": [{ "type": "set-part", "partId": "part-beam", "baseColor": [255, 0, 0, 255] }]
            }),
        )
        .await;
        assert_eq!(stale.is_error, Some(true));
        assert_eq!(structured(&stale)["code"], "stale-revision");
        assert_eq!(structured(&stale)["revision"], revision);
        assert_eq!(structured(&stale)["path"], "baseRevision");
        assert!(structured(&stale)["guidance"]
            .as_str()
            .unwrap()
            .contains("inspect_scene"));

        transport.push_inspect(
            json!({ "kind": "summary" }),
            fixture_at_revision(workflow_fixture("review-model-summary.json"), revision),
        );
        let recovered = workflow_call(
            &server,
            INSPECT_SCENE,
            json!({ "query": { "kind": "summary" } }),
        )
        .await;
        assert_eq!(recovered.is_error, Some(false));
        assert!(text_of(&recovered).contains(&format!("revision: {revision}")));

        // Retry recomputed at the fresh revision, then final review with preview.
        transport.push_apply(apply_success(24, json!({ "partIds": ["part-beam"] })));
        let retried = workflow_call(
            &server,
            APPLY_EDITS,
            json!({
                "dslVersion": 1,
                "baseRevision": revision,
                "label": "Retry beam colour at fresh revision",
                "commands": [{ "type": "set-part", "partId": "part-beam", "baseColor": [255, 0, 0, 255] }]
            }),
        )
        .await;
        assert_eq!(retried.is_error, Some(false));
        assert_eq!(structured(&retried)["revision"], 24);
        revision = 24;

        workflow_review_script(&transport, revision);
        let review_preview = workflow_call(
            &server,
            REVIEW_MODEL,
            json!({ "baseRevision": revision, "includePreview": true }),
        )
        .await;
        assert_eq!(review_preview.is_error, Some(false));
        assert_eq!(review_preview.content.len(), 2);
        match &review_preview.content[1] {
            ContentBlock::Image(image) => assert_eq!(image.mime_type, "image/png"),
            other => panic!("expected preview image after text, got {other:?}"),
        }
        match &review_preview.content[0] {
            ContentBlock::Text(text) => {
                assert!(text.text.len() <= 4096);
                let summary: Value = serde_json::from_str(&text.text).unwrap();
                assert_eq!(summary["revision"], revision);
                assert_eq!(summary["coverage"]["spatial"], json!([3, 3]));
                assert!(!summary["next"].as_array().unwrap().is_empty());
            }
            other => panic!("expected bounded review text before image, got {other:?}"),
        }
        assert_eq!(structured(&review_preview)["revision"], revision);
        assert_eq!(structured(&review_preview)["preview"]["included"], true);
        assert_eq!(structured(&review_preview)["preview"]["revision"], revision);
        assert_eq!(
            structured(&review_preview)["preview"]["views"],
            json!(["front", "side", "three-quarter"])
        );
        assert!(structured(&review_preview)["preview"].get("png").is_none());
        assert_eq!(
            transport.render_log.lock().unwrap().last().unwrap()["baseRevision"],
            revision
        );

        // Safe delivery: export, save and snapshot stay revision-pinned and path-free.
        let exported =
            workflow_call(&server, EXPORT_SCENE, json!({ "baseRevision": revision })).await;
        assert_eq!(exported.is_error, Some(false));
        assert_eq!(structured(&exported)["revision"], revision);
        assert_eq!(structured(&exported)["filename"], "Export fixture.glb");
        assert!(structured(&exported).get("glb").is_none());
        assert!(matches!(exported.content[0], ContentBlock::Resource(_)));

        let saved = workflow_call(&server, SAVE_PROJECT, json!({ "baseRevision": revision })).await;
        assert_eq!(saved.is_error, Some(false));
        assert_eq!(structured(&saved)["outcome"], "saved");
        assert_eq!(structured(&saved)["revision"], revision);
        assert!(structured(&saved).get("path").is_none());
        assert!(!compact_json(structured(&saved)).contains("/Users/"));

        let snapshot = workflow_call(
            &server,
            SNAPSHOT_PROJECT,
            json!({ "baseRevision": revision }),
        )
        .await;
        assert_eq!(snapshot.is_error, Some(false));
        assert_eq!(structured(&snapshot)["revision"], revision);
        assert_eq!(structured(&snapshot)["mediaType"], "application/zip");
        assert!(structured(&snapshot).get("bytes").is_none());
        assert!(matches!(snapshot.content[0], ContentBlock::Resource(_)));

        // Explicit revision-pinned delivery logs.
        assert_eq!(
            transport.export_log.lock().unwrap().last().unwrap()["baseRevision"],
            revision
        );
        assert_eq!(
            transport.save_log.lock().unwrap().last().unwrap()["baseRevision"],
            revision
        );
        assert_eq!(
            transport.snapshot_log.lock().unwrap().last().unwrap()["baseRevision"],
            revision
        );

        // Every recorded batch pinned the revision returned by the previous call
        // (the stale attempt is the deliberate repeated baseRevision 22).
        let batches = transport.applied_batches.lock().unwrap().clone();
        let expected_bases = [
            7u64, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 22, 23,
        ];
        assert_eq!(batches.len(), expected_bases.len());
        for (batch, expected_base) in batches.iter().zip(expected_bases) {
            assert_eq!(batch["baseRevision"], expected_base);
        }
    }

    #[tokio::test]
    async fn full_profile_legacy_workflow_stays_supported_and_hides_compact_tools() {
        let transport = Arc::new(WorkflowTransport::default());
        let server = SceneServer::with_profile(transport.clone(), CatalogProfile::Full);

        transport.push_inspect(
            json!({ "kind": "summary" }),
            fixture_at_revision(workflow_fixture("review-model-summary.json"), 7),
        );
        let summary = workflow_call(
            &server,
            INSPECT_SCENE,
            json!({ "query": { "kind": "summary" } }),
        )
        .await;
        assert_eq!(summary.is_error, Some(false));
        assert!(text_of(&summary).contains("revision: 7"));
        let mut revision = 7;

        transport.push_apply(apply_success(8, json!({ "partIds": ["part-new"] })));
        let applied = workflow_call(
            &server,
            APPLY_EDITS,
            json!({
                "dslVersion": 1,
                "baseRevision": revision,
                "label": "Legacy batch",
                "commands": [{
                    "type": "add-part",
                    "partId": "part-new",
                    "primitive": "box",
                    "position": { "x": 0.0, "y": 0.5, "z": 0.0 }
                }]
            }),
        )
        .await;
        assert_eq!(applied.is_error, Some(false));
        revision = structured(&applied)["revision"].as_u64().unwrap();
        assert_eq!(revision, 8);

        let rendered =
            workflow_call(&server, RENDER_SCENE, json!({ "baseRevision": revision })).await;
        assert_eq!(rendered.is_error, Some(false));
        assert_eq!(structured(&rendered)["revision"], revision);

        let exported =
            workflow_call(&server, EXPORT_SCENE, json!({ "baseRevision": revision })).await;
        assert_eq!(exported.is_error, Some(false));
        assert_eq!(structured(&exported)["revision"], revision);

        let saved = workflow_call(&server, SAVE_PROJECT, json!({ "baseRevision": revision })).await;
        assert_eq!(saved.is_error, Some(false));
        assert_eq!(structured(&saved)["revision"], revision);

        let snapshot = workflow_call(
            &server,
            SNAPSHOT_PROJECT,
            json!({ "baseRevision": revision }),
        )
        .await;
        assert_eq!(snapshot.is_error, Some(false));
        assert_eq!(structured(&snapshot)["revision"], revision);

        // Legacy full catalog does not advertise or dispatch compact-only adapters.
        let listed = server.get_info();
        assert!(listed.capabilities.tools.is_some());
        for name in [
            CREATE_PART,
            ASSEMBLE,
            REPEAT,
            STYLE_PARTS,
            BUILD_ASSEMBLY,
            RENDER_PREVIEW,
            INSPECT_OBJECT,
            REVIEW_MODEL,
        ] {
            let error = server
                .dispatch(
                    name,
                    json!({ "baseRevision": revision })
                        .as_object()
                        .unwrap()
                        .clone(),
                )
                .await
                .unwrap_err();
            assert!(error.message.contains("unknown tool"), "{name}");
        }
    }

    fn specialist_role_host_for_test(role: &str) -> Arc<specialist::SpecialistHost> {
        let config = include_str!("../fixtures/specialist-config-role-director.json").replacen(
            "\"role\": \"director\"",
            &format!("\"role\": \"{role}\""),
            1,
        );
        Arc::new(
            specialist::SpecialistHost::from_json_str(&config)
                .expect("role fixture config is valid"),
        )
    }

    fn specialist_role_server(role: &str, transport: Arc<RecordingTransport>) -> SceneServer {
        SceneServer::with_profile(transport, CatalogProfile::Compact)
            .with_specialist(specialist_role_host_for_test(role))
    }

    async fn role_dispatch(server: &SceneServer, name: &str, arguments: Value) -> CallToolResult {
        match server
            .dispatch(name, arguments.as_object().cloned().unwrap_or_default())
            .await
            .expect("configured tool dispatches")
        {
            CallToolResponse::Complete(result) => result,
            other => panic!("expected complete tool response, got {other:?}"),
        }
    }

    fn assert_role_denied(
        result: &CallToolResult,
        expected_path: Option<&str>,
        forbidden_echo: Option<&str>,
    ) {
        assert_eq!(
            result.is_error,
            Some(true),
            "{:?}",
            result.structured_content
        );
        let value = structured(result);
        assert_eq!(value["code"], specialist::ERR_ROLE_NOT_ALLOWED);
        assert_eq!(value["ok"], false);
        if let Some(path) = expected_path {
            assert_eq!(value["path"], path);
            assert_eq!(value["details"]["path"], path);
        }
        let text = text_of(result);
        assert!(text.len() <= 1024, "role denial must stay bounded: {text}");
        if let Some(secret) = forbidden_echo {
            assert!(!text.contains(secret), "role denial leaked caller text");
            assert!(
                !value.to_string().contains(secret),
                "structured denial leaked caller text"
            );
        }
    }

    fn add_part_command(part_id: &str) -> Value {
        json!({
            "type": "add-part",
            "partId": part_id,
            "primitive": "box",
            "position": { "x": 0.0, "y": 0.0, "z": 0.0 }
        })
    }

    #[tokio::test]
    async fn specialist_forbidden_mixed_batches_fail_atomically_with_indexed_paths() {
        let transport = Arc::new(RecordingTransport::default());
        let server = specialist_role_server("geometry", transport.clone());
        let allowed = add_part_command("part-ok");
        let forbidden = json!({
            "type": "fill-face",
            "faceRef": { "partId": "part-ok", "name": "front" },
            "color": [10, 20, 30, 255]
        });

        let mixed = role_dispatch(
            &server,
            APPLY_EDITS,
            json!({
                "dslVersion": 1,
                "baseRevision": 7,
                "commands": [allowed.clone(), forbidden.clone()]
            }),
        )
        .await;
        assert_role_denied(&mixed, Some("commands[1].type"), Some("fill-face"));
        assert!(
            transport.batch.lock().unwrap().is_none(),
            "mixed batch forwarded"
        );

        let chunks = role_dispatch(
            &server,
            APPLY_EDITS,
            json!({
                "dslVersion": 1,
                "baseRevision": 7,
                "chunks": [
                    { "commands": [allowed.clone()] },
                    { "commands": [forbidden.clone()] }
                ]
            }),
        )
        .await;
        assert_role_denied(
            &chunks,
            Some("chunks[1].commands[0].type"),
            Some("fill-face"),
        );
        assert!(transport.batch.lock().unwrap().is_none());

        let nested_forbidden = role_dispatch(
            &server,
            APPLY_EDITS,
            json!({
                "dslVersion": 1,
                "baseRevision": 7,
                "commands": [{
                    "type": "add-part",
                    "primitive": "box",
                    "partId": "part-ok",
                    "commands": [forbidden.clone()]
                }]
            }),
        )
        .await;
        assert_role_denied(
            &nested_forbidden,
            Some("commands[0].commands[0].type"),
            Some("fill-face"),
        );
        assert!(transport.batch.lock().unwrap().is_none());

        let nested_allowed = role_dispatch(
            &server,
            APPLY_EDITS,
            json!({
                "dslVersion": 1,
                "baseRevision": 7,
                "commands": [{
                    "type": "add-part",
                    "primitive": "box",
                    "partId": "part-ok",
                    "commands": [allowed.clone()]
                }]
            }),
        )
        .await;
        assert_role_denied(&nested_allowed, Some("commands[0].commands"), None);
        assert!(transport.batch.lock().unwrap().is_none());

        for (label, batch, path) in [
            (
                "unknown command",
                json!({
                    "dslVersion": 1, "baseRevision": 7,
                    "commands": [{ "type": "secret-command-id" }]
                }),
                "commands[0].type",
            ),
            (
                "missing type",
                json!({
                    "dslVersion": 1, "baseRevision": 7,
                    "commands": [{ "partId": "secret-part-id" }]
                }),
                "commands[0].type",
            ),
            (
                "non-string type",
                json!({
                    "dslVersion": 1, "baseRevision": 7,
                    "commands": [{ "type": { "secret": "secret-part-id" } }]
                }),
                "commands[0].type",
            ),
            (
                "non-object command",
                json!({
                    "dslVersion": 1, "baseRevision": 7,
                    "commands": ["secret-part-id"]
                }),
                "commands[0]",
            ),
            (
                "malformed chunks",
                json!({
                    "dslVersion": 1, "baseRevision": 7,
                    "chunks": [{ "commands": [{ "type": "secret-command-id" }] }]
                }),
                "chunks[0].commands[0].type",
            ),
            (
                "missing chunks",
                json!({
                    "dslVersion": 1, "baseRevision": 7,
                    "chunks": [{}]
                }),
                "chunks[0].commands",
            ),
        ] {
            let result = role_dispatch(&server, APPLY_EDITS, batch).await;
            assert_role_denied(&result, Some(path), Some("secret"));
            assert!(
                transport.batch.lock().unwrap().is_none(),
                "{label} forwarded"
            );
        }

        // Secondary unrestricted read tools validate embedded batches too.
        let rendered = role_dispatch(
            &server,
            RENDER_SCENE,
            json!({
                "baseRevision": 7,
                "previewBatch": {
                    "dslVersion": 1,
                    "baseRevision": 7,
                    "commands": [forbidden.clone()]
                }
            }),
        )
        .await;
        assert_role_denied(
            &rendered,
            Some("previewBatch.commands[0].type"),
            Some("fill-face"),
        );
        assert!(transport.render.lock().unwrap().is_none());

        let inspected = role_dispatch(
            &server,
            INSPECT_SCENE,
            json!({
                "query": {
                    "kind": "edit-batch-preflight",
                    "baseRevision": 7,
                    "commands": [forbidden.clone()]
                }
            }),
        )
        .await;
        assert_role_denied(
            &inspected,
            Some("query.commands[0].type"),
            Some("fill-face"),
        );
        assert!(transport.query.lock().unwrap().is_none());

        let surface_transport = Arc::new(RecordingTransport::default());
        let surface = specialist_role_server("surface", surface_transport.clone());
        let weld_preview = role_dispatch(
            &surface,
            INSPECT_SCENE,
            json!({
                "query": {
                    "kind": "weld-preview",
                    "baseRevision": 7,
                    "command": { "type": "weld-parts" }
                }
            }),
        )
        .await;
        assert_role_denied(
            &weld_preview,
            Some("query.command.type"),
            Some("weld-parts"),
        );
        assert!(surface_transport.query.lock().unwrap().is_none());

        // Valid role-allowed batches still forward unchanged.
        let allowed_result = role_dispatch(
            &server,
            APPLY_EDITS,
            json!({
                "dslVersion": 1,
                "baseRevision": 7,
                "commands": [allowed]
            }),
        )
        .await;
        assert_eq!(allowed_result.is_error, Some(false));
        assert!(transport.batch.lock().unwrap().is_some());
    }

    #[tokio::test]
    async fn specialist_wrapped_compact_batches_validate_expanded_commands() {
        let transport = Arc::new(RecordingTransport::default());
        let geometry = specialist_role_server("geometry", transport.clone());
        let blockout = SceneServer::with_profile(transport.clone(), CatalogProfile::Compact)
            .with_specialist(specialist_role_host_for_test("blockout"));
        let surface = specialist_role_server("surface", transport.clone());

        // Blockout assemble connect expands to connect-points, which is
        // geometry-only in the matrix: denied before forwarding.
        let connect = role_dispatch(
            &blockout,
            ASSEMBLE,
            json!({
                "baseRevision": 7,
                "mode": "connect",
                "partId": "strut-1",
                "primitive": "box",
                "from": { "x": 0.0, "y": 0.0, "z": 0.0 },
                "to": { "x": 1.0, "y": 0.0, "z": 0.0 },
                "size": 0.2
            }),
        )
        .await;
        assert_role_denied(&connect, Some("commands[0].type"), Some("connect-points"));
        assert!(transport.batch.lock().unwrap().is_none());

        let created = role_dispatch(
            &blockout,
            CREATE_PART,
            json!({
                "baseRevision": 7,
                "partId": "crate-1",
                "primitive": "box",
                "dimensions": { "x": 1.0, "y": 1.0, "z": 1.0 }
            }),
        )
        .await;
        assert_eq!(created.is_error, Some(false));
        assert!(transport.batch.lock().unwrap().is_some());
        *transport.batch.lock().unwrap() = None;

        // Geometry build_assembly compiles steps; a material style step
        // expands to surface commands and is denied with the step path.
        let assembly_denied = role_dispatch(
            &geometry,
            BUILD_ASSEMBLY,
            json!({
                "baseRevision": 7,
                "preflight": true,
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
        )
        .await;
        assert_role_denied(&assembly_denied, Some("steps[1].op"), Some("mat-a"));
        assert!(transport.batch.lock().unwrap().is_none());
        assert!(transport.query.lock().unwrap().is_none());

        let nested_assembly = role_dispatch(
            &geometry,
            BUILD_ASSEMBLY,
            json!({
                "baseRevision": 7,
                "steps": [
                    { "op": "group", "groupId": "group-a", "name": "Group A" },
                    {
                        "op": "create_part",
                        "partId": "part-a",
                        "primitive": "box",
                        "dimensions": { "x": 1.0, "y": 1.0, "z": 1.0 },
                        "commands": [
                            { "type": "fill-face", "faceId": "secret-face-id", "color": [1, 2, 3, 255] }
                        ]
                    }
                ]
            }),
        )
        .await;
        assert_role_denied(
            &nested_assembly,
            Some("steps[1].commands[0].type"),
            Some("secret-face-id"),
        );
        assert!(transport.batch.lock().unwrap().is_none());

        let assembly_allowed = role_dispatch(
            &geometry,
            BUILD_ASSEMBLY,
            json!({
                "baseRevision": 7,
                "steps": [
                    { "op": "group", "groupId": "group-a", "name": "Group A" },
                    {
                        "op": "create_part",
                        "partId": "part-a",
                        "primitive": "box",
                        "dimensions": { "x": 1.0, "y": 1.0, "z": 1.0 },
                        "parentGroupId": "group-a"
                    }
                ]
            }),
        )
        .await;
        assert_eq!(assembly_allowed.is_error, Some(false));
        assert!(transport.batch.lock().unwrap().is_some());
        *transport.batch.lock().unwrap() = None;

        let styled = role_dispatch(
            &surface,
            STYLE_PARTS,
            json!({
                "baseRevision": 7,
                "style": "color",
                "partIds": ["part-a"],
                "color": "#ff0000"
            }),
        )
        .await;
        assert_eq!(styled.is_error, Some(false));
        assert!(transport.batch.lock().unwrap().is_some());
    }

    #[tokio::test]
    async fn specialist_reviewer_is_read_only_even_for_unadvertised_tools() {
        let transport = Arc::new(RecordingTransport::default());
        let reviewer = specialist_role_server("reviewer", transport.clone());
        let cases = [
            (
                APPLY_EDITS,
                json!({
                    "dslVersion": 1, "baseRevision": 7,
                    "commands": [add_part_command("secret-part-id")]
                }),
            ),
            (EXPORT_SCENE, json!({ "baseRevision": 7 })),
            (SAVE_PROJECT, json!({ "baseRevision": 7 })),
            (
                NEW_PROJECT,
                json!({ "baseRevision": 7, "template": "blank" }),
            ),
            (OPEN_PROJECT, json!({ "baseRevision": 7 })),
            (IMPORT_MODEL, json!({ "baseRevision": 7 })),
            (INSERT_COMPONENT, json!({ "baseRevision": 7 })),
            (
                BAKE_SURFACE_NORMALS,
                json!({ "action": "status", "jobId": "secret-job-id" }),
            ),
            (
                ASSIGN_NORMAL_MAP,
                json!({ "baseRevision": 7, "textureId": "secret-texture-id" }),
            ),
            (
                CREATE_PART,
                json!({
                    "baseRevision": 7, "partId": "secret-part-id",
                    "primitive": "box", "dimensions": { "x": 1.0 }
                }),
            ),
            (
                REPEAT,
                json!({
                    "baseRevision": 7, "partId": "secret-part-id",
                    "idPrefix": "row", "kind": "linear", "count": 2,
                    "offset": { "x": 1.0, "y": 0.0, "z": 0.0 }
                }),
            ),
            (
                ASSEMBLE,
                json!({
                    "baseRevision": 7, "partId": "secret-part-id",
                    "placement": { "relativeTo": "secret-target-id" }
                }),
            ),
            (
                STYLE_PARTS,
                json!({
                    "baseRevision": 7, "style": "color",
                    "partIds": ["secret-part-id"], "color": "#ffffff"
                }),
            ),
            (
                BUILD_ASSEMBLY,
                json!({
                    "baseRevision": 7,
                    "steps": [{ "op": "group", "groupId": "secret-group-id", "name": "G" }]
                }),
            ),
        ];
        for (tool, arguments) in cases {
            let result = role_dispatch(&reviewer, tool, arguments).await;
            assert_role_denied(&result, None, Some("secret"));
        }
        let unknown = role_dispatch(
            &reviewer,
            "secret-tool-id",
            json!({ "secret": "secret-value" }),
        )
        .await;
        assert_role_denied(&unknown, None, Some("secret-tool-id"));
        assert!(transport.batch.lock().unwrap().is_none());
        assert!(transport.export.lock().unwrap().is_none());
        assert!(transport.save.lock().unwrap().is_none());
        assert!(transport.new_project.lock().unwrap().is_none());
        assert!(transport.open_project.lock().unwrap().is_none());
        assert!(transport.import_model.lock().unwrap().is_none());
        assert!(transport.insert_component.lock().unwrap().is_none());
        assert!(transport.assign_normal_map.lock().unwrap().is_none());
        assert!(transport.bake.lock().unwrap().is_none());

        // Shared read-only paths remain available, including candidate
        // previews, inspection, renders and snapshots.
        let inspect = role_dispatch(
            &reviewer,
            INSPECT_SCENE,
            json!({ "query": { "kind": "summary" } }),
        )
        .await;
        assert_eq!(inspect.is_error, Some(false));
        assert!(transport.query.lock().unwrap().is_some());

        let render = role_dispatch(
            &reviewer,
            RENDER_SCENE,
            json!({ "baseRevision": 7, "bakeCandidateId": "candidate-1" }),
        )
        .await;
        assert_eq!(render.is_error, Some(false));
        assert!(transport.render.lock().unwrap().is_some());

        let snapshot =
            role_dispatch(&reviewer, SNAPSHOT_PROJECT, json!({ "baseRevision": 7 })).await;
        assert_eq!(snapshot.is_error, Some(false));
        assert!(transport.snapshot.lock().unwrap().is_some());

        let reference = role_dispatch(
            &reviewer,
            GET_MODELING_REFERENCE,
            json!({ "topic": "index" }),
        )
        .await;
        assert_eq!(reference.is_error, Some(false));
        assert_eq!(structured(&reference)["role"], "reviewer");
    }

    #[tokio::test]
    async fn specialist_director_export_authorization_and_artist_denials() {
        let transport = Arc::new(RecordingTransport::default());
        let director = specialist_role_server("director", transport.clone());
        let exported = role_dispatch(&director, EXPORT_SCENE, json!({ "baseRevision": 7 })).await;
        assert_eq!(exported.is_error, Some(false));
        assert!(transport.export.lock().unwrap().is_some());
        let saved = role_dispatch(&director, SAVE_PROJECT, json!({ "baseRevision": 7 })).await;
        assert_eq!(saved.is_error, Some(false));
        assert!(transport.save.lock().unwrap().is_some());
        for (tool, arguments) in [
            (
                APPLY_EDITS,
                json!({
                    "dslVersion": 1, "baseRevision": 7,
                    "commands": [add_part_command("part-a")]
                }),
            ),
            (IMPORT_MODEL, json!({ "baseRevision": 7 })),
            (
                CREATE_PART,
                json!({
                    "baseRevision": 7, "partId": "part-a", "primitive": "box",
                    "dimensions": { "x": 1.0 }
                }),
            ),
            (
                BAKE_SURFACE_NORMALS,
                json!({ "action": "status", "jobId": "job-1" }),
            ),
        ] {
            let denied = role_dispatch(&director, tool, arguments).await;
            assert_role_denied(&denied, None, None);
        }
        assert!(transport.batch.lock().unwrap().is_none());
        assert!(transport.import_model.lock().unwrap().is_none());
        assert!(transport.bake.lock().unwrap().is_none());

        for role in [
            "blockout",
            "geometry",
            "surface",
            "animation",
            "cinematographer",
            "reviewer",
        ] {
            let transport = Arc::new(RecordingTransport::default());
            let server = specialist_role_server(role, transport.clone());
            let denied = role_dispatch(&server, EXPORT_SCENE, json!({ "baseRevision": 7 })).await;
            assert_role_denied(&denied, None, None);
            assert!(
                transport.export.lock().unwrap().is_none(),
                "{role} export must not forward"
            );
        }
    }

    #[tokio::test]
    async fn specialist_surface_bake_rejects_removal_and_keeps_read_only_jobs() {
        let transport = Arc::new(RecordingTransport::default());
        let surface = specialist_role_server("surface", transport.clone());

        for (label, arguments) in [
            (
                "start rigid-rest preview",
                json!({
                    "action": "start",
                    "baseRevision": 7,
                    "sourcePartIds": ["source"],
                    "receiverPartIds": ["receiver"],
                    "projectionDistance": 0.5,
                    "posePolicy": "rigid-rest"
                }),
            ),
            ("status", json!({ "action": "status", "jobId": "job-1" })),
            (
                "cancel",
                json!({ "action": "cancel", "candidateId": "candidate-1" }),
            ),
            (
                "commit maps only",
                json!({
                    "action": "commit",
                    "candidateId": "candidate-1",
                    "baseRevision": 7
                }),
            ),
        ] {
            let result = role_dispatch(&surface, BAKE_SURFACE_NORMALS, arguments).await;
            assert_eq!(result.is_error, Some(false), "{label}");
            assert!(
                transport.bake.lock().unwrap().is_some(),
                "{label} forwarded"
            );
        }

        let removal_transport = Arc::new(RecordingTransport::default());
        let surface = specialist_role_server("surface", removal_transport.clone());
        let removal = role_dispatch(
            &surface,
            BAKE_SURFACE_NORMALS,
            json!({
                "action": "commit",
                "candidateId": "candidate-1",
                "baseRevision": 7,
                "removePartIds": ["secret-source-id"]
            }),
        )
        .await;
        assert_role_denied(&removal, Some("removePartIds"), Some("secret-source-id"));
        assert!(removal_transport.bake.lock().unwrap().is_none());

        // Non-surface roles cannot call bake even for status.
        let geometry_transport = Arc::new(RecordingTransport::default());
        let geometry = specialist_role_server("geometry", geometry_transport.clone());
        let denied = role_dispatch(
            &geometry,
            BAKE_SURFACE_NORMALS,
            json!({ "action": "status", "jobId": "job-1" }),
        )
        .await;
        assert_role_denied(&denied, None, None);
        assert!(geometry_transport.bake.lock().unwrap().is_none());
    }

    #[tokio::test]
    async fn specialist_cinematographer_allows_camera_edits_and_previews_and_denies_model_keys_and_files(
    ) {
        let transport = Arc::new(RecordingTransport::default());
        let camera = specialist_role_server("cinematographer", transport.clone());
        let camera_batch = json!({
            "dslVersion": 1,
            "baseRevision": 7,
            "label": "Cinematographer escort move",
            "commands": [
                {
                    "type": "save-camera",
                    "cameraId": "escort-cam",
                    "name": "Escort",
                    "position": { "x": 0.0, "y": 2.0, "z": 10.0 },
                    "target": { "x": 0.0, "y": 0.0, "z": 0.0 },
                    "projection": "perspective",
                    "fovDegrees": 50
                },
                {
                    "type": "set-camera-key",
                    "cameraId": "escort-cam",
                    "clipId": "clip-escort",
                    "frame": 0,
                    "eye": { "x": 0.0, "y": 2.0, "z": 10.0 },
                    "rotation": { "x": 0.0, "y": 0.0, "z": 0.0, "w": 1.0 },
                    "focus": 10.0,
                    "fovDegrees": 50
                },
                {
                    "type": "bind-camera",
                    "cameraId": "escort-cam",
                    "attachmentNodeId": "part-window",
                    "attachmentOffset": { "x": 0.0, "y": 0.0, "z": 2.0 }
                },
                {
                    "type": "detach-camera",
                    "cameraId": "escort-cam",
                    "clipId": "clip-escort",
                    "frame": 0
                }
            ]
        });
        let applied = role_dispatch(&camera, APPLY_EDITS, camera_batch.clone()).await;
        assert_eq!(applied.is_error, Some(false), "{applied:?}");
        assert_eq!(
            transport.batch.lock().unwrap().as_ref(),
            Some(&camera_batch)
        );

        // Shot preview and scoped subject reads remain available.
        let preview = role_dispatch(
            &camera,
            RENDER_SCENE,
            json!({
                "baseRevision": 7,
                "views": [
                    { "cameraId": "escort-cam", "frame": 0, "animated": true },
                    { "cameraId": "escort-cam", "frame": 12, "animated": true }
                ],
                "clipId": "clip-escort"
            }),
        )
        .await;
        assert_eq!(preview.is_error, Some(false), "{preview:?}");
        assert!(transport.render.lock().unwrap().is_some());
        let preview_batch = role_dispatch(
            &camera,
            RENDER_SCENE,
            json!({
                "baseRevision": 7,
                "previewBatch": {
                    "dslVersion": 1,
                    "baseRevision": 7,
                    "commands": [{
                        "type": "set-camera-key",
                        "cameraId": "escort-cam",
                        "clipId": "clip-escort",
                        "frame": 12,
                        "eye": { "x": 1.0, "y": 2.0, "z": 10.0 },
                        "rotation": { "x": 0.0, "y": 0.0, "z": 0.0, "w": 1.0 },
                        "focus": 10.0,
                        "fovDegrees": 50
                    }]
                }
            }),
        )
        .await;
        assert_eq!(preview_batch.is_error, Some(false), "{preview_batch:?}");
        let inspected = role_dispatch(
            &camera,
            INSPECT_SCENE,
            json!({ "query": { "kind": "camera-keys", "cameraId": "escort-cam", "clipId": "clip-escort", "frame": 12 } }),
        )
        .await;
        assert_eq!(inspected.is_error, Some(false), "{inspected:?}");
        let shot_plan = role_dispatch(
            &camera,
            INSPECT_SCENE,
            json!({ "query": {
                "kind": "shot-plan",
                "clipId": "clip-escort",
                "views": [{ "cameraId": "escort-cam", "frame": 0 }]
            } }),
        )
        .await;
        assert_eq!(shot_plan.is_error, Some(false), "{shot_plan:?}");
        *transport.batch.lock().unwrap() = None;

        // Model-key edits are denied atomically, including mixed and nested
        // batches and embedded preview batches.
        let mixed = role_dispatch(
            &camera,
            APPLY_EDITS,
            json!({
                "dslVersion": 1,
                "baseRevision": 7,
                "commands": [
                    {
                        "type": "set-camera-key",
                        "cameraId": "escort-cam",
                        "clipId": "clip-escort",
                        "frame": 0,
                        "eye": { "x": 0.0, "y": 2.0, "z": 10.0 },
                        "rotation": { "x": 0.0, "y": 0.0, "z": 0.0, "w": 1.0 },
                        "focus": 10.0,
                        "fovDegrees": 50
                    },
                    {
                        "type": "set-key",
                        "clipId": "clip-escort",
                        "nodeId": "part-window",
                        "frame": 0,
                        "position": { "x": 0.0, "y": 0.0, "z": 0.0 },
                        "rotation": { "x": 0.0, "y": 0.0, "z": 0.0, "w": 1.0 }
                    }
                ]
            }),
        )
        .await;
        assert_role_denied(&mixed, Some("commands[1].type"), Some("set-key"));
        assert!(transport.batch.lock().unwrap().is_none());

        let nested = role_dispatch(
            &camera,
            APPLY_EDITS,
            json!({
                "dslVersion": 1,
                "baseRevision": 7,
                "chunks": [{
                    "commands": [{
                        "type": "save-camera",
                        "cameraId": "escort-cam",
                        "commands": [{ "type": "delete-part", "partId": "secret-part-id" }]
                    }]
                }]
            }),
        )
        .await;
        assert_role_denied(
            &nested,
            Some("chunks[0].commands[0].commands[0].type"),
            Some("secret-part-id"),
        );
        assert!(transport.batch.lock().unwrap().is_none());

        let lighting = role_dispatch(
            &camera,
            APPLY_EDITS,
            json!({
                "dslVersion": 1,
                "baseRevision": 7,
                "commands": [{
                    "type": "set-presentation",
                    "directional": { "color": [255, 255, 255], "intensity": 2.0, "direction": { "x": 1.0, "y": 1.0, "z": 1.0 } }
                }]
            }),
        )
        .await;
        assert_role_denied(
            &lighting,
            Some("commands[0].type"),
            Some("set-presentation"),
        );

        let preview_model_key = role_dispatch(
            &camera,
            RENDER_SCENE,
            json!({
                "baseRevision": 7,
                "previewBatch": {
                    "dslVersion": 1,
                    "baseRevision": 7,
                    "commands": [{ "type": "set-key", "clipId": "clip-escort", "nodeId": "secret-node", "frame": 0 }]
                }
            }),
        )
        .await;
        assert_role_denied(
            &preview_model_key,
            Some("previewBatch.commands[0].type"),
            Some("secret-node"),
        );

        let preflight_model_key = role_dispatch(
            &camera,
            INSPECT_SCENE,
            json!({ "query": {
                "kind": "edit-batch-preflight",
                "baseRevision": 7,
                "commands": [{ "type": "create-clip", "clipId": "secret-clip-id" }]
            } }),
        )
        .await;
        assert_role_denied(
            &preflight_model_key,
            Some("query.commands[0].type"),
            Some("secret-clip-id"),
        );

        *transport.render.lock().unwrap() = None;
        let preview_candidate_model_key = role_dispatch(
            &camera,
            RENDER_PREVIEW,
            json!({
                "baseRevision": 7,
                "candidates": [
                    {
                        "id": "candidate-a",
                        "previewBatch": {
                            "dslVersion": 1,
                            "baseRevision": 7,
                            "commands": [{ "type": "add-part", "partId": "secret-part-id" }]
                        }
                    },
                    {
                        "id": "candidate-b",
                        "previewBatch": {
                            "dslVersion": 1,
                            "baseRevision": 7,
                            "commands": [{ "type": "set-camera-key", "cameraId": "secret-camera-id" }]
                        }
                    }
                ]
            }),
        )
        .await;
        assert_role_denied(
            &preview_candidate_model_key,
            Some("candidates[0].previewBatch.commands[0].type"),
            Some("secret-part-id"),
        );
        assert!(transport.render.lock().unwrap().is_none());

        // review_model candidate batches are validated against the same role
        // matrix before parsing, review reads or candidate renders.
        *transport.render.lock().unwrap() = None;
        *transport.query.lock().unwrap() = None;
        let review_candidate_model_key = role_dispatch(
            &camera,
            REVIEW_MODEL,
            json!({
                "baseRevision": 7,
                "candidates": [
                    {
                        "id": "candidate-a",
                        "previewBatch": {
                            "dslVersion": 1,
                            "baseRevision": 7,
                            "commands": [{ "type": "add-part", "partId": "secret-part-id" }]
                        }
                    },
                    {
                        "id": "candidate-b",
                        "previewBatch": {
                            "dslVersion": 1,
                            "baseRevision": 7,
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
        )
        .await;
        assert_role_denied(
            &review_candidate_model_key,
            Some("candidates[0].previewBatch.commands[0].type"),
            Some("secret-part-id"),
        );
        assert!(transport.render.lock().unwrap().is_none());
        assert!(transport.query.lock().unwrap().is_none());
        assert!(transport.batch.lock().unwrap().is_none());

        // No file, save, export, import, geometry, material or lighting tool
        // paths are granted.
        let transport_after = transport.batch.lock().unwrap().clone();
        assert!(transport_after.is_none());
        for (tool, arguments) in [
            (EXPORT_SCENE, json!({ "baseRevision": 7 })),
            (SAVE_PROJECT, json!({ "baseRevision": 7 })),
            (
                NEW_PROJECT,
                json!({ "baseRevision": 7, "template": "blank" }),
            ),
            (OPEN_PROJECT, json!({ "baseRevision": 7 })),
            (IMPORT_MODEL, json!({ "baseRevision": 7 })),
            (INSERT_COMPONENT, json!({ "baseRevision": 7 })),
            (
                STYLE_PARTS,
                json!({
                    "baseRevision": 7,
                    "style": "color",
                    "partIds": ["secret-part-id"],
                    "color": "#ffffff"
                }),
            ),
            (
                CREATE_PART,
                json!({
                    "baseRevision": 7,
                    "partId": "secret-part-id",
                    "primitive": "box",
                    "dimensions": { "x": 1.0, "y": 1.0, "z": 1.0 }
                }),
            ),
            (
                BUILD_ASSEMBLY,
                json!({
                    "baseRevision": 7,
                    "steps": [{ "op": "group", "groupId": "secret-group-id", "name": "G" }]
                }),
            ),
            (
                BAKE_SURFACE_NORMALS,
                json!({ "action": "status", "jobId": "secret-job-id" }),
            ),
            (
                ASSIGN_NORMAL_MAP,
                json!({ "baseRevision": 7, "textureId": "secret-texture-id" }),
            ),
        ] {
            let denied = role_dispatch(&camera, tool, arguments).await;
            assert_role_denied(&denied, None, Some("secret"));
        }
        assert!(transport.export.lock().unwrap().is_none());
        assert!(transport.save.lock().unwrap().is_none());
        assert!(transport.new_project.lock().unwrap().is_none());
        assert!(transport.open_project.lock().unwrap().is_none());
        assert!(transport.import_model.lock().unwrap().is_none());
        assert!(transport.insert_component.lock().unwrap().is_none());
        assert!(transport.assign_normal_map.lock().unwrap().is_none());
        assert!(transport.bake.lock().unwrap().is_none());
        assert!(transport.batch.lock().unwrap().is_none());
    }

    #[tokio::test]
    async fn cinematic_plan_execute_dispatch_is_sequence_director_lease_gated() {
        // Validator unit checks: lease principal binds the role; caller
        // text, raw batches and missing handles fail closed.
        let execute_query = |extra: Value| {
            let mut query = json!({
                "kind": "cinematic-plan",
                "action": "execute",
                "handle": "cinematic-plan-0123456789abcdef",
                "digest": "0123456789abcdef",
            });
            query.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            query.as_object().unwrap().clone()
        };
        let gate = specialist::validate_sequence_director_cinematic_execute;
        type Role = specialist::SpecialistRole;
        assert!(gate(Role::SequenceDirector, Some(Role::SequenceDirector), &execute_query(json!({}))).is_ok());
        assert!(gate(Role::SequenceDirector, None, &execute_query(json!({}))).is_err());
        assert!(gate(Role::SequenceDirector, Some(Role::Geometry), &execute_query(json!({}))).is_err());
        assert!(gate(Role::Geometry, Some(Role::Geometry), &execute_query(json!({}))).is_err());
        assert!(gate(Role::SequenceDirector, Some(Role::SequenceDirector), &execute_query(json!({"role": "geometry"}))).is_err());
        assert!(gate(Role::SequenceDirector, Some(Role::SequenceDirector), &execute_query(json!({"commands": []}))).is_err());

        let execute_args = json!({
            "query": {
                "kind": "cinematic-plan",
                "action": "execute",
                "handle": "cinematic-plan-0123456789abcdef",
                "digest": "0123456789abcdef",
            }
        });

        // Sequence-director host: the pinned execute forwards unchanged.
        let transport = Arc::new(RecordingTransport::default());
        *transport.inspect_reply.lock().unwrap() = Some(json!({
            "kind": "cinematic-plan",
            "action": "execute",
            "revision": 1,
            "execution": { "ok": true, "code": null, "handle": "cinematic-plan-0123456789abcdef", "revision": 1 }
        }));
        let director = specialist_role_server("sequence-director", transport.clone());
        let forwarded = role_dispatch(&director, INSPECT_SCENE, execute_args.clone()).await;
        assert_ne!(forwarded.is_error, Some(true), "{:?}", forwarded.structured_content);
        assert!(transport.query.lock().unwrap().is_some(), "SD execute forwarded");

        // Wrong-role host: denied before the transport is touched.
        let geometry_transport = Arc::new(RecordingTransport::default());
        let geometry = specialist_role_server("geometry", geometry_transport.clone());
        let denied = role_dispatch(&geometry, INSPECT_SCENE, execute_args.clone()).await;
        assert_role_denied(&denied, None, Some("cinematic-plan-0123456789abcdef"));
        assert!(geometry_transport.query.lock().unwrap().is_none());

        // Caller-supplied role text and raw commands are denied for SD too.
        for arguments in [
            json!({"query": {"kind": "cinematic-plan", "action": "execute", "handle": "cinematic-plan-0123456789abcdef", "role": "geometry"}}),
            json!({"query": {"kind": "cinematic-plan", "action": "execute", "handle": "cinematic-plan-0123456789abcdef", "commands": [{"type": "set-property-key"}]}}),
        ] {
            let denied_transport = Arc::new(RecordingTransport::default());
            let server = specialist_role_server("sequence-director", denied_transport.clone());
            let denied = role_dispatch(&server, INSPECT_SCENE, arguments).await;
            assert_role_denied(&denied, None, Some("geometry"));
            assert!(denied_transport.query.lock().unwrap().is_none());
        }
    }

    #[tokio::test]
    async fn review_model_stays_compact_only_with_configured_specialist_role() {
        let transport = Arc::new(RecordingTransport::default());
        let server = SceneServer::with_profile(transport.clone(), CatalogProfile::Full)
            .with_specialist(specialist_role_host_for_test("cinematographer"));
        let error = server
            .dispatch(
                REVIEW_MODEL,
                json!({
                    "baseRevision": 7,
                    "candidates": [
                        {
                            "id": "candidate-a",
                            "previewBatch": {
                                "dslVersion": 1,
                                "baseRevision": 7,
                                "commands": [{ "type": "add-part", "partId": "secret-part-id" }]
                            }
                        },
                        {
                            "id": "candidate-b",
                            "previewBatch": {
                                "dslVersion": 1,
                                "baseRevision": 7,
                                "commands": [{ "type": "add-part", "partId": "secret-part-id-b" }]
                            }
                        }
                    ]
                })
                .as_object()
                .unwrap()
                .clone(),
            )
            .await
            .unwrap_err();
        assert!(error.message.contains("unknown tool"), "{}", error.message);
        assert!(transport.render.lock().unwrap().is_none());
        assert!(transport.query.lock().unwrap().is_none());
        assert!(transport.batch.lock().unwrap().is_none());
    }

    #[tokio::test]
    async fn specialist_role_checks_keep_transport_grant_and_replacement_errors_authoritative() {
        let transport = Arc::new(RecordingTransport::default());
        *transport.render_error.lock().unwrap() = Some(SceneTransportError::new(
            codes::ACCESS_DENIED,
            "The user disconnected this scene connection.",
        ));
        let geometry = specialist_role_server("geometry", transport.clone());
        let denied = role_dispatch(&geometry, RENDER_SCENE, json!({ "baseRevision": 7 })).await;
        assert_eq!(denied.is_error, Some(true));
        assert_eq!(structured(&denied)["code"], codes::ACCESS_DENIED);

        *transport.render_error.lock().unwrap() = None;
        *transport.apply_error.lock().unwrap() = Some(SceneTransportError::new(
            codes::PROJECT_REPLACED,
            "The project was replaced.",
        ));
        let replaced = role_dispatch(
            &geometry,
            APPLY_EDITS,
            json!({
                "dslVersion": 1,
                "baseRevision": 7,
                "commands": [add_part_command("part-ok")]
            }),
        )
        .await;
        assert_eq!(replaced.is_error, Some(true));
        assert_eq!(structured(&replaced)["code"], codes::PROJECT_REPLACED);
        assert!(
            transport.batch.lock().unwrap().is_some(),
            "allowed batch forwarded before transport authority"
        );

        *transport.apply_error.lock().unwrap() = None;
        *transport.inspect_error.lock().unwrap() = Some(SceneTransportError::new(
            codes::ACCESS_DENIED,
            "The user disconnected this scene connection.",
        ));
        let inspect = role_dispatch(
            &geometry,
            INSPECT_SCENE,
            json!({ "query": { "kind": "summary" } }),
        )
        .await;
        assert_eq!(structured(&inspect)["code"], codes::ACCESS_DENIED);

        // Without a specialist config, the same batch and export forward
        // exactly as before (no role policy interception).
        let plain_transport = Arc::new(RecordingTransport::default());
        let plain = SceneServer::with_profile(plain_transport.clone(), CatalogProfile::Compact);
        let mixed = role_dispatch(
            &plain,
            APPLY_EDITS,
            json!({
                "dslVersion": 1,
                "baseRevision": 7,
                "commands": [
                    add_part_command("part-ok"),
                    { "type": "fill-face", "faceRef": { "partId": "part-ok", "name": "front" }, "color": [1, 2, 3, 255] }
                ]
            }),
        )
        .await;
        assert_eq!(mixed.is_error, Some(false));
        assert!(plain_transport.batch.lock().unwrap().is_some());
        let plain_export = role_dispatch(&plain, EXPORT_SCENE, json!({ "baseRevision": 7 })).await;
        assert_eq!(plain_export.is_error, Some(false));
        let unknown = plain
            .dispatch("unknown-tool", Map::new())
            .await
            .unwrap_err();
        assert!(unknown.message.contains("unknown tool"));
    }
}
