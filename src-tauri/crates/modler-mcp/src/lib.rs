//! Stdio MCP server that exposes the canonical Modler scene tools.
//!
//! This crate owns MCP discovery, tool descriptions, argument forwarding and
//! result shaping. It deliberately does not implement editor validation,
//! geometry or edit history. Scene traffic goes through [`SceneTransport`];
//! `lowpoly-modler-300.2` supplies the Unix-socket transport. This ticket runs
//! against detached and checked-in fixture transports.

use std::fmt;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;

use rmcp::handler::server::ServerHandler;
use rmcp::model::{
    CallToolRequestParams, CallToolResponse, CallToolResult, ContentBlock, Implementation,
    JsonObject, ListToolsResult, PaginatedRequestParams, ServerCapabilities, ServerConfig, Tool,
    ToolAnnotations,
};
use rmcp::service::RequestContext;
use rmcp::ErrorData as McpError;
use rmcp::RoleServer;
use serde::Deserialize;
use serde_json::{json, Map, Value};

pub use modler_scene_ipc::codes;

mod socket;

pub use socket::SocketTransport;

/// Server identity required by the epic.
pub const SERVER_NAME: &str = "lowpoly-modler";

/// The checked-in schema used for MCP tool discovery.
pub const SCENE_TOOLS_SCHEMA: &str = include_str!("../schema/scene-tools.schema.json");

/// Stable tool names exposed by this release.
pub const INSPECT_SCENE: &str = "inspect_scene";
pub const APPLY_EDITS: &str = "apply_edits";

/// One transport-level failure forwarded to the MCP host.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SceneTransportError {
    pub code: String,
    pub message: String,
}

impl SceneTransportError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }

    fn as_value(&self) -> Value {
        json!({ "code": self.code, "message": self.message })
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
/// canonical `EditBatchResult` object. The transport never validates or rewrites
/// those payloads.
pub trait SceneTransport: Send + Sync + 'static {
    fn inspect(
        &self,
        query: Option<Map<String, Value>>,
    ) -> TransportFuture<'_, Result<Value, SceneTransportError>>;
    fn apply(&self, batch: Value) -> TransportFuture<'_, Result<Value, SceneTransportError>>;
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
                "Modler is not running. Open the project and approve this MCP connection.",
            ))
        })
    }

    fn apply(&self, _batch: Value) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
        Box::pin(async {
            Err(SceneTransportError::new(
                codes::APP_UNAVAILABLE,
                "Modler is not running. Open the project and approve this MCP connection.",
            ))
        })
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct FixtureFile {
    inspect: FixtureStep,
    apply: FixtureStep,
}

#[derive(Debug, Deserialize)]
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
    apply: FixtureBehavior,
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
        Ok(Self {
            inspect: FixtureBehavior::resolve(fixture.inspect, &base)?,
            apply: FixtureBehavior::resolve(fixture.apply, &base)?,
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
        _query: Option<Map<String, Value>>,
    ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
        Box::pin(async move { self.inspect.call() })
    }

    fn apply(&self, _batch: Value) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
        Box::pin(async move { self.apply.call() })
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

fn load_catalog() -> ToolCatalog {
    let catalog: ToolCatalog =
        serde_json::from_str(SCENE_TOOLS_SCHEMA).expect("checked-in scene tool schema must parse");
    assert_eq!(
        catalog.server_name, SERVER_NAME,
        "scene tool schema must name the released server"
    );
    catalog
}

/// MCP server implementation backed by one [`SceneTransport`].
pub struct SceneServer {
    server_name: String,
    tools: Vec<Tool>,
    transport: Arc<dyn SceneTransport>,
}

impl SceneServer {
    pub fn new(transport: Arc<dyn SceneTransport>) -> Self {
        let catalog = load_catalog();
        let tools = catalog.tools.into_iter().map(ToolSpec::into_tool).collect();
        Self {
            server_name: catalog.server_name,
            tools,
            transport,
        }
    }

    /// Dispatch one tool call without going through MCP framing.
    pub async fn dispatch(
        &self,
        name: &str,
        arguments: JsonObject,
    ) -> Result<CallToolResponse, McpError> {
        match name {
            INSPECT_SCENE => Ok(self.inspect_value(arguments).await.into()),
            APPLY_EDITS => Ok(self.apply_value(arguments).await.into()),
            other => Err(McpError::invalid_params(
                format!("unknown tool: {other}"),
                None,
            )),
        }
    }

    async fn inspect_value(&self, arguments: JsonObject) -> CallToolResult {
        let query = match inspect_query(&arguments) {
            Ok(query) => query,
            Err(message) => return tool_error("invalid-arguments", message),
        };

        match self.transport.inspect(query).await {
            Ok(value) => tool_result(value, false),
            Err(error) => transport_error_result(error),
        }
    }

    async fn apply_value(&self, arguments: JsonObject) -> CallToolResult {
        let batch = Value::Object(arguments);
        match self.transport.apply(batch).await {
            Ok(value) => apply_result(value),
            Err(error) => transport_error_result(error),
        }
    }
}

fn compact_json(value: &Value) -> String {
    serde_json::to_string(value).expect("serde_json::Value must serialize")
}

/// Validate the outer `inspect_scene` arguments before any transport call.
///
/// An empty object requests the full committed inspection. Otherwise exactly
/// one `query` object is accepted; every other key, and a non-object query, is
/// rejected as `invalid-arguments`.
fn inspect_query(
    arguments: &Map<String, Value>,
) -> Result<Option<Map<String, Value>>, &'static str> {
    if arguments.is_empty() {
        return Ok(None);
    }
    if arguments.len() != 1 || !arguments.contains_key("query") {
        return Err("inspect_scene accepts only an empty object or exactly { query }");
    }
    match arguments.get("query") {
        Some(Value::Object(query)) => Ok(Some(query.clone())),
        _ => Err("inspect_scene.query must be an inspection query object"),
    }
}

