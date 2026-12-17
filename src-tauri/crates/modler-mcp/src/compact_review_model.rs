//! Compact-only `review_model` tool (lowpoly-modler-dtw.15).
//!
//! Combines bounded revision-pinned native `inspect_scene` queries
//! (`summary`, `intersections`, `contact-graph`, `geometry`, `materials`,
//! `parts` and per-part `spatial`) with the compact `render_preview` path at
//! one pinned revision. Measured facts, heuristic gap/isolation flags and
//! incomplete/truncated checks are reported separately; the tool only reads
//! and never edits, repairs or auto-fixes the scene.
//!
//! Every underlying query response and the optional preview result must carry
//! the request's `baseRevision`; a mid-review edit aborts with
//! `stale-revision` instead of mixing rows from different revisions.

use std::collections::HashSet;

use rmcp::model::{CallToolResult, ContentBlock};
use serde_json::{json, Map, Value};

use crate::{
    codes, compact_json, compact_render_preview, tool_argument_error, tool_error,
    transport_error_result, CatalogProfile, JsonObject, SceneServer, SceneTransport,
    ToolArgumentError,
};

const MAX_QUERY_PAGES: usize = 4;
const MAX_REVIEW_PARTS: usize = 32;
const DEFAULT_NEAR_GAP: f64 = 0.05;
const DEFAULT_ABSOLUTE_TOLERANCE: f64 = 0.05;
const DEFAULT_RELATIVE_TOLERANCE: f64 = 0.02;
const MAX_GAP_METERS: f64 = 1000.0;
const MAX_TARGET_METERS: f64 = 1_000_000.0;
const MAX_VIEWS: usize = 9;
const MAX_SUGGESTED_ACTIONS: usize = 10;
const MAX_REVIEW_TEXT_BYTES: usize = 4096;
const MAX_SUMMARY_NEXT_CALLS: usize = 3;
const MAX_SUMMARY_FINDING_NEXT_CALLS: usize = 2;

const ALLOWED_FIELDS: [&str; 6] = [
    "baseRevision",
    "includePreview",
    "views",
    "gapTolerance",
    "nearGap",
    "target",
];

const TARGET_ALLOWED_FIELDS: [&str; 5] = [
    "width",
    "height",
    "depth",
    "absoluteTolerance",
    "relativeTolerance",
];

#[derive(Debug, Clone, PartialEq)]
struct ReviewTarget {
    width: Option<f64>,
    height: Option<f64>,
    depth: Option<f64>,
    absolute_tolerance: f64,
    relative_tolerance: f64,
}

#[derive(Debug, Clone, PartialEq)]
struct ReviewRequest {
    base_revision: u64,
    include_preview: bool,
    views: Option<Vec<String>>,
    gap_tolerance: f64,
    near_gap: f64,
    target: Option<ReviewTarget>,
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

fn safe_revision(value: Option<&Value>) -> Option<u64> {
    match value {
        Some(Value::Number(number)) => number
            .as_u64()
            .filter(|revision| *revision <= 9_007_199_254_740_991),
        _ => None,
    }
}

fn nonnegative_number(
    arguments: &Map<String, Value>,
    field: &'static str,
    default: f64,
) -> Result<f64, ToolArgumentError> {
    let Some(value) = arguments.get(field) else {
        return Ok(default);
    };
    let valid = value.as_f64().filter(|number| {
        number.is_finite() && *number >= 0.0 && *number <= MAX_GAP_METERS
    });
    match valid {
        Some(number) => Ok(number),
        None => Err(argument_error(
            field,
            format!(
                "review_model.{field} must be a finite number from 0 to {MAX_GAP_METERS} meters (offending path: {field}).",
            ),
            "Supply a nonnegative meter threshold, or omit it for the default.",
        )),
    }
}

fn positive_target_value(
    target: &Map<String, Value>,
    field: &'static str,
) -> Result<Option<f64>, ToolArgumentError> {
    let Some(value) = target.get(field) else {
        return Ok(None);
    };
    let valid = value.as_f64().filter(|number| {
        number.is_finite() && *number > 0.0 && *number <= MAX_TARGET_METERS
    });
    match valid {
        Some(number) => Ok(Some(number)),
        None => Err(argument_error(
            "target",
            format!(
                "review_model.target.{field} must be a finite number greater than 0 and at most {MAX_TARGET_METERS} meters (offending path: target.{field}).",
            ),
            "Target extents are positive world-space meters; omit an axis you do not want compared.",
        )),
    }
}

fn tolerance_value(
    target: &Map<String, Value>,
    field: &'static str,
    default: f64,
    max: f64,
) -> Result<f64, ToolArgumentError> {
    let Some(value) = target.get(field) else {
        return Ok(default);
    };
    let valid = value
        .as_f64()
        .filter(|number| number.is_finite() && *number >= 0.0 && *number <= max);
    match valid {
        Some(number) => Ok(number),
        None => Err(argument_error(
            "target",
            format!(
                "review_model.target.{field} must be a finite number from 0 to {max} (offending path: target.{field}).",
            ),
            "Tolerance values are nonnegative numbers: absolute in meters, relative as a fraction.",
        )),
    }
}

impl ReviewRequest {
    fn parse(arguments: &JsonObject) -> Result<Self, ToolArgumentError> {
        if let Some(key) = arguments
            .keys()
            .find(|key| !ALLOWED_FIELDS.contains(&key.as_str()))
        {
            let _ = key;
            return Err(argument_error(
                "arguments",
                "review_model does not accept unknown fields (offending path: arguments). Allowed fields: baseRevision, includePreview, views, gapTolerance, nearGap, target.",
                "Supply only the documented review fields; use inspect_scene or render_preview for other reads.",
            ));
        }
        let Some(base_revision) = safe_revision(arguments.get("baseRevision")) else {
            return Err(argument_error(
                "baseRevision",
                "review_model.baseRevision must be a non-negative safe-integer revision from inspect_scene (offending path: baseRevision). Example: {\"baseRevision\":7}.",
                "Call inspect_scene to read the current revision, then pin baseRevision to it. Example: {\"baseRevision\":7}.",
            ));
        };
        let include_preview = match arguments.get("includePreview") {
            None => false,
            Some(Value::Bool(value)) => *value,
            Some(_) => {
                return Err(argument_error(
                    "includePreview",
                    "review_model.includePreview must be a boolean (offending path: includePreview). Example: {\"baseRevision\":7,\"includePreview\":true}.",
                    "Pass true to add one preview contact sheet at the same pinned revision, or omit it for text only.",
                ));
            }
        };
        let views = match arguments.get("views") {
            None => None,
            Some(Value::Array(entries)) if (1..=MAX_VIEWS).contains(&entries.len()) => {
                let mut labels = Vec::with_capacity(entries.len());
                for entry in entries {
                    let Some(label) = entry.as_str() else {
                        return Err(argument_error(
                            "views",
                            "review_model.views entries must be preset names (offending path: views). Allowed: front, side, left, right, three-quarter, back, top.",
                            "Pass an ordered array of preview preset names when includePreview is true.",
                        ));
                    };
                    if compact_render_preview::render_heading_for_label(label).is_none() {
                        return Err(argument_error(
                            "views",
                            "review_model.views entries must be preset names (offending path: views). Allowed: front, side, left, right, three-quarter, back, top.",
                            "Pass an ordered array of preview preset names when includePreview is true.",
                        ));
                    }
                    labels.push(label.to_owned());
                }
                Some(labels)
            }
            Some(_) => {
                return Err(argument_error(
                    "views",
                    format!(
                        "review_model.views must contain 1 to {MAX_VIEWS} preset view names (offending path: views).",
                    ),
                    "Pass an ordered array of preview preset names when includePreview is true.",
                ));
            }
        };
        if views.is_some() && !include_preview {
            return Err(argument_error(
                "views",
                "review_model.views requires includePreview:true (offending path: views).",
                "Set includePreview:true to render views, or omit views for a text-only review.",
            ));
        }
        let gap_tolerance = nonnegative_number(arguments, "gapTolerance", 0.0)?;
        let near_gap = nonnegative_number(arguments, "nearGap", DEFAULT_NEAR_GAP)?;
        if near_gap < gap_tolerance {
            return Err(argument_error(
                "nearGap",
                "review_model.nearGap must be greater than or equal to gapTolerance (offending path: nearGap).",
                "Raise nearGap to at least gapTolerance, or lower gapTolerance.",
            ));
        }
        let target = match arguments.get("target") {
            None => None,
            Some(Value::Object(object)) => {
                if let Some(key) = object
                    .keys()
                    .find(|key| !TARGET_ALLOWED_FIELDS.contains(&key.as_str()))
                {
                    let _ = key;
                    return Err(argument_error(
                        "target",
                        "review_model.target does not accept unknown fields (offending path: target). Allowed fields: width, height, depth, absoluteTolerance, relativeTolerance.",
                        "Supply only target width/height/depth and optional absoluteTolerance/relativeTolerance.",
                    ));
                }
                let width = positive_target_value(object, "width")?;
                let height = positive_target_value(object, "height")?;
                let depth = positive_target_value(object, "depth")?;
                if width.is_none() && height.is_none() && depth.is_none() {
                    return Err(argument_error(
                        "target",
                        "review_model.target must include at least one of width, height or depth (offending path: target).",
                        "Supply one or more positive target extents in world-space meters.",
                    ));
                }
                Some(ReviewTarget {
                    width,
                    height,
                    depth,
                    absolute_tolerance: tolerance_value(
                        object,
                        "absoluteTolerance",
                        DEFAULT_ABSOLUTE_TOLERANCE,
                        MAX_GAP_METERS,
                    )?,
                    relative_tolerance: tolerance_value(
                        object,
                        "relativeTolerance",
                        DEFAULT_RELATIVE_TOLERANCE,
                        1.0,
                    )?,
                })
            }
            Some(_) => {
                return Err(argument_error(
                    "target",
                    "review_model.target must be an object with width, height, depth and optional tolerances (offending path: target).",
                    "Example: {\"baseRevision\":7,\"target\":{\"height\":2.3,\"absoluteTolerance\":0.02}}.",
                ));
            }
        };
        Ok(Self {
            base_revision,
            include_preview,
            views,
            gap_tolerance,
            near_gap,
            target,
        })
    }
}

fn incompatible(message: &'static str) -> CallToolResult {
    tool_error(codes::INCOMPATIBLE, message)
}

fn stale_revision(pinned: u64, current: u64) -> CallToolResult {
    tool_error(
        "stale-revision",
        &format!(
            "review_model pinned revision {pinned} but a review read reported revision {current}; no rows were mixed. Reinspect and retry."
        ),
    )
}

fn response_revision(value: &Value) -> Option<u64> {
    value.get("revision").and_then(Value::as_u64)
}

fn query_map(value: Value) -> Map<String, Value> {
    match value {
        Value::Object(map) => map,
        _ => unreachable!("review queries are object literals"),
    }
}

async fn inspect_pinned(
    transport: &dyn SceneTransport,
    pinned: u64,
    query: Value,
    expected_kind: &'static str,
) -> Result<Value, CallToolResult> {
    let response = match transport.inspect(Some(query_map(query))).await {
        Ok(response) => response,
        Err(error) => return Err(transport_error_result(error)),
    };
    let revision = match response_revision(&response) {
        Some(revision) => revision,
        None => {
            return Err(incompatible(
                "The Modler app returned an inspection response without a valid revision.",
            ))
        }
    };
    if revision != pinned {
        return Err(stale_revision(pinned, revision));
    }
    if response.get("kind").and_then(Value::as_str) != Some(expected_kind) {
        return Err(incompatible(
            "The Modler app returned an unexpected review inspection row.",
        ));
    }
    Ok(response)
}

fn array_field<'a>(value: &'a Value, field: &str) -> Result<&'a Vec<Value>, CallToolResult> {
    value.get(field).and_then(Value::as_array).ok_or_else(|| {
        incompatible("The Modler app returned an incomplete review inspection row.")
    })
}

fn u64_field(value: &Value, field: &str) -> Result<u64, CallToolResult> {
    value.get(field).and_then(Value::as_u64).ok_or_else(|| {
        incompatible("The Modler app returned an incomplete review inspection row.")
    })
}

fn string_id(value: &Value, field: &str) -> Result<String, CallToolResult> {
    value
        .get(field)
        .and_then(Value::as_str)
        .filter(|id| !id.trim().is_empty())
        .map(str::to_owned)
        .ok_or_else(|| incompatible("The Modler app returned an incomplete review inspection row."))
}

fn vec3_parts(value: Option<&Value>) -> Result<[f64; 3], CallToolResult> {
    let Some(object) = value.and_then(Value::as_object) else {
        return Err(incompatible(
            "The Modler app returned incomplete mesh bounds.",
        ));
    };
    let mut result = [0.0; 3];
    for (axis, slot) in ["x", "y", "z"].iter().zip(result.iter_mut()) {
        let Some(number) = object.get(*axis).and_then(Value::as_f64) else {
            return Err(incompatible(
                "The Modler app returned incomplete mesh bounds.",
            ));
        };
        if !number.is_finite() {
            return Err(incompatible(
                "The Modler app returned incomplete mesh bounds.",
            ));
        }
        *slot = number;
    }
    Ok(result)
}

fn push_incomplete(checks: &mut Vec<Value>, check: &str, reason: &str, extra: Value) {
    let mut entry = Map::new();
    entry.insert("check".to_owned(), json!(check));
    entry.insert("reason".to_owned(), json!(reason));
    if let Value::Object(extra) = extra {
        for (key, value) in extra {
            entry.insert(key, value);
        }
    }
    checks.push(Value::Object(entry));
}

