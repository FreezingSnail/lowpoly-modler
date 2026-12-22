//! Compact-only `render_preview` tool.
//!
//! One small request translates into the existing revision-pinned native
//! `render_scene` contact-sheet path: preset views are composed into one PNG
//! sheet and every cell shares the same top-level fit controls (targets,
//! padding, zoom) instead of refitting per viewpoint. The response keeps the
//! MCP `image/png` content block and adds compact text/structured metadata
//! (labels, cell rects, shared framing) without the per-cell camera matrices
//! or base64 payload. Transport and renderer failures pass through unchanged.

use rmcp::model::{CallToolResult, ContentBlock};
use serde_json::{json, Map, Value};

use crate::{
    codes, compact_json,
    specialist::{role_allows_command, role_capability, SpecialistRole},
    tool_argument_error, tool_error, tool_result, transport_error_result, SceneTransport,
    ToolArgumentError,
};

/// Default cell width/height in pixels. Three default views in one row give
/// a 768x256 composite, comfortably under the 1024 px per-side cap.
const DEFAULT_CELL_SIZE: u64 = 256;
const MIN_CELL_SIZE: u64 = 16;
const MAX_CELL_SIZE: u64 = 1024;
const MAX_SHEET_SIDE: u64 = 1024;
const MAX_VIEWS: usize = 9;
const DEFAULT_COLUMN_CAP: usize = 3;
const DEFAULT_VIEW_LABELS: [&str; 3] = ["front", "side", "three-quarter"];
const MAX_PADDING: f64 = 10.0;
const MAX_ZOOM: f64 = 1000.0;
const SAFE_MAX: u64 = 9_007_199_254_740_991;
const MIN_CANDIDATES: usize = 2;
const MAX_CANDIDATES: usize = 3;
const MAX_CANDIDATE_COMMANDS: usize = 64;
const MAX_CANDIDATE_ID_BYTES: usize = 120;
const MAX_CANDIDATE_LABEL_BYTES: usize = 120;

/// Additive neutral geometry command types accepted inside candidate preview
/// batches (`render_preview.candidates[].previewBatch`). Paint, materials,
/// keys/animation, transforms on existing geometry and destructive commands
/// are rejected so a comparison stays a neutral silhouette decision before
/// surface or animation work.
const CANDIDATE_COMMAND_TYPES: [&str; 22] = [
    "add-part",
    "create-group",
    "add-mesh",
    "create-arc",
    "create-shape",
    "create-surface",
    "lathe-profile",
    "extrude-profile",
    "sweep-profile",
    "loft-profile",
    "subdivide-part",
    "taper-part",
    "bend-part",
    "twist-part",
    "shear-part",
    "smooth-part",
    "displace-part",
    "shell-part",
    "conform-part",
    "bridge-loops",
    "connect-points",
    "detail-preset",
];

const CANDIDATE_GUIDANCE: &str = "Supply candidates as 2-3 distinct {id, previewBatch} objects whose previewBatch is pinned to baseRevision and contains only additive neutral geometry/group commands (no paint, material, key, animation or destructive commands).";

const ALLOWED_FIELDS: [&str; 23] = [
    "baseRevision",
    "width",
    "height",
    "views",
    "cells",
    "columns",
    "targetPartIds",
    "targetGroupIds",
    "padding",
    "zoom",
    "isolateNodeIds",
    "clipId",
    "repeat",
    "frameStep",
    "fps",
    "startFrame",
    "endFrame",
    "speed",
    "direction",
    "background",
    "paletteBudget",
    "dither",
    "alphaPolicy",
];

/// Request-derived sheet layout kept beside the translated native request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PreviewPlan {
    /// Requested/display labels in row-major order (for example `side`).
    pub(crate) labels: Vec<String>,
    /// Native preset names in row-major order (`side` maps to `left`).
    pub(crate) native_views: Vec<String>,
    /// Native preset name per cell when that cell is a preset view.
    pub(crate) cell_views: Vec<Option<String>>,
    /// True when the request asks for shot-plan metadata (cells or clipId).
    pub(crate) shot_plan: bool,
    pub(crate) columns: u64,
    pub(crate) rows: u64,
    pub(crate) cell_width: u64,
    pub(crate) cell_height: u64,
}

/// One validated additive neutral candidate batch for visual comparison.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct CandidateBatchPlan {
    pub(crate) id: String,
    pub(crate) preview_batch: Value,
}

/// Returned candidate comparison: unlabeled PNGs in candidate order plus bounded structured rows.
#[derive(Debug)]
pub(crate) struct CandidateComparison {
    pub(crate) metadata: Value,
    pub(crate) images: Vec<(String, String)>,
}

fn candidate_error(path: &'static str, message: impl Into<String>) -> ToolArgumentError {
    ToolArgumentError {
        path,
        message: message.into(),
        guidance: CANDIDATE_GUIDANCE.to_owned(),
    }
}

fn safe_candidate_id(value: &str) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= MAX_CANDIDATE_ID_BYTES
        && bytes[0].is_ascii_alphanumeric()
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(*byte, b'.' | b'_' | b'-'))
}

/// Candidate command scope: additive neutral geometry for unconfigured calls,
/// intersected with the configured role's command matrix, plus camera commands
/// for the camera-only cinematographer role.
fn candidate_allowed_commands(role: Option<SpecialistRole>) -> Vec<&'static str> {
    let mut allowed: Vec<&'static str> = CANDIDATE_COMMAND_TYPES
        .iter()
        .copied()
        .filter(|command| role.is_none_or(|role| role_allows_command(role, command)))
        .collect();
    if role == Some(SpecialistRole::Cinematographer) {
        for command in role_capability(SpecialistRole::Cinematographer).commands {
            if !allowed.contains(command) {
                allowed.push(command);
            }
        }
    }
    allowed
}

fn validate_candidate_batch(
    index: usize,
    value: &Value,
    base_revision: u64,
    role: Option<SpecialistRole>,
) -> Result<Value, ToolArgumentError> {
    let Some(object) = value.as_object() else {
        return Err(candidate_error(
            "candidates",
            format!(
                "render_preview.candidates[{index}].previewBatch must be an edit batch object (offending path: candidates[{index}].previewBatch)."
            ),
        ));
    };
    if let Some(key) = object.keys().find(|key| {
        !matches!(
            key.as_str(),
            "dslVersion" | "baseRevision" | "label" | "commands"
        )
    }) {
        return Err(candidate_error(
            "candidates",
            format!(
                "render_preview.candidates[{index}].previewBatch does not accept unknown field \"{key}\" (offending path: candidates[{index}].previewBatch.{key})."
            ),
        ));
    }
    if object.get("dslVersion").and_then(Value::as_u64) != Some(1) {
        return Err(candidate_error(
            "candidates",
            format!(
                "render_preview.candidates[{index}].previewBatch.dslVersion must be 1 (offending path: candidates[{index}].previewBatch.dslVersion)."
            ),
        ));
    }
    if object.get("baseRevision").and_then(Value::as_u64) != Some(base_revision) {
        return Err(candidate_error(
            "candidates",
            format!(
                "render_preview.candidates[{index}].previewBatch.baseRevision must equal the preview baseRevision {base_revision} (offending path: candidates[{index}].previewBatch.baseRevision)."
            ),
        ));
    }
    if let Some(label) = object.get("label") {
        let valid = label
            .as_str()
            .is_some_and(|text| !text.trim().is_empty() && text.len() <= MAX_CANDIDATE_LABEL_BYTES);
        if !valid {
            return Err(candidate_error(
                "candidates",
                format!(
                    "render_preview.candidates[{index}].previewBatch.label must be a non-blank string of at most {MAX_CANDIDATE_LABEL_BYTES} bytes (offending path: candidates[{index}].previewBatch.label)."
                ),
            ));
        }
    }
    let Some(commands) = object.get("commands").and_then(Value::as_array) else {
        return Err(candidate_error(
            "candidates",
            format!(
                "render_preview.candidates[{index}].previewBatch.commands must be an array of 1 to {MAX_CANDIDATE_COMMANDS} additive neutral commands (offending path: candidates[{index}].previewBatch.commands)."
            ),
        ));
    };
    if commands.is_empty() || commands.len() > MAX_CANDIDATE_COMMANDS {
        return Err(candidate_error(
            "candidates",
            format!(
                "render_preview.candidates[{index}].previewBatch.commands must contain 1 to {MAX_CANDIDATE_COMMANDS} additive neutral commands (offending path: candidates[{index}].previewBatch.commands)."
            ),
        ));
    }
    for (command_index, command) in commands.iter().enumerate() {
        let Some(command_object) = command.as_object() else {
            return Err(candidate_error(
                "candidates",
                format!(
                    "render_preview.candidates[{index}].previewBatch.commands[{command_index}] must be a command object (offending path: candidates[{index}].previewBatch.commands[{command_index}])."
                ),
            ));
        };
        let Some(command_type) = command_object.get("type").and_then(Value::as_str) else {
            return Err(candidate_error(
                "candidates",
                format!(
                    "render_preview.candidates[{index}].previewBatch.commands[{command_index}].type must be a command type string (offending path: candidates[{index}].previewBatch.commands[{command_index}].type)."
                ),
            ));
        };
        let allowed_commands = candidate_allowed_commands(role);
        if !allowed_commands.contains(&command_type) {
            return Err(candidate_error(
                "candidates",
                format!(
                    "render_preview.candidates[{index}].previewBatch.commands[{command_index}].type: candidate batch \"{command_type}\" is outside the additive neutral geometry or role-allowed camera candidate scope; allowed candidate commands: {} (offending path: candidates[{index}].previewBatch.commands[{command_index}].type).",
                    allowed_commands.join(", ")
                ),
            ));
        }
    }
    Ok(value.clone())
}

/// Validate an optional `candidates` field (2-3 distinct additive neutral or
/// role-allowed camera batches pinned to the same revision). Absent returns
/// `Ok(None)`.
pub(crate) fn parse_candidate_batches(
    value: Option<&Value>,
    base_revision: u64,
    role: Option<SpecialistRole>,
) -> Result<Option<Vec<CandidateBatchPlan>>, ToolArgumentError> {
    let Some(value) = value else {
        return Ok(None);
    };
    let Some(entries) = value.as_array() else {
        return Err(candidate_error(
            "candidates",
            format!(
                "render_preview.candidates must be an array of {MIN_CANDIDATES} to {MAX_CANDIDATES} {{id, previewBatch}} objects (offending path: candidates)."
            ),
        ));
    };
    if !(MIN_CANDIDATES..=MAX_CANDIDATES).contains(&entries.len()) {
        return Err(candidate_error(
            "candidates",
            format!(
                "render_preview.candidates must contain {MIN_CANDIDATES} to {MAX_CANDIDATES} candidate alternatives (offending path: candidates)."
            ),
        ));
    }
    let mut candidates: Vec<CandidateBatchPlan> = Vec::with_capacity(entries.len());
    for (index, entry) in entries.iter().enumerate() {
        let Some(object) = entry.as_object() else {
            return Err(candidate_error(
                "candidates",
                format!(
                    "render_preview.candidates[{index}] must be an object {{id, previewBatch}} (offending path: candidates[{index}])."
                ),
            ));
        };
        if let Some(key) = object
            .keys()
            .find(|key| !matches!(key.as_str(), "id" | "previewBatch"))
        {
            return Err(candidate_error(
                "candidates",
                format!(
                    "render_preview.candidates[{index}] does not accept unknown field \"{key}\" (offending path: candidates[{index}]). Allowed fields: id, previewBatch."
                ),
            ));
        }
        let Some(id) = object
            .get("id")
            .and_then(Value::as_str)
            .filter(|id| safe_candidate_id(id))
        else {
            return Err(candidate_error(
                "candidates",
                format!(
                    "render_preview.candidates[{index}].id must be a safe id string of at most {MAX_CANDIDATE_ID_BYTES} bytes (offending path: candidates[{index}].id)."
                ),
            ));
        };
        if candidates.iter().any(|candidate| candidate.id == id) {
            return Err(candidate_error(
                "candidates",
                format!(
                    "render_preview.candidates must name distinct ids; \"{id}\" is repeated (offending path: candidates[{index}].id)."
                ),
            ));
        }
        let Some(preview_batch_value) = object.get("previewBatch") else {
            return Err(candidate_error(
                "candidates",
                format!(
                    "render_preview.candidates[{index}].previewBatch is required (offending path: candidates[{index}].previewBatch)."
                ),
            ));
        };
        let preview_batch =
            validate_candidate_batch(index, preview_batch_value, base_revision, role)?;
        candidates.push(CandidateBatchPlan {
            id: id.to_owned(),
            preview_batch,
        });
    }
    Ok(Some(candidates))
}