fn tool_result(value: Value, is_error: bool) -> CallToolResult {
    let text = compact_json(&value);
    let mut result = CallToolResult::structured(value);
    result.content = vec![ContentBlock::text(text)];
    result.is_error = Some(is_error);
    result
}

fn tool_error(code: &str, message: &str) -> CallToolResult {
    tool_result(json!({ "code": code, "message": message }), true)
}

fn transport_error_result(error: SceneTransportError) -> CallToolResult {
    tool_result(error.as_value(), true)
}

fn apply_result(value: Value) -> CallToolResult {
    match value.get("ok").and_then(Value::as_bool) {
        Some(ok) => tool_result(value, !ok),
        None => tool_error(
            codes::INCOMPATIBLE,
            "The Modler app returned an unexpected edit result.",
        ),
    }
}

impl ServerHandler for SceneServer {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
            .with_server_info(Implementation::new(
                self.server_name.clone(),
                env!("CARGO_PKG_VERSION"),
            ))
            .with_instructions(
                "Lowpoly Modler scene tools. inspect_scene is read-only. \
                 apply_edits forwards one canonical EditBatchRequest; it never \
                 infers revision, coerces input or retries an edit. Open the \
                 project window and approve this MCP connection before scene calls.",
            )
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
    let catalog = load_catalog();
    let server_name = catalog.server_name;
    let tools = catalog.tools.into_iter().map(ToolSpec::into_tool).collect();
    (server_name, tools)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Map;
    use std::sync::Mutex;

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
        reply: Mutex<Option<Value>>,
    }

    impl SceneTransport for RecordingTransport {
        fn inspect(
            &self,
            query: Option<Map<String, Value>>,
        ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
            Box::pin(async move {
                *self.query.lock().unwrap() = Some(query.map(Value::Object));
                Ok(json_of(SCENE))
            })
        }

        fn apply(&self, batch: Value) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
            Box::pin(async move {
                *self.batch.lock().unwrap() = Some(batch);
                let value = self
                    .reply
                    .lock()
                    .unwrap()
                    .clone()
                    .unwrap_or_else(|| json_of(SUCCESS));
                Ok(value)
            })
        }
    }

    #[test]
    fn catalog_exposes_exactly_the_two_scene_tools() {
        let (server_name, tools) = tool_catalog();
        assert_eq!(server_name, SERVER_NAME);
        let names: Vec<_> = tools.iter().map(|tool| tool.name.as_ref()).collect();
        assert_eq!(names, [INSPECT_SCENE, APPLY_EDITS]);
    }

    #[test]
    fn embedded_schema_is_valid_json_with_read_only_inspect() {
        let value: Value = serde_json::from_str(SCENE_TOOLS_SCHEMA).unwrap();
        assert_eq!(value["serverName"], SERVER_NAME);
        let tools = value["tools"].as_array().unwrap();
        assert_eq!(tools.len(), 2);
        let inspect = &tools[0];
        assert_eq!(inspect["name"], INSPECT_SCENE);
        assert_eq!(inspect["annotations"]["readOnlyHint"], true);
        assert_eq!(inspect["inputSchema"]["type"], "object");
        assert!(inspect["inputSchema"]["properties"]["query"]["oneOf"].is_array());
        assert_eq!(inspect["inputSchema"]["additionalProperties"], false);
        let apply = &tools[1];
        assert_eq!(apply["name"], APPLY_EDITS);
        assert_eq!(apply["inputSchema"]["properties"]["dslVersion"]["const"], 1);
        assert_eq!(
            apply["inputSchema"]["properties"]["commands"]["maxItems"],
            64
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
    fn apply_result_marks_stale_and_invalid_batches_as_tool_errors() {
        for fixture in [STALE, INVALID] {
            let original = json_of(fixture);
            let result = apply_result(original.clone());
            assert_eq!(result.is_error, Some(true));
            assert_eq!(structured(&result), &original);
            assert_eq!(text_of(&result), compact_json(&original));
        }
    }

    #[test]
    fn unexpected_edit_result_is_incompatible() {
        let result = apply_result(json!({ "revision": 7 }));
        assert_eq!(result.is_error, Some(true));
        assert_eq!(structured(&result)["code"], codes::INCOMPATIBLE);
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
            assert_eq!(structured(&result)["code"], "invalid-arguments");
            assert_eq!(result.is_error, Some(true));
        }
        assert!(transport.query.lock().unwrap().is_none());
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
}