fn project_intersection(item: &Value) -> Result<Value, CallToolResult> {
    let Some(object) = item.as_object() else {
        return Err(incompatible(
            "The Modler app returned an unexpected intersection row.",
        ));
    };
    let pair_id = string_id(item, "pairId")?;
    let part_ids = object
        .get("partIds")
        .and_then(Value::as_array)
        .filter(|ids| ids.len() == 2 && ids.iter().all(Value::is_string))
        .cloned()
        .ok_or_else(|| incompatible("The Modler app returned an unexpected intersection row."))?;
    let status = object
        .get("status")
        .and_then(Value::as_str)
        .filter(|status| matches!(*status, "intersecting" | "aabb-only"))
        .ok_or_else(|| incompatible("The Modler app returned an unexpected intersection row."))?;
    let mut row = Map::new();
    row.insert("pairId".to_owned(), json!(pair_id));
    row.insert("partIds".to_owned(), Value::Array(part_ids));
    row.insert("status".to_owned(), json!(status));
    for field in [
        "aabbOverlap",
        "triangleIntersections",
        "point",
        "penetration",
    ] {
        if let Some(value) = object.get(field) {
            row.insert(field.to_owned(), value.clone());
        }
    }
    Ok(Value::Object(row))
}

fn project_contact_pair(row: &Value) -> Result<Value, CallToolResult> {
    let Some(object) = row.as_object() else {
        return Err(incompatible(
            "The Modler app returned an unexpected contact-graph pair row.",
        ));
    };
    let pair_id = string_id(row, "pairId")?;
    let part_ids = object
        .get("partIds")
        .and_then(Value::as_array)
        .filter(|ids| ids.len() == 2 && ids.iter().all(Value::is_string))
        .cloned()
        .ok_or_else(|| {
            incompatible("The Modler app returned an unexpected contact-graph pair row.")
        })?;
    let relation = object
        .get("relation")
        .and_then(Value::as_str)
        .filter(|relation| matches!(*relation, "contact" | "near-gap" | "clearance"))
        .ok_or_else(|| {
            incompatible("The Modler app returned an unexpected contact-graph pair row.")
        })?;
    let gap = object
        .get("gap")
        .and_then(Value::as_f64)
        .filter(|gap| gap.is_finite())
        .ok_or_else(|| {
            incompatible("The Modler app returned an unexpected contact-graph pair row.")
        })?;
    let complete = object
        .get("complete")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let mut projected = Map::new();
    projected.insert("pairId".to_owned(), json!(pair_id));
    projected.insert("partIds".to_owned(), Value::Array(part_ids));
    projected.insert("relation".to_owned(), json!(relation));
    projected.insert("gap".to_owned(), json!(gap));
    projected.insert("complete".to_owned(), json!(complete));
    if let Some(bounds_overlap) = object.get("boundsOverlap").filter(|value| value.is_boolean()) {
        projected.insert("boundsOverlap".to_owned(), bounds_overlap.clone());
    }
    if let Some(contact_point) = object.get("contactPoint").filter(|value| {
        value.is_null() || value.is_object()
    }) {
        projected.insert("contactPoint".to_owned(), contact_point.clone());
    }
    Ok(Value::Object(projected))
}

fn project_component(row: &Value) -> Result<Value, CallToolResult> {
    let Some(object) = row.as_object() else {
        return Err(incompatible(
            "The Modler app returned an unexpected contact-graph component row.",
        ));
    };
    let mut projected = Map::new();
    for field in [
        "componentId",
        "partIds",
        "partCount",
        "contactPairCount",
        "anchored",
        "partIdsTruncated",
    ] {
        if let Some(value) = object.get(field) {
            projected.insert(field.to_owned(), value.clone());
        }
    }
    if !projected.contains_key("componentId") || !projected.contains_key("partIds") {
        return Err(incompatible(
            "The Modler app returned an unexpected contact-graph component row.",
        ));
    }
    Ok(Value::Object(projected))
}

fn finite_number(value: Option<&Value>) -> Option<f64> {
    value.and_then(Value::as_f64).filter(|number| number.is_finite())
}

fn normalized(value: f64) -> f64 {
    let rounded = (value * 1_000_000_000.0).round() / 1_000_000_000.0;
    if rounded == 0.0 {
        0.0
    } else {
        rounded
    }
}

fn fmt_meters(value: f64) -> String {
    let rounded = (value * 1_000_000.0).round() / 1_000_000.0;
    format!("{rounded}")
}

fn ids_text(ids: &Value) -> String {
    match ids.as_array() {
        Some(entries) => entries
            .iter()
            .filter_map(Value::as_str)
            .collect::<Vec<_>>()
            .join(" and "),
        None => String::new(),
    }
}

#[derive(Debug, Clone)]
struct SummaryCoverage {
    spatial_measured: u64,
    spatial_total: u64,
    spatial_complete: bool,
    contact_partial: bool,
    intersections_partial: bool,
    geometry_partial: bool,
    materials_partial: bool,
}

impl SummaryCoverage {
    fn value(&self, incomplete: &[Value]) -> Value {
        let mut reasons: Vec<String> = Vec::new();
        for entry in incomplete {
            let check = entry.get("check").and_then(Value::as_str).unwrap_or("");
            let reason = entry.get("reason").and_then(Value::as_str).unwrap_or("");
            let label = match entry.get("incompleteReason").and_then(Value::as_str) {
                Some(extra) if !extra.is_empty() && extra != reason => {
                    format!("{check}:{reason}:{extra}")
                }
                _ => format!("{check}:{reason}"),
            };
            if !reasons.contains(&label) {
                reasons.push(label);
            }
        }
        let status = |partial: bool| if partial { "partial" } else { "complete" };
        let mut map = Map::new();
        map.insert(
            "spatial".to_owned(),
            json!([self.spatial_measured, self.spatial_total]),
        );
        map.insert("spatialComplete".to_owned(), json!(self.spatial_complete));
        map.insert(
            "contact".to_owned(),
            json!(status(self.contact_partial)),
        );
        map.insert(
            "intersections".to_owned(),
            json!(status(self.intersections_partial)),
        );
        map.insert(
            "geometry".to_owned(),
            json!(status(self.geometry_partial)),
        );
        map.insert(
            "materials".to_owned(),
            json!(status(self.materials_partial)),
        );
        if !reasons.is_empty() {
            map.insert("reasons".to_owned(), json!(reasons));
        }
        Value::Object(map)
    }
}