fn argument_error(
    path: &'static str,
    message: impl Into<String>,
    guidance: &'static str,
) -> ToolArgumentError {
    ToolArgumentError {
        path,
        message: message.into(),
        guidance: guidance.to_owned(),
    }
}

fn native_view_for(label: &str) -> Option<&'static str> {
    match label {
        "front" => Some("front"),
        "side" | "left" => Some("left"),
        "right" => Some("right"),
        "back" => Some("back"),
        "top" => Some("top"),
        "three-quarter" => Some("three-quarter"),
        _ => None,
    }
}

/// Native contact-sheet render heading (degrees) for one preview view label.
pub(crate) fn render_heading_for_label(label: &str) -> Option<i64> {
    match native_view_for(label)? {
        "front" | "top" => Some(0),
        "left" => Some(-90),
        "right" => Some(90),
        "back" => Some(-180),
        "three-quarter" => Some(-45),
        _ => None,
    }
}

fn safe_revision(value: Option<&Value>) -> Option<u64> {
    match value {
        Some(Value::Number(number)) => number.as_u64().filter(|revision| *revision <= SAFE_MAX),
        _ => None,
    }
}

fn dimension(
    arguments: &Map<String, Value>,
    field: &'static str,
) -> Result<u64, ToolArgumentError> {
    let Some(value) = arguments.get(field) else {
        return Ok(DEFAULT_CELL_SIZE);
    };
    let valid = matches!(
        value,
        Value::Number(number)
            if number.as_u64().is_some_and(|size| (MIN_CELL_SIZE..=MAX_CELL_SIZE).contains(&size))
    );
    if valid {
        return Ok(value.as_u64().expect("validated integer"));
    }
    Err(argument_error(
        field,
        format!(
            "render_preview.{field} must be an integer from {MIN_CELL_SIZE} to {MAX_CELL_SIZE} (offending path: {field}). Example: {{\"baseRevision\":7,\"{field}\":256}}."
        ),
        "Use an integer cell dimension from 16 to 1024; the composed sheet must stay within 1024 px per side.",
    ))
}

fn id_list(
    arguments: &Map<String, Value>,
    field: &'static str,
) -> Result<Option<Vec<String>>, ToolArgumentError> {
    let Some(value) = arguments.get(field) else {
        return Ok(None);
    };
    let Some(entries) = value.as_array() else {
        return Err(argument_error(
            field,
            format!(
                "render_preview.{field} must be an array of non-blank id strings (offending path: {field}). Example: {{\"baseRevision\":7,\"{field}\":[\"node-1\"]}}."
            ),
            "Supply an array of non-blank ids, or omit the field for the whole scene.",
        ));
    };
    let mut result = Vec::with_capacity(entries.len());
    for entry in entries {
        let Some(id) = entry.as_str().filter(|id| !id.trim().is_empty()) else {
            return Err(argument_error(
                field,
                format!(
                    "render_preview.{field} entries must be non-blank id strings (offending path: {field}). Example: {{\"baseRevision\":7,\"{field}\":[\"node-1\"]}}."
                ),
                "Supply an array of non-blank ids, or omit the field for the whole scene.",
            ));
        };
        if !result.iter().any(|existing| existing == id) {
            result.push(id.to_owned());
        }
    }
    Ok(Some(result))
}

fn number_in_range(
    arguments: &Map<String, Value>,
    field: &'static str,
    min: f64,
    max: f64,
    example: &'static str,
    guidance: &'static str,
) -> Result<Option<f64>, ToolArgumentError> {
    let Some(value) = arguments.get(field) else {
        return Ok(None);
    };
    let valid = matches!(
        value,
        Value::Number(number)
            if number
                .as_f64()
                .is_some_and(|number| number.is_finite() && number >= min && number <= max)
    );
    if valid {
        return Ok(value.as_f64());
    }
    Err(argument_error(
        field,
        format!(
            "render_preview.{field} must be a finite number from {min} to {max} (offending path: {field}). Example: {example}."
        ),
        guidance,
    ))
}

fn parse_cell_entries(
    arguments: &Map<String, Value>,
) -> Result<(Vec<String>, Vec<String>, Vec<Option<String>>, Vec<Value>), ToolArgumentError> {
    let Some(value) = arguments.get("cells") else {
        return Err(argument_error(
            "cells",
            "render_preview.cells must be an array of 1 to 9 cell objects.",
            "Supply cells as [{view, frame}] or [{cameraId, frame, optional clipId, optional animated}], or omit cells and use views.",
        ));
    };
    let Some(entries) = value.as_array() else {
        return Err(argument_error(
            "cells",
            "render_preview.cells must be an array of 1 to 9 cell objects (offending path: cells).",
            "Supply cells as [{view, frame}] or [{cameraId, frame, optional clipId, optional animated}].",
        ));
    };
    if entries.is_empty() || entries.len() > MAX_VIEWS {
        return Err(argument_error(
            "cells",
            format!(
                "render_preview.cells must contain 1 to {MAX_VIEWS} cell objects (offending path: cells)."
            ),
            "Supply between 1 and 9 cells; composites stay within 1024 px per side.",
        ));
    }
    let mut labels = Vec::with_capacity(entries.len());
    let mut native_views = Vec::with_capacity(entries.len());
    let mut cell_views = Vec::with_capacity(entries.len());
    let mut request_cells = Vec::with_capacity(entries.len());
    for (index, entry) in entries.iter().enumerate() {
        let Some(object) = entry.as_object() else {
            return Err(argument_error(
                "cells",
                format!(
                    "render_preview.cells[{index}] must be an object with view or cameraId (offending path: cells[{index}])."
                ),
                "Each cell supplies exactly one of view or cameraId plus an optional frame.",
            ));
        };
        if let Some(key) = object.keys().find(|key| {
            !matches!(
                key.as_str(),
                "view" | "cameraId" | "source" | "clipId" | "frame" | "animated"
            )
        }) {
            return Err(argument_error(
                "cells",
                format!(
                    "render_preview.cells[{index}] does not accept field \"{key}\" (offending path: cells[{index}].{key})."
                ),
                "Allowed cell fields: view, cameraId, source, clipId, frame, animated.",
            ));
        }
        let view = object.get("view");
        let camera_id = object.get("cameraId");
        let source = object.get("source");
        let selectors = usize::from(view.is_some())
            + usize::from(camera_id.is_some())
            + usize::from(source.is_some());
        if selectors != 1 {
            return Err(argument_error(
                "cells",
                format!(
                    "render_preview.cells[{index}] must supply exactly one of view, cameraId or source (offending path: cells[{index}])."
                ),
                "Each cell names exactly one preset view, saved cameraId or sequence source.",
            ));
        }
        let mut native_cell = Map::new();
        let label = if let Some(source) = source {
            let Some(source) = source.as_object() else {
                return Err(argument_error(
                    "cells",
                    format!(
                        "render_preview.cells[{index}].source must be an object {{kind:\"sequence\"}} (offending path: cells[{index}].source)."
                    ),
                    "Sequence cells require source: {kind:\"sequence\"} plus clipId and frame.",
                ));
            };
            if source.keys().any(|key| key != "kind") {
                return Err(argument_error(
                    "cells",
                    format!(
                        "render_preview.cells[{index}].source does not accept unknown fields (offending path: cells[{index}].source)."
                    ),
                    "Supply source: {kind:\"sequence\"} only.",
                ));
            }
            if source.get("kind").and_then(Value::as_str) != Some("sequence") {
                return Err(argument_error(
                    "cells",
                    format!(
                        "render_preview.cells[{index}].source.kind must be \"sequence\" (offending path: cells[{index}].source.kind)."
                    ),
                    "Explicit saved-camera overrides use cameraId; sequences use source: {kind:\"sequence\"}.",
                ));
            }
            if !object.contains_key("frame") {
                return Err(argument_error(
                    "cells",
                    format!(
                        "render_preview.cells[{index}].source sequence requires frame (offending path: cells[{index}].frame)."
                    ),
                    "Supply an authored source frame for each sequence cell.",
                ));
            }
            native_cell.insert("source".to_owned(), json!({ "kind": "sequence" }));
            cell_views.push(None);
            native_views.push("sequence".to_owned());
            "sequence".to_owned()
        } else if let Some(view) = view {
            let Some(label) = view.as_str() else {
                return Err(argument_error(
                    "cells",
                    format!(
                        "render_preview.cells[{index}].view must be a preset name (offending path: cells[{index}].view)."
                    ),
                    "Allowed: front, side, left, right, three-quarter, back, top.",
                ));
            };
            let Some(native) = native_view_for(label) else {
                return Err(argument_error(
                    "cells",
                    format!(
                        "render_preview.cells[{index}].view must be a preset name (offending path: cells[{index}].view)."
                    ),
                    "Allowed: front, side, left, right, three-quarter, back, top.",
                ));
            };
            native_cell.insert("view".to_owned(), json!(native));
            cell_views.push(Some(native.to_owned()));
            native_views.push(native.to_owned());
            label.to_owned()
        } else {
            let Some(camera_id) = camera_id.and_then(Value::as_str) else {
                return Err(argument_error(
                    "cells",
                    format!(
                        "render_preview.cells[{index}].cameraId must be a non-blank string (offending path: cells[{index}].cameraId)."
                    ),
                    "Supply a saved cameraId or a preset view.",
                ));
            };
            if camera_id.trim().is_empty() {
                return Err(argument_error(
                    "cells",
                    format!(
                        "render_preview.cells[{index}].cameraId must be a non-blank string (offending path: cells[{index}].cameraId)."
                    ),
                    "Supply a saved cameraId or a preset view.",
                ));
            }
            native_cell.insert("cameraId".to_owned(), json!(camera_id));
            cell_views.push(None);
            native_views.push(camera_id.to_owned());
            camera_id.to_owned()
        };
        if let Some(clip_id) = object.get("clipId") {
            let Some(clip_id) = clip_id.as_str().filter(|id| !id.trim().is_empty()) else {
                return Err(argument_error(
                    "cells",
                    format!(
                        "render_preview.cells[{index}].clipId must be a non-blank clip id string (offending path: cells[{index}].clipId)."
                    ),
                    "Supply a committed clip id together with a non-negative frame.",
                ));
            };
            if !object.contains_key("frame") {
                return Err(argument_error(
                    "cells",
                    format!(
                        "render_preview.cells[{index}].clipId requires render_preview.cells[{index}].frame (offending path: cells[{index}].frame)."
                    ),
                    "Supply frame whenever a cell clipId is given.",
                ));
            }
            native_cell.insert("clipId".to_owned(), json!(clip_id));
        }
        if let Some(frame) = object.get("frame") {
            let Some(frame) = frame.as_u64().filter(|frame| *frame <= SAFE_MAX) else {
                return Err(argument_error(
                    "cells",
                    format!(
                        "render_preview.cells[{index}].frame must be a non-negative safe integer (offending path: cells[{index}].frame)."
                    ),
                    "Supply an authored source frame number.",
                ));
            };
            native_cell.insert("frame".to_owned(), json!(frame));
        }
        if let Some(animated) = object.get("animated") {
            let Some(animated) = animated.as_bool() else {
                return Err(argument_error(
                    "cells",
                    format!(
                        "render_preview.cells[{index}].animated must be a boolean (offending path: cells[{index}].animated)."
                    ),
                    "Use animated:true with cameraId, clipId and frame to sample the camera lane.",
                ));
            };
            if object.contains_key("source") {
                return Err(argument_error(
                    "cells",
                    format!(
                        "render_preview.cells[{index}].animated is incompatible with source sequence (offending path: cells[{index}].animated)."
                    ),
                    "Sequence cells resolve their cameras from clip cuts; animated applies to a saved cameraId lane.",
                ));
            }
            if animated && (!object.contains_key("cameraId") || !object.contains_key("frame")) {
                return Err(argument_error(
                    "cells",
                    format!(
                        "render_preview.cells[{index}].animated requires cameraId and frame (offending path: cells[{index}].animated)."
                    ),
                    "Use animated:true with a saved cameraId, clipId and frame.",
                ));
            }
            native_cell.insert("animated".to_owned(), json!(animated));
        }
        labels.push(label);
        request_cells.push(Value::Object(native_cell));
    }
    Ok((labels, native_views, cell_views, request_cells))
}

