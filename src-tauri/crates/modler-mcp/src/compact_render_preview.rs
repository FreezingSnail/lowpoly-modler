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
    codes, compact_json, tool_argument_error, tool_error, tool_result,
    transport_error_result, SceneTransport, ToolArgumentError,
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

const ALLOWED_FIELDS: [&str; 10] = [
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
];

/// Request-derived sheet layout kept beside the translated native request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PreviewPlan {
    /// Requested/display labels in row-major order (for example `side`).
    pub(crate) labels: Vec<String>,
    /// Native preset names in row-major order (`side` maps to `left`).
    pub(crate) native_views: Vec<String>,
    pub(crate) columns: u64,
    pub(crate) rows: u64,
    pub(crate) cell_width: u64,
    pub(crate) cell_height: u64,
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
        Some(Value::Number(number)) => number
            .as_u64()
            .filter(|revision| *revision <= SAFE_MAX),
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

/// Validate the compact request and translate it into one native
/// `render_scene` contact-sheet request. No transport call happens here.
pub(crate) fn translate_request(
    arguments: &Map<String, Value>,
) -> Result<(Value, PreviewPlan), ToolArgumentError> {
    if let Some(key) = arguments.keys().find(|key| !ALLOWED_FIELDS.contains(&key.as_str())) {
        let _ = key;
        return Err(argument_error(
            "arguments",
            "render_preview does not accept unknown fields (offending path: arguments). Allowed fields: baseRevision, width, height, views, columns, targetPartIds, targetGroupIds, padding, zoom, isolateNodeIds.",
            "Supply only the documented compact preview fields; use render_scene for advanced camera controls.",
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

    let native_views: Vec<String> = labels
        .iter()
        .map(|label| {
            native_view_for(label)
                .expect("validated view label")
                .to_owned()
        })
        .collect();
    let views: Vec<Value> = native_views
        .iter()
        .map(|view| json!({ "view": view }))
        .collect();

    let mut request = Map::new();
    request.insert("baseRevision".to_owned(), json!(base_revision));
    request.insert("width".to_owned(), json!(width));
    request.insert("height".to_owned(), json!(height));
    request.insert("views".to_owned(), Value::Array(views));
    request.insert("columns".to_owned(), json!(columns));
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
            columns,
            rows,
            cell_width: width,
            cell_height: height,
        },
    ))
}

fn incompatible_result() -> CallToolResult {
    tool_error(
        codes::INCOMPATIBLE,
        "The Modler app returned an unexpected render preview result.",
    )
}

fn compact_cell(
    cell: &Map<String, Value>,
    index: usize,
    plan: &PreviewPlan,
) -> Result<Value, ()> {
    let label = plan
        .labels
        .get(index)
        .cloned()
        .or_else(|| cell.get("view").and_then(Value::as_str).map(str::to_owned))
        .unwrap_or_else(|| format!("view-{index}"));
    let view = cell
        .get("view")
        .filter(|value| value.is_string())
        .cloned()
        .or_else(|| plan.native_views.get(index).map(|view| json!(view)));
    let heading = cell
        .get("renderHeadingDegrees")
        .cloned()
        .or_else(|| {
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
    Ok(Value::Object(compact))
}

fn synthesized_cell(index: usize, plan: &PreviewPlan, framing: Option<&Value>) -> Value {
    let column = index as u64 % plan.columns;
    let row = index as u64 / plan.columns;
    let label = plan
        .labels
        .get(index)
        .cloned()
        .unwrap_or_else(|| format!("view-{index}"));
    let mut cell = Map::new();
    cell.insert("index".to_owned(), json!(index));
    cell.insert("label".to_owned(), json!(label));
    if let Some(view) = plan.native_views.get(index) {
        cell.insert("view".to_owned(), json!(view));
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
    metadata.insert("views".to_owned(), json!(plan.labels));
    if let Some(framing) = shared_framing {
        metadata.insert("framing".to_owned(), framing);
    }
    if let Some(isolated) = isolated_node_ids {
        metadata.insert("isolatedNodeIds".to_owned(), isolated);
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

/// Dispatch one `render_preview` call through the existing native render path.
pub(crate) async fn render_preview(
    transport: &dyn SceneTransport,
    arguments: Map<String, Value>,
) -> CallToolResult {
    let (request, plan) = match translate_request(&arguments) {
        Ok(translated) => translated,
        Err(error) => {
            return tool_argument_error(&error.message, error.path, &error.guidance);
        }
    };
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
        assert_eq!(request["views"], json!([
            { "view": "front" },
            { "view": "left" },
            { "view": "right" },
            { "view": "three-quarter" },
            { "view": "back" },
            { "view": "top" }
        ]));
        assert_eq!(plan.labels, ["front", "side", "right", "three-quarter", "back", "top"]);
        assert_eq!(plan.native_views, ["front", "left", "right", "three-quarter", "back", "top"]);
        assert_eq!(plan.rows, 2);

        // The checked-in fixture carries asymmetric bounds/center and per-cell
        // headings; preview metadata preserves the orientation mapping.
        let (_, default_plan) =
            translate_request(&args(json!({ "baseRevision": 7 }))).unwrap();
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
            json!({ "baseRevision": 7, "views": ["front", "left", "right", "back", "top", "front", "left", "right", "back", "top"] })
        ];
        for case in cases {
            let error = translate_request(&args(case.clone()))
                .expect_err(&format!("expected rejection for {case}"));
            assert!(!error.message.is_empty(), "{case}");
            assert!(!error.guidance.is_empty(), "{case}");
        }
    }
}