fn summarize_coverage(review: &Value) -> SummaryCoverage {
    let dimensions = &review["facts"]["dimensions"];
    let spatial_measured = dimensions
        .get("measuredPartCount")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let spatial_total = dimensions
        .get("scenePartCount")
        .and_then(Value::as_u64)
        .unwrap_or(spatial_measured);
    let dimensions_complete = dimensions
        .get("complete")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let spatial_complete = dimensions_complete && spatial_measured >= spatial_total;
    let checks = review["incomplete"]["checks"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let check_partial = |name: &str| {
        checks.iter().any(|entry| {
            entry.get("check").and_then(Value::as_str) == Some(name)
        })
    };
    SummaryCoverage {
        spatial_measured,
        spatial_total,
        spatial_complete,
        contact_partial: check_partial("contact-graph"),
        intersections_partial: check_partial("intersections"),
        geometry_partial: check_partial("geometry"),
        materials_partial: check_partial("materials"),
    }
}

fn summarize_incomplete_checks(review: &Value) -> Vec<Value> {
    let checks = review["incomplete"]["checks"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    let geometry = &review["facts"]["geometry"];
    let search = &review["facts"]["components"]["search"];
    let mut summarized = Vec::with_capacity(checks.len());
    for entry in checks {
        let check = entry.get("check").and_then(Value::as_str).unwrap_or("");
        let reason = entry.get("reason").and_then(Value::as_str).unwrap_or("");
        let mut map = Map::new();
        map.insert("check".to_owned(), json!(check));
        map.insert("reason".to_owned(), json!(reason));
        for field in [
            "incompleteReason",
            "pairChecksPerformed",
            "pairCheckBudget",
            "triangleChecksPerformed",
            "triangleCheckBudget",
            "measuredPartCount",
            "totalPartCount",
            "expectedPartCount",
            "collectedPartCount",
        ] {
            if let Some(value) = entry.get(field).filter(|value| !value.is_null()) {
                map.insert(field.to_owned(), value.clone());
            }
        }
        if let Some(ids) = entry.get("affectedIds").and_then(Value::as_array) {
            map.insert("affectedIdCount".to_owned(), json!(ids.len()));
        }
        if check == "contact-graph" {
            for field in [
                "pairChecksPerformed",
                "pairCheckBudget",
                "triangleChecksPerformed",
                "triangleCheckBudget",
            ] {
                if !map.contains_key(field) {
                    if let Some(value) =
                        search.get(field).filter(|value| value.is_u64())
                    {
                        map.insert(field.to_owned(), value.clone());
                    }
                }
            }
        }
        if check == "geometry" {
            match reason {
                "search-truncated" => {
                    if !map.contains_key("pairChecksPerformed") {
                        if let Some(value) = geometry
                            .get("pairChecksPerformed")
                            .filter(|value| value.is_u64())
                        {
                            map.insert(
                                "pairChecksPerformed".to_owned(),
                                value.clone(),
                            );
                        }
                    }
                }
                "candidates-truncated" => {
                    if let Some(value) =
                        geometry["candidates"]["total"].as_u64()
                    {
                        map.insert("totalCandidateCount".to_owned(), json!(value));
                    }
                }
                _ => {}
            }
        }
        if reason == "page-budget" {
            map.insert(
                "pageLimit".to_owned(),
                json!(MAX_QUERY_PAGES),
            );
        }
        summarized.push(Value::Object(map));
    }
    summarized
}

fn incomplete_labels(incomplete: &[Value], check_name: &str) -> String {
    let mut labels: Vec<String> = Vec::new();
    for entry in incomplete {
        if entry.get("check").and_then(Value::as_str) != Some(check_name) {
            continue;
        }
        let reason = entry
            .get("reason")
            .and_then(Value::as_str)
            .unwrap_or("incomplete");
        let label = match entry.get("incompleteReason").and_then(Value::as_str) {
            Some(extra) if !extra.is_empty() && extra != reason => {
                format!("{reason}:{extra}")
            }
            _ => reason.to_owned(),
        };
        if !labels.contains(&label) {
            labels.push(label);
        }
    }
    if labels.is_empty() {
        "incomplete".to_owned()
    } else {
        labels.join(",")
    }
}

fn summarize_limitations(
    review: &Value,
    coverage: &SummaryCoverage,
    incomplete: &[Value],
) -> Vec<String> {
    let mut limitations: Vec<String> = Vec::new();
    if !coverage.spatial_complete {
        limitations.push(format!(
            "spatial coverage partial: {}/{} parts measured; unmeasured parts are not checked",
            coverage.spatial_measured, coverage.spatial_total
        ));
    }
    if coverage.contact_partial {
        limitations.push(format!(
            "contact pair checks incomplete ({}); gap and isolation findings are unverified",
            incomplete_labels(incomplete, "contact-graph")
        ));
    }
    if coverage.intersections_partial {
        limitations.push(format!(
            "intersection pair checks incomplete ({}); reported intersections may omit pairs",
            incomplete_labels(incomplete, "intersections")
        ));
    }
    if coverage.geometry_partial {
        limitations.push(format!(
            "geometry candidate search incomplete ({})",
            incomplete_labels(incomplete, "geometry")
        ));
    }
    if coverage.materials_partial {
        limitations.push(format!(
            "material enumeration incomplete ({})",
            incomplete_labels(incomplete, "materials")
        ));
    }
    if review["facts"]["targetComparison"]["status"].as_str()
        == Some("incomplete")
    {
        limitations.push(
            "target comparison incomplete because measured dimensions are unavailable or partial"
                .to_owned(),
        );
    }
    let isolation_possible = review["heuristics"]["suspiciousGaps"]
        .as_array()
        .map(|flags| {
            flags.iter().any(|flag| {
                flag.get("kind").and_then(Value::as_str) == Some("isolated-part")
            })
        })
        .unwrap_or(false);
    let coverage_limited = !coverage.spatial_complete
        || coverage.contact_partial
        || coverage.intersections_partial;
    if isolation_possible && coverage_limited {
        limitations.push(
            "isolation candidates are unverified because contact, intersection or spatial coverage is incomplete"
                .to_owned(),
        );
    }
    limitations.push(
        "measurements are world-space mesh-vertex AABBs at one pinned revision; heuristic flags are not defect claims; full evidence remains in structuredContent; no edits or repairs were applied"
            .to_owned(),
    );
    limitations
}

fn push_summary_finding(
    findings: &mut Vec<Value>,
    seen: &mut HashSet<String>,
    collapsed: &mut usize,
    key: String,
    value: Value,
) {
    if seen.insert(key) {
        findings.push(value);
    } else {
        *collapsed += 1;
    }
}

fn summarize_findings(
    review: &Value,
    coverage: &SummaryCoverage,
) -> (Vec<Value>, usize) {
    let mut findings: Vec<Value> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut collapsed = 0usize;

    // 1. Explicit measured target failures.
    let comparison = &review["facts"]["targetComparison"];
    if matches!(comparison["status"].as_str(), Some("partial" | "fail")) {
        for axis in ["width", "height", "depth"] {
            let Some(entry) = comparison["axes"].get(axis) else {
                continue;
            };
            if entry["status"].as_str() != Some("fail") {
                continue;
            }
            let finding = json!({
                "code": "target-fail",
                "evidence": "measured",
                "axis": axis,
                "target": entry["target"].clone(),
                "measured": entry["measured"].clone(),
                "delta": entry["delta"].clone(),
                "effectiveTolerance": entry["effectiveTolerance"].clone(),
            });
            push_summary_finding(
                &mut findings,
                &mut seen,
                &mut collapsed,
                format!("target:{axis}"),
                finding,
            );
        }
    }

    // 2. Confirmed measured triangle intersections.
    for row in review["facts"]["intersections"]["confirmed"]
        .as_array()
        .into_iter()
        .flatten()
    {
        let part_ids = row["partIds"].clone();
        let key = row
            .get("pairId")
            .and_then(Value::as_str)
            .map(|pair_id| format!("intersection:{pair_id}"))
            .unwrap_or_else(|| {
                format!("intersection:{}", compact_json(&part_ids))
            });
        let mut map = Map::new();
        map.insert("code".to_owned(), json!("confirmed-intersection"));
        map.insert("evidence".to_owned(), json!("measured"));
        map.insert("affectedIds".to_owned(), part_ids);
        if let Some(count) = row
            .get("triangleIntersections")
            .filter(|value| value.is_u64())
        {
            map.insert("triangleIntersections".to_owned(), count.clone());
        }
        push_summary_finding(
            &mut findings,
            &mut seen,
            &mut collapsed,
            key,
            Value::Object(map),
        );
    }

    // 3. Measured near-gap heuristic candidates.
    for flag in review["heuristics"]["suspiciousGaps"]
        .as_array()
        .into_iter()
        .flatten()
    {
        if flag.get("kind").and_then(Value::as_str) != Some("near-gap") {
            continue;
        }
        let affected = flag["affectedIds"].clone();
        let key = format!("near-gap:{}", compact_json(&affected));
        let mut map = Map::new();
        map.insert("code".to_owned(), json!("near-gap"));
        map.insert("evidence".to_owned(), json!("measured"));
        map.insert("basis".to_owned(), json!("heuristic"));
        map.insert("affectedIds".to_owned(), affected);
        if let Some(value) = flag.get("gap").filter(|value| value.is_number()) {
            map.insert("gap".to_owned(), value.clone());
        }
        if let Some(value) = flag.get("tolerance").filter(|value| value.is_number()) {
            map.insert("tolerance".to_owned(), value.clone());
        }
        if let Some(value) = flag.get("nearGap").filter(|value| value.is_number()) {
            map.insert("nearGap".to_owned(), value.clone());
        }
        if flag.get("narrowPhaseComplete").and_then(Value::as_bool)
            == Some(false)
        {
            map.insert("pairIncomplete".to_owned(), json!(true));
        }
        push_summary_finding(
            &mut findings,
            &mut seen,
            &mut collapsed,
            key,
            Value::Object(map),
        );
    }

    // 4. AABB-only broad-phase candidates (not confirmed intersections).
    for row in review["facts"]["intersections"]["aabbOnly"]
        .as_array()
        .into_iter()
        .flatten()
    {
        let part_ids = row["partIds"].clone();
        let key = row
            .get("pairId")
            .and_then(Value::as_str)
            .map(|pair_id| format!("aabb:{pair_id}"))
            .unwrap_or_else(|| format!("aabb:{}", compact_json(&part_ids)));
        let finding = json!({
            "code": "aabb-overlap",
            "evidence": "candidate",
            "status": "aabb-only",
            "affectedIds": part_ids,
        });
        push_summary_finding(
            &mut findings,
            &mut seen,
            &mut collapsed,
            key,
            finding,
        );
    }

    // 5. Isolation is always heuristic; mark it unverified whenever any
    // supporting coverage is incomplete.
    let mut limited_by: Vec<&str> = Vec::new();
    if coverage.contact_partial {
        limited_by.push("contact");
    }
    if coverage.intersections_partial {
        limited_by.push("intersections");
    }
    if !coverage.spatial_complete {
        limited_by.push("spatial");
    }
    for flag in review["heuristics"]["suspiciousGaps"]
        .as_array()
        .into_iter()
        .flatten()
    {
        if flag.get("kind").and_then(Value::as_str) != Some("isolated-part") {
            continue;
        }
        let affected = flag["affectedIds"].clone();
        let key = format!("possible-isolation:{}", compact_json(&affected));
        let mut map = Map::new();
        map.insert("code".to_owned(), json!("possible-isolation"));
        map.insert("evidence".to_owned(), json!("heuristic"));
        map.insert("basis".to_owned(), json!("heuristic"));
        map.insert("affectedIds".to_owned(), affected);
        if limited_by.is_empty() {
            map.insert("certainty".to_owned(), json!("heuristic"));
        } else {
            map.insert("certainty".to_owned(), json!("unverified"));
            map.insert("limitedBy".to_owned(), json!(&limited_by));
        }
        push_summary_finding(
            &mut findings,
            &mut seen,
            &mut collapsed,
            key,
            Value::Object(map),
        );
    }

    (findings, collapsed)
}

fn finding_affected_ids(finding: &Value) -> Vec<String> {
    finding
        .get("affectedIds")
        .and_then(Value::as_array)
        .map(|entries| {
            entries
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

fn push_next_call(
    calls: &mut Vec<Value>,
    seen: &mut HashSet<String>,
    call: Value,
) {
    if calls.len() >= MAX_SUMMARY_NEXT_CALLS {
        return;
    }
    if seen.insert(compact_json(&call)) {
        calls.push(call);
    }
}

fn summarize_next_calls(
    revision: u64,
    findings: &[Value],
    coverage: &SummaryCoverage,
    review: &Value,
    preview_included: bool,
) -> Vec<Value> {
    let mut calls: Vec<Value> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for finding in findings.iter().take(MAX_SUMMARY_FINDING_NEXT_CALLS) {
        let code = finding.get("code").and_then(Value::as_str).unwrap_or("");
        match code {
            "target-fail" => {
                push_next_call(
                    &mut calls,
                    &mut seen,
                    json!({
                        "tool": "inspect_scene",
                        "arguments": { "query": { "kind": "parts", "fields": ["position", "scale"] } }
                    }),
                );
            }
            "confirmed-intersection" => {
                let ids = finding_affected_ids(finding);
                if ids.len() >= 2 {
                    push_next_call(
                        &mut calls,
                        &mut seen,
                        json!({
                            "tool": "inspect_scene",
                            "arguments": {
                                "query": {
                                    "kind": "intersections",
                                    "nodeIds": [ids[0].clone(), ids[1].clone()]
                                }
                            }
                        }),
                    );
                } else if let Some(id) = ids.first() {
                    push_next_call(
                        &mut calls,
                        &mut seen,
                        json!({
                            "tool": "inspect_object",
                            "arguments": { "nodeId": id, "baseRevision": revision }
                        }),
                    );
                }
            }
            "aabb-overlap" | "near-gap" | "possible-isolation" => {
                if let Some(id) = finding_affected_ids(finding).into_iter().next() {
                    push_next_call(
                        &mut calls,
                        &mut seen,
                        json!({
                            "tool": "inspect_object",
                            "arguments": { "nodeId": id, "baseRevision": revision }
                        }),
                    );
                }
            }
            _ => {}
        }
    }
    if calls.len() < MAX_SUMMARY_NEXT_CALLS {
        let first_part = review["facts"]["dimensions"]["parts"]
            .as_array()
            .and_then(|parts| parts.first())
            .and_then(|part| part.get("id"))
            .and_then(Value::as_str)
            .map(str::to_owned);
        let tolerance = review["facts"]["gaps"]["tolerance"]
            .as_f64()
            .unwrap_or(0.0);
        let near_gap = review["facts"]["gaps"]["nearGap"]
            .as_f64()
            .unwrap_or(DEFAULT_NEAR_GAP);
        if coverage.contact_partial {
            let mut query = Map::new();
            query.insert("kind".to_owned(), json!("contact-graph"));
            query.insert("tolerance".to_owned(), json!(tolerance));
            query.insert("nearGap".to_owned(), json!(near_gap));
            if let Some(id) = &first_part {
                query.insert("partId".to_owned(), json!(id));
            }
            push_next_call(
                &mut calls,
                &mut seen,
                json!({
                    "tool": "inspect_scene",
                    "arguments": { "query": Value::Object(query) }
                }),
            );
        } else if coverage.intersections_partial {
            let mut query = Map::new();
            query.insert("kind".to_owned(), json!("intersections"));
            if let Some(id) = &first_part {
                query.insert("nodeIds".to_owned(), json!([id]));
            }
            push_next_call(
                &mut calls,
                &mut seen,
                json!({
                    "tool": "inspect_scene",
                    "arguments": { "query": Value::Object(query) }
                }),
            );
        } else if !coverage.spatial_complete {
            push_next_call(
                &mut calls,
                &mut seen,
                json!({
                    "tool": "inspect_scene",
                    "arguments": { "query": { "kind": "parts", "fields": [] } }
                }),
            );
        } else if coverage.geometry_partial {
            push_next_call(
                &mut calls,
                &mut seen,
                json!({
                    "tool": "inspect_scene",
                    "arguments": { "query": { "kind": "geometry" } }
                }),
            );
        } else if coverage.materials_partial {
            push_next_call(
                &mut calls,
                &mut seen,
                json!({
                    "tool": "inspect_scene",
                    "arguments": { "query": { "kind": "materials" } }
                }),
            );
        }
    }
    if calls.is_empty() {
        if preview_included {
            push_next_call(
                &mut calls,
                &mut seen,
                json!({
                    "tool": "inspect_scene",
                    "arguments": { "query": { "kind": "summary" } }
                }),
            );
        } else {
            push_next_call(
                &mut calls,
                &mut seen,
                json!({
                    "tool": "review_model",
                    "arguments": { "baseRevision": revision, "includePreview": true }
                }),
            );
        }
    }
    calls
}

fn build_summary_value(
    revision: u64,
    coverage: &SummaryCoverage,
    incomplete: &[Value],
    limitations: &[String],
    findings: &[Value],
    total_findings: usize,
    collapsed_findings: usize,
    next_calls: &[Value],
) -> Value {
    let mut map = Map::new();
    map.insert("revision".to_owned(), json!(revision));
    map.insert("coverage".to_owned(), coverage.value(incomplete));
    map.insert("incomplete".to_owned(), Value::Array(incomplete.to_vec()));
    map.insert("limitations".to_owned(), json!(limitations));
    map.insert("findings".to_owned(), Value::Array(findings.to_vec()));
    map.insert(
        "omittedFindings".to_owned(),
        json!(total_findings.saturating_sub(findings.len())),
    );
    if collapsed_findings > 0 {
        map.insert(
            "collapsedFindings".to_owned(),
            json!(collapsed_findings),
        );
    }
    map.insert("next".to_owned(), Value::Array(next_calls.to_vec()));
    Value::Object(map)
}

/// Bounded, self-contained first text block for text-only hosts. It keeps
/// identity, coverage/limits, incomplete checks and concrete next calls, then
/// includes the highest-ranked whole findings that fit within 4,096 UTF-8
/// bytes. Findings and stable ids are never sliced; whole low-ranked findings
/// are dropped and counted in `omittedFindings` instead.
fn bounded_review_text(
    review: &Value,
    revision: u64,
    preview_included: bool,
) -> String {
    let coverage = summarize_coverage(review);
    let incomplete = summarize_incomplete_checks(review);
    let limitations = summarize_limitations(review, &coverage, &incomplete);
    let (findings, collapsed) = summarize_findings(review, &coverage);
    let total_findings = findings.len();
    let mut kept = 0usize;
    let mut best: Option<String> = None;
    loop {
        let next_calls = summarize_next_calls(
            revision,
            &findings[..kept],
            &coverage,
            review,
            preview_included,
        );
        let summary = build_summary_value(
            revision,
            &coverage,
            &incomplete,
            &limitations,
            &findings[..kept],
            total_findings,
            collapsed,
            &next_calls,
        );
        let text = compact_json(&summary);
        if text.len() <= MAX_REVIEW_TEXT_BYTES {
            best = Some(text);
            if kept >= total_findings {
                break;
            }
            kept += 1;
            continue;
        }
        if kept == 0 {
            let fallback = json!({
                "revision": revision,
                "coverage": coverage.value(&incomplete),
                "incomplete": incomplete.clone(),
                "limitations": ["bounded summary omitted optional detail; full evidence remains in structuredContent"],
                "findings": [],
                "omittedFindings": total_findings,
                "next": [{ "tool": "inspect_scene", "arguments": { "query": { "kind": "summary" } } }]
            });
            let fallback_text = compact_json(&fallback);
            best = Some(if fallback_text.len() <= MAX_REVIEW_TEXT_BYTES {
                fallback_text
            } else {
                compact_json(&json!({
                    "revision": revision,
                    "omittedTextSummary": true,
                    "omittedFindings": total_findings,
                    "next": [{ "tool": "inspect_scene", "arguments": { "query": { "kind": "summary" } } }]
                }))
            });
        }
        break;
    }
    best.expect("bounded review summary always produced")
}

fn preview_metadata_and_png(result: CallToolResult) -> Result<(Value, String), CallToolResult> {
    if result.is_error == Some(true) {
        return Err(result);
    }
    let metadata = result.structured_content.clone().ok_or_else(|| {
        incompatible("The Modler app returned an unexpected render preview result.")
    })?;
    let png = result
        .content
        .iter()
        .find_map(|block| match block {
            ContentBlock::Image(image) if image.mime_type == "image/png" => {
                Some(image.data.clone())
            }
            _ => None,
        })
        .ok_or_else(|| {
            incompatible("The Modler app returned an unexpected render preview result.")
        })?;
    Ok((metadata, png))
}

async fn execute_review(
    transport: &dyn SceneTransport,
    request: &ReviewRequest,
) -> Result<CallToolResult, CallToolResult> {
    let pinned = request.base_revision;
    let mut incomplete_checks: Vec<Value> = Vec::new();

    // 1. Summary: canonical counts and first revision check.
    let summary = inspect_pinned(
        transport,
        pinned,
        json!({ "kind": "summary" }),
        "summary",
    )
    .await?;
    let totals = summary
        .get("totals")
        .and_then(Value::as_object)
        .ok_or_else(|| incompatible("The Modler app returned an incomplete review inspection row."))?;
    let summary_counts = json!({
        "partCount": u64_field(summary.get("totals").unwrap(), "partCount")?,
        "groupCount": totals.get("groupCount").and_then(Value::as_u64),
        "faceCount": totals.get("faceCount").and_then(Value::as_u64),
        "paintableFaceCount": totals.get("paintableFaceCount").and_then(Value::as_u64),
        "clipCount": totals.get("clipCount").and_then(Value::as_u64),
    });
    let total_parts = u64_field(summary.get("totals").unwrap(), "partCount")?;

    // 2. Intersections: follow bounded pages.
    let mut intersection_rows: Vec<Value> = Vec::new();
    let mut cursor: Option<Value> = None;
    let mut pages = 0usize;
    loop {
        let mut query = Map::new();
        query.insert("kind".to_owned(), json!("intersections"));
        if let Some(cursor_value) = &cursor {
            query.insert("cursor".to_owned(), cursor_value.clone());
        }
        let response = inspect_pinned(
            transport,
            pinned,
            Value::Object(query),
            "intersections",
        )
        .await?;
        for item in array_field(&response, "items")? {
            intersection_rows.push(project_intersection(item)?);
        }
        pages += 1;
        let next = response.get("nextCursor").cloned().unwrap_or(Value::Null);
        if next.is_null() {
            break;
        }
        if pages >= MAX_QUERY_PAGES {
            push_incomplete(
                &mut incomplete_checks,
                "intersections",
                "page-budget",
                json!({ "nextCursor": next }),
            );
            break;
        }
        cursor = Some(next);
    }

    // 3. Contact graph: bounded pages of pairs, first-page components/evidence.
    let mut contact_pairs: Vec<Value> = Vec::new();
    let mut first_contact: Option<Value> = None;
    let mut cursor: Option<Value> = None;
    let mut pages = 0usize;
    loop {
        let mut query = Map::new();
        query.insert("kind".to_owned(), json!("contact-graph"));
        query.insert("tolerance".to_owned(), json!(request.gap_tolerance));
        query.insert("nearGap".to_owned(), json!(request.near_gap));
        if let Some(cursor_value) = &cursor {
            query.insert("cursor".to_owned(), cursor_value.clone());
        }
        let response = inspect_pinned(
            transport,
            pinned,
            Value::Object(query),
            "contact-graph",
        )
        .await?;
        if first_contact.is_none() {
            first_contact = Some(response.clone());
        }
        let pairs = array_field(&response, "pairs")?;
        for row in pairs {
            contact_pairs.push(project_contact_pair(row)?);
        }
        pages += 1;
        let next = response.get("nextCursor").cloned().unwrap_or(Value::Null);
        if next.is_null() {
            break;
        }
        if pages >= MAX_QUERY_PAGES {
            push_incomplete(
                &mut incomplete_checks,
                "contact-graph",
                "page-budget",
                json!({ "nextCursor": next }),
            );
            break;
        }
        cursor = Some(next);
    }
    let contact = first_contact.ok_or_else(|| {
        incompatible("The Modler app returned an incomplete review inspection row.")
    })?;
    let contact_tolerance = finite_number(contact.get("tolerance"))
        .ok_or_else(|| incompatible("The Modler app returned an incomplete review inspection row."))?;
    let contact_near_gap = finite_number(contact.get("nearGap")).ok_or_else(|| {
        incompatible("The Modler app returned an incomplete review inspection row.")
    })?;
    let components: Vec<Value> = array_field(&contact, "components")?
        .iter()
        .map(project_component)
        .collect::<Result<Vec<_>, _>>()?;
    let isolated_ids = array_field(&contact, "isolatedPartIds")?.clone();
    let hidden_ids = array_field(&contact, "hiddenPartIds")?.clone();
    if !isolated_ids.iter().all(Value::is_string) || !hidden_ids.iter().all(Value::is_string) {
        return Err(incompatible(
            "The Modler app returned an unexpected contact-graph id list.",
        ));
    }
    let measurements = contact.get("measurements").cloned().unwrap_or(Value::Null);
    let search = contact.get("search").cloned().unwrap_or(Value::Null);
    let components_truncated = contact
        .get("componentsTruncated")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let isolated_truncated = contact
        .get("isolatedPartIdsTruncated")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let hidden_truncated = contact
        .get("hiddenPartIdsTruncated")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let search_truncated = search
        .get("truncated")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if search_truncated {
        push_incomplete(
            &mut incomplete_checks,
            "contact-graph",
            "search-truncated",
            json!({
                "incompleteReason": search.get("incompleteReason").cloned().unwrap_or(Value::Null),
            }),
        );
    }
    if components_truncated {
        push_incomplete(
            &mut incomplete_checks,
            "contact-graph",
            "components-truncated",
            json!({}),
        );
    }
    if isolated_truncated {
        push_incomplete(
            &mut incomplete_checks,
            "contact-graph",
            "isolated-ids-truncated",
            json!({}),
        );
    }
    if hidden_truncated {
        push_incomplete(
            &mut incomplete_checks,
            "contact-graph",
            "hidden-ids-truncated",
            json!({}),
        );
    }
    let incomplete_pair_ids: Vec<Value> = contact_pairs
        .iter()
        .filter(|pair| pair.get("complete").and_then(Value::as_bool) == Some(false))
        .filter_map(|pair| pair.get("pairId").cloned())
        .collect();
    if !incomplete_pair_ids.is_empty() {
        push_incomplete(
            &mut incomplete_checks,
            "contact-graph",
            "pair-narrow-phase-incomplete",
            json!({ "affectedIds": incomplete_pair_ids }),
        );
    }

    // 4. Geometry budgets and candidates (totals and candidates are global).
    let geometry = inspect_pinned(
        transport,
        pinned,
        json!({ "kind": "geometry" }),
        "geometry",
    )
    .await?;
    let geometry_totals = geometry
        .get("totals")
        .filter(|value| value.is_object())
        .cloned()
        .ok_or_else(|| incompatible("The Modler app returned an incomplete review inspection row."))?;
    let geometry_candidates = array_field(&geometry, "candidates")?;
    let mut duplicate_count = 0u64;
    let mut hidden_candidate_count = 0u64;
    let mut enclosed_count = 0u64;
    for candidate in geometry_candidates {
        match candidate.get("kind").and_then(Value::as_str) {
            Some("duplicate-mesh") => duplicate_count += 1,
            Some("hidden-part") => hidden_candidate_count += 1,
            Some("enclosed-part") => enclosed_count += 1,
            _ => {}
        }
    }
    let geometry_search_truncated = geometry
        .get("searchTruncated")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let geometry_candidates_truncated = geometry
        .get("candidatesTruncated")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if geometry_search_truncated {
        push_incomplete(
            &mut incomplete_checks,
            "geometry",
            "search-truncated",
            json!({}),
        );
    }
    if geometry_candidates_truncated {
        push_incomplete(
            &mut incomplete_checks,
            "geometry",
            "candidates-truncated",
            json!({}),
        );
    }
    let geometry_ranked_rows_complete = geometry
        .get("nextCursor")
        .map(Value::is_null)
        .unwrap_or(true);
    let total_candidate_count = geometry
        .get("totalCandidateCount")
        .and_then(Value::as_u64)
        .unwrap_or(geometry_candidates.len() as u64);

    // 5. Materials: bounded pages, exact count only when complete.
    let mut material_count = 0usize;
    let mut material_used = 0usize;
    let mut material_unused_ids: Vec<String> = Vec::new();
    let mut cursor: Option<Value> = None;
    let mut pages = 0usize;
    let mut materials_complete = true;
    loop {
        let mut query = Map::new();
        query.insert("kind".to_owned(), json!("materials"));
        if let Some(cursor_value) = &cursor {
            query.insert("cursor".to_owned(), cursor_value.clone());
        }
        let response = inspect_pinned(transport, pinned, Value::Object(query), "materials")
            .await?;
        for item in array_field(&response, "items")? {
            let id = string_id(item, "id")?;
            let face_count = item
                .get("faceCount")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            material_count += 1;
            if face_count > 0 {
                material_used += 1;
            } else {
                material_unused_ids.push(id);
            }
        }
        pages += 1;
        let next = response.get("nextCursor").cloned().unwrap_or(Value::Null);
        if next.is_null() {
            break;
        }
        if pages >= MAX_QUERY_PAGES {
            materials_complete = false;
            push_incomplete(
                &mut incomplete_checks,
                "materials",
                "page-budget",
                json!({ "nextCursor": next }),
            );
            break;
        }
        cursor = Some(next);
    }

    // 6. Parts: ids for bounded per-part spatial measurement.
    let mut part_ids: Vec<String> = Vec::new();
    let mut parts_complete = true;
    let target_part_ids = total_parts.min(MAX_REVIEW_PARTS as u64) as usize;
    if target_part_ids > 0 {
        let mut cursor: Option<Value> = None;
        let mut pages = 0usize;
        loop {
            let mut query = Map::new();
            query.insert("kind".to_owned(), json!("parts"));
            query.insert("fields".to_owned(), json!([]));
            if let Some(cursor_value) = &cursor {
                query.insert("cursor".to_owned(), cursor_value.clone());
            }
            let response =
                inspect_pinned(transport, pinned, Value::Object(query), "parts").await?;
            for row in array_field(&response, "items")? {
                if part_ids.len() >= target_part_ids {
                    break;
                }
                let id = string_id(row, "id")?;
                if !part_ids.iter().any(|existing| existing == &id) {
                    part_ids.push(id);
                }
            }
            pages += 1;
            let next = response.get("nextCursor").cloned().unwrap_or(Value::Null);
            if part_ids.len() >= target_part_ids || next.is_null() {
                if part_ids.len() < target_part_ids {
                    parts_complete = false;
                    push_incomplete(
                        &mut incomplete_checks,
                        "parts",
                        "count-mismatch",
                        json!({
                            "expectedPartCount": total_parts,
                            "collectedPartCount": part_ids.len(),
                        }),
                    );
                }
                break;
            }
            if pages >= MAX_QUERY_PAGES {
                parts_complete = false;
                push_incomplete(
                    &mut incomplete_checks,
                    "parts",
                    "page-budget",
                    json!({ "nextCursor": next }),
                );
                break;
            }
            cursor = Some(next);
        }
    }
    if total_parts > MAX_REVIEW_PARTS as u64 {
        parts_complete = false;
        push_incomplete(
            &mut incomplete_checks,
            "spatial",
            "part-budget",
            json!({
                "measuredPartCount": part_ids.len(),
                "totalPartCount": total_parts,
            }),
        );
    }

    // 7. Spatial per part: measured world-space mesh-vertex bounds.
    let mut part_dimensions: Vec<Value> = Vec::new();
    let mut unbounded_part_ids: Vec<String> = Vec::new();
    let mut bounds_min = [f64::INFINITY; 3];
    let mut bounds_max = [f64::NEG_INFINITY; 3];
    let mut dimensioned_parts = 0usize;
    for id in &part_ids {
        let response = inspect_pinned(
            transport,
            pinned,
            json!({ "kind": "spatial", "nodeId": id }),
            "spatial",
        )
        .await?;
        if response.get("nodeId").and_then(Value::as_str) != Some(id.as_str()) {
            return Err(incompatible(
                "The Modler app returned a spatial row for another node.",
            ));
        }
        if response.get("nodeKind").and_then(Value::as_str) != Some("part") {
            return Err(incompatible(
                "The Modler app returned an unexpected spatial node kind.",
            ));
        }
        match response.get("bounds") {
            None | Some(Value::Null) => unbounded_part_ids.push(id.clone()),
            Some(Value::Object(bounds)) => {
                let world = bounds
                    .get("world")
                    .and_then(Value::as_object)
                    .ok_or_else(|| incompatible("The Modler app returned incomplete mesh bounds."))?;
                let min = vec3_parts(world.get("min"))?;
                let max = vec3_parts(world.get("max"))?;
                let size = [
                    normalized(max[0] - min[0]),
                    normalized(max[1] - min[1]),
                    normalized(max[2] - min[2]),
                ];
                if size.iter().any(|extent| !extent.is_finite() || *extent < 0.0) {
                    return Err(incompatible(
                        "The Modler app returned incomplete mesh bounds.",
                    ));
                }
                for axis in 0..3 {
                    bounds_min[axis] = bounds_min[axis].min(min[axis]);
                    bounds_max[axis] = bounds_max[axis].max(max[axis]);
                }
                dimensioned_parts += 1;
                part_dimensions.push(json!({
                    "id": id,
                    "size": { "x": size[0], "y": size[1], "z": size[2] },
                    "min": { "x": min[0], "y": min[1], "z": min[2] },
                    "max": { "x": max[0], "y": max[1], "z": max[2] },
                }));
            }
            Some(_) => {
                return Err(incompatible(
                    "The Modler app returned an unexpected bounds record.",
                ))
            }
        }
    }

    let dimensions_complete = parts_complete;
    let measured_size = if dimensioned_parts > 0 {
        Some([
            normalized(bounds_max[0] - bounds_min[0]),
            normalized(bounds_max[1] - bounds_min[1]),
            normalized(bounds_max[2] - bounds_min[2]),
        ])
    } else {
        None
    };
    let dimensions = match measured_size {
        Some(size) => {
            let center = [
                normalized((bounds_min[0] + bounds_max[0]) / 2.0),
                normalized((bounds_min[1] + bounds_max[1]) / 2.0),
                normalized((bounds_min[2] + bounds_max[2]) / 2.0),
            ];
            json!({
                "available": true,
                "unit": "meters",
                "up": "+Y",
                "width": size[0],
                "height": size[1],
                "depth": size[2],
                "min": {
                    "x": normalized(bounds_min[0]),
                    "y": normalized(bounds_min[1]),
                    "z": normalized(bounds_min[2]),
                },
                "max": {
                    "x": normalized(bounds_max[0]),
                    "y": normalized(bounds_max[1]),
                    "z": normalized(bounds_max[2]),
                },
                "center": { "x": center[0], "y": center[1], "z": center[2] },
                "measuredPartCount": dimensioned_parts,
                "enumeratedPartCount": part_ids.len(),
                "scenePartCount": total_parts,
                "complete": dimensions_complete,
                "parts": part_dimensions,
                "unboundedPartIds": unbounded_part_ids,
            })
        }
        None => json!({
            "available": false,
            "reason": if total_parts == 0 { "no-parts" } else { "no-mesh-vertices" },
            "unit": "meters",
            "up": "+Y",
            "measuredPartCount": 0,
            "enumeratedPartCount": part_ids.len(),
            "scenePartCount": total_parts,
            "complete": dimensions_complete,
            "parts": [],
            "unboundedPartIds": unbounded_part_ids,
        }),
    };

    // Split confirmed intersections from AABB-only candidates.
    let mut confirmed_intersections: Vec<Value> = Vec::new();
    let mut aabb_only_intersections: Vec<Value> = Vec::new();
    for row in &intersection_rows {
        match row.get("status").and_then(Value::as_str) {
            Some("intersecting") => confirmed_intersections.push(row.clone()),
            Some("aabb-only") => aabb_only_intersections.push(row.clone()),
            _ => {}
        }
    }
    let intersection_count = intersection_rows.len();

    // Heuristic gap/isolation flags derived from measured contact evidence.
    let mut suspicious_gaps: Vec<Value> = Vec::new();
    for pair in &contact_pairs {
        let relation = pair.get("relation").and_then(Value::as_str).unwrap_or("");
        let gap = pair.get("gap").and_then(Value::as_f64).unwrap_or(0.0);
        if relation == "near-gap" && gap > contact_tolerance {
            suspicious_gaps.push(json!({
                "kind": "near-gap",
                "basis": "heuristic",
                "pairId": pair.get("pairId").cloned().unwrap_or(Value::Null),
                "affectedIds": pair.get("partIds").cloned().unwrap_or(json!([])),
                "gap": gap,
                "tolerance": contact_tolerance,
                "nearGap": contact_near_gap,
                "narrowPhaseComplete": pair.get("complete").cloned().unwrap_or(json!(true)),
                "reason": "Measured surface gap exceeds contact tolerance and lies within nearGap; confirm whether the separation is intended.",
            }));
        }
    }
    for id in &isolated_ids {
        if let Some(id) = id.as_str() {
            suspicious_gaps.push(json!({
                "kind": "isolated-part",
                "basis": "heuristic",
                "affectedIds": [id],
                "reason": "No confirmed contact edge in the scoped contact-graph; may be intentional or ungrouped.",
            }));
        }
    }

    // Target comparison with explicit per-axis tolerances.
    let target_comparison = match &request.target {
        None => json!({
            "provided": false,
            "note": "No target supplied; pass target {width,height,depth} to compare measured world extents.",
        }),
        Some(target) => {
            let absolute = target.absolute_tolerance;
            let relative = target.relative_tolerance;
            let axes_spec: [(&str, Option<f64>, Option<f64>); 3] = [
                (
                    "width",
                    target.width,
                    measured_size.map(|size| size[0]),
                ),
                (
                    "height",
                    target.height,
                    measured_size.map(|size| size[1]),
                ),
                (
                    "depth",
                    target.depth,
                    measured_size.map(|size| size[2]),
                ),
            ];
            let dims_usable = measured_size.is_some() && dimensions_complete;
            let mut axes = Map::new();
            let mut checked_axes: Vec<&str> = Vec::new();
            let mut passing_axes: Vec<&str> = Vec::new();
            let mut failing_axes: Vec<&str> = Vec::new();
            let mut all_pass = true;
            let mut none_pass = true;
            for (axis, target_value, measured) in axes_spec {
                let Some(target_value) = target_value else {
                    continue;
                };
                checked_axes.push(axis);
                let effective_tolerance = normalized(absolute + relative * target_value);
                let Some(measured) = measured else {
                    all_pass = false;
                    none_pass = true;
                    axes.insert(
                        axis.to_owned(),
                        json!({
                            "target": target_value,
                            "measured": Value::Null,
                            "delta": Value::Null,
                            "effectiveTolerance": effective_tolerance,
                            "withinTolerance": Value::Null,
                            "status": "incomplete",
                        }),
                    );
                    continue;
                };
                let delta = normalized(measured - target_value);
                let within = delta.abs() <= effective_tolerance;
                if dims_usable && within {
                    passing_axes.push(axis);
                } else if dims_usable {
                    failing_axes.push(axis);
                }
                if !within {
                    all_pass = false;
                }
                if within {
                    none_pass = false;
                }
                axes.insert(
                    axis.to_owned(),
                    json!({
                        "target": target_value,
                        "measured": measured,
                        "delta": delta,
                        "effectiveTolerance": effective_tolerance,
                        "withinTolerance": within,
                        "status": if dims_usable { if within { "pass" } else { "fail" } } else { "incomplete" },
                    }),
                );
            }
            let status = if !dims_usable {
                "incomplete"
            } else if all_pass {
                "pass"
            } else if none_pass {
                "fail"
            } else {
                "partial"
            };
            let mut comparison = Map::new();
            comparison.insert("provided".to_owned(), json!(true));
            comparison.insert("status".to_owned(), json!(status));
            comparison.insert(
                "tolerance".to_owned(),
                json!({
                    "absolute": absolute,
                    "relative": relative,
                    "formula": "absolute + relative * target",
                }),
            );
            comparison.insert("axes".to_owned(), Value::Object(axes));
            comparison.insert("checkedAxes".to_owned(), json!(checked_axes));
            comparison.insert("passingAxes".to_owned(), json!(passing_axes));
            comparison.insert("failingAxes".to_owned(), json!(failing_axes));
            if !dims_usable {
                comparison.insert(
                    "reason".to_owned(),
                    json!(if measured_size.is_none() {
                        "measured-dimensions-unavailable"
                    } else {
                        "dimensions-incomplete"
                    }),
                );
            }
            Value::Object(comparison)
        }
    };

    // Suggested actions derived only from measured/heuristic findings.
    let mut actions: Vec<String> = Vec::new();
    for row in confirmed_intersections.iter().take(3) {
        let ids = ids_text(row.get("partIds").unwrap_or(&Value::Null));
        let triangles = row
            .get("triangleIntersections")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        actions.push(format!(
            "Confirmed triangle intersection between {ids} ({triangles} triangle pairs): inspect with inspect_object or spatial and reposition via apply_edits if unintended. No automatic repair was applied."
        ));
    }
    if confirmed_intersections.len() > 3 {
        actions.push(format!(
            "{} further confirmed intersection pairs were reported; rerun intersections with a narrower nodeIds scope for details.",
            confirmed_intersections.len() - 3
        ));
    }
    for row in aabb_only_intersections.iter().take(2) {
        let ids = ids_text(row.get("partIds").unwrap_or(&Value::Null));
        actions.push(format!(
            "AABB-only overlap between {ids} is not a confirmed triangle intersection; inspect geometry before treating it as an overlap."
        ));
    }
    for flag in suspicious_gaps.iter().take(4) {
        match flag.get("kind").and_then(Value::as_str) {
            Some("near-gap") => {
                let ids = ids_text(flag.get("affectedIds").unwrap_or(&Value::Null));
                let gap = flag.get("gap").and_then(Value::as_f64).unwrap_or(0.0);
                actions.push(format!(
                    "Review near-gap between {ids}: measured gap {} m exceeds tolerance {} m (nearGap {} m); adjust placement or raise gapTolerance if intentional. No automatic repair was applied.",
                    fmt_meters(gap),
                    fmt_meters(contact_tolerance),
                    fmt_meters(contact_near_gap),
                ));
            }
            Some("isolated-part") => {
                let ids = ids_text(flag.get("affectedIds").unwrap_or(&Value::Null));
                actions.push(format!(
                    "Verify part {ids} is intentionally separate: contact-graph reports no confirmed contact edge (heuristic isolation); inspect_object or spatial can localize it. No automatic repair was applied."
                ));
            }
            _ => {}
        }
    }
    match target_comparison.get("status").and_then(Value::as_str) {
        Some(status @ ("partial" | "fail")) => {
            let failing = target_comparison
                .get("failingAxes")
                .and_then(Value::as_array)
                .map(|axes| {
                    axes.iter()
                        .filter_map(Value::as_str)
                        .collect::<Vec<_>>()
                        .join(", ")
                })
                .unwrap_or_default();
            let axes_info = target_comparison
                .get("axes")
                .and_then(Value::as_object)
                .map(|axes| {
                    let mut parts = Vec::new();
                    for axis in ["width", "height", "depth"] {
                        let Some(entry) = axes.get(axis) else { continue };
                        if entry.get("status").and_then(Value::as_str) != Some("fail") {
                            continue;
                        }
                        let target_value = entry.get("target").and_then(Value::as_f64).unwrap_or(0.0);
                        let measured = entry.get("measured").and_then(Value::as_f64).unwrap_or(0.0);
                        let delta = entry.get("delta").and_then(Value::as_f64).unwrap_or(0.0);
                        let tolerance = entry
                            .get("effectiveTolerance")
                            .and_then(Value::as_f64)
                            .unwrap_or(0.0);
                        parts.push(format!(
                            "{axis} measured {} vs target {} (delta {} > tolerance {})",
                            fmt_meters(measured),
                            fmt_meters(target_value),
                            fmt_meters(delta),
                            fmt_meters(tolerance),
                        ));
                    }
                    parts.join("; ")
                })
                .unwrap_or_default();
            actions.push(format!(
                "Target comparison {status} (failing axes: {failing}): {axes_info}; adjust geometry or target. No automatic resize was applied."
            ));
        }
        Some("incomplete") => {
            actions.push(
                "Target comparison is incomplete because measured dimensions were unavailable or partial; resolve the incomplete checks before relying on target status."
                    .to_owned(),
            );
        }
        _ => {}
    }
    if !incomplete_checks.is_empty() {
        actions.push(format!(
            "{} review check(s) were incomplete or truncated; follow nextCursor or use narrower scoped queries before relying on those fields.",
            incomplete_checks.len()
        ));
    }
    if actions.is_empty() {
        actions.push(
            "No flagged findings within the checked bounds and tolerances; use includePreview:true for a visual check or narrower scoped queries for more detail. No edits or repairs were attempted."
                .to_owned(),
        );
    }
    actions.truncate(MAX_SUGGESTED_ACTIONS);

    // Optional preview at the same pinned revision.
    let (preview_value, preview_png) = if request.include_preview {
        let mut preview_arguments = Map::new();
        preview_arguments.insert("baseRevision".to_owned(), json!(pinned));
        if let Some(views) = &request.views {
            preview_arguments.insert("views".to_owned(), json!(views));
        }
        let (native_request, plan) =
            compact_render_preview::translate_request(&preview_arguments).map_err(|error| {
                tool_argument_error(&error.message, error.path, &error.guidance)
            })?;
        let render_value = match transport.render(native_request).await {
            Ok(value) => value,
            Err(error) => return Err(transport_error_result(error)),
        };
        if render_value.get("ok").and_then(Value::as_bool) == Some(false) {
            return Err(compact_render_preview::preview_result(render_value, &plan));
        }
        let render_revision = response_revision(&render_value).ok_or_else(|| {
            incompatible("The Modler app returned an unexpected render preview result.")
        })?;
        if render_revision != pinned {
            return Err(stale_revision(pinned, render_revision));
        }
        let preview_result = compact_render_preview::preview_result(render_value, &plan);
        let (mut metadata, png) = preview_metadata_and_png(preview_result)?;
        if let Some(object) = metadata.as_object_mut() {
            object.insert("included".to_owned(), json!(true));
        }
        (metadata, Some(png))
    } else {
        (
            json!({
                "included": false,
                "revision": pinned,
                "note": "No preview rendered because includePreview is false; pass includePreview:true for a same-revision contact sheet.",
            }),
            None,
        )
    };

    let incomplete = json!({
        "any": !incomplete_checks.is_empty(),
        "checks": incomplete_checks,
    });

    let review = json!({
        "kind": "model-review",
        "revision": pinned,
        "baseRevision": pinned,
        "readOnly": true,
        "coordinateFrame": {
            "units": "meters",
            "up": "+Y",
            "front": "+Z",
            "dimensionsSource": "measured world-space mesh-vertex AABBs from per-part spatial rows",
        },
        "facts": {
            "counts": summary_counts,
            "dimensions": dimensions,
            "components": {
                "source": "contact-graph",
                "totalComponentCount": contact.get("totalComponentCount").cloned().unwrap_or(Value::Null),
                "components": components,
                "componentsTruncated": components_truncated,
                "isolatedPartIds": isolated_ids,
                "isolatedPartIdsTruncated": isolated_truncated,
                "hiddenPartIds": hidden_ids,
                "hiddenPartIdsTruncated": hidden_truncated,
                "contactPairCount": measurements.get("contactPairCount").cloned().unwrap_or(Value::Null),
                "nearGapPairCount": measurements.get("nearGapPairCount").cloned().unwrap_or(Value::Null),
                "clearancePairCount": measurements.get("clearancePairCount").cloned().unwrap_or(Value::Null),
                "isolatedPartCount": measurements.get("isolatedPartCount").cloned().unwrap_or(Value::Null),
                "scopedPartCount": measurements.get("scopedPartCount").cloned().unwrap_or(Value::Null),
                "search": search,
            },
            "gaps": {
                "source": "contact-graph",
                "tolerance": contact_tolerance,
                "nearGap": contact_near_gap,
                "pairs": contact_pairs,
            },
            "intersections": {
                "source": "intersections",
                "itemCount": intersection_count,
                "confirmed": confirmed_intersections,
                "aabbOnly": aabb_only_intersections,
            },
            "geometry": {
                "source": "geometry",
                "totals": geometry_totals,
                "candidates": {
                    "total": total_candidate_count,
                    "truncated": geometry_candidates_truncated,
                    "duplicateMesh": duplicate_count,
                    "hiddenPart": hidden_candidate_count,
                    "enclosedPart": enclosed_count,
                },
                "pairChecksPerformed": geometry.get("pairChecksPerformed").cloned().unwrap_or(Value::Null),
                "searchTruncated": geometry_search_truncated,
                "rankedRowsComplete": geometry_ranked_rows_complete,
            },
            "materials": {
                "source": "materials",
                "count": material_count,
                "complete": materials_complete,
                "usedCount": material_used,
                "unusedIds": material_unused_ids,
            },
            "targetComparison": target_comparison,
        },
        "heuristics": {
            "note": "Heuristic flags are derived from measured gaps and isolation; they are not defect or quality claims.",
            "suspiciousGaps": suspicious_gaps,
        },
        "incomplete": incomplete,
        "suggestedActions": actions,
        "preview": preview_value,
        "note": "Read-only review at one pinned revision using bounded native inspect_scene queries and optional render_preview; no edits, repairs or automatic fixes were attempted.",
    });

    let text = bounded_review_text(&review, pinned, preview_png.is_some());
    let mut result = CallToolResult::structured(review);
    result.content = match preview_png {
        Some(png) => vec![
            ContentBlock::text(text),
            ContentBlock::image(png, "image/png"),
        ],
        None => vec![ContentBlock::text(text)],
    };
    result.is_error = Some(false);
    Ok(result)
}

/// Validate and dispatch one compact-only `review_model` call.
pub(crate) async fn review_model_value(
    server: &SceneServer,
    arguments: JsonObject,
) -> CallToolResult {
    if server.catalog_profile != CatalogProfile::Compact {
        return tool_error(
            "invalid-arguments",
            "review_model is only advertised by the compact catalog profile.",
        );
    }
    let request = match ReviewRequest::parse(&arguments) {
        Ok(request) => request,
        Err(error) => {
            return tool_argument_error(&error.message, error.path, &error.guidance);
        }
    };
    match execute_review(server.transport.as_ref(), &request).await {
        Ok(result) => result,
        Err(result) => result,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{SceneServer, SceneTransportError, TransportFuture};
    use std::collections::VecDeque;
    use std::path::PathBuf;
    use std::sync::{Arc, Mutex};

    fn fixture_dir() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("fixtures")
    }

    fn fixture(name: &str) -> Value {
        let path = fixture_dir().join(name);
        let text = std::fs::read_to_string(&path)
            .unwrap_or_else(|error| panic!("fixture {name} is checked in: {error}"));
        serde_json::from_str(&text).unwrap_or_else(|error| panic!("fixture {name} parses: {error}"))
    }

    #[derive(Default)]
    struct MockTransport {
        script: Mutex<VecDeque<(Value, Value)>>,
        queries: Mutex<Vec<Value>>,
        renders: Mutex<Vec<Value>>,
        render_reply: Mutex<Option<Value>>,
        applies: Mutex<usize>,
    }

    impl MockTransport {
        fn with_script(script: Vec<(Value, Value)>) -> Self {
            Self {
                script: Mutex::new(script.into()),
                ..Self::default()
            }
        }
    }

    impl SceneTransport for MockTransport {
        fn inspect(
            &self,
            query: Option<Map<String, Value>>,
        ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
            Box::pin(async move {
                let actual = query.map(Value::Object).unwrap_or(Value::Null);
                self.queries.lock().unwrap().push(actual.clone());
                let mut script = self.script.lock().unwrap();
                let (expected, response) = script.pop_front().ok_or_else(|| {
                    SceneTransportError::new(
                        codes::INCOMPATIBLE,
                        "The mock transport has no scripted inspect response.",
                    )
                })?;
                if actual != expected {
                    return Err(SceneTransportError::new(
                        codes::INCOMPATIBLE,
                        "The mock transport recorded an unexpected inspect query.",
                    ));
                }
                Ok(response)
            })
        }

        fn apply(&self, _batch: Value) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
            Box::pin(async move {
                *self.applies.lock().unwrap() += 1;
                Err(SceneTransportError::new(
                    codes::INCOMPATIBLE,
                    "review_model must never write to the scene.",
                ))
            })
        }

        fn render(
            &self,
            request: Value,
        ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
            Box::pin(async move {
                self.renders.lock().unwrap().push(request);
                self.render_reply
                    .lock()
                    .unwrap()
                    .clone()
                    .ok_or_else(|| {
                        SceneTransportError::new(
                            codes::APP_UNAVAILABLE,
                            "The mock transport has no render response.",
                        )
                    })
            })
        }

        fn export(
            &self,
            _request: Value,
        ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
            Box::pin(async {
                Err(SceneTransportError::new(
                    codes::INCOMPATIBLE,
                    "unexpected export",
                ))
            })
        }

        fn save_project(
            &self,
            _request: Value,
        ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
            Box::pin(async {
                Err(SceneTransportError::new(
                    codes::INCOMPATIBLE,
                    "unexpected save_project",
                ))
            })
        }

        fn snapshot_project(
            &self,
            _request: Value,
        ) -> TransportFuture<'_, Result<Value, SceneTransportError>> {
            Box::pin(async {
                Err(SceneTransportError::new(
                    codes::INCOMPATIBLE,
                    "unexpected snapshot_project",
                ))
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

    fn base_script(
        intersections: &str,
        contact: &str,
        cap_spatial: &str,
        tolerance: f64,
        near_gap: f64,
    ) -> Vec<(Value, Value)> {
        let mut contact_query = Map::new();
        contact_query.insert("kind".to_owned(), json!("contact-graph"));
        contact_query.insert("tolerance".to_owned(), json!(tolerance));
        contact_query.insert("nearGap".to_owned(), json!(near_gap));
        vec![
            (
                json!({ "kind": "summary" }),
                fixture("review-model-summary.json"),
            ),
            (
                json!({ "kind": "intersections" }),
                fixture(intersections),
            ),
            (
                Value::Object(contact_query),
                fixture(contact),
            ),
            (
                json!({ "kind": "geometry" }),
                fixture("review-model-geometry.json"),
            ),
            (
                json!({ "kind": "materials" }),
                fixture("review-model-materials.json"),
            ),
            (
                json!({ "kind": "parts", "fields": [] }),
                fixture("review-model-parts.json"),
            ),
            (
                json!({ "kind": "spatial", "nodeId": "part-base" }),
                fixture("review-model-spatial-base.json"),
            ),
            (
                json!({ "kind": "spatial", "nodeId": "part-post" }),
                fixture("review-model-spatial-post.json"),
            ),
            (
                json!({ "kind": "spatial", "nodeId": "part-cap" }),
                fixture(cap_spatial),
            ),
        ]
    }

    async fn run_review(
        transport: Arc<MockTransport>,
        arguments: Value,
    ) -> (CallToolResult, Arc<MockTransport>) {
        let server = SceneServer::with_profile(transport.clone(), CatalogProfile::Compact);
        let result = review_model_value(&server, arguments.as_object().unwrap().clone()).await;
        (result, transport)
    }

    fn structured(result: &CallToolResult) -> &Value {
        result.structured_content.as_ref().expect("structured content")
    }

    fn text_blocks(result: &CallToolResult) -> Vec<String> {
        result
            .content
            .iter()
            .filter_map(|block| match block {
                ContentBlock::Text(text) => Some(text.text.clone()),
                _ => None,
            })
            .collect()
    }

    fn image_blocks(result: &CallToolResult) -> Vec<(String, String)> {
        result
            .content
            .iter()
            .filter_map(|block| match block {
                ContentBlock::Image(image) => {
                    Some((image.mime_type.clone(), image.data.clone()))
                }
                _ => None,
            })
            .collect()
    }

    fn assert_no_apply(transport: &MockTransport) {
        assert_eq!(
            *transport.applies.lock().unwrap(),
            0,
            "review_model must never call apply"
        );
    }

    #[tokio::test]
    async fn correct_assembly_is_text_only_measured_and_actionable() {
        let transport = Arc::new(MockTransport::with_script(base_script(
            "review-model-intersections-empty.json",
            "review-model-contact-correct.json",
            "review-model-spatial-cap-correct.json",
            0.0,
            0.05,
        )));
        let (result, transport) = run_review(
            transport,
            json!({
                "baseRevision": 7,
                "target": {
                    "width": 2.0,
                    "height": 2.3,
                    "depth": 2.0,
                    "absoluteTolerance": 0.02,
                    "relativeTolerance": 0.0
                }
            }),
        )
        .await;
        assert_eq!(result.is_error, Some(false));
        assert!(image_blocks(&result).is_empty(), "text-only response has no image");
        let texts = text_blocks(&result);
        assert_eq!(texts.len(), 1);
        assert!(texts[0].len() <= MAX_REVIEW_TEXT_BYTES);
        let summary: Value =
            serde_json::from_str(&texts[0]).expect("bounded review text is JSON");
        assert_eq!(summary["revision"], 7);
        assert_eq!(summary["coverage"]["spatial"], json!([3, 3]));
        assert_eq!(summary["coverage"]["spatialComplete"], true);
        assert_eq!(summary["coverage"]["contact"], "complete");
        assert_eq!(summary["coverage"]["intersections"], "complete");
        assert_eq!(summary["findings"], json!([]));
        assert_eq!(summary["incomplete"], json!([]));
        assert_eq!(summary["omittedFindings"], 0);
        assert_eq!(
            summary["next"][0]["tool"], "review_model",
            "no-finding text summary suggests a preview next call"
        );
        let value = structured(&result);
        assert_eq!(value["kind"], "model-review");
        assert_eq!(value["revision"], 7);
        assert_eq!(value["readOnly"], true);
        assert_eq!(value["facts"]["dimensions"]["width"], 2.0);
        assert_eq!(value["facts"]["dimensions"]["height"], 2.3);
        assert_eq!(value["facts"]["dimensions"]["depth"], 2.0);
        assert_eq!(value["facts"]["dimensions"]["complete"], true);
        assert_eq!(value["facts"]["components"]["totalComponentCount"], 1);
        assert_eq!(value["facts"]["intersections"]["confirmed"], json!([]));
        assert_eq!(value["facts"]["geometry"]["totals"]["triangleCount"], 18);
        assert_eq!(value["facts"]["materials"]["count"], 2);
        assert_eq!(value["facts"]["materials"]["usedCount"], 1);
        assert_eq!(value["facts"]["materials"]["unusedIds"], json!(["material-unused"]));
        assert_eq!(value["facts"]["targetComparison"]["status"], "pass");
        assert_eq!(value["heuristics"]["suspiciousGaps"], json!([]));
        assert_eq!(value["incomplete"]["any"], false);
        assert_eq!(value["preview"]["included"], false);
        assert!(value["suggestedActions"][0]
            .as_str()
            .unwrap()
            .contains("No flagged findings"));
        assert_no_apply(&transport);
        assert!(transport.renders.lock().unwrap().is_empty());
        let queries = transport.queries.lock().unwrap();
        assert_eq!(queries.len(), 9);
        assert_eq!(queries[2], json!({"kind":"contact-graph","tolerance":0.0,"nearGap":0.05}));
        assert_eq!(queries[5], json!({"kind":"parts","fields":[]}));
        assert_eq!(queries[6], json!({"kind":"spatial","nodeId":"part-base"}));
    }

    #[tokio::test]
    async fn floating_cap_flags_heuristic_near_gap_and_isolation_without_repair() {
        let transport = Arc::new(MockTransport::with_script(base_script(
            "review-model-intersections-empty.json",
            "review-model-contact-floating.json",
            "review-model-spatial-cap-floating.json",
            0.0,
            0.05,
        )));
        let (result, transport) = run_review(
            transport,
            json!({
                "baseRevision": 7,
                "target": {
                    "width": 2.0,
                    "height": 2.3,
                    "depth": 2.0,
                    "absoluteTolerance": 0.02,
                    "relativeTolerance": 0.0
                }
            }),
        )
        .await;
        assert_eq!(result.is_error, Some(false));
        let value = structured(&result);
        assert_eq!(value["facts"]["dimensions"]["height"], 2.34);
        assert_eq!(value["facts"]["components"]["totalComponentCount"], 2);
        assert_eq!(
            value["facts"]["components"]["isolatedPartIds"],
            json!(["part-cap"])
        );
        let comparison = &value["facts"]["targetComparison"];
        assert_eq!(comparison["status"], "partial");
        assert_eq!(comparison["axes"]["height"]["status"], "fail");
        assert_eq!(comparison["axes"]["width"]["status"], "pass");
        assert_eq!(comparison["axes"]["depth"]["status"], "pass");
        assert_eq!(comparison["axes"]["height"]["effectiveTolerance"], 0.02);
        let flags = value["heuristics"]["suspiciousGaps"].as_array().unwrap();
        assert_eq!(flags.len(), 2);
        assert!(flags.iter().any(|flag| {
            flag["kind"] == "near-gap"
                && flag["affectedIds"] == json!(["part-post", "part-cap"])
                && flag["gap"] == 0.04
                && flag["basis"] == "heuristic"
        }));
        assert!(flags.iter().any(|flag| {
            flag["kind"] == "isolated-part"
                && flag["affectedIds"] == json!(["part-cap"])
                && flag["basis"] == "heuristic"
        }));
        let actions = value["suggestedActions"].as_array().unwrap();
        assert!(actions.iter().any(|action| {
            action.as_str().unwrap().contains("part-cap")
                && action.as_str().unwrap().contains("No automatic repair was applied")
        }));
        // Bounded text summary ranks the measured target failure first, then
        // drops low-ranked heuristic entries whole when they do not fit.
        let texts = text_blocks(&result);
        assert!(texts[0].len() <= MAX_REVIEW_TEXT_BYTES);
        let summary: Value =
            serde_json::from_str(&texts[0]).expect("bounded review text is JSON");
        let summary_findings = summary["findings"].as_array().unwrap();
        assert_eq!(summary_findings[0]["code"], "target-fail");
        assert_eq!(summary_findings[0]["evidence"], "measured");
        assert_eq!(summary_findings[0]["axis"], "height");
        assert!(summary_findings
            .iter()
            .any(|finding| finding["code"] == "near-gap"
                && finding["affectedIds"] == json!(["part-post", "part-cap"])));
        assert!(summary_findings
            .iter()
            .any(|finding| finding["code"] == "possible-isolation"
                && finding["certainty"] == "heuristic"));
        assert_no_apply(&transport);
    }

    #[tokio::test]
    async fn intentional_gap_within_tolerance_is_not_flagged() {
        let transport = Arc::new(MockTransport::with_script(base_script(
            "review-model-intersections-empty.json",
            "review-model-contact-intentional.json",
            "review-model-spatial-cap-correct.json",
            0.02,
            0.05,
        )));
        let (result, transport) = run_review(
            transport,
            json!({
                "baseRevision": 7,
                "gapTolerance": 0.02,
                "nearGap": 0.05,
                "target": { "height": 2.3, "absoluteTolerance": 0.02, "relativeTolerance": 0.0 }
            }),
        )
        .await;
        assert_eq!(result.is_error, Some(false));
        let value = structured(&result);
        assert_eq!(value["facts"]["gaps"]["tolerance"], 0.02);
        let pairs = value["facts"]["gaps"]["pairs"].as_array().unwrap();
        let cap_pair = pairs
            .iter()
            .find(|pair| pair["pairId"] == "part-post::part-cap")
            .expect("cap pair is reported");
        assert_eq!(cap_pair["relation"], "contact");
        assert_eq!(cap_pair["gap"], 0.01);
        assert_eq!(value["heuristics"]["suspiciousGaps"], json!([]));
        assert_eq!(value["facts"]["targetComparison"]["status"], "pass");
        assert_no_apply(&transport);
        let queries = transport.queries.lock().unwrap();
        assert_eq!(
            queries[2],
            json!({"kind":"contact-graph","tolerance":0.02,"nearGap":0.05})
        );
    }

    #[tokio::test]
    async fn intersecting_parts_report_confirmed_rows_and_next_actions() {
        let transport = Arc::new(MockTransport::with_script(base_script(
            "review-model-intersections-overlap.json",
            "review-model-contact-overlap.json",
            "review-model-spatial-cap-overlap.json",
            0.0,
            0.05,
        )));
        let (result, transport) = run_review(transport, json!({"baseRevision": 7})).await;
        assert_eq!(result.is_error, Some(false));
        let value = structured(&result);
        let confirmed = value["facts"]["intersections"]["confirmed"]
            .as_array()
            .unwrap();
        assert_eq!(confirmed.len(), 1);
        assert_eq!(confirmed[0]["pairId"], "part-post::part-cap");
        assert_eq!(confirmed[0]["partIds"], json!(["part-post", "part-cap"]));
        assert_eq!(confirmed[0]["triangleIntersections"], 4);
        assert_eq!(value["facts"]["intersections"]["aabbOnly"], json!([]));
        assert_eq!(value["facts"]["targetComparison"]["provided"], false);
        let actions = value["suggestedActions"].as_array().unwrap();
        assert!(actions.iter().any(|action| {
            let text = action.as_str().unwrap();
            text.contains("Confirmed triangle intersection")
                && text.contains("part-post")
                && text.contains("No automatic repair was applied")
        }));
        assert_no_apply(&transport);
    }

    #[tokio::test]
    async fn preview_is_optional_matches_revision_and_records_exact_render_request() {
        let mut transport = MockTransport::with_script(base_script(
            "review-model-intersections-empty.json",
            "review-model-contact-correct.json",
            "review-model-spatial-cap-correct.json",
            0.0,
            0.05,
        ));
        transport.render_reply = Mutex::new(Some(fixture("render-preview-two-views-result.json")));
        let transport = Arc::new(transport);
        let (result, transport) = run_review(
            transport,
            json!({
                "baseRevision": 7,
                "includePreview": true,
                "views": ["front", "top"]
            }),
        )
        .await;
        assert_eq!(result.is_error, Some(false));
        let images = image_blocks(&result);
        assert_eq!(images.len(), 1);
        assert_eq!(images[0].0, "image/png");
        assert!(!images[0].1.is_empty());
        assert_eq!(result.content.len(), 2);
        assert!(matches!(result.content[0], ContentBlock::Text(_)));
        assert!(matches!(result.content[1], ContentBlock::Image(_)));
        let texts = text_blocks(&result);
        assert_eq!(texts.len(), 1);
        assert!(texts[0].len() <= MAX_REVIEW_TEXT_BYTES);
        let summary: Value =
            serde_json::from_str(&texts[0]).expect("bounded review text is JSON");
        assert_eq!(summary["revision"], 7);
        assert_eq!(summary["coverage"]["spatial"], json!([3, 3]));
        assert_eq!(summary["omittedFindings"], 0);
        assert!(!summary["next"].as_array().unwrap().is_empty());
        let value = structured(&result);
        assert_eq!(value["preview"]["included"], true);
        assert_eq!(value["preview"]["revision"], 7);
        assert_eq!(value["preview"]["views"], json!(["front", "top"]));
        assert_eq!(value["preview"]["width"], 512);
        assert_eq!(value["preview"]["height"], 256);
        assert!(value["preview"].get("png").is_none());
        let renders = transport.renders.lock().unwrap();
        assert_eq!(
            renders.as_slice(),
            &[json!({
                "baseRevision": 7,
                "width": 256,
                "height": 256,
                "views": [{ "view": "front" }, { "view": "top" }],
                "columns": 2
            })]
        );
        assert_no_apply(&transport);
    }

    #[tokio::test]
    async fn mid_review_edit_aborts_stale_and_never_mixes_rows() {
        let summary = fixture("review-model-summary.json");
        let mut stale_intersections = fixture("review-model-intersections-empty.json");
        stale_intersections["revision"] = json!(8);
        let transport = Arc::new(MockTransport::with_script(vec![
            (json!({"kind":"summary"}), summary),
            (json!({"kind":"intersections"}), stale_intersections),
        ]));
        let (result, transport) = run_review(transport, json!({"baseRevision": 7})).await;
        assert_eq!(result.is_error, Some(true));
        assert_eq!(structured(&result)["code"], "stale-revision");
        assert!(structured(&result).get("facts").is_none());
        assert_eq!(text_blocks(&result), vec![compact_json(structured(&result))]);
        assert_eq!(transport.queries.lock().unwrap().len(), 2);
        assert_no_apply(&transport);
    }

    #[tokio::test]
    async fn preview_revision_race_aborts_stale_without_image() {
        let mut transport = MockTransport::with_script(base_script(
            "review-model-intersections-empty.json",
            "review-model-contact-correct.json",
            "review-model-spatial-cap-correct.json",
            0.0,
            0.05,
        ));
        let mut stale_preview = fixture("render-preview-result.json");
        stale_preview["revision"] = json!(8);
        transport.render_reply = Mutex::new(Some(stale_preview));
        let transport = Arc::new(transport);
        let (result, transport) =
            run_review(transport, json!({"baseRevision": 7, "includePreview": true})).await;
        assert_eq!(result.is_error, Some(true));
        assert_eq!(structured(&result)["code"], "stale-revision");
        assert!(image_blocks(&result).is_empty());
        assert_eq!(transport.renders.lock().unwrap().len(), 1);
        assert_no_apply(&transport);
    }

    #[tokio::test]
    async fn truncated_checks_are_separated_from_measured_facts() {
        let mut contact = fixture("review-model-contact-correct.json");
        contact["search"]["truncated"] = json!(true);
        contact["search"]["incompleteReason"] = json!("pair-budget");
        let mut geometry = fixture("review-model-geometry.json");
        geometry["candidatesTruncated"] = json!(true);
        geometry["searchTruncated"] = json!(true);
        let script = vec![
            (json!({"kind":"summary"}), fixture("review-model-summary.json")),
            (
                json!({"kind":"intersections"}),
                fixture("review-model-intersections-empty.json"),
            ),
            (
                json!({"kind":"contact-graph","tolerance":0.0,"nearGap":0.05}),
                contact,
            ),
            (json!({"kind":"geometry"}), geometry),
            (
                json!({"kind":"materials"}),
                fixture("review-model-materials.json"),
            ),
            (
                json!({"kind":"parts","fields":[]}),
                fixture("review-model-parts.json"),
            ),
            (
                json!({"kind":"spatial","nodeId":"part-base"}),
                fixture("review-model-spatial-base.json"),
            ),
            (
                json!({"kind":"spatial","nodeId":"part-post"}),
                fixture("review-model-spatial-post.json"),
            ),
            (
                json!({"kind":"spatial","nodeId":"part-cap"}),
                fixture("review-model-spatial-cap-correct.json"),
            ),
        ];
        let transport = Arc::new(MockTransport::with_script(script));
        let (result, transport) = run_review(transport, json!({"baseRevision": 7})).await;
        assert_eq!(result.is_error, Some(false));
        let value = structured(&result);
        assert_eq!(value["incomplete"]["any"], true);
        let checks = value["incomplete"]["checks"].as_array().unwrap();
        assert!(checks.iter().any(|check| {
            check["check"] == "contact-graph" && check["reason"] == "search-truncated"
        }));
        assert!(checks
            .iter()
            .any(|check| check["check"] == "geometry" && check["reason"] == "candidates-truncated"));
        assert!(checks
            .iter()
            .any(|check| check["check"] == "geometry" && check["reason"] == "search-truncated"));
        assert_eq!(value["facts"]["dimensions"]["height"], 2.3);
        assert!(value["suggestedActions"]
            .as_array()
            .unwrap()
            .iter()
            .any(|action| action.as_str().unwrap().contains("incomplete or truncated")));
        assert_no_apply(&transport);
    }

    #[tokio::test]
    async fn invalid_requests_reject_before_any_transport_call() {
        let transport = Arc::new(MockTransport::default());
        let server = SceneServer::with_profile(transport.clone(), CatalogProfile::Compact);
        for arguments in [
            json!({}),
            json!({"baseRevision": -1}),
            json!({"baseRevision": 7, "unknown": true}),
            json!({"baseRevision": 7, "includePreview": "yes"}),
            json!({"baseRevision": 7, "views": ["front"]}),
            json!({"baseRevision": 7, "includePreview": true, "views": []}),
            json!({"baseRevision": 7, "includePreview": true, "views": ["front", "front", "front", "front", "front", "front", "front", "front", "front", "front"]}),
            json!({"baseRevision": 7, "gapTolerance": -1}),
            json!({"baseRevision": 7, "gapTolerance": 0.1, "nearGap": 0.05}),
            json!({"baseRevision": 7, "nearGap": 1001}),
            json!({"baseRevision": 7, "target": {"absoluteTolerance": 0.1}}),
            json!({"baseRevision": 7, "target": {"width": 0}}),
            json!({"baseRevision": 7, "target": {"height": 2, "extra": 1}}),
            json!({"baseRevision": 7, "target": {"width": 2, "relativeTolerance": 2}}),
        ] {
            let result = review_model_value(&server, arguments.as_object().unwrap().clone()).await;
            assert_eq!(result.is_error, Some(true), "{arguments}");
            assert_eq!(structured(&result)["code"], "invalid-arguments", "{arguments}");
        }
        assert!(transport.queries.lock().unwrap().is_empty());
        assert!(transport.renders.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn manual_large_scene_stops_after_part_budget_with_explicit_incomplete() {
        let mut summary = fixture("review-model-summary.json");
        summary["totals"]["partCount"] = json!(40);
        let mut parts = fixture("review-model-parts.json");
        parts["items"] = json!((0..64)
            .map(|index| json!({"id": format!("part-{index}")}))
            .collect::<Vec<_>>());
        let mut script = vec![
            (json!({"kind":"summary"}), summary),
            (
                json!({"kind":"intersections"}),
                fixture("review-model-intersections-empty.json"),
            ),
            (
                json!({"kind":"contact-graph","tolerance":0.0,"nearGap":0.05}),
                fixture("review-model-contact-correct.json"),
            ),
            (json!({"kind":"geometry"}), fixture("review-model-geometry.json")),
            (
                json!({"kind":"materials"}),
                fixture("review-model-materials.json"),
            ),
            (json!({"kind":"parts","fields":[]}), parts),
        ];
        for index in 0..MAX_REVIEW_PARTS {
            let mut spatial_row = fixture("review-model-spatial-base.json");
            spatial_row["nodeId"] = json!(format!("part-{index}"));
            script.push((
                json!({"kind":"spatial","nodeId":format!("part-{index}")}),
                spatial_row,
            ));
        }
        let transport = Arc::new(MockTransport::with_script(script));
        let (result, transport) = run_review(transport, json!({"baseRevision": 7})).await;
        assert_eq!(result.is_error, Some(false));
        let value = structured(&result);
        assert_eq!(value["facts"]["dimensions"]["complete"], false);
        assert_eq!(value["facts"]["dimensions"]["measuredPartCount"], 32);
        assert_eq!(value["facts"]["dimensions"]["scenePartCount"], 40);
        let checks = value["incomplete"]["checks"].as_array().unwrap();
        assert!(checks.iter().any(|check| {
            check["check"] == "spatial" && check["reason"] == "part-budget"
        }));
        assert_eq!(transport.queries.lock().unwrap().len(), 6 + MAX_REVIEW_PARTS);
        assert_no_apply(&transport);
    }

    #[tokio::test]
    async fn dense_87_part_scene_fits_opencode_text_host_with_and_without_preview() {
        const OPENCODE_TEXT_CHAR_LIMIT: usize = 51_200;
        let long_a =
            "零件-窗-遮挡件-αβγδε-▶-东南侧外挂标识-001".to_owned();
        let long_b =
            "零件-支架-通风口-δΩθλμ-✦-北侧内嵌支撑件-002".to_owned();
        let long_isolated =
            "零件-孤立件-θλμ-✧-预留安装耳-003".to_owned();
        let part_ids: Vec<String> = std::iter::once(long_a.clone())
            .chain(std::iter::once(long_b.clone()))
            .chain(std::iter::once(long_isolated.clone()))
            .chain((3..87).map(|index| format!("part-{index:03}")))
            .collect();
        assert_eq!(part_ids.len(), 87);

        let build_script = || -> Vec<(Value, Value)> {
            let mut summary = fixture("review-model-summary.json");
            summary["totals"]["partCount"] = json!(87);
            summary["totals"]["groupCount"] = json!(1);
            summary["totals"]["faceCount"] = json!(522);
            summary["totals"]["paintableFaceCount"] = json!(0);
            summary["totals"]["clipCount"] = json!(0);
            let mut script = vec![(json!({"kind": "summary"}), summary)];

            // Dense intersections: four pages of 20 confirmed pairs plus a
            // continuing cursor (the review stops at its page budget).
            for page in 1..=MAX_QUERY_PAGES {
                let mut rows = Vec::new();
                for offset in 0..20usize {
                    let index = (page - 1) * 20 + offset;
                    let (first, second) = if index == 0 {
                        (long_a.clone(), long_b.clone())
                    } else {
                        (
                            part_ids[index % part_ids.len()].clone(),
                            part_ids[(index + 1) % part_ids.len()].clone(),
                        )
                    };
                    rows.push(json!({
                        "pairId": format!("{first}::{second}"),
                        "partIds": [first, second],
                        "status": "intersecting",
                        "aabbOverlap": true,
                        "triangleIntersections": (index % 7) + 1,
                        "point": { "x": 0.0, "y": 1.0, "z": 0.0 },
                        "penetration": { "axis": "y", "depth": 0.01 }
                    }));
                }
                let mut query = Map::new();
                query.insert("kind".to_owned(), json!("intersections"));
                if page > 1 {
                    query.insert("cursor".to_owned(), json!({"intersectionPage": page}));
                }
                script.push((
                    Value::Object(query),
                    json!({
                        "kind": "intersections",
                        "revision": 7,
                        "items": rows,
                        "nextCursor": { "intersectionPage": page + 1 }
                    }),
                ));
            }

            // Contact graph: exhausted pair budget plus four pages of pairs,
            // narrow-phase incomplete on one pair, and an isolated id.
            for page in 1..=MAX_QUERY_PAGES {
                let mut pairs = Vec::new();
                for offset in 0..5usize {
                    let index = (page - 1) * 5 + offset;
                    if index == 0 {
                        pairs.push(json!({
                            "pairId": format!("{long_a}::{long_b}"),
                            "partIds": [long_a, long_b],
                            "relation": "near-gap",
                            "boundsOverlap": false,
                            "gap": 0.04,
                            "contactPoint": null,
                            "complete": false
                        }));
                    } else {
                        let first =
                            part_ids[(index + 10) % part_ids.len()].clone();
                        let second =
                            part_ids[(index + 11) % part_ids.len()].clone();
                        pairs.push(json!({
                            "pairId": format!("{first}::{second}"),
                            "partIds": [first, second],
                            "relation": "contact",
                            "boundsOverlap": true,
                            "gap": 0.0,
                            "contactPoint": { "x": 0.0, "y": 0.0, "z": 0.0 },
                            "complete": true
                        }));
                    }
                }
                let mut contact =
                    fixture("review-model-contact-floating.json");
                contact["measurements"]["scopedPartCount"] = json!(87);
                contact["measurements"]["contactPairCount"] = json!(19);
                contact["measurements"]["isolatedPartCount"] = json!(1);
                contact["measurements"]["componentCount"] = json!(2);
                contact["search"] = json!({
                    "pairChecksPerformed": 512,
                    "triangleChecksPerformed": 250_000,
                    "pairCheckBudget": 512,
                    "triangleCheckBudget": 250_000,
                    "truncated": true,
                    "incompleteReason": "pair-budget"
                });
                contact["pairs"] = json!(pairs);
                contact["isolatedPartIds"] = json!([long_isolated]);
                contact["totalComponentCount"] = json!(2);
                contact["nextCursor"] = json!({ "contactPage": page + 1 });
                let mut query = Map::new();
                query.insert("kind".to_owned(), json!("contact-graph"));
                query.insert("tolerance".to_owned(), json!(0.0));
                query.insert("nearGap".to_owned(), json!(0.05));
                if page > 1 {
                    query.insert("cursor".to_owned(), json!({"contactPage": page}));
                }
                script.push((Value::Object(query), contact));
            }

            let mut geometry = fixture("review-model-geometry.json");
            geometry["totals"]["partCount"] = json!(87);
            geometry["totals"]["groupCount"] = json!(1);
            geometry["totals"]["polygonCount"] = json!(522);
            geometry["totals"]["triangleCount"] = json!(522);
            geometry["totals"]["vertexCount"] = json!(696);
            geometry["totals"]["uniqueEdgeCount"] = json!(1044);
            geometry["searchTruncated"] = json!(true);
            geometry["candidatesTruncated"] = json!(true);
            geometry["pairChecksPerformed"] = json!(512);
            geometry["totalCandidateCount"] = json!(50);
            geometry["candidates"] = json!([]);
            geometry["nextCursor"] = json!(null);
            script.push((json!({"kind": "geometry"}), geometry));
            script.push((
                json!({"kind": "materials"}),
                fixture("review-model-materials.json"),
            ));

            let mut parts = fixture("review-model-parts.json");
            parts["items"] = Value::Array(
                part_ids
                    .iter()
                    .map(|id| json!({ "id": id }))
                    .collect::<Vec<_>>(),
            );
            parts["nextCursor"] = json!(null);
            script.push((json!({"kind": "parts", "fields": []}), parts));

            let spatial_template = fixture("review-model-spatial-base.json");
            for id in part_ids.iter().take(MAX_REVIEW_PARTS) {
                let mut spatial = spatial_template.clone();
                spatial["nodeId"] = json!(id);
                script.push((
                    json!({"kind": "spatial", "nodeId": id}),
                    spatial,
                ));
            }
            script
        };

        let arguments = |include_preview: bool| {
            let mut value = json!({
                "baseRevision": 7,
                "target": {
                    "height": 9.0,
                    "absoluteTolerance": 0.01,
                    "relativeTolerance": 0.0
                }
            });
            if include_preview {
                value["includePreview"] = json!(true);
            }
            value
        };

        let run = |include_preview: bool| {
            let script = build_script();
            let mut transport = MockTransport::with_script(script);
            transport.render_reply =
                Mutex::new(Some(fixture("render-preview-result.json")));
            let transport = Arc::new(transport);
            async move {
                let (result, transport) =
                    run_review(transport, arguments(include_preview)).await;
                (result, transport)
            }
        };

        let (without_preview, without_transport) = run(false).await;
        let (with_preview, with_transport) = run(true).await;

        for (label, result, expect_preview, transport) in [
            ("without preview", &without_preview, false, &without_transport),
            ("with preview", &with_preview, true, &with_transport),
        ] {
            assert_eq!(result.is_error, Some(false), "{label}");
            assert_no_apply(transport);
            let texts = text_blocks(result);
            assert_eq!(texts.len(), 1, "{label}");
            let text = &texts[0];
            assert!(
                text.len() <= MAX_REVIEW_TEXT_BYTES,
                "{label}: text is {} UTF-8 bytes",
                text.len()
            );
            if expect_preview {
                assert_eq!(result.content.len(), 2, "{label}");
                assert!(
                    matches!(result.content[0], ContentBlock::Text(_)),
                    "{label}: text block must precede optional image"
                );
                assert!(
                    matches!(result.content[1], ContentBlock::Image(_)),
                    "{label}: preview image follows text block"
                );
                assert_eq!(structured(result)["preview"]["included"], true);
            } else {
                assert_eq!(result.content.len(), 1, "{label}");
                assert!(matches!(result.content[0], ContentBlock::Text(_)));
                assert_eq!(structured(result)["preview"]["included"], false);
            }

            // OpenCode-like host: retain the first 51,200 text characters of
            // the ordered content blocks (image base64 appended after text).
            let mut host_content = String::new();
            for block in &result.content {
                match block {
                    ContentBlock::Text(block) => host_content.push_str(&block.text),
                    ContentBlock::Image(block) => {
                        host_content.push_str(&block.data)
                    }
                    _ => {}
                }
            }
            let retained: String = host_content
                .chars()
                .take(OPENCODE_TEXT_CHAR_LIMIT)
                .collect();
            assert!(
                retained.len() >= text.len() && retained.starts_with(text),
                "{label}: bounded text block is retained in full"
            );
            for marker in ["\"coverage\"", "\"findings\"", "\"next\""] {
                assert!(
                    retained.contains(marker),
                    "{label}: host retains {marker}"
                );
            }
            let summary: Value = serde_json::from_str(text)
                .expect("bounded review text is complete JSON");
            assert_eq!(summary["revision"], 7, "{label}");
            assert_eq!(summary["coverage"]["spatial"], json!([32, 87]));
            assert_eq!(summary["coverage"]["spatialComplete"], false);
            assert_eq!(summary["coverage"]["contact"], "partial");
            assert_eq!(summary["coverage"]["intersections"], "partial");
            let incomplete = summary["incomplete"].as_array().unwrap();
            assert!(incomplete.iter().any(|entry| {
                entry["check"] == "contact-graph"
                    && entry["reason"] == "search-truncated"
                    && entry["incompleteReason"] == "pair-budget"
                    && entry["pairChecksPerformed"] == 512
                    && entry["pairCheckBudget"] == 512
            }));
            assert!(incomplete.iter().any(|entry| {
                entry["check"] == "contact-graph"
                    && entry["reason"] == "pair-narrow-phase-incomplete"
                    && entry["affectedIdCount"] == 1
            }));
            assert!(incomplete.iter().any(|entry| {
                entry["check"] == "contact-graph"
                    && entry["reason"] == "page-budget"
                    && entry["pageLimit"] == 4
            }));
            assert!(incomplete.iter().any(|entry| {
                entry["check"] == "intersections"
                    && entry["reason"] == "page-budget"
                    && entry["pageLimit"] == 4
            }));
            assert!(incomplete.iter().any(|entry| {
                entry["check"] == "spatial"
                    && entry["reason"] == "part-budget"
                    && entry["measuredPartCount"] == 32
                    && entry["totalPartCount"] == 87
            }));
            let limitations = summary["limitations"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
                .join(" ");
            assert!(
                limitations.contains("spatial coverage partial: 32/87"),
                "{label}: {limitations}"
            );
            assert!(limitations.contains("contact pair checks incomplete"));
            assert!(limitations.contains("intersection pair checks incomplete"));
            assert!(limitations.contains(
                "isolation candidates are unverified because contact, intersection or spatial coverage is incomplete"
            ));
            assert!(
                !retained.contains("isolated-part"),
                "{label}: no definite isolation claim in bounded text"
            );
            assert!(!retained.to_lowercase().contains("definitely isolated"));

            assert!(limitations.contains("target comparison incomplete"));
            let findings = summary["findings"].as_array().unwrap();
            assert!(!findings.is_empty(), "{label}");
            assert_eq!(
                findings[0]["code"], "confirmed-intersection",
                "{label}: supported measured finding ranks first"
            );
            assert_eq!(findings[0]["evidence"], "measured", "{label}");
            assert_eq!(
                findings[0]["affectedIds"],
                json!([long_a, long_b]),
                "{label}: long Unicode ids kept intact"
            );
            assert!(
                retained.contains(&long_a) && retained.contains(&long_b),
                "{label}: long Unicode ids visible to host"
            );
            assert!(summary["omittedFindings"].as_u64().unwrap() > 0);
            if let Some(isolation) = findings
                .iter()
                .find(|finding| finding["code"] == "possible-isolation")
            {
                assert_eq!(isolation["certainty"], "unverified", "{label}");
                assert!(isolation["limitedBy"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|reason| reason == "contact"));
            }
            let next = summary["next"].as_array().unwrap();
            assert!(!next.is_empty(), "{label}");
            for call in next {
                assert!(call["tool"].is_string(), "{label}: {call}");
                assert!(call["arguments"].is_object(), "{label}: {call}");
            }
            assert!(
                next.iter().any(|call| {
                    call["tool"] == "inspect_scene"
                        && call["arguments"]["query"]["kind"] == "intersections"
                }),
                "{label}: concrete intersection next call retained"
            );
            assert!(
                next.iter().any(|call| {
                    call["tool"] == "inspect_scene"
                        && call["arguments"]["query"]["kind"] == "contact-graph"
                }),
                "{label}: concrete incomplete-coverage next call retained"
            );

            // Measure text, structured and combined host-visible size separately.
            let text_bytes = text.len();
            let text_chars = text.chars().count();
            let structured_bytes =
                compact_json(structured(result)).len();
            let image_base64_bytes: usize = result
                .content
                .iter()
                .filter_map(|block| match block {
                    ContentBlock::Image(image) => Some(image.data.len()),
                    _ => None,
                })
                .sum();
            let combined_host_visible_bytes =
                text_bytes + structured_bytes + image_base64_bytes;
            eprintln!(
                "dense review_model ({label}): text_bytes={text_bytes} text_chars={text_chars} structured_bytes={structured_bytes} image_base64_bytes={image_base64_bytes} combined_host_visible_bytes={combined_host_visible_bytes} omitted_findings={}",
                summary["omittedFindings"]
            );
            assert!(
                structured_bytes > MAX_REVIEW_TEXT_BYTES,
                "{label}: structured drill-down evidence stays available"
            );
            assert!(combined_host_visible_bytes >= structured_bytes);
            assert!(result.content.len() <= 2);
        }
    }
}