fn plan_field(
    arguments: &Map<String, Value>,
    field: &'static str,
) -> Result<Option<Value>, ToolArgumentError> {
    let Some(value) = arguments.get(field) else {
        return Ok(None);
    };
    let invalid = |detail: &str| {
        argument_error(
            field,
            format!(
                "render_preview.{field} {detail} (offending path: {field})."
            ),
            "Supply documented shot-plan output clock fields with clipId; see render_scene for details.",
        )
    };
    let valid = match field {
        "clipId" => value.as_str().is_some_and(|id| !id.trim().is_empty()),
        "repeat" | "dither" => value.is_boolean(),
        "frameStep" => value
            .as_u64()
            .is_some_and(|step| (1..=SAFE_MAX).contains(&step)),
        "startFrame" => value.as_u64().is_some_and(|frame| frame <= SAFE_MAX),
        "endFrame" => value
            .as_u64()
            .is_some_and(|frame| frame >= 1 && frame <= SAFE_MAX),
        "fps" | "speed" => value
            .as_f64()
            .is_some_and(|number| number.is_finite() && number > 0.0),
        "direction" => matches!(value.as_str(), Some("forward" | "reverse" | "bounce")),
        "paletteBudget" => matches!(value.as_str(), Some("low" | "high")),
        "alphaPolicy" => matches!(value.as_str(), Some("binary" | "composite")),
        "background" => {
            value.as_str() == Some("transparent")
                || value.as_array().is_some_and(|channels| {
                    channels.len() == 3
                        && channels
                            .iter()
                            .all(|channel| channel.as_u64().is_some_and(|value| value <= 255))
                })
        }
        _ => false,
    };
    if valid {
        Ok(Some(value.clone()))
    } else {
        Err(invalid("has an invalid value"))
    }
}

/// Validate the compact request and translate it into one native
/// `render_scene` contact-sheet request. No transport call happens here.
pub(crate) fn translate_request(
    arguments: &Map<String, Value>,
) -> Result<(Value, PreviewPlan), ToolArgumentError> {
    if let Some(key) = arguments
        .keys()
        .find(|key| !ALLOWED_FIELDS.contains(&key.as_str()))
    {
        let _ = key;
        return Err(argument_error(
            "arguments",
            "render_preview does not accept unknown fields (offending path: arguments). Allowed fields: baseRevision, width, height, views, cells, columns, targetPartIds, targetGroupIds, padding, zoom, isolateNodeIds, clipId, repeat, frameStep, fps, startFrame, endFrame, speed, direction, background, paletteBudget, dither, alphaPolicy.",
            "Supply only the documented compact preview/shot-plan fields; use render_scene for advanced camera controls.",
        ));
    }

    let Some(base_revision) = safe_revision(arguments.get("baseRevision")) else {
        return Err(argument_error(
            "baseRevision",
            "render_preview.baseRevision must be a non-negative safe-integer revision from inspect_scene (offending path: baseRevision). Example: {\"baseRevision\":7}.",
            "Call inspect_scene to read the current revision, then pin baseRevision to it. Example: {\"baseRevision\":7}.",
        ));
    };

    let width = dimension(arguments, "width")?;
    let height = dimension(arguments, "height")?;

    let uses_cells = arguments.contains_key("cells");
    if uses_cells && arguments.contains_key("views") {
        return Err(argument_error(
            "cells",
            "render_preview.cells is incompatible with render_preview.views; supply one cell list (offending path: cells).",
            "Use views for preset labels or cells for explicit view/cameraId + frame pairs, not both.",
        ));
    }
    let (labels, native_views, cell_views, parsed_views): (
        Vec<String>,
        Vec<String>,
        Vec<Option<String>>,
        Vec<Value>,
    ) = if uses_cells {
        let (labels, native_views, cell_views, cells) = parse_cell_entries(arguments)?;
        (labels, native_views, cell_views, cells)
    } else {
        let labels: Vec<String> = match arguments.get("views") {
            None => DEFAULT_VIEW_LABELS
                .iter()
                .map(|label| (*label).to_owned())
                .collect(),
            Some(Value::Array(entries)) if (1..=MAX_VIEWS).contains(&entries.len()) => {
                let mut labels = Vec::with_capacity(entries.len());
                for entry in entries {
                    let Some(label) = entry.as_str() else {
                        return Err(argument_error(
                            "views",
                            "render_preview.views entries must be preset names (offending path: views). Allowed: front, side, left, right, three-quarter, back, top.",
                            "Pass an ordered array of preset labels; side maps to left (+X). Default: [\"front\",\"side\",\"three-quarter\"].",
                        ));
                    };
                    if native_view_for(label).is_none() {
                        return Err(argument_error(
                            "views",
                            "render_preview.views entries must be preset names (offending path: views). Allowed: front, side, left, right, three-quarter, back, top.",
                            "Pass an ordered array of preset labels; side maps to left (+X). Default: [\"front\",\"side\",\"three-quarter\"].",
                        ));
                    }
                    labels.push(label.to_owned());
                }
                labels
            }
            Some(_) => {
                return Err(argument_error(
                    "views",
                    format!("render_preview.views must contain 1 to {MAX_VIEWS} preset view names (offending path: views)."),
                    "Pass an ordered array of preset labels; side maps to left (+X). Default: [\"front\",\"side\",\"three-quarter\"].",
                ));
            }
        };
        let native_views: Vec<String> = labels
            .iter()
            .map(|label| {
                native_view_for(label)
                    .expect("validated view label")
                    .to_owned()
            })
            .collect();
        let cell_views: Vec<Option<String>> = native_views.iter().cloned().map(Some).collect();
        let views: Vec<Value> = native_views
            .iter()
            .map(|view| json!({ "view": view }))
            .collect();
        (labels, native_views, cell_views, views)
    };

    let columns = match arguments.get("columns") {
        None => labels.len().min(DEFAULT_COLUMN_CAP) as u64,
        Some(Value::Number(number)) => match number.as_u64() {
            Some(columns) if (1..=labels.len() as u64).contains(&columns) => columns,
            _ => {
                return Err(argument_error(
                    "columns",
                    format!(
                        "render_preview.columns must be an integer from 1 to {} when views are supplied (offending path: columns).",
                        labels.len()
                    ),
                    "Omit columns to use min(3, view count), or pass a column count no larger than the number of views.",
                ));
            }
        },
        Some(_) => {
            return Err(argument_error(
                "columns",
                format!(
                    "render_preview.columns must be an integer from 1 to {} when views are supplied (offending path: columns).",
                    labels.len()
                ),
                "Omit columns to use min(3, view count), or pass a column count no larger than the number of views.",
            ));
        }
    };

    let rows = (labels.len() as u64).div_ceil(columns);
    let composite_width = columns * width;
    let composite_height = rows * height;
    if composite_width > MAX_SHEET_SIDE || composite_height > MAX_SHEET_SIDE {
        let path = if composite_width > MAX_SHEET_SIDE {
            "columns"
        } else {
            "height"
        };
        return Err(argument_error(
            path,
            format!(
                "render_preview composite {}x{} exceeds the {}px per-side limit (offending path: {path}).",
                composite_width, composite_height, MAX_SHEET_SIDE
            ),
            "Reduce width/height/columns or the number of views so the composed sheet stays within 1024 px per side. Default cells are 256 px with three views in one row (768x256).",
        ));
    }

    let target_part_ids = id_list(arguments, "targetPartIds")?;
    let target_group_ids = id_list(arguments, "targetGroupIds")?;
    let target_count = target_part_ids.as_ref().map_or(0, Vec::len)
        + target_group_ids.as_ref().map_or(0, Vec::len);
    if (target_part_ids.is_some() || target_group_ids.is_some()) && target_count == 0 {
        return Err(argument_error(
            "targetPartIds",
            "render_preview targetPartIds/targetGroupIds must name at least one target when supplied (offending path: targetPartIds).",
            "Omit targetPartIds/targetGroupIds to preview the whole scene, or supply at least one stored id.",
        ));
    }

    let padding = number_in_range(
        arguments,
        "padding",
        0.0,
        MAX_PADDING,
        "{\"baseRevision\":7,\"padding\":0.1}",
        "Padding is a finite fraction from 0 to 10 of the framed bounds per side.",
    )?;
    let zoom = match arguments.get("zoom") {
        None => None,
        Some(Value::Number(number))
            if number
                .as_f64()
                .is_some_and(|value| value.is_finite() && value > 0.0 && value <= MAX_ZOOM) =>
        {
            number.as_f64()
        }
        Some(_) => {
            return Err(argument_error(
                "zoom",
                "render_preview.zoom must be a finite number greater than 0 and at most 1000 (offending path: zoom). Example: {\"baseRevision\":7,\"zoom\":1.25}.",
                "Zoom is a finite distance divisor greater than 0 and at most 1000.",
            ));
        }
    };

    let isolate_node_ids = id_list(arguments, "isolateNodeIds")?;
    if isolate_node_ids.as_ref().is_some_and(Vec::is_empty) {
        return Err(argument_error(
            "isolateNodeIds",
            "render_preview.isolateNodeIds must name at least one node when supplied (offending path: isolateNodeIds).",
            "Omit isolateNodeIds to draw the whole scene, or supply at least one stored part/group id.",
        ));
    }

    let mut request = Map::new();
    request.insert("baseRevision".to_owned(), json!(base_revision));
    request.insert("width".to_owned(), json!(width));
    request.insert("height".to_owned(), json!(height));
    request.insert("views".to_owned(), Value::Array(parsed_views));
    request.insert("columns".to_owned(), json!(columns));
    for field in [
        "clipId",
        "repeat",
        "frameStep",
        "fps",
        "startFrame",
        "endFrame",
        "speed",
        "direction",
        "background",
        "paletteBudget",
        "dither",
        "alphaPolicy",
    ] {
        if let Some(value) = plan_field(arguments, field)? {
            request.insert(field.to_owned(), value);
        }
    }
    if let Some(ids) = &target_part_ids {
        request.insert("targetPartIds".to_owned(), json!(ids));
    }
    if let Some(ids) = &target_group_ids {
        request.insert("targetGroupIds".to_owned(), json!(ids));
    }
    if let Some(padding) = padding {
        request.insert("padding".to_owned(), json!(padding));
    }
    if let Some(zoom) = zoom {
        request.insert("zoom".to_owned(), json!(zoom));
    }
    if let Some(ids) = &isolate_node_ids {
        request.insert("isolateNodeIds".to_owned(), json!(ids));
        // Native isolation (V05) is only available through physical rendering.
        request.insert("cameraMode".to_owned(), json!("physical"));
    }

    Ok((
        Value::Object(request),
        PreviewPlan {
            labels,
            native_views,
            cell_views,
            shot_plan: uses_cells || arguments.contains_key("clipId"),
            columns,
            rows,
            cell_width: width,
            cell_height: height,
        },
    ))
}

fn incompatible(message: &'static str) -> CallToolResult {
    tool_error(codes::INCOMPATIBLE, message)
}

fn incompatible_result() -> CallToolResult {
    tool_error(
        codes::INCOMPATIBLE,
        "The Modler app returned an unexpected render preview result.",
    )
}

fn matrix_of(value: &Value) -> Option<Vec<Value>> {
    let entries = value.as_array()?;
    if entries.len() != 16 {
        return None;
    }
    let all_finite = entries
        .iter()
        .all(|entry| entry.as_f64().is_some_and(f64::is_finite));
    if all_finite {
        Some(entries.clone())
    } else {
        None
    }
}

fn compact_cell(cell: &Map<String, Value>, index: usize, plan: &PreviewPlan) -> Result<Value, ()> {
    let label = plan
        .labels
        .get(index)
        .cloned()
        .or_else(|| {
            cell.get("cameraId")
                .and_then(Value::as_str)
                .map(str::to_owned)
        })
        .or_else(|| cell.get("view").and_then(Value::as_str).map(str::to_owned))
        .unwrap_or_else(|| format!("view-{index}"));
    let has_source = cell.get("source").is_some();
    let view = if has_source {
        None
    } else {
        match plan.cell_views.get(index) {
            Some(Some(native)) => cell
                .get("view")
                .filter(|value| value.is_string())
                .cloned()
                .or_else(|| Some(json!(native))),
            Some(None) => None,
            None => cell
                .get("view")
                .filter(|value| value.is_string())
                .cloned()
                .or_else(|| plan.native_views.get(index).map(|view| json!(view))),
        }
    };
    let heading = cell.get("renderHeadingDegrees").cloned().or_else(|| {
        plan.labels
            .get(index)
            .and_then(|label| render_heading_for_label(label))
            .map(|heading| json!(heading))
    });

    let mut compact = Map::new();
    compact.insert(
        "index".to_owned(),
        cell.get("index").cloned().unwrap_or_else(|| json!(index)),
    );
    compact.insert("label".to_owned(), json!(label));
    if let Some(view) = view {
        compact.insert("view".to_owned(), view);
    }
    if let Some(camera_id) = cell.get("cameraId").filter(|value| value.is_string()) {
        compact.insert("cameraId".to_owned(), camera_id.clone());
    }
    if let Some(clip_id) = cell.get("clipId").filter(|value| value.is_string()) {
        compact.insert("clipId".to_owned(), clip_id.clone());
    }
    if let Some(frame) = cell.get("frame").filter(|value| value.is_number()) {
        compact.insert("frame".to_owned(), frame.clone());
    }
    if cell.get("animated").and_then(Value::as_bool) == Some(true) {
        compact.insert("animated".to_owned(), json!(true));
    }
    if let Some(source) = cell.get("source").filter(|value| value.is_object()) {
        compact.insert("source".to_owned(), source.clone());
    }
    for field in ["column", "row", "x", "y", "width", "height"] {
        if let Some(value) = cell.get(field).filter(|value| value.is_number()) {
            compact.insert(field.to_owned(), value.clone());
        }
    }
    if let Some(heading) = heading.filter(|value| value.is_number()) {
        compact.insert("renderHeadingDegrees".to_owned(), heading);
    }
    if let Some(framing) = cell.get("framing") {
        if !framing.is_object() {
            return Err(());
        }
        compact.insert("framing".to_owned(), framing.clone());
    }
    if plan.shot_plan {
        for field in ["viewMatrix", "projectionMatrix"] {
            if let Some(matrix) = cell.get(field) {
                let Some(matrix) = matrix_of(matrix) else {
                    return Err(());
                };
                compact.insert(field.to_owned(), Value::Array(matrix));
            }
        }
    }
    Ok(Value::Object(compact))
}

fn synthesized_cell(index: usize, plan: &PreviewPlan, framing: Option<&Value>) -> Value {
    let column = index as u64 % plan.columns;
    let row = index as u64 / plan.columns;
    let label = plan
        .labels
        .get(index)
        .cloned()
        .unwrap_or_else(|| format!("cell-{index}"));
    let mut cell = Map::new();
    cell.insert("index".to_owned(), json!(index));
    cell.insert("label".to_owned(), json!(label));
    if let Some(Some(view)) = plan.cell_views.get(index) {
        cell.insert("view".to_owned(), json!(view));
    } else if let Some(camera_id) = plan.labels.get(index) {
        cell.insert("cameraId".to_owned(), json!(camera_id));
    }
    cell.insert("column".to_owned(), json!(column));
    cell.insert("row".to_owned(), json!(row));
    cell.insert("x".to_owned(), json!(column * plan.cell_width));
    cell.insert("y".to_owned(), json!(row * plan.cell_height));
    cell.insert("width".to_owned(), json!(plan.cell_width));
    cell.insert("height".to_owned(), json!(plan.cell_height));
    if let Some(heading) = plan
        .labels
        .get(index)
        .and_then(|label| render_heading_for_label(label))
    {
        cell.insert("renderHeadingDegrees".to_owned(), json!(heading));
    }
    if let Some(framing) = framing {
        cell.insert("framing".to_owned(), framing.clone());
    }
    Value::Object(cell)
}

/// Shape one native contact-sheet render result into an image block plus
/// compact text/structured metadata without matrices or base64 payloads.
pub(crate) fn preview_result(value: Value, plan: &PreviewPlan) -> CallToolResult {
    if value.get("ok").and_then(Value::as_bool) == Some(false) {
        return tool_result(value, true);
    }

    let Some(revision) = value.get("revision").and_then(Value::as_u64) else {
        return incompatible_result();
    };
    let Some(width) = value.get("width").and_then(Value::as_u64) else {
        return incompatible_result();
    };
    let Some(height) = value.get("height").and_then(Value::as_u64) else {
        return incompatible_result();
    };
    let Some(png) = value.get("png").and_then(Value::as_str) else {
        return incompatible_result();
    };
    if width == 0 || height == 0 || width > MAX_SHEET_SIDE || height > MAX_SHEET_SIDE {
        return incompatible_result();
    }

    let framing = match value.get("framing") {
        None => None,
        Some(framing) if framing.is_object() => Some(framing.clone()),
        Some(_) => return incompatible_result(),
    };
    let columns = match value.get("columns") {
        None => plan.columns,
        Some(columns) if columns.is_number() => columns.as_u64().unwrap_or(plan.columns),
        Some(_) => return incompatible_result(),
    };

    let cells_value = match value.get("cells") {
        None => None,
        Some(Value::Array(cells)) => Some(cells),
        Some(_) => return incompatible_result(),
    };
    let cells: Vec<Value> = if let Some(cells) = cells_value {
        let mut compacted = Vec::with_capacity(cells.len());
        for (index, cell) in cells.iter().enumerate() {
            let Some(cell) = cell.as_object() else {
                return incompatible_result();
            };
            match compact_cell(cell, index, plan) {
                Ok(cell) => compacted.push(cell),
                Err(()) => return incompatible_result(),
            }
        }
        compacted
    } else {
        let cell_framing = framing.clone();
        (0..plan.labels.len())
            .map(|index| synthesized_cell(index, plan, cell_framing.as_ref()))
            .collect()
    };

    let mut isolated_node_ids = None;
    if let Some(isolated) = value.get("isolatedNodeIds") {
        if isolated
            .as_array()
            .is_none_or(|entries| !entries.iter().all(Value::is_string))
        {
            return incompatible_result();
        }
        isolated_node_ids = Some(isolated.clone());
    }

    let shared_framing = framing.or_else(|| {
        cells
            .first()
            .and_then(|cell| cell.get("framing"))
            .filter(|framing| framing.is_object())
            .cloned()
    });

    let mut metadata = Map::new();
    metadata.insert("ok".to_owned(), json!(true));
    metadata.insert("revision".to_owned(), json!(revision));
    metadata.insert("width".to_owned(), json!(width));
    metadata.insert("height".to_owned(), json!(height));
    metadata.insert("columns".to_owned(), json!(columns));
    if plan.cell_views.iter().all(Option::is_some) {
        metadata.insert("views".to_owned(), json!(plan.labels));
    } else {
        metadata.insert("labels".to_owned(), json!(plan.labels));
    }
    if let Some(framing) = shared_framing {
        metadata.insert("framing".to_owned(), framing);
    }
    if let Some(isolated) = isolated_node_ids {
        metadata.insert("isolatedNodeIds".to_owned(), isolated);
    }
    if let Some(digest) = value
        .get("previewDigest")
        .and_then(Value::as_str)
        .filter(|digest| !digest.trim().is_empty() && digest.len() <= 128)
    {
        metadata.insert("previewDigest".to_owned(), json!(digest));
    }
    // Shot-plan metadata (FL8.16) passes through with light shape guards so
    // the compact and full tools return identical normalized settings,
    // timing, coverage, source frames, gate and sheet contract.
    for field in ["clipId"] {
        if let Some(entry) = value.get(field) {
            if !entry.is_string() {
                return incompatible_result();
            }
            metadata.insert(field.to_owned(), entry.clone());
        }
    }
    for field in ["gate", "sheet", "timing", "coverage", "settings"] {
        if let Some(entry) = value.get(field) {
            if !entry.is_object() {
                return incompatible_result();
            }
            metadata.insert(field.to_owned(), entry.clone());
        }
    }
    if let Some(entry) = value.get("sourceFrames") {
        let valid = entry.as_array().is_some_and(|frames| {
            frames.iter().all(|frame| {
                frame.is_null() || frame.as_u64().is_some_and(|value| value <= SAFE_MAX)
            })
        });
        if !valid {
            return incompatible_result();
        }
        metadata.insert("sourceFrames".to_owned(), entry.clone());
    }
    metadata.insert("cells".to_owned(), Value::Array(cells));

    let metadata_value = Value::Object(metadata);
    let metadata_text = compact_json(&metadata_value);
    let mut result = CallToolResult::structured(metadata_value);
    result.content = vec![
        ContentBlock::image(png, "image/png"),
        ContentBlock::text(metadata_text),
    ];
    result.is_error = Some(false);
    result
}

fn comparison_error(failure: Value, candidate_id: &str) -> CallToolResult {
    let mut failure = failure;
    if let Some(object) = failure.as_object_mut() {
        object.insert("candidateId".to_owned(), json!(candidate_id));
    }
    tool_result(failure, true)
}

/// Render 2-3 additive neutral candidate batches through the existing native
/// `render_scene.previewBatch` path under the same request controls. Every
/// candidate is validated against the same pinned revision, framing values and
/// lighting inputs are compared rather than assumed, and no candidate is
/// preferred, committed or applied. Returns unlabeled PNG image blocks in
/// candidates[] order plus bounded rows.
pub(crate) async fn compare_candidates(
    transport: &dyn SceneTransport,
    request: Value,
    plan: &PreviewPlan,
    candidates: &[CandidateBatchPlan],
) -> Result<CandidateComparison, CallToolResult> {
    let pinned = request
        .get("baseRevision")
        .and_then(Value::as_u64)
        .ok_or_else(incompatible_result)?;
    let Some(base_object) = request.as_object().cloned() else {
        return Err(incompatible_result());
    };
    let mut rows: Vec<Value> = Vec::with_capacity(candidates.len());
    let mut images: Vec<(String, String)> = Vec::with_capacity(candidates.len());
    for candidate in candidates {
        let mut candidate_request = base_object.clone();
        candidate_request.insert("previewBatch".to_owned(), candidate.preview_batch.clone());
        let response = match transport.render(Value::Object(candidate_request)).await {
            Ok(value) => value,
            Err(error) => return Err(transport_error_result(error)),
        };
        if response.get("ok").and_then(Value::as_bool) == Some(false) {
            return Err(comparison_error(response, &candidate.id));
        }
        let preview = preview_result(response.clone(), plan);
        if preview.is_error == Some(true) {
            return Err(preview);
        }
        let Some(metadata) = preview.structured_content.clone() else {
            return Err(incompatible_result());
        };
        if metadata.get("revision").and_then(Value::as_u64) != Some(pinned) {
            return Err(tool_error(
                "stale-revision",
                &format!(
                    "render_preview pinned revision {pinned} but candidate {} reported another revision; no candidate rows were mixed.",
                    candidate.id
                ),
            ));
        }
        let Some(preview_digest) = response
            .get("previewDigest")
            .and_then(Value::as_str)
            .filter(|digest| !digest.trim().is_empty() && digest.len() <= 128)
            .map(str::to_owned)
        else {
            return Err(incompatible(
                "The Modler app returned a candidate preview without a previewDigest.",
            ));
        };
        let Some(png) = preview.content.iter().find_map(|block| match block {
            ContentBlock::Image(image) if image.mime_type == "image/png" => {
                Some(image.data.clone())
            }
            _ => None,
        }) else {
            return Err(incompatible_result());
        };
        let framing = metadata.get("framing").cloned().unwrap_or(Value::Null);
        let mut lighting = response
            .get("appearance")
            .and_then(|appearance| appearance.get("lighting"))
            .filter(|lighting| lighting.is_object())
            .cloned();
        let mut lighting_source = "candidate-response";
        let mut lighting_unmeasured_reason: Option<String> = None;
        if lighting.is_none() {
            lighting_source = "unmeasured";
            // Native contact-sheet responses omit appearance.lighting and
            // visiblePixelMasks is incompatible with views, so obtain the real
            // lighting inputs from a single-view probe of the same candidate
            // previewBatch with visiblePixelMasks enabled. If the probe is
            // unavailable or omits lighting, keep the row honest and unmeasured.
            let mut probe_request = base_object.clone();
            probe_request.insert("previewBatch".to_owned(), candidate.preview_batch.clone());
            probe_request.remove("views");
            probe_request.remove("columns");
            if let Some(first_view) = plan.native_views.first() {
                probe_request.insert("view".to_owned(), json!(first_view));
            }
            probe_request.insert("visiblePixelMasks".to_owned(), json!(true));
            match transport.render(Value::Object(probe_request)).await {
                Ok(probe_response) => match probe_response.get("ok").and_then(Value::as_bool) {
                    Some(true) => {
                        if probe_response.get("revision").and_then(Value::as_u64) != Some(pinned) {
                            return Err(tool_error(
                                "stale-revision",
                                &format!(
                                    "render_preview pinned revision {pinned} but candidate {} lighting probe reported another revision; no candidate rows were mixed.",
                                    candidate.id
                                ),
                            ));
                        }
                        lighting = probe_response
                            .get("appearance")
                            .and_then(|appearance| appearance.get("lighting"))
                            .filter(|lighting| lighting.is_object())
                            .cloned();
                        if lighting.is_some() {
                            lighting_source = "visiblePixelMasks-probe";
                        } else {
                            lighting_unmeasured_reason =
                                Some("appearance-lighting-missing".to_owned());
                        }
                    }
                    Some(false) => {
                        let code = probe_response
                            .get("code")
                            .and_then(Value::as_str)
                            .unwrap_or("render-failed");
                        if code == "stale-revision" {
                            return Err(tool_error(
                                "stale-revision",
                                &format!(
                                    "render_preview pinned revision {pinned} but candidate {} lighting probe reported stale-revision; no candidate rows were mixed.",
                                    candidate.id
                                ),
                            ));
                        }
                        lighting_unmeasured_reason = Some(code.to_owned());
                    }
                    None => {
                        lighting_unmeasured_reason = Some("incompatible-lighting-probe".to_owned());
                    }
                },
                Err(error) => {
                    lighting_unmeasured_reason = Some(error.code);
                }
            }
        }
        let mut row = Map::new();
        row.insert("id".to_owned(), json!(candidate.id));
        row.insert("previewDigest".to_owned(), json!(preview_digest));
        row.insert("revision".to_owned(), json!(pinned));
        row.insert(
            "width".to_owned(),
            metadata.get("width").cloned().unwrap_or(Value::Null),
        );
        row.insert(
            "height".to_owned(),
            metadata.get("height").cloned().unwrap_or(Value::Null),
        );
        row.insert(
            "columns".to_owned(),
            metadata.get("columns").cloned().unwrap_or(Value::Null),
        );
        row.insert(
            "views".to_owned(),
            metadata.get("views").cloned().unwrap_or(Value::Null),
        );
        row.insert("framing".to_owned(), framing);
        row.insert("lighting".to_owned(), lighting.unwrap_or(Value::Null));
        row.insert("lightingSource".to_owned(), json!(lighting_source));
        if let Some(reason) = &lighting_unmeasured_reason {
            row.insert("lightingUnmeasuredReason".to_owned(), json!(reason));
        }
        row.insert(
            "cells".to_owned(),
            metadata.get("cells").cloned().unwrap_or(Value::Null),
        );
        rows.push(Value::Object(row));
        images.push((candidate.id.clone(), png));
    }
    let first_framing = rows
        .first()
        .and_then(|row| row.get("framing"))
        .cloned()
        .unwrap_or(Value::Null);
    let framing_present = !first_framing.is_null();
    let first_cells = rows
        .first()
        .and_then(|row| row.get("cells"))
        .cloned()
        .unwrap_or(Value::Null);
    let cell_framing_matched = !first_cells.is_null()
        && rows
            .iter()
            .all(|row| row.get("cells") == Some(&first_cells));
    let framing_matched = framing_present
        && rows
            .iter()
            .all(|row| row.get("framing") == Some(&first_framing))
        && (first_cells.is_null() || cell_framing_matched);
    let first_lighting = rows
        .first()
        .and_then(|row| row.get("lighting"))
        .cloned()
        .unwrap_or(Value::Null);
    let lighting_missing_count = rows
        .iter()
        .filter(|row| row.get("lighting").is_none_or(Value::is_null))
        .count();
    let lighting_all_missing = lighting_missing_count == rows.len();
    let lighting_any_missing = lighting_missing_count > 0;
    let lighting_consistent = !lighting_any_missing
        && rows
            .iter()
            .all(|row| row.get("lighting") == Some(&first_lighting));
    let status = if !framing_matched {
        "framing-changed"
    } else if lighting_any_missing {
        "lighting-unmeasured"
    } else if !lighting_consistent {
        "lighting-mismatch"
    } else {
        "compared"
    };
    let mut caveats: Vec<&str> = vec![
        "Candidate previews are read-only; no candidate is preferred, committed or applied.",
        "Identical framing is verified by comparing returned native framing values, never assumed; use stable target ids or saved/fixed camera requests to hold framing.",
        "Numeric preview metrics never prove visual preference; image content blocks are unlabeled (no label field) and appear in candidates[] order, so match each image to candidates[].id by position and commit only the chosen candidate's exact batch and previewDigest.",
    ];
    if !framing_matched {
        caveats.push("Candidate framing differed (auto-fit changed between candidates); images are not identical fixed framing and no paired comparison is claimed.");
    }
    if lighting_any_missing {
        if lighting_all_missing {
            caveats.push("Lighting inputs were unavailable for every candidate (native contact-sheet responses omit appearance.lighting and the visiblePixelMasks probe did not return it); identical lighting is unmeasured and no paired appearance comparison is claimed.");
        } else {
            caveats.push("Lighting inputs were unavailable for at least one candidate; identical lighting is unmeasured and no paired appearance comparison is claimed.");
        }
    } else if !lighting_consistent {
        caveats.push("Lighting inputs differed between candidates; appearance differences are confounded and no paired comparison is claimed.");
    }
    let metadata = json!({
        "ok": true,
        "kind": "render-preview-candidates",
        "revision": pinned,
        "readOnly": true,
        "status": status,
        "framingMatched": framing_matched,
        "cellFramingMatched": cell_framing_matched,
        "framingStatus": if framing_present { if framing_matched { "matched" } else { "changed" } } else { "unmeasured" },
        "lightingConsistent": lighting_consistent,
        "lightingMeasured": !lighting_any_missing,
        "lightingStatus": if lighting_any_missing { "unmeasured" } else if !lighting_consistent { "mismatch" } else { "matched" },
        "candidateCount": rows.len(),
        "candidates": rows,
        "selection": {
            "required": true,
            "chosenCandidateId": null,
            "note": "Compare the unlabeled candidate images in candidates[] order at the shared framing; choosing a candidate is a caller/art decision. This tool never prefers or commits a candidate.",
        },
        "commit": "Apply only the chosen candidate's exact previewBatch with its previewDigest at the pinned revision through apply_edits; previews grant no authority.",
        "caveats": caveats,
    });
    Ok(CandidateComparison { metadata, images })
}

fn candidate_result(comparison: CandidateComparison) -> CallToolResult {
    let metadata = comparison.metadata;
    let text = compact_json(&metadata);
    let mut content: Vec<ContentBlock> = comparison
        .images
        .into_iter()
        .map(|(_id, png)| ContentBlock::image(png, "image/png"))
        .collect();
    content.push(ContentBlock::text(text));
    let mut result = CallToolResult::structured(metadata);
    result.content = content;
    result.is_error = Some(false);
    result
}

fn pinned_base_revision(arguments: &Map<String, Value>) -> Option<u64> {
    match arguments.get("baseRevision") {
        Some(Value::Number(number)) => number.as_u64().filter(|revision| *revision <= SAFE_MAX),
        _ => None,
    }
}

fn base_revision_argument_error() -> ToolArgumentError {
    argument_error(
        "baseRevision",
        "render_preview.baseRevision must be a non-negative safe-integer revision from inspect_scene (offending path: baseRevision). Example: {\"baseRevision\":7}.",
        "Call inspect_scene to read the current revision, then pin baseRevision to it. Example: {\"baseRevision\":7}.",
    )
}

/// Dispatch one `render_preview` call through the existing native render path.
pub(crate) async fn render_preview(
    transport: &dyn SceneTransport,
    arguments: Map<String, Value>,
    role: Option<SpecialistRole>,
) -> CallToolResult {
    let mut single_arguments = arguments.clone();
    let candidates_value = single_arguments.remove("candidates");
    let candidates = if candidates_value.is_some() {
        let Some(base_revision) = pinned_base_revision(&arguments) else {
            let error = base_revision_argument_error();
            return tool_argument_error(&error.message, error.path, &error.guidance);
        };
        match parse_candidate_batches(candidates_value.as_ref(), base_revision, role) {
            Ok(candidates) => candidates,
            Err(error) => {
                return tool_argument_error(&error.message, error.path, &error.guidance);
            }
        }
    } else {
        None
    };
    let (request, plan) = match translate_request(&single_arguments) {
        Ok(translated) => translated,
        Err(error) => {
            return tool_argument_error(&error.message, error.path, &error.guidance);
        }
    };
    if let Some(candidates) = candidates {
        return match compare_candidates(transport, request, &plan, &candidates).await {
            Ok(comparison) => candidate_result(comparison),
            Err(error) => error,
        };
    }
    match transport.render(request).await {
        Ok(value) => preview_result(value, &plan),
        Err(error) => transport_error_result(error),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(value: Value) -> Map<String, Value> {
        value.as_object().unwrap().clone()
    }

    fn fixture() -> Value {
        serde_json::from_str(include_str!("../fixtures/render-preview-result.json")).unwrap()
    }

    struct CandidateTransport {
        replies:
            std::sync::Mutex<std::collections::VecDeque<Result<Value, crate::SceneTransportError>>>,
        requests: std::sync::Mutex<Vec<Value>>,
    }

    impl CandidateTransport {
        fn new(replies: Vec<Result<Value, crate::SceneTransportError>>) -> Self {
            Self {
                replies: std::sync::Mutex::new(replies.into()),
                requests: std::sync::Mutex::new(Vec::new()),
            }
        }
    }

    impl crate::SceneTransport for CandidateTransport {
        fn inspect(
            &self,
            _query: Option<Map<String, Value>>,
        ) -> crate::TransportFuture<'_, Result<Value, crate::SceneTransportError>> {
            Box::pin(async {
                Err(crate::SceneTransportError::new(
                    codes::INCOMPATIBLE,
                    "candidate test transport cannot inspect",
                ))
            })
        }
        fn apply(
            &self,
            _batch: Value,
        ) -> crate::TransportFuture<'_, Result<Value, crate::SceneTransportError>> {
            Box::pin(async {
                Err(crate::SceneTransportError::new(
                    codes::INCOMPATIBLE,
                    "candidate test transport cannot apply",
                ))
            })
        }
        fn render(
            &self,
            request: Value,
        ) -> crate::TransportFuture<'_, Result<Value, crate::SceneTransportError>> {
            self.requests.lock().unwrap().push(request);
            let reply = self.replies.lock().unwrap().pop_front().unwrap_or_else(|| {
                Err(crate::SceneTransportError::new(
                    codes::INCOMPATIBLE,
                    "candidate test transport has no render reply",
                ))
            });
            Box::pin(async move { reply })
        }
        fn export(
            &self,
            _request: Value,
        ) -> crate::TransportFuture<'_, Result<Value, crate::SceneTransportError>> {
            Box::pin(async {
                Err(crate::SceneTransportError::new(
                    codes::INCOMPATIBLE,
                    "candidate test transport cannot export",
                ))
            })
        }
        fn save_project(
            &self,
            _request: Value,
        ) -> crate::TransportFuture<'_, Result<Value, crate::SceneTransportError>> {
            Box::pin(async {
                Err(crate::SceneTransportError::new(
                    codes::INCOMPATIBLE,
                    "candidate test transport cannot save",
                ))
            })
        }
        fn snapshot_project(
            &self,
            _request: Value,
        ) -> crate::TransportFuture<'_, Result<Value, crate::SceneTransportError>> {
            Box::pin(async {
                Err(crate::SceneTransportError::new(
                    codes::INCOMPATIBLE,
                    "candidate test transport cannot snapshot",
                ))
            })
        }
        fn new_project(
            &self,
            _request: Value,
        ) -> crate::TransportFuture<'_, Result<Value, crate::SceneTransportError>> {
            Box::pin(async {
                Err(crate::SceneTransportError::new(
                    codes::INCOMPATIBLE,
                    "candidate test transport cannot create projects",
                ))
            })
        }
        fn open_project(
            &self,
            _request: Value,
        ) -> crate::TransportFuture<'_, Result<Value, crate::SceneTransportError>> {
            Box::pin(async {
                Err(crate::SceneTransportError::new(
                    codes::INCOMPATIBLE,
                    "candidate test transport cannot open projects",
                ))
            })
        }
        fn import_model(
            &self,
            _request: Value,
        ) -> crate::TransportFuture<'_, Result<Value, crate::SceneTransportError>> {
            Box::pin(async {
                Err(crate::SceneTransportError::new(
                    codes::INCOMPATIBLE,
                    "candidate test transport cannot import",
                ))
            })
        }
        fn insert_component(
            &self,
            _request: Value,
        ) -> crate::TransportFuture<'_, Result<Value, crate::SceneTransportError>> {
            Box::pin(async {
                Err(crate::SceneTransportError::new(
                    codes::INCOMPATIBLE,
                    "candidate test transport cannot insert",
                ))
            })
        }
        fn assign_normal_map(
            &self,
            _request: Value,
        ) -> crate::TransportFuture<'_, Result<Value, crate::SceneTransportError>> {
            Box::pin(async {
                Err(crate::SceneTransportError::new(
                    codes::INCOMPATIBLE,
                    "candidate test transport cannot assign maps",
                ))
            })
        }
    }

    fn candidate_batch(part_id: &str) -> Value {
        json!({
            "id": part_id,
            "previewBatch": {
                "dslVersion": 1,
                "baseRevision": 7,
                "commands": [{
                    "type": "add-part",
                    "partId": part_id,
                    "primitive": "box",
                    "position": { "x": 0, "y": 0.5, "z": 0 }
                }]
            }
        })
    }

    fn candidate_reply(digest: &str) -> Value {
        let mut reply = fixture();
        reply["previewDigest"] = json!(digest);
        // Real native contact-sheet responses omit appearance.lighting; the
        // single-view visiblePixelMasks probe supplies the lighting inputs.
        reply
    }

    fn lighting_probe_reply(lighting: Value) -> Value {
        json!({
            "ok": true,
            "revision": 7,
            "width": 256,
            "height": 256,
            "png": "iVBORw0KGgo=",
            "framing": fixture()["framing"],
            "appearance": { "lighting": lighting },
        })
    }

    fn real_lighting() -> Value {
        json!({
            "background": "transparent",
            "ditheredLighting": true,
            "antialias": false,
            "outline": false,
            "glow": false,
            "grain": null,
            "directionSpace": "world",
            "ambient": null,
            "directional": null,
            "pointLights": []
        })
    }

    #[test]
    fn candidate_batches_scope_camera_commands_to_configured_cinematographer_role() {
        let camera_candidates = json!([
            {
                "id": "cam-a",
                "previewBatch": {
                    "dslVersion": 1,
                    "baseRevision": 7,
                    "commands": [{
                        "type": "set-camera-key",
                        "cameraId": "escort-cam",
                        "clipId": "clip-escort",
                        "frame": 0,
                        "eye": { "x": 0, "y": 2, "z": 10 },
                        "rotation": { "x": 0, "y": 0, "z": 0, "w": 1 },
                        "focus": 10,
                        "fovDegrees": 50
                    }]
                }
            },
            {
                "id": "cam-b",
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
        ]);
        assert!(
            parse_candidate_batches(Some(&camera_candidates), 7, None).is_err(),
            "unconfigured candidates stay additive neutral geometry only"
        );
        let parsed = parse_candidate_batches(
            Some(&camera_candidates),
            7,
            Some(SpecialistRole::Cinematographer),
        )
        .unwrap()
        .unwrap();
        assert_eq!(parsed.len(), 2);
        let geometry_candidates = json!([candidate_batch("bow-a"), candidate_batch("bow-b")]);
        assert!(
            parse_candidate_batches(
                Some(&geometry_candidates),
                7,
                Some(SpecialistRole::Cinematographer),
            )
            .is_err(),
            "cinematographer candidate scope excludes additive geometry"
        );
        assert!(
            parse_candidate_batches(
                Some(&geometry_candidates),
                7,
                Some(SpecialistRole::Geometry),
            )
            .is_ok(),
            "geometry role may still preview additive neutral candidates"
        );
    }

    #[test]
    fn candidate_batches_validate_additive_neutral_scope_and_revision() {
        let valid = json!([candidate_batch("bow-a"), candidate_batch("bow-b")]);
        let parsed = parse_candidate_batches(Some(&valid), 7, None)
            .unwrap()
            .unwrap();
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].id, "bow-a");
        assert_eq!(parsed[1].id, "bow-b");
        assert!(parse_candidate_batches(None, 7, None).unwrap().is_none());

        for (reason, value) in [
            ("too-few", json!([candidate_batch("bow-a")])),
            (
                "too-many",
                json!([
                    candidate_batch("a"),
                    candidate_batch("b"),
                    candidate_batch("c"),
                    candidate_batch("d")
                ]),
            ),
            (
                "duplicate",
                json!([candidate_batch("bow-a"), candidate_batch("bow-a")]),
            ),
            (
                "stale-batch",
                json!([
                    { "id": "bow-a", "previewBatch": { "dslVersion": 1, "baseRevision": 6, "commands": [] } },
                    candidate_batch("bow-b")
                ]),
            ),
            (
                "paint",
                json!([
                    {
                        "id": "bow-a",
                        "previewBatch": {
                            "dslVersion": 1,
                            "baseRevision": 7,
                            "commands": [{ "type": "fill-face", "faceId": "f", "color": [1, 2, 3, 4] }]
                        }
                    },
                    candidate_batch("bow-b")
                ]),
            ),
            (
                "key",
                json!([
                    {
                        "id": "bow-a",
                        "previewBatch": {
                            "dslVersion": 1,
                            "baseRevision": 7,
                            "commands": [{ "type": "set-key", "clipId": "c", "nodeId": "p", "frame": 0 }]
                        }
                    },
                    candidate_batch("bow-b")
                ]),
            ),
            (
                "delete",
                json!([
                    {
                        "id": "bow-a",
                        "previewBatch": {
                            "dslVersion": 1,
                            "baseRevision": 7,
                            "commands": [{ "type": "delete-part", "partId": "p" }]
                        }
                    },
                    candidate_batch("bow-b")
                ]),
            ),
            (
                "unknown-field",
                json!([
                    { "id": "bow-a", "previewBatch": { "dslVersion": 1, "baseRevision": 7, "commands": [{ "type": "add-part" }] }, "extra": true },
                    candidate_batch("bow-b")
                ]),
            ),
        ] {
            assert!(
                parse_candidate_batches(Some(&value), 7, None).is_err(),
                "{reason} should reject"
            );
        }
    }

    #[tokio::test]
    async fn candidate_comparison_probes_visible_pixel_masks_for_shared_lighting_without_preference(
    ) {
        let (request, plan) = translate_request(&args(json!({
            "baseRevision": 7,
            "views": ["front", "side"],
            "targetPartIds": ["hull"]
        })))
        .unwrap();
        let candidates = parse_candidate_batches(
            Some(&json!([candidate_batch("bow-a"), candidate_batch("bow-b")])),
            7,
            None,
        )
        .unwrap()
        .unwrap();
        let transport = CandidateTransport::new(vec![
            Ok(candidate_reply(
                "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            )),
            Ok(lighting_probe_reply(real_lighting())),
            Ok(candidate_reply(
                "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            )),
            Ok(lighting_probe_reply(real_lighting())),
        ]);
        let comparison = compare_candidates(&transport, request.clone(), &plan, &candidates)
            .await
            .unwrap();
        assert_eq!(comparison.images.len(), 2);
        assert_eq!(comparison.metadata["kind"], "render-preview-candidates");
        assert_eq!(comparison.metadata["status"], "compared");
        assert_eq!(comparison.metadata["framingMatched"], true);
        assert_eq!(comparison.metadata["lightingConsistent"], true);
        assert_eq!(comparison.metadata["lightingMeasured"], true);
        assert_eq!(comparison.metadata["lightingStatus"], "matched");
        assert_eq!(
            comparison.metadata["selection"]["chosenCandidateId"],
            Value::Null
        );
        assert_eq!(comparison.metadata["candidates"][0]["id"], "bow-a");
        assert_eq!(
            comparison.metadata["candidates"][0]["lightingSource"],
            "visiblePixelMasks-probe"
        );
        assert_eq!(
            comparison.metadata["candidates"][1]["lightingSource"],
            "visiblePixelMasks-probe"
        );
        assert_eq!(
            comparison.metadata["candidates"][0]["previewDigest"],
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
        );
        assert_eq!(
            comparison.metadata["candidates"][1]["previewDigest"],
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
        );
        assert!(comparison.metadata["caveats"]
            .as_array()
            .unwrap()
            .iter()
            .any(|caveat| caveat.as_str().unwrap().contains("unlabeled")));
        let requests = transport.requests.lock().unwrap();
        assert_eq!(requests.len(), 4);
        // Sheet render then single-view visiblePixelMasks probe per candidate.
        assert_eq!(
            requests[0]["previewBatch"]["commands"][0]["partId"],
            "bow-a"
        );
        assert_eq!(requests[0]["views"], requests[2]["views"]);
        assert!(requests[0].get("visiblePixelMasks").is_none());
        assert_eq!(
            requests[1]["previewBatch"]["commands"][0]["partId"],
            "bow-a"
        );
        assert_eq!(requests[1]["visiblePixelMasks"], true);
        assert_eq!(requests[1]["view"], "front");
        assert!(requests[1].get("views").is_none());
        assert!(requests[1].get("columns").is_none());
        assert_eq!(
            requests[2]["previewBatch"]["commands"][0]["partId"],
            "bow-b"
        );
        assert_eq!(
            requests[3]["previewBatch"]["commands"][0]["partId"],
            "bow-b"
        );
        assert_eq!(requests[3]["visiblePixelMasks"], true);
        assert_eq!(requests[1]["targetPartIds"], json!(["hull"]));
        for request in requests.iter() {
            assert_eq!(request["baseRevision"], 7);
        }
        drop(requests);

        // Framing change: auto-fit drift is flagged, never assumed matched.
        let mut mismatched =
            candidate_reply("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
        mismatched["framing"]["center"] = json!([9.0, 9.0, 9.0]);
        let transport = CandidateTransport::new(vec![
            Ok(candidate_reply(
                "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            )),
            Ok(lighting_probe_reply(real_lighting())),
            Ok(mismatched),
            Ok(lighting_probe_reply(real_lighting())),
        ]);
        let comparison = compare_candidates(&transport, request.clone(), &plan, &candidates)
            .await
            .unwrap();
        assert_eq!(comparison.metadata["status"], "framing-changed");
        assert_eq!(comparison.metadata["framingMatched"], false);
        assert!(comparison.metadata["caveats"]
            .as_array()
            .unwrap()
            .iter()
            .any(|caveat| caveat
                .as_str()
                .unwrap()
                .contains("not identical fixed framing")));

        // Probe-detected lighting change: confounded, never claimed matched.
        let mut lit = real_lighting();
        lit["background"] = json!([12, 24, 36]);
        let transport = CandidateTransport::new(vec![
            Ok(candidate_reply(
                "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            )),
            Ok(lighting_probe_reply(real_lighting())),
            Ok(candidate_reply(
                "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            )),
            Ok(lighting_probe_reply(lit)),
        ]);
        let comparison = compare_candidates(&transport, request.clone(), &plan, &candidates)
            .await
            .unwrap();
        assert_eq!(comparison.metadata["status"], "lighting-mismatch");
        assert_eq!(comparison.metadata["lightingConsistent"], false);
        assert_eq!(comparison.metadata["lightingStatus"], "mismatch");
        assert_eq!(comparison.metadata["lightingMeasured"], true);

        // Probe unavailable or missing appearance.lighting stays honestly
        // unmeasured instead of claiming identical lighting.
        let transport = CandidateTransport::new(vec![
            Ok(candidate_reply(
                "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            )),
            Ok(json!({ "ok": true, "revision": 7, "width": 16, "height": 16, "png": "x" })),
            Ok(candidate_reply(
                "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            )),
            Err(crate::SceneTransportError::new(
                codes::INCOMPATIBLE,
                "lighting probe unsupported",
            )),
        ]);
        let comparison = compare_candidates(&transport, request, &plan, &candidates)
            .await
            .unwrap();
        assert_eq!(comparison.metadata["status"], "lighting-unmeasured");
        assert_eq!(comparison.metadata["lightingConsistent"], false);
        assert_eq!(comparison.metadata["lightingStatus"], "unmeasured");
        assert_eq!(comparison.metadata["lightingMeasured"], false);
        assert_eq!(
            comparison.metadata["candidates"][0]["lightingSource"],
            "unmeasured"
        );
        assert_eq!(
            comparison.metadata["candidates"][0]["lightingUnmeasuredReason"],
            "appearance-lighting-missing"
        );
        assert_eq!(
            comparison.metadata["candidates"][1]["lightingUnmeasuredReason"],
            codes::INCOMPATIBLE
        );
        assert!(comparison.metadata["caveats"]
            .as_array()
            .unwrap()
            .iter()
            .any(|caveat| caveat
                .as_str()
                .unwrap()
                .contains("Lighting inputs were unavailable")));

        // Candidate failure carries its id and stays an error.
        let transport = CandidateTransport::new(vec![
            Ok(candidate_reply(
                "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            )),
            Ok(lighting_probe_reply(real_lighting())),
            Ok(json!({
                "ok": false,
                "code": "stale-revision",
                "message": "baseRevision 7 does not match the current revision."
            })),
        ]);
        let failed = compare_candidates(
            &transport,
            translate_request(&args(json!({ "baseRevision": 7 })))
                .unwrap()
                .0,
            &plan,
            &candidates,
        )
        .await
        .unwrap_err();
        assert_eq!(failed.is_error, Some(true));
        let structured = failed.structured_content.unwrap();
        assert_eq!(structured["candidateId"], "bow-b");
        assert_eq!(structured["code"], "stale-revision");
    }

    #[test]
    fn preview_result_passes_through_preview_digest_when_present() {
        let (_, plan) = translate_request(&args(json!({ "baseRevision": 7 }))).unwrap();
        let mut value = fixture();
        value["previewDigest"] =
            json!("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef");
        let result = preview_result(value, &plan);
        let metadata = result.structured_content.unwrap();
        assert_eq!(
            metadata["previewDigest"],
            "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
        );
    }

    #[test]
    fn default_request_translates_to_one_row_front_side_three_quarter_sheet() {
        let (request, plan) = translate_request(&args(json!({ "baseRevision": 7 }))).unwrap();
        assert_eq!(
            request,
            json!({
                "baseRevision": 7,
                "width": 256,
                "height": 256,
                "views": [
                    { "view": "front" },
                    { "view": "left" },
                    { "view": "three-quarter" }
                ],
                "columns": 3
            })
        );
        assert_eq!(plan.labels, ["front", "side", "three-quarter"]);
        assert_eq!(plan.native_views, ["front", "left", "three-quarter"]);
        assert_eq!(plan.columns, 3);
        assert_eq!(plan.rows, 1);
        assert_eq!(plan.cell_width, 256);
        assert_eq!(plan.cell_height, 256);
    }

    #[test]
    fn asymmetric_fixture_viewpoint_orientation_labels_and_headings_map() {
        assert_eq!(render_heading_for_label("front"), Some(0));
        assert_eq!(render_heading_for_label("side"), Some(-90));
        assert_eq!(render_heading_for_label("left"), Some(-90));
        assert_eq!(render_heading_for_label("three-quarter"), Some(-45));
        assert_eq!(render_heading_for_label("right"), Some(90));
        assert_eq!(render_heading_for_label("back"), Some(-180));
        assert_eq!(render_heading_for_label("top"), Some(0));
        assert_eq!(render_heading_for_label("bogus"), None);

        let (request, plan) = translate_request(&args(json!({
            "baseRevision": 7,
            "views": ["front", "side", "right", "three-quarter", "back", "top"],
            "columns": 3
        })))
        .unwrap();
        assert_eq!(
            request["views"],
            json!([
                { "view": "front" },
                { "view": "left" },
                { "view": "right" },
                { "view": "three-quarter" },
                { "view": "back" },
                { "view": "top" }
            ])
        );
        assert_eq!(
            plan.labels,
            ["front", "side", "right", "three-quarter", "back", "top"]
        );
        assert_eq!(
            plan.native_views,
            ["front", "left", "right", "three-quarter", "back", "top"]
        );
        assert_eq!(plan.rows, 2);

        // The checked-in fixture carries asymmetric bounds/center and per-cell
        // headings; preview metadata preserves the orientation mapping.
        let (_, default_plan) = translate_request(&args(json!({ "baseRevision": 7 }))).unwrap();
        let result = preview_result(fixture(), &default_plan);
        assert_eq!(result.is_error, Some(false));
        let metadata = result.structured_content.as_ref().unwrap();
        assert_eq!(metadata["views"], json!(default_plan.labels));
        let cells = metadata["cells"].as_array().unwrap();
        assert_eq!(cells.len(), default_plan.labels.len());
        assert_eq!(cells[0]["label"], json!("front"));
        assert_eq!(cells[0]["view"], json!("front"));
        assert_eq!(cells[0]["renderHeadingDegrees"], json!(0));
        assert_eq!(cells[1]["label"], json!("side"));
        assert_eq!(cells[1]["view"], json!("left"));
        assert_eq!(cells[1]["renderHeadingDegrees"], json!(-90));
        assert_eq!(cells[2]["view"], json!("three-quarter"));
        assert_eq!(cells[2]["renderHeadingDegrees"], json!(-45));
        // Compact cells omit the 16-number camera matrices.
        assert!(cells[0].get("viewMatrix").is_none());
        assert!(cells[0].get("projectionMatrix").is_none());
        assert_eq!(cells[0]["framing"]["center"], json!([1.25, 2.5, -0.75]));
    }

    #[test]
    fn tall_narrow_framing_args_share_one_fit_across_views() {
        let (request, plan) = translate_request(&args(json!({
            "baseRevision": 9,
            "width": 96,
            "height": 128,
            "views": ["front", "side", "three-quarter"],
            "columns": 3,
            "targetPartIds": ["part-tower"],
            "padding": 0.15,
            "zoom": 1.25
        })))
        .unwrap();
        assert_eq!(
            request,
            json!({
                "baseRevision": 9,
                "width": 96,
                "height": 128,
                "views": [
                    { "view": "front" },
                    { "view": "left" },
                    { "view": "three-quarter" }
                ],
                "columns": 3,
                "targetPartIds": ["part-tower"],
                "padding": 0.15,
                "zoom": 1.25
            })
        );
        // Fit controls stay top-level: no per-cell yaw/tilt or per-view refit.
        for view in request["views"].as_array().unwrap() {
            assert_eq!(view.as_object().unwrap().len(), 1);
        }
        assert!(request.get("yawDegrees").is_none());
        assert!(request.get("tiltDegrees").is_none());

        let mut sized_fixture = fixture();
        sized_fixture["width"] = json!(288);
        sized_fixture["height"] = json!(128);
        let result = preview_result(sized_fixture, &plan);
        let metadata = result.structured_content.as_ref().unwrap();
        let cells = metadata["cells"].as_array().unwrap();
        assert_eq!(cells.len(), 3);
        let first = &cells[0]["framing"];
        for cell in cells {
            let framing = &cell["framing"];
            assert_eq!(framing["center"], first["center"]);
            assert_eq!(framing["distance"], first["distance"]);
            assert_eq!(framing["radius"], first["radius"]);
            assert_eq!(framing["padding"], json!(0.15));
            assert_eq!(framing["zoom"], json!(1.25));
        }
        assert_eq!(metadata["framing"]["center"], json!([1.25, 2.5, -0.75]));
        assert_eq!(metadata["framing"]["distance"], first["distance"]);
        // Shared tall framing differs per view only by orbit angle.
        assert_eq!(cells[0]["framing"]["yawDegrees"], json!(0));
        assert_eq!(cells[1]["framing"]["yawDegrees"], json!(90));
        assert_eq!(cells[2]["framing"]["yawDegrees"], json!(45));
        assert_eq!(cells[2]["framing"]["tiltDegrees"], json!(-20));
        // Default 256 cells would violate 3x? no: these 96x128 cells fit.
        assert_eq!(metadata["width"], json!(288));
        assert_eq!(metadata["height"], json!(128));
    }

    #[test]
    fn focused_group_isolation_implies_physical_rendering() {
        let (request, _) = translate_request(&args(json!({
            "baseRevision": 7,
            "targetGroupIds": ["g-frigate"],
            "isolateNodeIds": ["g-frigate"],
            "padding": 0.1
        })))
        .unwrap();
        assert_eq!(request["targetGroupIds"], json!(["g-frigate"]));
        assert_eq!(request["isolateNodeIds"], json!(["g-frigate"]));
        assert_eq!(request["cameraMode"], json!("physical"));
        assert_eq!(request["padding"], json!(0.1));

        // Framing targets alone keep the legacy raster path.
        let (focused, _) = translate_request(&args(json!({
            "baseRevision": 7,
            "targetGroupIds": ["g-frigate"]
        })))
        .unwrap();
        assert_eq!(focused["targetGroupIds"], json!(["g-frigate"]));
        assert!(focused.get("isolateNodeIds").is_none());
        assert!(focused.get("cameraMode").is_none());

        // Dedupes ids while preserving order, matching native validation.
        let (deduped, _) = translate_request(&args(json!({
            "baseRevision": 7,
            "targetPartIds": ["part-a", "part-a", "part-b"]
        })))
        .unwrap();
        assert_eq!(deduped["targetPartIds"], json!(["part-a", "part-b"]));
    }

    #[test]
    fn preview_result_returns_image_text_and_compact_metadata() {
        let (_, plan) = translate_request(&args(json!({ "baseRevision": 7 }))).unwrap();
        let result = preview_result(fixture(), &plan);
        assert_eq!(result.is_error, Some(false));
        let metadata = result.structured_content.as_ref().unwrap();
        assert_eq!(metadata["ok"], json!(true));
        assert_eq!(metadata["revision"], json!(7));
        assert_eq!(metadata["width"], json!(768));
        assert_eq!(metadata["height"], json!(256));
        assert_eq!(metadata["columns"], json!(3));
        assert_eq!(metadata["views"], json!(["front", "side", "three-quarter"]));
        assert!(metadata.get("png").is_none());
        match &result.content[0] {
            ContentBlock::Image(image) => {
                assert_eq!(image.mime_type, "image/png");
                assert!(!image.data.is_empty());
            }
            other => panic!("expected image content, got {other:?}"),
        }
        match &result.content[1] {
            ContentBlock::Text(text) => {
                assert_eq!(text.text, compact_json(metadata));
                assert!(!text.text.contains("\"png\""));
                assert!(text.text.len() <= 4096);
            }
            other => panic!("expected compact metadata text, got {other:?}"),
        }
    }

    #[test]
    fn fixture_response_without_cells_synthesizes_labeled_layout() {
        let (_, plan) = translate_request(&args(json!({ "baseRevision": 7 }))).unwrap();
        let result = preview_result(
            json!({
                "ok": true,
                "revision": 7,
                "width": 768,
                "height": 256,
                "png": "iVBORw0KGgo=",
                "framing": { "center": [0, 0, 0], "distance": 5.0, "radius": 1.0 }
            }),
            &plan,
        );
        assert_eq!(result.is_error, Some(false));
        let metadata = result.structured_content.as_ref().unwrap();
        assert_eq!(metadata["views"], json!(["front", "side", "three-quarter"]));
        let cells = metadata["cells"].as_array().unwrap();
        assert_eq!(cells.len(), 3);
        assert_eq!(cells[1]["label"], json!("side"));
        assert_eq!(cells[1]["view"], json!("left"));
        assert_eq!(cells[1]["x"], json!(256));
        assert_eq!(cells[1]["renderHeadingDegrees"], json!(-90));
    }

    #[test]
    fn stale_revision_result_and_malformed_results_stay_stable() {
        let (_, plan) = translate_request(&args(json!({ "baseRevision": 7 }))).unwrap();
        let stale = json!({
            "ok": false,
            "code": "stale-revision",
            "message": "baseRevision 7 does not match the current revision."
        });
        let result = preview_result(stale.clone(), &plan);
        assert_eq!(result.is_error, Some(true));
        assert_eq!(result.structured_content.as_ref().unwrap(), &stale);
        assert_eq!(result.content.len(), 1);
        match &result.content[0] {
            ContentBlock::Text(text) => assert_eq!(text.text, compact_json(&stale)),
            other => panic!("expected text error, got {other:?}"),
        }

        for malformed in [
            json!({ "ok": true, "revision": 7 }),
            json!({ "ok": true, "revision": 7, "width": 8, "height": 8, "png": "x", "framing": 3 }),
            json!({ "ok": true, "revision": 7, "width": 8, "height": 8, "png": "x", "cells": [3] }),
            json!({ "ok": true, "revision": 7, "width": 2048, "height": 8, "png": "x" }),
        ] {
            let failed = preview_result(malformed, &plan);
            assert_eq!(failed.is_error, Some(true));
            assert_eq!(
                failed.structured_content.as_ref().unwrap()["code"],
                json!(codes::INCOMPATIBLE)
            );
        }
    }

    #[test]
    fn invalid_arguments_reject_before_translation() {
        let cases = [
            json!({}),
            json!({ "baseRevision": -1 }),
            json!({ "baseRevision": 1.5 }),
            json!({ "baseRevision": "7" }),
            json!({ "baseRevision": 7, "extra": true }),
            json!({ "baseRevision": 7, "width": 8 }),
            json!({ "baseRevision": 7, "height": 1025 }),
            json!({ "baseRevision": 7, "width": 512 }),
            json!({ "baseRevision": 7, "views": [] }),
            json!({ "baseRevision": 7, "views": ["ortho"] }),
            json!({ "baseRevision": 7, "views": [1] }),
            json!({ "baseRevision": 7, "columns": 0 }),
            json!({ "baseRevision": 7, "columns": 4 }),
            json!({ "baseRevision": 7, "padding": -0.1 }),
            json!({ "baseRevision": 7, "padding": 11 }),
            json!({ "baseRevision": 7, "zoom": 0 }),
            json!({ "baseRevision": 7, "zoom": 1001 }),
            json!({ "baseRevision": 7, "targetPartIds": [] }),
            json!({ "baseRevision": 7, "targetPartIds": [], "targetGroupIds": [] }),
            json!({ "baseRevision": 7, "targetPartIds": [""] }),
            json!({ "baseRevision": 7, "targetGroupIds": "g" }),
            json!({ "baseRevision": 7, "isolateNodeIds": [] }),
            json!({ "baseRevision": 7, "isolateNodeIds": [" "] }),
            json!({ "baseRevision": 7, "views": ["front", "left", "right", "back", "top", "front", "left", "right", "back", "top"] }),
        ];
        for case in cases {
            let error = translate_request(&args(case.clone()))
                .expect_err(&format!("expected rejection for {case}"));
            assert!(!error.message.is_empty(), "{case}");
            assert!(!error.guidance.is_empty(), "{case}");
        }
    }

    #[test]
    fn shot_plan_cells_translate_and_shape_matrices_and_plan_metadata() {
        let (request, plan) = translate_request(&args(json!({
            "baseRevision": 7,
            "width": 256,
            "height": 256,
            "columns": 2,
            "cells": [
                { "cameraId": "garden-view", "frame": 0 },
                { "cameraId": "escort-cam", "frame": 12, "animated": true },
            ],
            "clipId": "clip-escort",
            "fps": 12,
            "repeat": true,
            "paletteBudget": "low",
            "dither": true
        })))
        .expect("documented cells request translates");
        assert_eq!(plan.labels, ["garden-view", "escort-cam"]);
        assert_eq!(plan.cell_views, [None, None]);
        assert!(plan.shot_plan);
        assert_eq!(
            request["views"],
            json!([
                { "cameraId": "garden-view", "frame": 0 },
                { "cameraId": "escort-cam", "frame": 12, "animated": true }
            ])
        );
        assert_eq!(request["clipId"], "clip-escort");
        assert_eq!(request["fps"], 12);
        assert_eq!(request["repeat"], true);
        assert_eq!(request["paletteBudget"], "low");
        assert_eq!(request["dither"], true);
        assert!(request.get("views").is_some());

        let fixture: Value =
            serde_json::from_str(include_str!("../fixtures/render-shot-plan-result.json")).unwrap();
        let result = preview_result(fixture, &plan);
        assert_eq!(result.is_error, Some(false));
        let metadata = result.structured_content.as_ref().unwrap();
        assert_eq!(metadata["clipId"], "clip-escort");
        assert_eq!(metadata["gate"], json!({ "width": 256, "height": 256 }));
        assert_eq!(
            metadata["sheet"],
            json!({ "width": 512, "height": 256, "columns": 2, "rows": 1 })
        );
        assert_eq!(metadata["sourceFrames"], json!([0, 12]));
        assert_eq!(metadata["coverage"]["matchedCellCount"], 2);
        assert_eq!(metadata["coverage"]["mismatchedClipCellIndices"], json!([]));
        assert_eq!(metadata["coverage"]["complete"], false);
        assert_eq!(metadata["coverage"]["unsampledSampleCount"], 10);
        assert_eq!(metadata["settings"]["paletteBudget"], "high");
        assert_eq!(metadata["settings"]["frameCount"], 12);
        assert_eq!(metadata["settings"]["durationSeconds"], 1);
        assert_eq!(metadata["timing"]["sampleCount"], 12);
        assert_eq!(metadata["timing"]["totalDelayCs"], 100);
        assert_eq!(metadata["labels"], json!(["garden-view", "escort-cam"]));
        let cells = metadata["cells"].as_array().unwrap();
        assert_eq!(cells[0]["label"], "garden-view");
        assert_eq!(cells[0]["cameraId"], "garden-view");
        assert_eq!(cells[0]["frame"], 0);
        assert_eq!(cells[1]["cameraId"], "escort-cam");
        assert_eq!(cells[1]["frame"], 12);
        assert_eq!(cells[1]["animated"], true);
        assert_eq!(cells[0]["viewMatrix"].as_array().unwrap().len(), 16);
        assert_eq!(cells[1]["projectionMatrix"].as_array().unwrap().len(), 16);
        assert!(metadata.get("png").is_none());
    }

    #[test]
    fn shot_plan_cells_reject_invalid_combinations_and_oversized_sheets() {
        for case in [
            json!({ "baseRevision": 7, "views": ["front"], "cells": [{ "view": "front", "frame": 0 }] }),
            json!({ "baseRevision": 7, "cells": [] }),
            json!({ "baseRevision": 7, "cells": [{ "view": "front", "cameraId": "c" }] }),
            json!({ "baseRevision": 7, "cells": [{ "view": "front", "animated": true, "frame": 0 }] }),
            json!({ "baseRevision": 7, "cells": [{ "cameraId": "c", "animated": true }] }),
            json!({ "baseRevision": 7, "cells": [{ "cameraId": "c", "clipId": "clip-a" }] }),
            json!({ "baseRevision": 7, "cells": [{ "view": "front", "frame": -1 }] }),
            json!({ "baseRevision": 7, "cells": [{ "view": "front", "frame": 0, "extra": 1 }] }),
            json!({ "baseRevision": 7, "cells": [{ "cameraId": " " }] }),
            json!({
                "baseRevision": 7,
                "width": 768,
                "height": 768,
                "columns": 2,
                "cells": [{ "view": "front", "frame": 0 }, { "view": "back", "frame": 0 }]
            }),
            json!({ "baseRevision": 7, "cells": [{ "view": "front", "frame": 0 }], "fps": 0 }),
            json!({ "baseRevision": 7, "cells": [{ "view": "front", "frame": 0 }], "direction": "sideways" }),
            json!({ "baseRevision": 7, "cells": [{ "view": "front", "frame": 0 }], "paletteBudget": "ultra" }),
            json!({ "baseRevision": 7, "cells": [{ "view": "front", "frame": 0 }], "alphaPolicy": "blend" }),
        ] {
            let error = translate_request(&args(case.clone()))
                .expect_err(&format!("expected rejection for {case}"));
            assert!(!error.message.is_empty(), "{case}");
        }
    }
}
