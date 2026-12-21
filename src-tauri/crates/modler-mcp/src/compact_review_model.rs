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

use std::collections::{HashMap, HashSet, VecDeque};
use std::time::{SystemTime, UNIX_EPOCH};

use rmcp::model::{CallToolResult, ContentBlock};
use serde_json::{json, Map, Value};

use crate::{
    codes, compact_json, compact_render_preview, tool_argument_error, tool_error, tool_result,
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
const MAX_VISIBILITY_CHECKS: usize = 16;
const MAX_VISIBILITY_VIEWS: usize = 3;
const MAX_VISIBILITY_TARGETS_PER_VIEW: usize = 16;
const MAX_WORST_SAMPLED_FRAMES: usize = 5;
const MAX_LISTED_ISSUE_IDS: usize = 16;
const MAX_FOCUS_IDS: usize = 16;
const MAX_DETAIL_PAIRS: usize = 16;
const VISIBILITY_SAMPLE_SIZE: u64 = 256;
const MAX_VISIBILITY_SAMPLE_DIMENSION: u64 = 1024;
const MAX_BASELINE_VIEWS: usize = 3;
const BASELINE_VIEW_SIZE: u64 = 128;
const MAX_BASELINE_ENTRIES: usize = 4;
const BASELINE_TTL_MS: u64 = 30 * 60 * 1000;
const MAX_BASELINE_BYTES: usize = 8 * 1024 * 1024;
const MAX_PROTECTED_IDS: usize = 16;
const MAX_ACCEPTED_VIEWS: usize = 9;
const MAX_FINISH_INTENT_BYTES: usize = 512;
const MAX_AFFECTED_IDS: usize = 12;
const MAX_SCOPED_NEIGHBORS: usize = 16;
const MAX_ROUTE_FINDING_CODES: usize = 8;
const MAX_ROUTE_AFFECTED_IDS: usize = 16;
const DEFAULT_MAX_REVIEW_ROUNDS: u64 = 3;
const DEFAULT_MAX_RETRIES_PER_FINDING: u64 = 2;
const DEFAULT_MAX_REVIEW_FINDINGS: u64 = 16;
const MAX_MODE_C_REVIEW_ROUNDS: u64 = 8;
const MAX_MODE_C_FINDING_RETRIES: u64 = 4;
const MAX_REVIEW_FINDINGS_PER_ROUND: u64 = 16;
const BASELINE_GUIDANCE: &str = "Capture a fresh baseline with review_model {baseRevision, captureBaseline:true, visibilityChecks:[{cameraId|view, targetIds:[...], clipId?, frame?}]} using 1-3 fixed views and 1-16 stored targetIds per view before editing; baselines are immutable in memory for 30 minutes and expire on helper restart, revocation or project replacement.";
const VISIBILITY_PRESETS: [&str; 6] = [
    "front",
    "back",
    "left",
    "right",
    "three-quarter",
    "top",
];
const VISIBILITY_GUIDANCE: &str = "Supply visibilityChecks as 1-16 entries of {cameraId|view, targetIds:[...], clipId?, frame?, animated?, deliberateCrop?}; at most 3 distinct cameras/preset views and 16 distinct targetIds per view; clipId requires frame; animated requires cameraId plus clipId and frame; deliberateCrop flags clipped targets in that check as intentional.";

const ALLOWED_FIELDS: [&str; 17] = [
    "baseRevision",
    "includePreview",
    "views",
    "gapTolerance",
    "nearGap",
    "target",
    "visibilityChecks",
    "focusIds",
    "detailPairs",
    "captureBaseline",
    "compareTo",
    "candidates",
    "protectedIds",
    "acceptedViews",
    "finishIntent",
    "reviewLimits",
    "affectedIds",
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

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
enum VisibilityCamera {
    CameraId(String),
    View(String),
}

impl VisibilityCamera {
    fn selector_key(&self) -> String {
        match self {
            Self::CameraId(id) => format!("camera:{id}"),
            Self::View(view) => format!("view:{view}"),
        }
    }

}

#[derive(Debug, Clone, PartialEq)]
struct VisibilityCheck {
    index: usize,
    camera: VisibilityCamera,
    target_ids: Vec<String>,
    clip_id: Option<String>,
    frame: Option<u64>,
    animated: bool,
    deliberate_crop: bool,
}

#[derive(Debug, Clone, PartialEq)]
struct VisibilityGroup {
    camera: VisibilityCamera,
    clip_id: Option<String>,
    frame: Option<u64>,
    animated: bool,
    target_ids: Vec<String>,
    deliberate_crop_targets: Vec<String>,
}

#[derive(Debug, Clone)]
struct TargetVisibility {
    visible_pixels: u64,
    silhouette_pixels: u64,
    visibility_ratio: Option<f64>,
    approximate: bool,
    composition: Option<Value>,
}

#[derive(Debug, Clone)]
struct GroupVisibility {
    sample_width: u64,
    sample_height: u64,
    caveats: Vec<String>,
    targets: HashMap<String, TargetVisibility>,
    camera_matrices: Option<Value>,
    timing: Option<Value>,
    seam: Option<Value>,
    masks_present: bool,
    composition_available: bool,
    appearance_lighting: Option<Value>,
}

#[derive(Debug, Clone, PartialEq)]
struct DetailPair {
    detail_id: String,
    support_id: String,
}

#[derive(Debug, Clone, PartialEq)]
struct ReviewLimits {
    max_review_rounds: u64,
    max_retries_per_finding: u64,
    max_findings: u64,
    explicit: bool,
}

impl Default for ReviewLimits {
    fn default() -> Self {
        Self {
            max_review_rounds: DEFAULT_MAX_REVIEW_ROUNDS,
            max_retries_per_finding: DEFAULT_MAX_RETRIES_PER_FINDING,
            max_findings: DEFAULT_MAX_REVIEW_FINDINGS,
            explicit: false,
        }
    }
}

impl ReviewLimits {
    fn to_json(&self) -> Value {
        json!({
            "maxReviewRounds": self.max_review_rounds,
            "maxRetriesPerFinding": self.max_retries_per_finding,
            "maxFindings": self.max_findings,
            "source": if self.explicit { "request" } else { "defaults" },
            "scope": "existing mode C orchestration budgets; review_model never widens review or retry limits",
        })
    }
}

#[derive(Debug, Clone, PartialEq)]
struct ReviewRequest {
    base_revision: u64,
    include_preview: bool,
    views: Option<Vec<String>>,
    gap_tolerance: f64,
    near_gap: f64,
    target: Option<ReviewTarget>,
    visibility_checks: Option<Vec<VisibilityCheck>>,
    focus_ids: Vec<String>,
    detail_pairs: Vec<DetailPair>,
    capture_baseline: bool,
    compare_to: Option<String>,
    candidates: Option<Vec<compact_render_preview::CandidateBatchPlan>>,
    protected_ids: Vec<String>,
    accepted_views: Option<Vec<String>>,
    finish_intent: Option<String>,
    review_limits: ReviewLimits,
    affected_ids: Vec<String>,
}

const FOCUS_GUIDANCE: &str = "Supply focusIds as 1-16 distinct stored part id strings read before general sampling; unknown or group ids reject.";
const DETAIL_PAIR_GUIDANCE: &str = "Supply detailPairs as 1-16 objects {detailId,supportId} naming distinct stored part ids.";

fn parse_focus_ids(value: Option<&Value>) -> Result<Vec<String>, ToolArgumentError> {
    let Some(value) = value else {
        return Ok(Vec::new());
    };
    let Some(entries) = value.as_array() else {
        return Err(argument_error(
            "focusIds",
            format!(
                "review_model.focusIds must be an array of 1 to {MAX_FOCUS_IDS} distinct stored part id strings (offending path: focusIds)."
            ),
            FOCUS_GUIDANCE,
        ));
    };
    if entries.is_empty() || entries.len() > MAX_FOCUS_IDS {
        return Err(argument_error(
            "focusIds",
            format!(
                "review_model.focusIds must contain 1 to {MAX_FOCUS_IDS} distinct stored part id strings (offending path: focusIds)."
            ),
            FOCUS_GUIDANCE,
        ));
    }
    let mut ids: Vec<String> = Vec::with_capacity(entries.len());
    for (index, entry) in entries.iter().enumerate() {
        let Some(id) = entry.as_str().filter(|id| !id.trim().is_empty()) else {
            return Err(argument_error(
                "focusIds",
                format!(
                    "review_model.focusIds[{index}] must be a non-blank stored part id string (offending path: focusIds[{index}])."
                ),
                FOCUS_GUIDANCE,
            ));
        };
        if ids.iter().any(|existing| existing == id) {
            return Err(argument_error(
                "focusIds",
                format!(
                    "review_model.focusIds must name distinct ids; \"{id}\" is repeated (offending path: focusIds[{index}])."
                ),
                FOCUS_GUIDANCE,
            ));
        }
        ids.push(id.to_owned());
    }
    Ok(ids)
}

fn parse_detail_pairs(value: Option<&Value>) -> Result<Vec<DetailPair>, ToolArgumentError> {
    let Some(value) = value else {
        return Ok(Vec::new());
    };
    let Some(entries) = value.as_array() else {
        return Err(argument_error(
            "detailPairs",
            format!(
                "review_model.detailPairs must be an array of 1 to {MAX_DETAIL_PAIRS} {{detailId,supportId}} objects (offending path: detailPairs)."
            ),
            DETAIL_PAIR_GUIDANCE,
        ));
    };
    if entries.is_empty() || entries.len() > MAX_DETAIL_PAIRS {
        return Err(argument_error(
            "detailPairs",
            format!(
                "review_model.detailPairs must contain 1 to {MAX_DETAIL_PAIRS} {{detailId,supportId}} objects (offending path: detailPairs)."
            ),
            DETAIL_PAIR_GUIDANCE,
        ));
    }
    let mut pairs: Vec<DetailPair> = Vec::with_capacity(entries.len());
    for (index, entry) in entries.iter().enumerate() {
        let Some(object) = entry.as_object() else {
            return Err(argument_error(
                "detailPairs",
                format!(
                    "review_model.detailPairs[{index}] must be an object {{detailId,supportId}} (offending path: detailPairs[{index}])."
                ),
                DETAIL_PAIR_GUIDANCE,
            ));
        };
        if let Some(key) = object
            .keys()
            .find(|key| !matches!(key.as_str(), "detailId" | "supportId"))
        {
            return Err(argument_error(
                "detailPairs",
                format!(
                    "review_model.detailPairs[{index}] does not accept unknown field \"{key}\" (offending path: detailPairs[{index}]). Allowed fields: detailId, supportId."
                ),
                DETAIL_PAIR_GUIDANCE,
            ));
        }
        let field = |name: &str| -> Result<String, ToolArgumentError> {
            let Some(id) = object
                .get(name)
                .and_then(Value::as_str)
                .filter(|id| !id.trim().is_empty())
            else {
                return Err(argument_error(
                    "detailPairs",
                    format!(
                        "review_model.detailPairs[{index}].{name} must be a non-blank stored part id string (offending path: detailPairs[{index}].{name})."
                    ),
                    DETAIL_PAIR_GUIDANCE,
                ));
            };
            Ok(id.to_owned())
        };
        let detail_id = field("detailId")?;
        let support_id = field("supportId")?;
        if detail_id == support_id {
            return Err(argument_error(
                "detailPairs",
                format!(
                    "review_model.detailPairs[{index}].supportId must differ from detailId (offending path: detailPairs[{index}].supportId)."
                ),
                DETAIL_PAIR_GUIDANCE,
            ));
        }
        if pairs.iter().any(|pair| {
            pair.detail_id == detail_id && pair.support_id == support_id
        }) {
            return Err(argument_error(
                "detailPairs",
                format!(
                    "review_model.detailPairs[{index}] repeats detail pair {detail_id} -> {support_id} (offending path: detailPairs[{index}])."
                ),
                DETAIL_PAIR_GUIDANCE,
            ));
        }
        pairs.push(DetailPair {
            detail_id,
            support_id,
        });
    }
    Ok(pairs)
}

fn visibility_error(message: impl Into<String>) -> ToolArgumentError {
    ToolArgumentError {
        path: "visibilityChecks",
        message: message.into(),
        guidance: VISIBILITY_GUIDANCE.to_owned(),
    }
}

fn parse_visibility_checks(
    value: Option<&Value>,
) -> Result<Option<Vec<VisibilityCheck>>, ToolArgumentError> {
    let Some(value) = value else {
        return Ok(None);
    };
    let Some(entries) = value.as_array() else {
        return Err(visibility_error(format!(
            "review_model.visibilityChecks must be an array of 1 to {MAX_VISIBILITY_CHECKS} check objects (offending path: visibilityChecks)."
        )));
    };
    if entries.is_empty() || entries.len() > MAX_VISIBILITY_CHECKS {
        return Err(visibility_error(format!(
            "review_model.visibilityChecks must contain 1 to {MAX_VISIBILITY_CHECKS} check objects (offending path: visibilityChecks)."
        )));
    }
    let mut checks: Vec<VisibilityCheck> = Vec::with_capacity(entries.len());
    let mut view_identities: Vec<VisibilityCamera> = Vec::new();
    let mut ids_by_view: Vec<Vec<String>> = Vec::new();
    for (index, entry) in entries.iter().enumerate() {
        let Some(object) = entry.as_object() else {
            return Err(visibility_error(format!(
                "review_model.visibilityChecks[{index}] must be an object (offending path: visibilityChecks[{index}])."
            )));
        };
        if let Some(key) = object.keys().find(|key| {
            !matches!(
                key.as_str(),
                "cameraId" | "view" | "targetIds" | "clipId" | "frame" | "animated" | "deliberateCrop"
            )
        }) {
            return Err(visibility_error(format!(
                "review_model.visibilityChecks[{index}] does not accept unknown field \"{key}\" (offending path: visibilityChecks[{index}]). Allowed fields: cameraId, view, targetIds, clipId, frame, animated, deliberateCrop."
            )));
        }
        let camera = match (object.get("cameraId"), object.get("view")) {
            (Some(camera_id), None) => {
                let Some(id) = camera_id.as_str().filter(|id| !id.trim().is_empty()) else {
                    return Err(visibility_error(format!(
                        "review_model.visibilityChecks[{index}].cameraId must be a non-blank saved camera id (offending path: visibilityChecks[{index}].cameraId)."
                    )));
                };
                VisibilityCamera::CameraId(id.to_owned())
            }
            (None, Some(view)) => {
                let Some(name) = view.as_str() else {
                    return Err(visibility_error(format!(
                        "review_model.visibilityChecks[{index}].view must be a preset view name (offending path: visibilityChecks[{index}].view). Allowed: {}.",
                        VISIBILITY_PRESETS.join(", ")
                    )));
                };
                if !VISIBILITY_PRESETS.contains(&name) {
                    return Err(visibility_error(format!(
                        "review_model.visibilityChecks[{index}].view must be a preset view name (offending path: visibilityChecks[{index}].view). Allowed: {}.",
                        VISIBILITY_PRESETS.join(", ")
                    )));
                }
                VisibilityCamera::View(name.to_owned())
            }
            (Some(_), Some(_)) => {
                return Err(visibility_error(format!(
                    "review_model.visibilityChecks[{index}] must supply exactly one of cameraId or view (offending path: visibilityChecks[{index}])."
                )))
            }
            (None, None) => {
                return Err(visibility_error(format!(
                    "review_model.visibilityChecks[{index}] must supply exactly one of cameraId or view (offending path: visibilityChecks[{index}])."
                )))
            }
        };
        let target_ids = match object.get("targetIds") {
            Some(Value::Array(ids))
                if (1..=MAX_VISIBILITY_TARGETS_PER_VIEW).contains(&ids.len()) =>
            {
                let mut resolved: Vec<String> = Vec::with_capacity(ids.len());
                for id in ids {
                    let Some(id) = id.as_str().filter(|id| !id.trim().is_empty()) else {
                        return Err(visibility_error(format!(
                            "review_model.visibilityChecks[{index}].targetIds entries must be non-blank stored part/group id strings (offending path: visibilityChecks[{index}].targetIds)."
                        )));
                    };
                    if resolved.iter().any(|existing| existing == id) {
                        return Err(visibility_error(format!(
                            "review_model.visibilityChecks[{index}].targetIds must name distinct ids; \"{id}\" is repeated (offending path: visibilityChecks[{index}].targetIds)."
                        )));
                    }
                    resolved.push(id.to_owned());
                }
                resolved
            }
            _ => {
                return Err(visibility_error(format!(
                    "review_model.visibilityChecks[{index}].targetIds must contain 1 to {MAX_VISIBILITY_TARGETS_PER_VIEW} distinct stored part/group id strings (offending path: visibilityChecks[{index}].targetIds)."
                )))
            }
        };
        let clip_id = match object.get("clipId") {
            None => None,
            Some(value) => {
                let Some(clip_id) = value.as_str().filter(|id| !id.trim().is_empty()) else {
                    return Err(visibility_error(format!(
                        "review_model.visibilityChecks[{index}].clipId must be a non-blank clip id (offending path: visibilityChecks[{index}].clipId)."
                    )));
                };
                Some(clip_id.to_owned())
            }
        };
        let frame = match object.get("frame") {
            None => None,
            Some(value) => {
                let valid = value
                    .as_u64()
                    .filter(|frame| *frame <= 9_007_199_254_740_991);
                let Some(frame) = valid else {
                    return Err(visibility_error(format!(
                        "review_model.visibilityChecks[{index}].frame must be a non-negative safe-integer frame number (offending path: visibilityChecks[{index}].frame)."
                    )));
                };
                Some(frame)
            }
        };
        if clip_id.is_some() && frame.is_none() {
            return Err(visibility_error(format!(
                "review_model.visibilityChecks[{index}].clipId requires frame (offending path: visibilityChecks[{index}].clipId)."
            )));
        }
        let animated = match object.get("animated") {
            None => false,
            Some(value) => {
                let Some(flag) = value.as_bool() else {
                    return Err(visibility_error(format!(
                        "review_model.visibilityChecks[{index}].animated must be a boolean (offending path: visibilityChecks[{index}].animated)."
                    )));
                };
                if flag
                    && (matches!(camera, VisibilityCamera::View(_))
                        || clip_id.is_none()
                        || frame.is_none())
                {
                    return Err(visibility_error(format!(
                        "review_model.visibilityChecks[{index}].animated requires a saved cameraId plus clipId and frame (offending path: visibilityChecks[{index}].animated)."
                    )));
                }
                flag
            }
        };
        let deliberate_crop = match object.get("deliberateCrop") {
            None => false,
            Some(value) => {
                let Some(flag) = value.as_bool() else {
                    return Err(visibility_error(format!(
                        "review_model.visibilityChecks[{index}].deliberateCrop must be a boolean (offending path: visibilityChecks[{index}].deliberateCrop)."
                    )));
                };
                flag
            }
        };
        if !view_identities.contains(&camera) {
            if view_identities.len() >= MAX_VISIBILITY_VIEWS {
                return Err(visibility_error(format!(
                    "review_model.visibilityChecks may name at most {MAX_VISIBILITY_VIEWS} distinct cameras or preset views (offending path: visibilityChecks[{index}])."
                )));
            }
            view_identities.push(camera.clone());
            ids_by_view.push(Vec::new());
        }
        let view_slot = view_identities
            .iter()
            .position(|existing| existing == &camera)
            .expect("view identity inserted above");
        for id in &target_ids {
            if !ids_by_view[view_slot].iter().any(|existing| existing == id) {
                ids_by_view[view_slot].push(id.clone());
            }
        }
        if ids_by_view[view_slot].len() > MAX_VISIBILITY_TARGETS_PER_VIEW {
            return Err(visibility_error(format!(
                "review_model.visibilityChecks may name at most {MAX_VISIBILITY_TARGETS_PER_VIEW} distinct targetIds per camera or preset view (offending path: visibilityChecks[{index}].targetIds)."
            )));
        }
        checks.push(VisibilityCheck {
            index,
            camera,
            target_ids,
            clip_id,
            frame,
            animated,
            deliberate_crop,
        });
    }
    Ok(Some(checks))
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

fn parse_string_list_field(
    value: Option<&Value>,
    field: &'static str,
    min: usize,
    max: usize,
    item_description: &'static str,
    guidance: &'static str,
) -> Result<Option<Vec<String>>, ToolArgumentError> {
    let Some(value) = value else {
        return Ok(None);
    };
    let Some(entries) = value.as_array() else {
        return Err(argument_error(
            field,
            format!(
                "review_model.{field} must be an array of {min} to {max} {item_description} (offending path: {field})."
            ),
            guidance,
        ));
    };
    if entries.len() < min || entries.len() > max {
        return Err(argument_error(
            field,
            format!(
                "review_model.{field} must contain {min} to {max} {item_description} (offending path: {field})."
            ),
            guidance,
        ));
    }
    let mut result: Vec<String> = Vec::with_capacity(entries.len());
    for (index, entry) in entries.iter().enumerate() {
        let Some(id) = entry
            .as_str()
            .filter(|id| !id.trim().is_empty() && id.len() <= 128)
        else {
            return Err(argument_error(
                field,
                format!(
                    "review_model.{field}[{index}] must be a non-blank {item_description} string of at most 128 bytes (offending path: {field}[{index}])."
                ),
                guidance,
            ));
        };
        if result.iter().any(|existing| existing == id) {
            return Err(argument_error(
                field,
                format!(
                    "review_model.{field} must name distinct values; \"{id}\" is repeated (offending path: {field}[{index}])."
                ),
                guidance,
            ));
        }
        result.push(id.to_owned());
    }
    Ok(Some(result))
}

fn parse_finish_intent(
    value: Option<&Value>,
) -> Result<Option<String>, ToolArgumentError> {
    let Some(value) = value else {
        return Ok(None);
    };
    let Some(intent) = value.as_str().filter(|text| {
        !text.trim().is_empty()
            && text.len() <= MAX_FINISH_INTENT_BYTES
            && text
                .chars()
                .all(|ch| ch == '\n' || ch == '\r' || ch == '\t' || !ch.is_control())
    }) else {
        return Err(argument_error(
            "finishIntent",
            format!(
                "review_model.finishIntent must be a non-blank string of at most {MAX_FINISH_INTENT_BYTES} bytes without control characters (offending path: finishIntent)."
            ),
            "Supply the brief's intended surface finish (for example \"matte neutral blockout; titanium hull and graphite trim reserved for surface\") or omit it.",
        ));
    };
    Ok(Some(intent.to_owned()))
}

fn parse_review_limits(
    value: Option<&Value>,
) -> Result<ReviewLimits, ToolArgumentError> {
    let Some(value) = value else {
        return Ok(ReviewLimits::default());
    };
    let Some(object) = value.as_object() else {
        return Err(argument_error(
            "reviewLimits",
            "review_model.reviewLimits must be an object with optional maxReviewRounds, maxRetriesPerFinding and maxFindings (offending path: reviewLimits).",
            "Omit reviewLimits for defaults maxReviewRounds 3, maxRetriesPerFinding 2, maxFindings 16; values may only narrow existing mode C bounds.",
        ));
    };
    if let Some(key) = object.keys().find(|key| {
        !matches!(
            key.as_str(),
            "maxReviewRounds" | "maxRetriesPerFinding" | "maxFindings"
        )
    }) {
        return Err(argument_error(
            "reviewLimits",
            format!(
                "review_model.reviewLimits does not accept unknown field \"{key}\" (offending path: reviewLimits). Allowed fields: maxReviewRounds, maxRetriesPerFinding, maxFindings."
            ),
            "Omit reviewLimits for defaults maxReviewRounds 3, maxRetriesPerFinding 2, maxFindings 16; values may only narrow existing mode C bounds.",
        ));
    }
    if object.is_empty() {
        return Err(argument_error(
            "reviewLimits",
            "review_model.reviewLimits must include at least one of maxReviewRounds, maxRetriesPerFinding or maxFindings when supplied (offending path: reviewLimits).",
            "Omit reviewLimits for defaults maxReviewRounds 3, maxRetriesPerFinding 2, maxFindings 16; values may only narrow existing mode C bounds.",
        ));
    }
    let mut limits = ReviewLimits {
        explicit: true,
        ..ReviewLimits::default()
    };
    let read_limit = |field: &'static str, min: u64, max: u64| -> Result<Option<u64>, ToolArgumentError> {
        let Some(raw) = object.get(field) else {
            return Ok(None);
        };
        let Some(number) = raw.as_u64().filter(|value| (min..=max).contains(value)) else {
            return Err(argument_error(
                "reviewLimits",
                format!(
                    "review_model.reviewLimits.{field} must be an integer from {min} to {max} (offending path: reviewLimits.{field})."
                ),
                "Limits use the existing mode C bounds: maxReviewRounds 1-8, maxRetriesPerFinding 0-4, maxFindings 1-16; never wider than configured budgets.",
            ));
        };
        Ok(Some(number))
    };
    if let Some(number) = read_limit("maxReviewRounds", 1, MAX_MODE_C_REVIEW_ROUNDS)? {
        limits.max_review_rounds = number;
    }
    if let Some(number) = read_limit(
        "maxRetriesPerFinding",
        0,
        MAX_MODE_C_FINDING_RETRIES,
    )? {
        limits.max_retries_per_finding = number;
    }
    if let Some(number) = read_limit("maxFindings", 1, MAX_REVIEW_FINDINGS_PER_ROUND)? {
        limits.max_findings = number;
    }
    Ok(limits)
}

impl ReviewRequest {
    fn parse(
        arguments: &JsonObject,
        role: Option<crate::specialist::SpecialistRole>,
    ) -> Result<Self, ToolArgumentError> {
        if let Some(key) = arguments
            .keys()
            .find(|key| !ALLOWED_FIELDS.contains(&key.as_str()))
        {
            let _ = key;
            return Err(argument_error(
                "arguments",
                "review_model does not accept unknown fields (offending path: arguments). Allowed fields: baseRevision, includePreview, views, gapTolerance, nearGap, target, visibilityChecks, focusIds, detailPairs, captureBaseline, compareTo, candidates, protectedIds, acceptedViews, finishIntent, reviewLimits, affectedIds.",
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
        let candidates = compact_render_preview::parse_candidate_batches(
            arguments.get("candidates"),
            base_revision,
            role,
        )?;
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
        if views.is_some() && !include_preview && candidates.is_none() {
            return Err(argument_error(
                "views",
                "review_model.views requires includePreview:true (or candidates for a candidate comparison) (offending path: views).",
                "Set includePreview:true to render views, pass candidates for a candidate comparison, or omit views for a text-only review.",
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
        let visibility_checks = parse_visibility_checks(arguments.get("visibilityChecks"))?;
        let focus_ids = parse_focus_ids(arguments.get("focusIds"))?;
        let detail_pairs = parse_detail_pairs(arguments.get("detailPairs"))?;
        let capture_baseline = match arguments.get("captureBaseline") {
            None => false,
            Some(Value::Bool(value)) => *value,
            Some(_) => {
                return Err(argument_error(
                    "captureBaseline",
                    "review_model.captureBaseline must be a boolean (offending path: captureBaseline).",
                    BASELINE_GUIDANCE,
                ));
            }
        };
        let compare_to = match arguments.get("compareTo") {
            None => None,
            Some(Value::String(handle))
                if !handle.trim().is_empty() && handle.len() <= 256 =>
            {
                Some(handle.clone())
            }
            Some(_) => {
                return Err(argument_error(
                    "compareTo",
                    "review_model.compareTo must be a non-empty opaque baselineId string returned by captureBaseline:true (offending path: compareTo).",
                    BASELINE_GUIDANCE,
                ));
            }
        };
        if capture_baseline && compare_to.is_some() {
            return Err(argument_error(
                "compareTo",
                "review_model.compareTo and captureBaseline are mutually exclusive (offending path: compareTo).",
                "Capture a fresh baseline in one call with captureBaseline:true, then compare in a later call with compareTo:\"<baselineId>\" and the current baseRevision.",
            ));
        }
        if capture_baseline {
            let Some(checks) = &visibility_checks else {
                return Err(argument_error(
                    "captureBaseline",
                    "review_model.captureBaseline requires visibilityChecks naming 1-3 fixed views with 1-16 stored targetIds per view (offending path: captureBaseline).",
                    BASELINE_GUIDANCE,
                ));
            };
            let mut view_keys: Vec<(VisibilityCamera, Option<String>, Option<u64>)> = Vec::new();
            for check in checks {
                let key = (
                    check.camera.clone(),
                    check.clip_id.clone(),
                    check.frame,
                );
                if !view_keys.contains(&key) {
                    if view_keys.len() >= MAX_BASELINE_VIEWS {
                        return Err(argument_error(
                            "captureBaseline",
                            format!(
                                "review_model.captureBaseline accepts 1 to {MAX_BASELINE_VIEWS} fixed views (distinct camera/view + clip/frame poses); this scope names {} (offending path: captureBaseline).",
                                view_keys.len() + 1
                            ),
                            BASELINE_GUIDANCE,
                        ));
                    }
                    view_keys.push(key);
                }
            }
        }
        let protected_ids = parse_string_list_field(
            arguments.get("protectedIds"),
            "protectedIds",
            1,
            MAX_PROTECTED_IDS,
            "stored part/group id string",
            "Supply protectedIds as 1-16 distinct stored part/group ids from the brief to carry into handoff, or omit them.",
        )?
        .unwrap_or_default();
        let accepted_views = parse_string_list_field(
            arguments.get("acceptedViews"),
            "acceptedViews",
            1,
            MAX_ACCEPTED_VIEWS,
            "accepted view or saved camera id string",
            "Supply acceptedViews as 1-9 distinct brief view ids, view presets or saved camera ids to carry into handoff, or omit them to derive them from views/visibilityChecks/baseline.",
        )?;
        let finish_intent = parse_finish_intent(arguments.get("finishIntent"))?;
        let review_limits = parse_review_limits(arguments.get("reviewLimits"))?;
        let affected_ids = parse_string_list_field(
            arguments.get("affectedIds"),
            "affectedIds",
            1,
            MAX_AFFECTED_IDS,
            "stored part/group id string",
            "Supply affectedIds as 1-12 distinct stored ids changed by a structural edit to scope neighbor review, or omit them to derive affected ids from baselineComparison findings.",
        )?
        .unwrap_or_default();
        Ok(Self {
            base_revision,
            include_preview,
            views,
            gap_tolerance,
            near_gap,
            target,
            visibility_checks,
            focus_ids,
            detail_pairs,
            capture_baseline,
            compare_to,
            candidates,
            protected_ids,
            accepted_views,
            finish_intent,
            review_limits,
            affected_ids,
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

fn surface_incompatible() -> CallToolResult {
    incompatible("The Modler app returned an incomplete review surface evidence row.")
}

fn surface_object_field<'a>(
    object: &'a Map<String, Value>,
    field: &str,
) -> Result<&'a Map<String, Value>, CallToolResult> {
    object
        .get(field)
        .and_then(Value::as_object)
        .ok_or_else(surface_incompatible)
}

fn surface_number(
    object: &Map<String, Value>,
    field: &str,
) -> Result<f64, CallToolResult> {
    object
        .get(field)
        .and_then(Value::as_f64)
        .filter(|number| number.is_finite())
        .ok_or_else(surface_incompatible)
}

fn surface_u64(object: &Map<String, Value>, field: &str) -> Result<u64, CallToolResult> {
    object
        .get(field)
        .and_then(Value::as_u64)
        .ok_or_else(surface_incompatible)
}

fn surface_bool(object: &Map<String, Value>, field: &str) -> Result<bool, CallToolResult> {
    object
        .get(field)
        .and_then(Value::as_bool)
        .ok_or_else(surface_incompatible)
}

fn validate_surface_span(value: Option<&Value>) -> Result<Value, CallToolResult> {
    let span = value.and_then(Value::as_object).ok_or_else(surface_incompatible)?;
    for axis in ["u", "v"] {
        let pair = span
            .get(axis)
            .and_then(Value::as_array)
            .filter(|entries| {
                entries.len() == 2
                    && entries.iter().all(|entry| {
                        entry.as_f64().is_some_and(f64::is_finite)
                    })
            })
            .ok_or_else(surface_incompatible)?;
        let _ = pair;
    }
    Ok(Value::Object(span.clone()))
}

fn validate_surface_vec3(value: Option<&Value>) -> Result<Value, CallToolResult> {
    let object = value.and_then(Value::as_object).ok_or_else(surface_incompatible)?;
    let _ = vec3_parts(Some(&Value::Object(object.clone())))?;
    Ok(Value::Object(object.clone()))
}

fn project_surface_evidence(
    value: &Value,
    request: &ReviewRequest,
) -> Result<Value, CallToolResult> {
    let object = value.as_object().ok_or_else(surface_incompatible)?;
    if object.get("pose").and_then(Value::as_str) != Some("rest") {
        return Err(surface_incompatible());
    }
    let tolerance = surface_number(object, "tolerance")?;
    let angle_tolerance = surface_number(object, "angleToleranceDegrees")?;
    let pairs = object
        .get("detailPairs")
        .and_then(Value::as_array)
        .ok_or_else(surface_incompatible)?;
    if pairs.len() != request.detail_pairs.len() {
        return Err(surface_incompatible());
    }
    let mut projected_pairs: Vec<Value> = Vec::with_capacity(pairs.len());
    for (index, row) in pairs.iter().enumerate() {
        let row_object = row.as_object().ok_or_else(surface_incompatible)?;
        let detail_id = string_id(row, "detailId")?;
        let support_id = string_id(row, "supportId")?;
        let expected = &request.detail_pairs[index];
        if detail_id != expected.detail_id || support_id != expected.support_id {
            return Err(surface_incompatible());
        }
        let status = row_object
            .get("status")
            .and_then(Value::as_str)
            .filter(|status| {
                matches!(*status, "measured" | "no-support-face" | "unmeasurable")
            })
            .ok_or_else(surface_incompatible)?;
        let mut projected = Map::new();
        projected.insert("detailId".to_owned(), json!(detail_id));
        projected.insert("supportId".to_owned(), json!(support_id));
        projected.insert("status".to_owned(), json!(status));
        projected.insert(
            "reason".to_owned(),
            row_object.get("reason").cloned().unwrap_or(Value::Null),
        );
        if status == "measured" {
            let _ = string_id(row, "supportFaceId")?;
            let normal = validate_surface_vec3(row_object.get("supportNormal"))?;
            let _ = surface_number(row_object, "supportPlaneOffset")?;
            let detail_span = validate_surface_span(row_object.get("detailSpan"))?;
            let support_span = validate_surface_span(row_object.get("supportSpan"))?;
            let overhang = surface_object_field(row_object, "overhang")?;
            let _ = surface_number(overhang, "u")?;
            let _ = surface_number(overhang, "v")?;
            let _ = surface_number(overhang, "max")?;
            let sides = surface_object_field(overhang, "sides")?;
            for field in ["uMin", "uMax", "vMin", "vMax"] {
                let _ = surface_number(sides, field)?;
            }
            let plane_distance =
                surface_object_field(row_object, "detailPlaneDistance")?;
            let _ = surface_number(plane_distance, "min")?;
            let _ = surface_number(plane_distance, "max")?;
            let _ = surface_bool(row_object, "withinSupport")?;
            let _ = surface_number(row_object, "tolerance")?;
            let _ = surface_u64(row_object, "detailVertexCount")?;
            let _ = surface_u64(row_object, "supportVertexCount")?;
            if let Some(value) = row_object.get("facesTruncated") {
                if !value.is_boolean() {
                    return Err(surface_incompatible());
                }
            }
            projected.insert(
                "supportFaceId".to_owned(),
                row_object.get("supportFaceId").cloned().unwrap_or(Value::Null),
            );
            projected.insert("supportNormal".to_owned(), normal);
            projected.insert(
                "supportPlaneOffset".to_owned(),
                json!(surface_number(row_object, "supportPlaneOffset")?),
            );
            projected.insert("detailSpan".to_owned(), detail_span);
            projected.insert("supportSpan".to_owned(), support_span);
            projected.insert(
                "overhang".to_owned(),
                row_object.get("overhang").cloned().unwrap_or(Value::Null),
            );
            projected.insert(
                "detailPlaneDistance".to_owned(),
                row_object
                    .get("detailPlaneDistance")
                    .cloned()
                    .unwrap_or(Value::Null),
            );
            projected.insert(
                "withinSupport".to_owned(),
                json!(surface_bool(row_object, "withinSupport")?),
            );
            projected.insert(
                "tolerance".to_owned(),
                json!(surface_number(row_object, "tolerance")?),
            );
            for field in ["detailVertexCount", "supportVertexCount"] {
                projected.insert(
                    field.to_owned(),
                    json!(surface_u64(row_object, field)?),
                );
            }
            projected.insert(
                "facesTruncated".to_owned(),
                row_object
                    .get("facesTruncated")
                    .cloned()
                    .unwrap_or(json!(false)),
            );
        } else {
            for field in [
                "supportFaceId",
                "supportNormal",
                "supportPlaneOffset",
                "detailSpan",
                "supportSpan",
                "overhang",
                "detailPlaneDistance",
                "withinSupport",
                "tolerance",
                "detailVertexCount",
                "supportVertexCount",
                "facesTruncated",
            ] {
                if let Some(field_value) = row_object.get(field) {
                    projected.insert(field.to_owned(), field_value.clone());
                }
            }
        }
        projected_pairs.push(Value::Object(projected));
    }

    let coplanar = surface_object_field(object, "coplanar")?;
    let candidates_raw = coplanar
        .get("candidates")
        .and_then(Value::as_array)
        .ok_or_else(surface_incompatible)?;
    let mut candidates: Vec<Value> = Vec::with_capacity(candidates_raw.len());
    for row in candidates_raw {
        let row_object = row.as_object().ok_or_else(surface_incompatible)?;
        let part_ids = row_object
            .get("partIds")
            .and_then(Value::as_array)
            .filter(|ids| ids.len() == 2 && ids.iter().all(Value::is_string))
            .cloned()
            .ok_or_else(surface_incompatible)?;
        let face_ids = row_object
            .get("faceIds")
            .and_then(Value::as_array)
            .filter(|ids| ids.len() == 2 && ids.iter().all(Value::is_string))
            .cloned()
            .ok_or_else(surface_incompatible)?;
        let mut projected = Map::new();
        projected.insert("partIds".to_owned(), Value::Array(part_ids));
        projected.insert("faceIds".to_owned(), Value::Array(face_ids));
        for field in [
            "normalAngleDegrees",
            "parallelDeviationDegrees",
            "planeDistance",
            "overlapArea",
            "tolerance",
            "angleToleranceDegrees",
        ] {
            projected.insert(
                field.to_owned(),
                json!(surface_number(row_object, field)?),
            );
        }
        projected.insert("candidate".to_owned(), json!(true));
        projected.insert("defectClaim".to_owned(), json!(false));
        candidates.push(Value::Object(projected));
    }
    let _ = surface_u64(coplanar, "totalCandidateCount")?;
    let _ = surface_bool(coplanar, "candidatesTruncated")?;
    let _ = surface_u64(coplanar, "maxCandidates")?;
    let mut projected_coplanar = Map::new();
    projected_coplanar.insert("candidates".to_owned(), Value::Array(candidates));
    for field in [
        "totalCandidateCount",
        "candidatesTruncated",
        "maxCandidates",
    ] {
        projected_coplanar.insert(
            field.to_owned(),
            coplanar.get(field).cloned().unwrap_or(Value::Null),
        );
    }

    let search = surface_object_field(object, "search")?;
    for field in ["partsScanned", "facesScanned", "maxFacesPerPart", "facePairsChecked", "facePairBudget"] {
        let _ = surface_u64(search, field)?;
    }
    let _ = surface_bool(search, "truncated")?;
    match search.get("incompleteReason") {
        None | Some(Value::Null) => {}
        Some(Value::String(reason))
            if matches!(reason.as_str(), "face-pair-budget" | "face-limit") => {}
        Some(_) => return Err(surface_incompatible()),
    }
    let truncated_ids = search
        .get("truncatedFacePartIds")
        .and_then(Value::as_array)
        .filter(|ids| ids.iter().all(Value::is_string))
        .cloned()
        .ok_or_else(surface_incompatible)?;
    let mut projected_search = Map::new();
    for field in [
        "partsScanned",
        "facesScanned",
        "maxFacesPerPart",
        "facePairsChecked",
        "facePairBudget",
        "truncated",
        "incompleteReason",
    ] {
        projected_search.insert(
            field.to_owned(),
            search.get(field).cloned().unwrap_or(Value::Null),
        );
    }
    projected_search.insert(
        "truncatedFacePartIds".to_owned(),
        Value::Array(truncated_ids),
    );

    Ok(json!({
        "pose": "rest",
        "tolerance": tolerance,
        "angleToleranceDegrees": angle_tolerance,
        "detailPairs": Value::Array(projected_pairs),
        "coplanar": Value::Object(projected_coplanar),
        "search": Value::Object(projected_search),
    }))
}

fn spatial_world_bounds(
    response: &Value,
) -> Result<Option<([f64; 3], [f64; 3])>, CallToolResult> {
    match response.get("bounds") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Object(bounds)) => {
            let world = bounds
                .get("world")
                .and_then(Value::as_object)
                .ok_or_else(|| incompatible("The Modler app returned incomplete mesh bounds."))?;
            let min = vec3_parts(world.get("min"))?;
            let max = vec3_parts(world.get("max"))?;
            if (0..3).any(|axis| {
                !(max[axis] - min[axis]).is_finite() || max[axis] < min[axis]
            }) {
                return Err(incompatible(
                    "The Modler app returned incomplete mesh bounds.",
                ));
            }
            Ok(Some((min, max)))
        }
        Some(_) => Err(incompatible(
            "The Modler app returned an unexpected bounds record.",
        )),
    }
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

fn render_camera_matrices(render_value: &Value) -> Option<Value> {
    let matrix = |field: &str| -> Option<Vec<Value>> {
        let entries = render_value.get(field)?.as_array()?;
        if entries.len() != 16
            || !entries
                .iter()
                .all(|entry| entry.as_f64().is_some_and(f64::is_finite))
        {
            return None;
        }
        Some(entries.clone())
    };
    let view_matrix = matrix("viewMatrix")?;
    let projection_matrix = matrix("projectionMatrix")?;
    let mut matrices = Map::new();
    matrices.insert("viewMatrix".to_owned(), Value::Array(view_matrix));
    matrices.insert("projectionMatrix".to_owned(), Value::Array(projection_matrix));
    for field in ["renderHeadingDegrees", "rasterProjection", "framing", "fixedCamera", "camera"] {
        if let Some(value) = render_value.get(field).filter(|value| !value.is_null()) {
            matrices.insert(field.to_owned(), value.clone());
        }
    }
    if let Some(camera_id) = render_value.get("cameraId").and_then(Value::as_str) {
        matrices.insert("cameraId".to_owned(), json!(camera_id));
    }
    if let Some(pivot) = render_value.get("rasterPivot").filter(|value| value.is_object()) {
        matrices.insert("pivot".to_owned(), pivot.clone());
    }
    if let Some(angle) = render_value
        .get("rasterAngleDegrees")
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite())
    {
        matrices.insert("angleDegrees".to_owned(), json!(angle));
    }
    if let Some(animated) = render_value.get("animatedCamera").filter(|value| value.is_object()) {
        matrices.insert("animatedCamera".to_owned(), animated.clone());
    }
    Some(Value::Object(matrices))
}

fn project_visibility_measurement(
    render_value: &Value,
    target_ids: &[String],
) -> Result<GroupVisibility, CallToolResult> {
    let visible_pixels = render_value
        .get("visiblePixels")
        .and_then(Value::as_object)
        .ok_or_else(|| {
            incompatible(
                "The Modler app returned a visibility render without visiblePixels measurements.",
            )
        })?;
    let sample_width = visible_pixels
        .get("sampleWidth")
        .and_then(Value::as_u64)
        .filter(|width| *width > 0 && *width <= MAX_VISIBILITY_SAMPLE_DIMENSION)
        .ok_or_else(|| {
            incompatible("The Modler app returned incomplete visibility sample dimensions.")
        })?;
    let sample_height = visible_pixels
        .get("sampleHeight")
        .and_then(Value::as_u64)
        .filter(|height| *height > 0 && *height <= MAX_VISIBILITY_SAMPLE_DIMENSION)
        .ok_or_else(|| {
            incompatible("The Modler app returned incomplete visibility sample dimensions.")
        })?;
    let entries = visible_pixels
        .get("visibility")
        .and_then(Value::as_object)
        .ok_or_else(|| incompatible("The Modler app returned incomplete visibility rows."))?;
    let caveats = match visible_pixels.get("caveats") {
        None => Vec::new(),
        Some(Value::Array(caveats)) => {
            let mut result = Vec::new();
            for caveat in caveats {
                let Some(caveat) = caveat.as_str().filter(|caveat| !caveat.trim().is_empty()) else {
                    return Err(incompatible(
                        "The Modler app returned an unexpected visibility caveat row.",
                    ));
                };
                if !result.iter().any(|existing| existing == caveat) {
                    result.push(caveat.to_owned());
                }
            }
            result
        }
        Some(_) => {
            return Err(incompatible(
                "The Modler app returned an unexpected visibility caveat row.",
            ))
        }
    };
    let composition_targets = match visible_pixels.get("composition") {
        None | Some(Value::Null) => None,
        Some(composition) => {
            let object = composition.as_object().ok_or_else(|| {
                incompatible("The Modler app returned an unexpected composition evidence record.")
            })?;
            match object.get("targets") {
                None | Some(Value::Null) => None,
                Some(targets) if targets.is_object() => Some(targets),
                Some(_) => {
                    return Err(incompatible(
                        "The Modler app returned incomplete composition evidence targets.",
                    ))
                }
            }
        }
    };
    let masks_present = visible_pixels
        .get("masks")
        .and_then(Value::as_object)
        .is_some_and(|masks| {
            masks.get("encoding").and_then(Value::as_str) == Some("bits-base64")
                && masks
                    .get("scene")
                    .and_then(Value::as_str)
                    .is_some_and(|scene| !scene.is_empty())
        });
    let composition_available = composition_targets.is_some();
    let camera_matrices = render_camera_matrices(render_value);
    let mut targets = HashMap::new();
    for id in target_ids {
        let row = entries.get(id).and_then(Value::as_object).ok_or_else(|| {
            incompatible("The Modler app returned no visibility row for a requested target.")
        })?;
        let composition = composition_targets
            .and_then(|targets| targets.get(id))
            .map(|target| {
                if !target.is_object() {
                    return Err(incompatible(
                        "The Modler app returned an unexpected composition target row.",
                    ));
                }
                Ok(target.clone())
            })
            .transpose()?;
        let visible = row
            .get("visiblePixels")
            .and_then(Value::as_u64)
            .ok_or_else(|| incompatible("The Modler app returned incomplete visibility rows."))?;
        let silhouette = row
            .get("silhouettePixels")
            .and_then(Value::as_u64)
            .ok_or_else(|| incompatible("The Modler app returned incomplete visibility rows."))?;
        if visible > silhouette {
            return Err(incompatible(
                "The Modler app returned visibility counts above the target silhouette.",
            ));
        }
        let approximate = row
            .get("approximate")
            .and_then(Value::as_bool)
            .ok_or_else(|| incompatible("The Modler app returned incomplete visibility rows."))?;
        let ratio = match row.get("visibilityRatio") {
            Some(Value::Null) => {
                if silhouette != 0 {
                    return Err(incompatible(
                        "The Modler app returned a missing visibility ratio for a visible silhouette.",
                    ));
                }
                None
            }
            Some(value) => {
                let ratio = value
                    .as_f64()
                    .filter(|ratio| ratio.is_finite() && *ratio >= 0.0)
                    .ok_or_else(|| {
                        incompatible("The Modler app returned incomplete visibility rows.")
                    })?;
                if silhouette == 0 {
                    return Err(incompatible(
                        "The Modler app returned a visibility ratio for a zero silhouette.",
                    ));
                }
                Some(ratio)
            }
            None => {
                return Err(incompatible(
                    "The Modler app returned incomplete visibility rows.",
                ))
            }
        };
        targets.insert(
            id.clone(),
            TargetVisibility {
                visible_pixels: visible,
                silhouette_pixels: silhouette,
                visibility_ratio: ratio,
                approximate,
                composition,
            },
        );
    }
    Ok(GroupVisibility {
        sample_width,
        sample_height,
        caveats,
        targets,
        camera_matrices,
        timing: render_value.get("timing").filter(|value| value.is_object()).cloned(),
        seam: render_value.get("seam").filter(|value| value.is_object()).cloned(),
        masks_present,
        composition_available,
        appearance_lighting: render_value
            .get("appearance")
            .and_then(|appearance| appearance.get("lighting"))
            .filter(|value| value.is_object())
            .cloned(),
    })
}

fn composition_margin_min(composition: &Value) -> Option<f64> {
    composition
        .pointer("/edgeMargins/min")
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite())
}

fn composition_contrast_mean(composition: &Value) -> Option<f64> {
    if composition
        .pointer("/contrast/status")
        .and_then(Value::as_str)
        != Some("measured")
    {
        return None;
    }
    composition
        .pointer("/contrast/meanAbsoluteDelta")
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite())
}

fn composition_flags(composition: &Value) -> Vec<String> {
    composition
        .get("flags")
        .and_then(Value::as_array)
        .map(|flags| {
            let mut result: Vec<String> = Vec::new();
            for flag in flags.iter().filter_map(Value::as_str) {
                if !result.iter().any(|existing| existing == flag) {
                    result.push(flag.to_owned());
                }
            }
            result
        })
        .unwrap_or_default()
}

fn composition_digest(composition: &Value) -> Value {
    composition
        .get("silhouetteMaskDigest")
        .or_else(|| composition.get("visibleMaskDigest"))
        .and_then(Value::as_str)
        .map(|digest| json!(digest))
        .unwrap_or(Value::Null)
}

fn bounded_issue_list(ids: &[String]) -> (Vec<Value>, usize) {
    let listed: Vec<Value> = ids
        .iter()
        .take(MAX_LISTED_ISSUE_IDS)
        .map(|id| json!(id))
        .collect();
    let omitted = ids.len().saturating_sub(listed.len());
    (listed, omitted)
}

fn composition_sampled_frame_rows(
    check_rows: &[Value],
) -> (Vec<Value>, Vec<Value>, Value) {
    let mut frame_rows: Vec<(
        Option<f64>,
        Option<f64>,
        Vec<String>,
        String,
        Value,
    )> = Vec::new();
    for check in check_rows {
        let Some(targets) = check.get("targets").and_then(Value::as_array) else {
            continue;
        };
        let source = if let Some(id) = check.get("cameraId").and_then(Value::as_str) {
            if check.get("animated").and_then(Value::as_bool) == Some(true) {
                format!("camera:{id}:animated")
            } else {
                format!("camera:{id}")
            }
        } else if let Some(view) = check.get("view").and_then(Value::as_str) {
            format!("view:{view}")
        } else {
            "view:unknown".to_owned()
        };
        let clip = check
            .get("clipId")
            .and_then(Value::as_str)
            .unwrap_or("");
        let frame = check
            .get("frame")
            .and_then(Value::as_u64)
            .map(|value| value.to_string())
            .unwrap_or_default();
        let masks_missing = check
            .get("maskEvidence")
            .and_then(Value::as_str)
            == Some("missing");
        let check_deliberate = check
            .get("deliberateCrop")
            .and_then(Value::as_bool)
            == Some(true);
        let check_composition_missing = check
            .get("compositionAvailable")
            .and_then(Value::as_bool)
            == Some(false);
        for target in targets {
            let Some(id) = target.get("id").and_then(Value::as_str) else {
                continue;
            };
            let composition = target.get("composition").filter(|value| value.is_object());
            let sample_id = format!("{source}|clip:{clip}|frame:{frame}|target:{id}");
            let margin = composition.and_then(composition_margin_min);
            let contrast = composition.and_then(composition_contrast_mean);
            let contrast_status = composition
                .and_then(|value| value.pointer("/contrast/status"))
                .and_then(Value::as_str)
                .unwrap_or(if composition.is_some() { "unmeasured" } else { "missing" });
            let mut flags: Vec<String> = composition.map(composition_flags).unwrap_or_default();
            if masks_missing {
                push_unique_string(&mut flags, "missing-masks");
            }
            if composition.is_none() || check_composition_missing {
                push_unique_string(&mut flags, "missing-composition");
            }
            let clipping = composition.and_then(|value| value.get("clipping"));
            let clipped = clipping
                .and_then(|value| value.get("clipped"))
                .and_then(Value::as_bool)
                == Some(true)
                || flags.iter().any(|flag| flag == "clipped");
            if check_deliberate && clipped {
                push_unique_string(&mut flags, "deliberate-crop");
            }
            let deliberate_crop = flags.iter().any(|flag| flag == "deliberate-crop");
            let occluded = flags.iter().any(|flag| flag == "occluded");
            let transparent_foreground = flags
                .iter()
                .any(|flag| flag == "transparent-foreground");
            let missing_masks = masks_missing || flags.iter().any(|flag| flag == "missing-masks");
            let missing_composition =
                composition.is_none() || flags.iter().any(|flag| flag == "missing-composition");
            let mut row = Map::new();
            row.insert("id".to_owned(), json!(sample_id));
            row.insert(
                "digest".to_owned(),
                composition.map(composition_digest).unwrap_or(Value::Null),
            );
            row.insert("targetId".to_owned(), json!(id));
            if let Some(value) = check.get("cameraId") {
                row.insert("cameraId".to_owned(), value.clone());
            } else if let Some(value) = check.get("view") {
                row.insert("view".to_owned(), value.clone());
            }
            if let Some(value) = check.get("clipId").filter(|value| !value.is_null()) {
                row.insert("clipId".to_owned(), value.clone());
            }
            if let Some(value) = check.get("frame").filter(|value| !value.is_null()) {
                row.insert("frame".to_owned(), value.clone());
            }
            if check.get("animated").and_then(Value::as_bool) == Some(true) {
                row.insert("animated".to_owned(), json!(true));
            }
            if check_deliberate {
                row.insert("deliberateCropDeclared".to_owned(), json!(true));
            }
            if let Some(value) = composition.and_then(|value| value.get("status")) {
                row.insert("compositionStatus".to_owned(), value.clone());
            }
            if let Some(value) = margin {
                row.insert("minEdgeMargin".to_owned(), json!(round_ratio(value)));
            }
            row.insert("contrastStatus".to_owned(), json!(contrast_status));
            if let Some(value) = contrast {
                row.insert("meanAbsoluteDelta".to_owned(), json!(round_ratio(value)));
                row.insert("separation".to_owned(), json!(round_ratio(value)));
            }
            if let Some(status) = check.get("sampleStatus").and_then(Value::as_str) {
                row.insert("status".to_owned(), json!(status));
            } else if let Some(status) = target.get("status") {
                row.insert("status".to_owned(), status.clone());
            }
            if clipped {
                row.insert("clipped".to_owned(), json!(true));
            }
            if occluded {
                row.insert("occluded".to_owned(), json!(true));
            }
            if deliberate_crop {
                row.insert("deliberateCrop".to_owned(), json!(true));
            }
            if transparent_foreground {
                row.insert("transparentForeground".to_owned(), json!(true));
            }
            if missing_masks {
                row.insert("missingMasks".to_owned(), json!(true));
            }
            if missing_composition {
                row.insert("missingComposition".to_owned(), json!(true));
            }
            if !flags.is_empty() {
                row.insert("flags".to_owned(), json!(flags));
            }
            let categories: Vec<String> = [
                ("clipped", clipped),
                ("occluded", occluded),
                ("deliberate-crop", deliberate_crop),
                ("transparent-foreground", transparent_foreground),
                ("missing-masks", missing_masks),
                ("missing-composition", missing_composition),
            ]
            .into_iter()
            .filter_map(|(name, hit)| if hit { Some(name.to_string()) } else { None })
            .collect();
            frame_rows.push((margin, contrast, categories, sample_id, Value::Object(row)));
        }
    }
    let sampled = frame_rows.len();
    let measured_margin = frame_rows
        .iter()
        .filter(|(margin, _, _, _, _)| margin.is_some())
        .count();
    let measured_contrast = frame_rows
        .iter()
        .filter(|(_, contrast, _, _, _)| contrast.is_some())
        .count();
    let mut margin_rows: Vec<(f64, String, Value)> = frame_rows
        .iter()
        .filter_map(|(margin, _, _, id, row)| {
            margin.map(|value| (value, id.clone(), row.clone()))
        })
        .collect();
    margin_rows.sort_by(|left, right| {
        left.0
            .partial_cmp(&right.0)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| left.1.cmp(&right.1))
    });
    let mut contrast_rows: Vec<(f64, String, Value)> = frame_rows
        .iter()
        .filter_map(|(_, contrast, _, id, row)| {
            contrast.map(|value| (value, id.clone(), row.clone()))
        })
        .collect();
    contrast_rows.sort_by(|left, right| {
        left.0
            .partial_cmp(&right.0)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| left.1.cmp(&right.1))
    });
    let omitted_margin = margin_rows.len().saturating_sub(MAX_WORST_SAMPLED_FRAMES);
    let omitted_contrast = contrast_rows.len().saturating_sub(MAX_WORST_SAMPLED_FRAMES);
    let by_weakest_margin: Vec<Value> = margin_rows
        .into_iter()
        .take(MAX_WORST_SAMPLED_FRAMES)
        .map(|(_, _, row)| row)
        .collect();
    let by_weakest_contrast: Vec<Value> = contrast_rows
        .into_iter()
        .take(MAX_WORST_SAMPLED_FRAMES)
        .map(|(_, _, row)| row)
        .collect();
    let mut category_lists: HashMap<&'static str, Vec<String>> = HashMap::new();
    for (_, _, categories, id, _) in &frame_rows {
        for category in categories {
            let key: &'static str = match category.as_str() {
                "clipped" => "clipped",
                "occluded" => "occluded",
                "deliberate-crop" => "deliberate-crop",
                "transparent-foreground" => "transparent-foreground",
                "missing-masks" => "missing-masks",
                "missing-composition" => "missing-composition",
                _ => continue,
            };
            category_lists.entry(key).or_default().push(id.clone());
        }
    }
    let mut category_json = Map::new();
    for key in [
        "clipped",
        "occluded",
        "deliberate-crop",
        "transparent-foreground",
        "missing-masks",
        "missing-composition",
    ] {
        let ids = category_lists.remove(key).unwrap_or_default();
        let (listed, omitted) = bounded_issue_list(&ids);
        let field = key.replace('-', "_");
        category_json.insert(
            format!("{field}Count"),
            json!(ids.len()),
        );
        category_json.insert(
            field,
            json!({
                "count": ids.len(),
                "ids": listed,
                "omittedCount": omitted,
            }),
        );
    }
    let mut counts = Map::new();
    counts.insert("compositionAvailable".to_owned(), json!(sampled > 0));
    counts.insert("sampledFrames".to_owned(), json!(sampled));
    counts.insert("measuredMarginCount".to_owned(), json!(measured_margin));
    counts.insert("measuredContrastCount".to_owned(), json!(measured_contrast));
    counts.insert("measuredSeparationCount".to_owned(), json!(measured_contrast));
    counts.insert("byWeakestMarginOmitted".to_owned(), json!(omitted_margin));
    counts.insert("byWeakestContrastOmitted".to_owned(), json!(omitted_contrast));
    counts.insert("byWeakestMargin".to_owned(), Value::Array(by_weakest_margin.clone()));
    counts.insert("byWeakestContrast".to_owned(), Value::Array(by_weakest_contrast.clone()));
    counts.insert("byWeakestSeparation".to_owned(), Value::Array(by_weakest_contrast.clone()));
    counts.insert("categories".to_owned(), Value::Object(category_json));
    (
        by_weakest_margin,
        by_weakest_contrast,
        Value::Object(counts),
    )
}

fn visibility_target_caveats(target: &TargetVisibility) -> Vec<&'static str> {
    let mut caveats = Vec::new();
    let subpixel = target.silhouette_pixels > 0 && target.silhouette_pixels < 4;
    if subpixel {
        caveats.push("subpixel-target");
    }
    if target.approximate && !subpixel {
        caveats.push("alpha-approximated");
    }
    caveats
}

async fn execute_visibility_checks(
    transport: &dyn SceneTransport,
    pinned: u64,
    checks: &[VisibilityCheck],
) -> Result<Value, CallToolResult> {
    let mut groups: Vec<VisibilityGroup> = Vec::new();
    for check in checks {
        if let Some(group) = groups.iter_mut().find(|group| {
            group.camera == check.camera
                && group.clip_id == check.clip_id
                && group.frame == check.frame
                && group.animated == check.animated
        }) {
            for id in &check.target_ids {
                if !group.target_ids.iter().any(|existing| existing == id) {
                    group.target_ids.push(id.clone());
                }
            }
            if check.deliberate_crop {
                for id in &check.target_ids {
                    if !group.deliberate_crop_targets.iter().any(|existing| existing == id) {
                        group.deliberate_crop_targets.push(id.clone());
                    }
                }
            }
        } else {
            groups.push(VisibilityGroup {
                camera: check.camera.clone(),
                clip_id: check.clip_id.clone(),
                frame: check.frame,
                animated: check.animated,
                target_ids: check.target_ids.clone(),
                deliberate_crop_targets: if check.deliberate_crop {
                    check.target_ids.clone()
                } else {
                    Vec::new()
                },
            });
        }
    }

    let mut measurements: HashMap<
        (VisibilityCamera, Option<String>, Option<u64>, bool),
        GroupVisibility,
    > = HashMap::new();
    let mut measurement_order: Vec<(VisibilityCamera, Option<String>, Option<u64>, bool)> =
        Vec::with_capacity(groups.len());
    for group in &groups {
        let mut render_request = Map::new();
        render_request.insert("baseRevision".to_owned(), json!(pinned));
        render_request.insert("width".to_owned(), json!(VISIBILITY_SAMPLE_SIZE));
        render_request.insert("height".to_owned(), json!(VISIBILITY_SAMPLE_SIZE));
        match &group.camera {
            VisibilityCamera::CameraId(id) => {
                render_request.insert("cameraId".to_owned(), json!(id));
            }
            VisibilityCamera::View(view) => {
                render_request.insert("view".to_owned(), json!(view));
            }
        }
        if let Some(clip_id) = &group.clip_id {
            render_request.insert("clipId".to_owned(), json!(clip_id));
        }
        if let Some(frame) = group.frame {
            render_request.insert("frame".to_owned(), json!(frame));
        }
        if group.animated {
            render_request.insert("animated".to_owned(), json!(true));
        }
        if !group.deliberate_crop_targets.is_empty() {
            render_request.insert(
                "deliberateCropTargets".to_owned(),
                json!(group.deliberate_crop_targets),
            );
        }
        render_request.insert(
            "visiblePixelTargets".to_owned(),
            json!(group.target_ids),
        );
        render_request.insert("visiblePixelMasks".to_owned(), json!(true));
        let render_value = match transport.render(Value::Object(render_request)).await {
            Ok(value) => value,
            Err(error) => return Err(transport_error_result(error)),
        };
        match render_value.get("ok").and_then(Value::as_bool) {
            Some(false) => return Err(tool_result(render_value, true)),
            Some(true) => {}
            None => {
                return Err(incompatible(
                    "The Modler app returned an unexpected visibility render result.",
                ))
            }
        }
        let revision = response_revision(&render_value).ok_or_else(|| {
            incompatible("The Modler app returned an unexpected visibility render result.")
        })?;
        if revision != pinned {
            return Err(stale_revision(pinned, revision));
        }
        let measurement = project_visibility_measurement(&render_value, &group.target_ids)?;
        let key = (
            group.camera.clone(),
            group.clip_id.clone(),
            group.frame,
            group.animated,
        );
        measurements.insert(key.clone(), measurement);
        measurement_order.push(key);
    }

    let mut view_keys: Vec<String> = Vec::new();
    for check in checks {
        let key = check.camera.selector_key();
        if !view_keys.contains(&key) {
            view_keys.push(key);
        }
    }
    let mut aggregate_caveats: Vec<String> = Vec::new();
    let mut check_rows: Vec<Value> = Vec::with_capacity(checks.len());
    for check in checks {
        let key = (
            check.camera.clone(),
            check.clip_id.clone(),
            check.frame,
            check.animated,
        );
        let measurement = measurements
            .get(&key)
            .expect("visibility group measured above");
        let mut row = Map::new();
        row.insert("index".to_owned(), json!(check.index));
        match &check.camera {
            VisibilityCamera::CameraId(id) => {
                row.insert("cameraId".to_owned(), json!(id));
            }
            VisibilityCamera::View(view) => {
                row.insert("view".to_owned(), json!(view));
                if check.animated {
                    row.insert("animated".to_owned(), json!(true));
                }
            }
        }
        if check.animated {
            row.insert("animated".to_owned(), json!(true));
        }
        if check.deliberate_crop {
            row.insert("deliberateCrop".to_owned(), json!(true));
        }
        if let Some(clip_id) = &check.clip_id {
            row.insert("clipId".to_owned(), json!(clip_id));
        }
        if let Some(frame) = check.frame {
            row.insert("frame".to_owned(), json!(frame));
        }
        row.insert("sampleWidth".to_owned(), json!(measurement.sample_width));
        row.insert("sampleHeight".to_owned(), json!(measurement.sample_height));
        row.insert(
            "maskEvidence".to_owned(),
            json!(if measurement.masks_present { "present" } else { "missing" }),
        );
        row.insert(
            "compositionAvailable".to_owned(),
            json!(measurement.composition_available),
        );
        if let Some(matrices) = &measurement.camera_matrices {
            row.insert("cameraMatrices".to_owned(), matrices.clone());
        }
        if let Some(lighting) = &measurement.appearance_lighting {
            row.insert("lighting".to_owned(), lighting.clone());
        }
        if !measurement.caveats.is_empty() {
            row.insert("caveats".to_owned(), json!(measurement.caveats));
            for caveat in &measurement.caveats {
                if !aggregate_caveats.contains(caveat) {
                    aggregate_caveats.push(caveat.clone());
                }
            }
        }
        let mut targets = Vec::with_capacity(check.target_ids.len());
        for id in &check.target_ids {
            let target = measurement
                .targets
                .get(id)
                .expect("requested visibility target measured above");
            let status = if target.silhouette_pixels == 0 {
                "unmeasurable"
            } else if target.visible_pixels == 0 {
                "occluded"
            } else if target.visible_pixels >= target.silhouette_pixels {
                "visible"
            } else {
                "partial"
            };
            let mut target_row = Map::new();
            target_row.insert("id".to_owned(), json!(id));
            target_row.insert("visiblePixels".to_owned(), json!(target.visible_pixels));
            target_row.insert(
                "silhouettePixels".to_owned(),
                json!(target.silhouette_pixels),
            );
            target_row.insert(
                "visibilityRatio".to_owned(),
                match target.visibility_ratio {
                    Some(ratio) => json!(ratio),
                    None => Value::Null,
                },
            );
            target_row.insert("approximate".to_owned(), json!(target.approximate));
            target_row.insert("status".to_owned(), json!(status));
            if status == "unmeasurable" {
                target_row.insert("reason".to_owned(), json!("zero-silhouette"));
            } else if status == "occluded" {
                target_row.insert(
                    "reason".to_owned(),
                    json!("zero-visible-positive-silhouette"),
                );
            }
            let caveats = visibility_target_caveats(target);
            if !caveats.is_empty() {
                target_row.insert("caveats".to_owned(), json!(caveats));
            }
            if let Some(composition) = &target.composition {
                target_row.insert("composition".to_owned(), composition.clone());
            } else {
                let mut flags: Vec<String> = Vec::new();
                if !measurement.masks_present {
                    flags.push("missing-masks".to_owned());
                }
                flags.push("missing-composition".to_owned());
                target_row.insert("flags".to_owned(), json!(flags));
            }
            if !measurement.masks_present {
                target_row.insert("maskEvidence".to_owned(), json!("missing"));
            }
            if status != "visible" {
                target_row.insert(
                    "next".to_owned(),
                    json!({
                        "tool": "inspect_object",
                        "arguments": { "nodeId": id, "baseRevision": pinned }
                    }),
                );
            }
            targets.push(Value::Object(target_row));
        }
        row.insert("targets".to_owned(), Value::Array(targets));
        check_rows.push(Value::Object(row));
    }
    let mut visibility = Map::new();
    visibility.insert("requested".to_owned(), json!(true));
    visibility.insert("unit".to_owned(), json!("pixels"));
    visibility.insert(
        "sampleNote".to_owned(),
        json!("visible and silhouette counts are pixel-center samples at the native capped sample size (longest side at most 256); approximate flags mark alpha/masked targets and subpixel targets (1-3 silhouette pixels); zero silhouette is unmeasurable in framing while zero visible with positive silhouette is occluded in that view; composition evidence reports normalized occupied bounds, edge margins, visible fraction and local silhouette-edge luminance contrast for sampled ID-mask frames only"),
    );
    visibility.insert("distinctViews".to_owned(), json!(view_keys.len()));
    visibility.insert("posePasses".to_owned(), json!(groups.len()));
    if !aggregate_caveats.is_empty() {
        visibility.insert("caveats".to_owned(), json!(aggregate_caveats));
    }
    let (by_weakest_margin, by_weakest_contrast, composition_counts) =
        composition_sampled_frame_rows(&check_rows);
    visibility.insert("checks".to_owned(), Value::Array(check_rows.clone()));
    let any_animated = checks.iter().any(|check| check.animated);
    let any_clip_camera = checks.iter().any(|check| {
        check.clip_id.is_some() && matches!(check.camera, VisibilityCamera::CameraId(_))
    });
    let coverage_summary = visibility_coverage_summary(
        &check_rows,
        &groups,
        &measurements,
    );
    let mut seam_rows: Vec<Value> = Vec::new();
    let mut seen_seam_sources: Vec<String> = Vec::new();
    for key in &measurement_order {
        let Some(measurement) = measurements.get(key) else {
            continue;
        };
        let Some(seam) = &measurement.seam else {
            continue;
        };
        let identity = format!(
            "{}|{}",
            seam.get("sourceId").and_then(Value::as_str).unwrap_or("unknown"),
            seam.get("clipId").and_then(Value::as_str).unwrap_or("")
        );
        if seen_seam_sources.iter().any(|existing| existing == &identity) {
            continue;
        }
        seen_seam_sources.push(identity);
        seam_rows.push(seam.clone());
    }
    if (any_animated || !seam_rows.is_empty()) && seam_rows.is_empty() {
        seam_rows.push(json!({
            "available": false,
            "reason": "seam-evidence-unavailable",
            "advisory": true,
            "seamKind": "missing-coverage",
            "issues": [{
                "code": "missing-coverage",
                "advisory": true,
                "detail": "The native render returned no seam evidence for the animated camera shot.",
                "measured": null,
                "tolerance": null
            }],
            "caveat": "Seam coverage is unavailable for this shot; unsampled frames are never inferred and no automatic repair is applied."
        }));
    }
    if !seam_rows.is_empty() {
        visibility.insert("seamEvidence".to_owned(), Value::Array(seam_rows.clone()));
    }
    if any_clip_camera {
        visibility.insert(
            "coverageEvidence".to_owned(),
            coverage_summary.clone(),
        );
    }
    if composition_counts["compositionAvailable"].as_bool() == Some(true) {
        let mut frame_evidence = Map::new();
        frame_evidence.insert(
            "sampledFrames".to_owned(),
            composition_counts["sampledFrames"].clone(),
        );
        frame_evidence.insert(
            "measuredMarginCount".to_owned(),
            composition_counts["measuredMarginCount"].clone(),
        );
        frame_evidence.insert(
            "measuredContrastCount".to_owned(),
            composition_counts["measuredContrastCount"].clone(),
        );
        frame_evidence.insert(
            "measuredSeparationCount".to_owned(),
            composition_counts["measuredSeparationCount"].clone(),
        );
        frame_evidence.insert(
            "byWeakestMarginOmitted".to_owned(),
            composition_counts["byWeakestMarginOmitted"].clone(),
        );
        frame_evidence.insert(
            "byWeakestContrastOmitted".to_owned(),
            composition_counts["byWeakestContrastOmitted"].clone(),
        );
        frame_evidence.insert("byWeakestMargin".to_owned(), Value::Array(by_weakest_margin));
        frame_evidence.insert(
            "byWeakestContrast".to_owned(),
            Value::Array(by_weakest_contrast.clone()),
        );
        frame_evidence.insert(
            "byWeakestSeparation".to_owned(),
            Value::Array(by_weakest_contrast),
        );
        frame_evidence.insert(
            "categories".to_owned(),
            composition_counts["categories"].clone(),
        );
        frame_evidence.insert("coverage".to_owned(), coverage_summary.clone());
        frame_evidence.insert("seam".to_owned(), Value::Array(seam_rows.clone()));
        frame_evidence.insert(
            "limits".to_owned(),
            json!({
                "maxChecks": MAX_VISIBILITY_CHECKS,
                "maxDistinctViews": MAX_VISIBILITY_VIEWS,
                "maxTargetIdsPerView": MAX_VISIBILITY_TARGETS_PER_VIEW,
                "sampleLongestSide": VISIBILITY_SAMPLE_SIZE,
                "worstRowsPerMeasure": MAX_WORST_SAMPLED_FRAMES,
                "listedIssueIdsPerCategory": MAX_LISTED_ISSUE_IDS,
            }),
        );
        frame_evidence.insert(
            "paging".to_owned(),
            json!("Samples only the listed checks and poses at this baseRevision and framing; to sample more frames or views, repeat review_model with the next visibilityChecks slice keeping baseRevision and framing selectors fixed. Unsampled poses and frames are never inferred and coverage is never claimed beyond the listed checks."),
        );
        frame_evidence.insert(
            "flagsNote".to_owned(),
            json!("Occlusion, clipping, deliberate/decorative crop, transparency, transparent foreground, tiny/subpixel masks, unknown background, missing masks/composition, incomplete coverage and lighting/matrix changes are reported as separate flags/caveats; weakest margin and edge contrast (local separation) are separate descriptive measurements, never a combined or universal artistic score."),
        );
        visibility.insert("frameEvidence".to_owned(), Value::Object(frame_evidence));
    } else if !coverage_summary.is_null() {
        visibility.insert("coverageEvidence".to_owned(), coverage_summary);
    }
    Ok(Value::Object(visibility))
}

fn visibility_coverage_summary(
    check_rows: &[Value],
    groups: &[VisibilityGroup],
    measurements: &HashMap<
        (VisibilityCamera, Option<String>, Option<u64>, bool),
        GroupVisibility,
    >,
) -> Value {
    let mut planned_by_clip: HashMap<String, Vec<u64>> = HashMap::new();
    let mut sampled_by_clip: HashMap<String, Vec<u64>> = HashMap::new();
    for group in groups {
        let Some(clip_id) = &group.clip_id else {
            continue;
        };
        let key = (
            group.camera.clone(),
            group.clip_id.clone(),
            group.frame,
            group.animated,
        );
        let measurement = measurements.get(&key);
        let planned = measurement
            .and_then(|item| item.timing.as_ref())
            .and_then(|timing| timing.get("sampleFrames"))
            .and_then(Value::as_array)
            .map(|frames| {
                frames
                    .iter()
                    .filter_map(Value::as_u64)
                    .collect::<Vec<_>>()
            });
        if let Some(frames) = planned {
            planned_by_clip.insert(clip_id.clone(), frames);
        }
    }
    for row in check_rows {
        let Some(clip_id) = row.get("clipId").and_then(Value::as_str) else {
            continue;
        };
        let Some(frame) = row.get("frame").and_then(Value::as_u64) else {
            continue;
        };
        let entry = sampled_by_clip.entry(clip_id.to_owned()).or_default();
        if !entry.contains(&frame) {
            entry.push(frame);
        }
    }
    let mut clip_ids: Vec<String> = planned_by_clip.keys().cloned().collect();
    clip_ids.sort();
    for clip_id in sampled_by_clip.keys() {
        if !clip_ids.iter().any(|existing| existing == clip_id) {
            clip_ids.push(clip_id.clone());
        }
    }
    if clip_ids.is_empty() {
        let has_pose_frame = check_rows.iter().any(|row| {
            row.get("frame").is_some() || row.get("clipId").is_some()
        });
        return json!({
            "status": if has_pose_frame { "incomplete" } else { "not-applicable" },
            "complete": false,
            "reason": if has_pose_frame { "clip-schedule-unavailable" } else { "no-clip-schedule" },
            "sampledUniqueFrames": [],
            "unsampledUniqueFrames": [],
            "unsampledUniqueFramesTruncated": false,
            "unsampledSampleCount": null,
            "caveat": "Only the listed visibilityChecks poses/frames are sampled; without a clip output schedule or complete frame coverage no full-coverage conclusion is made and unsampled frames are never inferred.",
        });
    }
    let mut clip_rows: Vec<Value> = Vec::new();
    let mut total_planned = 0u64;
    let mut total_sampled = 0u64;
    let mut all_complete = true;
    let mut reasons: Vec<String> = Vec::new();
    for clip_id in &clip_ids {
        let planned = planned_by_clip.get(clip_id).cloned().unwrap_or_default();
        let mut sampled = sampled_by_clip.get(clip_id).cloned().unwrap_or_default();
        sampled.sort_unstable();
        let mut unique_planned: Vec<u64> = Vec::new();
        for frame in &planned {
            if !unique_planned.contains(frame) {
                unique_planned.push(*frame);
            }
        }
        let unsampled_unique: Vec<u64> = unique_planned
            .iter()
            .copied()
            .filter(|frame| !sampled.contains(frame))
            .collect();
        let unsampled_samples = planned
            .iter()
            .filter(|frame| !sampled.contains(frame))
            .count() as u64;
        let schedule_available = planned_by_clip.contains_key(clip_id);
        let complete = schedule_available
            && unsampled_unique.is_empty()
            && !planned.is_empty()
            && planned.iter().all(|frame| sampled.contains(frame));
        if !complete {
            all_complete = false;
        }
        if !schedule_available {
            reasons.push("clip-schedule-unavailable".to_owned());
        } else if !unsampled_unique.is_empty() {
            reasons.push("unsampled-scheduled-frames".to_owned());
        }
        total_planned += planned.len() as u64;
        total_sampled += planned
            .iter()
            .filter(|frame| sampled.contains(frame))
            .count() as u64;
        let listed: Vec<Value> = unsampled_unique
            .iter()
            .take(64)
            .map(|frame| json!(frame))
            .collect();
        clip_rows.push(json!({
            "clipId": clip_id,
            "plannedSampleCount": planned.len(),
            "plannedUniqueFrames": unique_planned,
            "sampledUniqueFrames": sampled,
            "unsampledUniqueFrames": listed,
            "unsampledUniqueFramesTruncated": unsampled_unique.len() > listed.len(),
            "unsampledUniqueFrameCount": unsampled_unique.len(),
            "unsampledSampleCount": unsampled_samples,
            "complete": complete,
        }));
    }
    json!({
        "status": if all_complete { "complete" } else { "incomplete" },
        "complete": all_complete,
        "plannedSampleCount": total_planned,
        "coveredSampleCount": total_sampled,
        "unsampledSampleCount": total_planned.saturating_sub(total_sampled),
        "reasons": reasons,
        "clips": clip_rows,
        "caveat": "Coverage compares only listed visibilityChecks frames with the clip output clock schedule from the same pinned render; unsampled scheduled frames and other poses are never inferred or claimed complete.",
    })
}

fn visibility_actions(visibility: &Value) -> Vec<String> {
    let mut actions = Vec::new();
    let Some(checks) = visibility.get("checks").and_then(Value::as_array) else {
        return actions;
    };
    for check in checks {
        let source = if let Some(id) = check.get("cameraId").and_then(Value::as_str) {
            format!("camera {id}")
        } else if let Some(view) = check.get("view").and_then(Value::as_str) {
            format!("view {view}")
        } else {
            "the checked view".to_owned()
        };
        let mut pose = Vec::new();
        if let Some(clip_id) = check.get("clipId").and_then(Value::as_str) {
            pose.push(format!("clip {clip_id}"));
        }
        if let Some(frame) = check.get("frame").and_then(Value::as_u64) {
            pose.push(format!("frame {frame}"));
        }
        let pose_text = if pose.is_empty() {
            String::new()
        } else {
            format!(" at {}", pose.join(" "))
        };
        let sample = match (
            check.get("sampleWidth").and_then(Value::as_u64),
            check.get("sampleHeight").and_then(Value::as_u64),
        ) {
            (Some(width), Some(height)) => format!("{width}x{height} sample"),
            _ => "reported sample".to_owned(),
        };
        let Some(targets) = check.get("targets").and_then(Value::as_array) else {
            continue;
        };
        for target in targets {
            let Some(id) = target.get("id").and_then(Value::as_str) else {
                continue;
            };
            let status = target.get("status").and_then(Value::as_str).unwrap_or("");
            let visible = target.get("visiblePixels").and_then(Value::as_u64).unwrap_or(0);
            let silhouette = target
                .get("silhouettePixels")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let caveats = target
                .get("caveats")
                .and_then(Value::as_array)
                .map(|entries| {
                    entries
                        .iter()
                        .filter_map(Value::as_str)
                        .collect::<Vec<_>>()
                        .join(", ")
                })
                .unwrap_or_default();
            let approx = if caveats.is_empty() {
                String::new()
            } else {
                format!("; approximate ({caveats})")
            };
            match status {
                "occluded" => actions.push(format!(
                    "Visibility: target {id} is occluded in {source}{pose_text}: {visible} visible of {silhouette} silhouette pixels in the {sample}{approx}. Inspect bounds or reposition the occluder; no automatic repair was applied."
                )),
                "unmeasurable" => actions.push(format!(
                    "Visibility: target {id} has zero silhouette in {source}{pose_text} ({sample}){approx}; visibility is unmeasurable in this framing, not evidence of occlusion. Inspect bounds or choose another view or camera."
                )),
                "partial" => actions.push(format!(
                    "Visibility: target {id} is partially visible in {source}{pose_text}: {visible} of {silhouette} silhouette pixels in the {sample}{approx}. Inspect bounds or occluders and remeasure after any correction."
                )),
                _ => {}
            }
        }
    }
    actions
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum BaselineRetirement {
    Expired,
    Replaced,
    Evicted,
    Revoked,
}

#[derive(Debug, Clone)]
struct BaselineEntry {
    id: String,
    generation: String,
    created_at_ms: u64,
    size_bytes: usize,
    snapshot: Value,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum BaselineCaptureError {
    TooLarge { size_bytes: usize },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum BaselineLookupError {
    Unknown,
    Expired,
    Replaced,
    Evicted,
    Revoked,
}

impl BaselineLookupError {
    #[allow(dead_code)]
    pub(crate) fn code(&self) -> &'static str {
        match self {
            Self::Unknown => "unknown-baseline",
            Self::Expired => "baseline-expired",
            Self::Replaced => "baseline-replaced",
            Self::Evicted => "baseline-evicted",
            Self::Revoked => "baseline-revoked",
        }
    }

    #[allow(dead_code)]
    pub(crate) fn message(&self, id: &str) -> String {
        let reason = match self {
            Self::Unknown => "is unknown in this helper session (it may belong to a previous helper restart or was never captured)",
            Self::Expired => "expired after 30 minutes",
            Self::Replaced => "belongs to a replaced project generation",
            Self::Evicted => "was evicted from the bounded baseline cache",
            Self::Revoked => "is no longer available because the scene session or grant ended",
        };
        format!("Baseline handle {id} {reason}. {BASELINE_GUIDANCE}")
    }
}

#[derive(Debug, Clone)]
pub(crate) struct BaselineInsert {
    pub id: String,
    pub size_bytes: usize,
    pub stored_count: usize,
    pub stored_bytes: usize,
}

/// Generation-scoped in-memory baseline cache (lowpoly-modler-2uz.3):
/// at most four immutable snapshots, 30-minute TTL, 8 MiB total, oldest
/// eviction, injectable clock, cleared on project replacement or revocation.
pub(crate) struct BaselineCache {
    entries: VecDeque<BaselineEntry>,
    total_bytes: usize,
    clock: Box<dyn Fn() -> u64 + Send + Sync>,
    current_generation: Option<String>,
    retired: VecDeque<(String, BaselineRetirement)>,
    next_id: u64,
}

fn default_baseline_clock() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

fn baseline_id(generation: &str, seq: u64, now: u64) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in generation
        .as_bytes()
        .iter()
        .chain(seq.to_le_bytes().iter())
        .chain(now.to_le_bytes().iter())
    {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("bl-{hash:016x}")
}

impl BaselineCache {
    pub(crate) fn new() -> Self {
        Self::with_clock(default_baseline_clock)
    }

    pub(crate) fn with_clock<F>(clock: F) -> Self
    where
        F: Fn() -> u64 + Send + Sync + 'static,
    {
        Self {
            entries: VecDeque::new(),
            total_bytes: 0,
            clock: Box::new(clock),
            current_generation: None,
            retired: VecDeque::new(),
            next_id: 0,
        }
    }

    fn now(&self) -> u64 {
        (self.clock)()
    }

    pub(crate) fn now_ms(&self) -> u64 {
        self.now()
    }

    fn record_retired(&mut self, id: &str, reason: BaselineRetirement) {
        self.retired.push_back((id.to_owned(), reason));
        while self.retired.len() > 64 {
            self.retired.pop_front();
        }
    }

    fn purge_expired(&mut self, now: u64) {
        if self.entries.is_empty() {
            return;
        }
        let mut kept: VecDeque<BaselineEntry> = VecDeque::new();
        while let Some(entry) = self.entries.pop_front() {
            if now.saturating_sub(entry.created_at_ms) >= BASELINE_TTL_MS {
                self.total_bytes = self.total_bytes.saturating_sub(entry.size_bytes);
                self.record_retired(&entry.id, BaselineRetirement::Expired);
            } else {
                kept.push_back(entry);
            }
        }
        self.entries = kept;
    }

    pub(crate) fn observe_generation(&mut self, generation: &str, now: u64) {
        self.purge_expired(now);
        match &self.current_generation {
            Some(current) if current == generation => {}
            Some(_) => {
                while let Some(entry) = self.entries.pop_front() {
                    self.total_bytes = self.total_bytes.saturating_sub(entry.size_bytes);
                    self.record_retired(&entry.id, BaselineRetirement::Replaced);
                }
                self.total_bytes = 0;
                self.current_generation = Some(generation.to_owned());
            }
            None => {
                self.current_generation = Some(generation.to_owned());
            }
        }
    }

    pub(crate) fn invalidate_revoked(&mut self) {
        while let Some(entry) = self.entries.pop_front() {
            self.total_bytes = self.total_bytes.saturating_sub(entry.size_bytes);
            self.record_retired(&entry.id, BaselineRetirement::Revoked);
        }
        self.total_bytes = 0;
    }

    pub(crate) fn capture(
        &mut self,
        generation: &str,
        mut snapshot: Value,
        now: u64,
    ) -> Result<BaselineInsert, BaselineCaptureError> {
        self.observe_generation(generation, now);
        self.next_id += 1;
        let id = baseline_id(generation, self.next_id, now);
        if let Some(object) = snapshot.as_object_mut() {
            object.insert("baselineId".to_owned(), json!(id));
        }
        let size_bytes = compact_json(&snapshot).len();
        if size_bytes > MAX_BASELINE_BYTES {
            return Err(BaselineCaptureError::TooLarge { size_bytes });
        }
        while self.entries.len() >= MAX_BASELINE_ENTRIES
            || self.total_bytes.saturating_add(size_bytes) > MAX_BASELINE_BYTES
        {
            let Some(entry) = self.entries.pop_front() else {
                break;
            };
            self.total_bytes = self.total_bytes.saturating_sub(entry.size_bytes);
            self.record_retired(&entry.id, BaselineRetirement::Evicted);
        }
        self.entries.push_back(BaselineEntry {
            id: id.clone(),
            generation: generation.to_owned(),
            created_at_ms: now,
            size_bytes,
            snapshot,
        });
        self.total_bytes = self.total_bytes.saturating_add(size_bytes);
        Ok(BaselineInsert {
            id,
            size_bytes,
            stored_count: self.entries.len(),
            stored_bytes: self.total_bytes,
        })
    }

    pub(crate) fn lookup(
        &mut self,
        generation: &str,
        id: &str,
    ) -> Result<Value, BaselineLookupError> {
        let now = self.now();
        if self
            .current_generation
            .as_deref()
            .is_some_and(|current| current != generation)
        {
            self.observe_generation(generation, now);
        }
        self.purge_expired(now);
        if let Some(entry) = self.entries.iter().find(|entry| entry.id == id) {
            if entry.generation != generation {
                return Err(BaselineLookupError::Replaced);
            }
            return Ok(entry.snapshot.clone());
        }
        if let Some((_, reason)) = self.retired.iter().rev().find(|(retired, _)| retired == id) {
            return Err(match reason {
                BaselineRetirement::Expired => BaselineLookupError::Expired,
                BaselineRetirement::Replaced => BaselineLookupError::Replaced,
                BaselineRetirement::Evicted => BaselineLookupError::Evicted,
                BaselineRetirement::Revoked => BaselineLookupError::Revoked,
            });
        }
        if self
            .current_generation
            .as_deref()
            .is_some_and(|current| current != generation)
        {
            return Err(BaselineLookupError::Replaced);
        }
        Err(BaselineLookupError::Unknown)
    }

    #[allow(dead_code)]
    pub(crate) fn stats(&self, now: u64) -> (usize, usize) {
        let _ = now;
        (self.entries.len(), self.total_bytes)
    }
}

#[derive(Debug, Clone)]
enum BaselineCaptureFailure {
    Unsupported(&'static str),
    Transport { code: String, message: String },
}

fn capture_failure_reason(failure: &BaselineCaptureFailure) -> &'static str {
    match failure {
        BaselineCaptureFailure::Unsupported(_) => "unsupported-measurement",
        BaselineCaptureFailure::Transport { .. } => "capture-failed",
    }
}

fn capture_failure_message(failure: &BaselineCaptureFailure) -> String {
    match failure {
        BaselineCaptureFailure::Unsupported(field) => {
            format!("The Modler app did not return the native baseline measurement field {field}.")
        }
        BaselineCaptureFailure::Transport { code, message } => {
            format!("Baseline capture render failed ({code}: {message}).")
        }
    }
}

fn require_finite_number(value: &Value, field: &str) -> Result<f64, BaselineCaptureFailure> {
    value
        .get(field)
        .and_then(Value::as_f64)
        .filter(|number| number.is_finite())
        .ok_or(BaselineCaptureFailure::Unsupported("baselineMetrics"))
}

fn require_u64_field(value: &Value, field: &str) -> Result<u64, BaselineCaptureFailure> {
    value
        .get(field)
        .and_then(Value::as_u64)
        .ok_or(BaselineCaptureFailure::Unsupported("baselineMetrics"))
}

fn require_string_list(value: &Value, field: &str) -> Result<Vec<String>, BaselineCaptureFailure> {
    value
        .get(field)
        .and_then(Value::as_array)
        .filter(|items| items.iter().all(|item| item.is_string()))
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .ok_or(BaselineCaptureFailure::Unsupported("baselineMetrics"))
}

fn project_baseline_counts(value: &Value) -> Result<Value, BaselineCaptureFailure> {
    let object = value
        .as_object()
        .ok_or(BaselineCaptureFailure::Unsupported("baselineMetrics.counts"))?;
    let _ = object;
    let mut projected = Map::new();
    for field in [
        "partCount",
        "groupCount",
        "faceCount",
        "paintableFaceCount",
        "clipCount",
        "materialCount",
        "vertexCount",
        "triangleCount",
        "mappedFaceCount",
        "normalMappedFaceCount",
    ] {
        projected.insert(
            field.to_owned(),
            json!(require_u64_field(value, field)?),
        );
    }
    Ok(Value::Object(projected))
}

fn project_baseline_surface(value: &Value) -> Result<Value, BaselineCaptureFailure> {
    let _ = value
        .as_object()
        .ok_or(BaselineCaptureFailure::Unsupported("baselineMetrics.surface"))?;
    if value.get("unit").and_then(Value::as_str) != Some("square-meters") {
        return Err(BaselineCaptureFailure::Unsupported(
            "baselineMetrics.surface.unit",
        ));
    }
    let measured_area = require_finite_number(value, "measuredArea")?;
    let mapped_area = require_finite_number(value, "mappedArea")?;
    let normal_mapped_area = require_finite_number(value, "normalMappedArea")?;
    if measured_area < 0.0 || mapped_area < 0.0 || normal_mapped_area < 0.0 {
        return Err(BaselineCaptureFailure::Unsupported(
            "baselineMetrics.surface.area",
        ));
    }
    let fraction = |field: &str| -> Result<Value, BaselineCaptureFailure> {
        match value.get(field) {
            Some(Value::Null) | None => Ok(Value::Null),
            Some(entry) => {
                let number = entry
                    .as_f64()
                    .filter(|number| number.is_finite() && *number >= 0.0)
                    .ok_or(BaselineCaptureFailure::Unsupported(
                        "baselineMetrics.surface.fraction",
                    ))?;
                Ok(json!(number))
            }
        }
    };
    let unmeasured_reason = match value.get("unmeasuredReason") {
        None | Some(Value::Null) => Value::Null,
        Some(Value::String(reason)) if !reason.trim().is_empty() => json!(reason),
        Some(_) => {
            return Err(BaselineCaptureFailure::Unsupported(
                "baselineMetrics.surface.unmeasuredReason",
            ))
        }
    };
    Ok(json!({
        "unit": "square-meters",
        "measuredArea": measured_area,
        "mappedArea": mapped_area,
        "mappedAreaFraction": fraction("mappedAreaFraction")?,
        "normalMappedArea": normal_mapped_area,
        "normalMappedAreaFraction": fraction("normalMappedAreaFraction")?,
        "faceCount": require_u64_field(value, "faceCount")?,
        "mappedFaceCount": require_u64_field(value, "mappedFaceCount")?,
        "paintableFaceCount": require_u64_field(value, "paintableFaceCount")?,
        "normalMappedFaceCount": require_u64_field(value, "normalMappedFaceCount")?,
        "unmeasuredReason": unmeasured_reason,
    }))
}

fn project_baseline_metrics(
    render_value: &Value,
    requested_targets: &[String],
) -> Result<Value, BaselineCaptureFailure> {
    let metrics = render_value
        .get("baselineMetrics")
        .and_then(Value::as_object)
        .ok_or(BaselineCaptureFailure::Unsupported("baselineMetrics"))?;
    let _ = metrics;
    let scope = render_value
        .get("baselineMetrics")
        .and_then(|value| value.get("scope"))
        .and_then(Value::as_object)
        .ok_or(BaselineCaptureFailure::Unsupported("baselineMetrics.scope"))?;
    let _ = scope;
    let scope_value = render_value
        .get("baselineMetrics")
        .and_then(|value| value.get("scope"))
        .expect("checked above");
    let scope_target_ids = require_string_list(scope_value, "targetIds")?;
    if scope_target_ids != requested_targets {
        return Err(BaselineCaptureFailure::Unsupported(
            "baselineMetrics.scope.targetIds",
        ));
    }
    let scope_counts = project_baseline_counts(
        scope_value
            .get("counts")
            .ok_or(BaselineCaptureFailure::Unsupported("baselineMetrics.scope.counts"))?,
    )?;
    let scope_surface = project_baseline_surface(
        scope_value
            .get("surface")
            .ok_or(BaselineCaptureFailure::Unsupported("baselineMetrics.scope.surface"))?,
    )?;

    let scene_value = render_value
        .get("baselineMetrics")
        .and_then(|value| value.get("scene"))
        .ok_or(BaselineCaptureFailure::Unsupported("baselineMetrics.scene"))?;
    let scene_counts = project_baseline_counts(
        scene_value
            .get("counts")
            .ok_or(BaselineCaptureFailure::Unsupported("baselineMetrics.scene.counts"))?,
    )?;
    let scene_surface = project_baseline_surface(
        scene_value
            .get("surface")
            .ok_or(BaselineCaptureFailure::Unsupported("baselineMetrics.scene.surface"))?,
    )?;

    let raw_targets = render_value
        .get("baselineMetrics")
        .and_then(|value| value.get("targets"))
        .and_then(Value::as_object)
        .ok_or(BaselineCaptureFailure::Unsupported("baselineMetrics.targets"))?;
    let mut targets = Map::new();
    for target_id in requested_targets {
        let target = raw_targets
            .get(target_id)
            .and_then(Value::as_object)
            .ok_or(BaselineCaptureFailure::Unsupported(
                "baselineMetrics.targets",
            ))?;
        let _ = target;
        let target_value = &raw_targets[target_id];
        let kind = target_value
            .get("kind")
            .and_then(Value::as_str)
            .filter(|kind| matches!(*kind, "part" | "group"))
            .ok_or(BaselineCaptureFailure::Unsupported(
                "baselineMetrics.targets.kind",
            ))?;
        let member_part_ids = require_string_list(target_value, "memberPartIds")?;
        let counts = project_baseline_counts(
            target_value
                .get("counts")
                .ok_or(BaselineCaptureFailure::Unsupported("baselineMetrics.targets.counts"))?,
        )?;
        let surface = project_baseline_surface(
            target_value
                .get("surface")
                .ok_or(BaselineCaptureFailure::Unsupported("baselineMetrics.targets.surface"))?,
        )?;
        targets.insert(
            target_id.clone(),
            json!({
                "kind": kind,
                "memberPartIds": member_part_ids,
                "counts": counts,
                "surface": surface,
            }),
        );
    }
    Ok(json!({
        "scope": {
            "targetIds": scope_target_ids,
            "counts": scope_counts,
            "surface": scope_surface,
        },
        "targets": Value::Object(targets),
        "scene": {
            "counts": scene_counts,
            "surface": scene_surface,
        },
    }))
}

fn expected_mask_length(sample_width: u64, sample_height: u64) -> usize {
    let bits = sample_width.saturating_mul(sample_height);
    let bytes = ((bits + 7) / 8) as usize;
    ((bytes + 2) / 3) * 4
}

fn project_mask_string(
    value: Option<&Value>,
    expected_len: usize,
    field: &'static str,
) -> Result<String, BaselineCaptureFailure> {
    let mask = value
        .and_then(Value::as_str)
        .filter(|mask| !mask.is_empty() && mask.len() == expected_len)
        .ok_or(BaselineCaptureFailure::Unsupported(field))?;
    Ok(mask.to_owned())
}

fn project_capture_view(
    group: &VisibilityGroup,
    render_value: &Value,
) -> Result<Value, BaselineCaptureFailure> {
    let width = render_value
        .get("width")
        .and_then(Value::as_u64)
        .filter(|value| (16..=1024).contains(value))
        .ok_or(BaselineCaptureFailure::Unsupported("render.width"))?;
    let height = render_value
        .get("height")
        .and_then(Value::as_u64)
        .filter(|value| (16..=1024).contains(value))
        .ok_or(BaselineCaptureFailure::Unsupported("render.height"))?;
    let matrix = |field: &str| -> Result<Value, BaselineCaptureFailure> {
        let entries = render_value
            .get(field)
            .and_then(Value::as_array)
            .filter(|entries| {
                entries.len() == 16
                    && entries
                        .iter()
                        .all(|entry| entry.as_f64().is_some_and(f64::is_finite))
            })
            .ok_or(BaselineCaptureFailure::Unsupported("render.cameraMatrices"))?;
        Ok(Value::Array(entries.clone()))
    };
    let view_matrix = matrix("viewMatrix")?;
    let projection_matrix = matrix("projectionMatrix")?;
    let render_heading = render_value
        .get("renderHeadingDegrees")
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite())
        .ok_or(BaselineCaptureFailure::Unsupported("render.cameraMatrices"))?;
    let raster_projection = render_value
        .get("rasterProjection")
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .ok_or(BaselineCaptureFailure::Unsupported("render.cameraMatrices"))?;
    let framing = render_value
        .get("framing")
        .filter(|value| value.is_object())
        .cloned()
        .ok_or(BaselineCaptureFailure::Unsupported("render.framing"))?;
    let mut camera_matrices = Map::new();
    camera_matrices.insert("viewMatrix".to_owned(), view_matrix);
    camera_matrices.insert("projectionMatrix".to_owned(), projection_matrix);
    camera_matrices.insert("renderHeadingDegrees".to_owned(), json!(render_heading));
    camera_matrices.insert("rasterProjection".to_owned(), json!(raster_projection));
    camera_matrices.insert("framing".to_owned(), framing);
    for field in ["fixedCamera", "camera"] {
        if let Some(value) = render_value.get(field).filter(|value| value.is_object()) {
            camera_matrices.insert(field.to_owned(), value.clone());
        }
    }
    camera_matrices.insert("animated".to_owned(), json!(group.animated));
    if let Some(camera_id) = render_value.get("cameraId").and_then(Value::as_str) {
        camera_matrices.insert("cameraId".to_owned(), json!(camera_id));
    }
    if let Some(pivot) = render_value.get("rasterPivot").filter(|value| value.is_object()) {
        camera_matrices.insert("pivot".to_owned(), pivot.clone());
    }
    if let Some(angle) = render_value
        .get("rasterAngleDegrees")
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite())
    {
        camera_matrices.insert("angleDegrees".to_owned(), json!(angle));
    }

    let measurement = project_visibility_measurement(render_value, &group.target_ids)
        .map_err(|_| BaselineCaptureFailure::Unsupported("visiblePixels"))?;
    let visible = render_value
        .get("visiblePixels")
        .and_then(Value::as_object)
        .ok_or(BaselineCaptureFailure::Unsupported("visiblePixels"))?;
    let masks = visible
        .get("masks")
        .and_then(Value::as_object)
        .ok_or(BaselineCaptureFailure::Unsupported("visiblePixels.masks"))?;
    if masks.get("encoding").and_then(Value::as_str) != Some("bits-base64") {
        return Err(BaselineCaptureFailure::Unsupported(
            "visiblePixels.masks.encoding",
        ));
    }
    let expected = expected_mask_length(measurement.sample_width, measurement.sample_height);
    let scene_mask = project_mask_string(
        masks.get("scene"),
        expected,
        "visiblePixels.masks.scene",
    )?;
    let visible_masks = masks
        .get("visible")
        .and_then(Value::as_object)
        .ok_or(BaselineCaptureFailure::Unsupported(
            "visiblePixels.masks.visible",
        ))?;
    let silhouette_masks = masks
        .get("silhouette")
        .and_then(Value::as_object)
        .ok_or(BaselineCaptureFailure::Unsupported(
            "visiblePixels.masks.silhouette",
        ))?;

    let metrics = project_baseline_metrics(render_value, &group.target_ids)?;
    let mut target_rows = Map::new();
    for id in &group.target_ids {
        let target = measurement
            .targets
            .get(id)
            .expect("requested target measured above");
        let visible_mask = project_mask_string(
            visible_masks.get(id),
            expected,
            "visiblePixels.masks.visible",
        )?;
        let silhouette_mask = project_mask_string(
            silhouette_masks.get(id),
            expected,
            "visiblePixels.masks.silhouette",
        )?;
        let status = if target.silhouette_pixels == 0 {
            "unmeasurable"
        } else if target.visible_pixels == 0 {
            "occluded"
        } else if target.visible_pixels >= target.silhouette_pixels {
            "visible"
        } else {
            "partial"
        };
        let mut row = Map::new();
        row.insert("visiblePixels".to_owned(), json!(target.visible_pixels));
        row.insert(
            "silhouettePixels".to_owned(),
            json!(target.silhouette_pixels),
        );
        row.insert(
            "visibilityRatio".to_owned(),
            match target.visibility_ratio {
                Some(ratio) => json!(ratio),
                None => Value::Null,
            },
        );
        row.insert("approximate".to_owned(), json!(target.approximate));
        row.insert("status".to_owned(), json!(status));
        if status == "unmeasurable" {
            row.insert("reason".to_owned(), json!("zero-silhouette"));
        } else if status == "occluded" {
            row.insert(
                "reason".to_owned(),
                json!("zero-visible-positive-silhouette"),
            );
        }
        let caveats = visibility_target_caveats(target);
        if !caveats.is_empty() {
            row.insert("caveats".to_owned(), json!(caveats));
        }
        row.insert(
            "masks".to_owned(),
            json!({
                "visible": visible_mask,
                "silhouette": silhouette_mask,
            }),
        );
        if let Some(composition) = &target.composition {
            row.insert("composition".to_owned(), composition.clone());
        }
        let metrics_target = &metrics["targets"][id];
        row.insert("kind".to_owned(), metrics_target["kind"].clone());
        row.insert(
            "memberPartIds".to_owned(),
            metrics_target["memberPartIds"].clone(),
        );
        row.insert("counts".to_owned(), metrics_target["counts"].clone());
        row.insert("surface".to_owned(), metrics_target["surface"].clone());
        target_rows.insert(id.clone(), Value::Object(row));
    }

    let mut camera = Map::new();
    match &group.camera {
        VisibilityCamera::CameraId(id) => {
            camera.insert("cameraId".to_owned(), json!(id));
        }
        VisibilityCamera::View(view) => {
            camera.insert("view".to_owned(), json!(view));
        }
    }
    if let Some(clip_id) = &group.clip_id {
        camera.insert("clipId".to_owned(), json!(clip_id));
    }
    if let Some(frame) = group.frame {
        camera.insert("frame".to_owned(), json!(frame));
    }
    let view_key = format!(
        "{}{}|clip:{}|frame:{}",
        group.camera.selector_key(),
        if group.animated { ":animated" } else { "" },
        group.clip_id.as_deref().unwrap_or(""),
        group
            .frame
            .map(|frame| frame.to_string())
            .unwrap_or_default()
    );
    let mut view = Map::new();
    view.insert("key".to_owned(), json!(view_key));
    view.insert("camera".to_owned(), Value::Object(camera));
    let mut pose = Map::new();
    pose.insert("clipId".to_owned(), json!(group.clip_id));
    pose.insert("frame".to_owned(), json!(group.frame));
    pose.insert(
        "rest".to_owned(),
        json!(group.clip_id.is_none() && group.frame.is_none()),
    );
    if group.animated {
        pose.insert("animated".to_owned(), json!(true));
    }
    view.insert("pose".to_owned(), Value::Object(pose));
    view.insert(
        "viewport".to_owned(),
        json!({
            "width": width,
            "height": height,
            "sampleWidth": measurement.sample_width,
            "sampleHeight": measurement.sample_height,
        }),
    );
    view.insert(
        "cameraMatrices".to_owned(),
        Value::Object(camera_matrices),
    );
    view.insert(
        "scope".to_owned(),
        json!({
            "targetIds": group.target_ids,
            "counts": metrics["scope"]["counts"],
            "surface": metrics["scope"]["surface"],
        }),
    );
    view.insert(
        "scene".to_owned(),
        json!({
            "counts": metrics["scene"]["counts"],
            "surface": metrics["scene"]["surface"],
        }),
    );
    view.insert("targets".to_owned(), Value::Object(target_rows));
    if let Some(appearance) = render_value.get("appearance").filter(|value| value.is_object()) {
        view.insert("appearance".to_owned(), appearance.clone());
    }
    view.insert(
        "masks".to_owned(),
        json!({
            "encoding": "bits-base64",
            "scene": scene_mask,
        }),
    );
    if !measurement.caveats.is_empty() {
        view.insert("caveats".to_owned(), json!(measurement.caveats));
    }
    match render_value.get("png").and_then(Value::as_str) {
        Some(png) if !png.is_empty() && png.len() <= 512 * 1024 => {
            view.insert(
                "thumbnail".to_owned(),
                json!({
                    "included": true,
                    "mimeType": "image/png",
                    "width": width,
                    "height": height,
                    "png": png,
                }),
            );
        }
        _ => {
            view.insert("thumbnail".to_owned(), json!({ "included": false }));
        }
    }
    Ok(Value::Object(view))
}

fn baseline_receipt(snapshot: &Value, insert: &BaselineInsert) -> Value {
    let mut views: Vec<Value> = Vec::new();
    for view in snapshot["views"].as_array().into_iter().flatten() {
        let mut view_summary = Map::new();
        for field in ["key", "camera", "pose", "viewport", "cameraMatrices", "scope", "caveats"] {
            if let Some(value) = view.get(field) {
                view_summary.insert(field.to_owned(), value.clone());
            }
        }
        let mut target_rows = Map::new();
        for (id, row) in view["targets"].as_object().into_iter().flatten() {
            let mut projected = row.clone();
            if let Some(object) = projected.as_object_mut() {
                object.remove("masks");
                object.insert("masksStored".to_owned(), json!(true));
            }
            target_rows.insert(id.clone(), projected);
        }
        view_summary.insert("targets".to_owned(), Value::Object(target_rows));
        view_summary.insert("masksStored".to_owned(), json!(true));
        view_summary.insert(
            "thumbnail".to_owned(),
            json!({
                "included": view["thumbnail"]["included"].as_bool().unwrap_or(false),
                "stored": view["thumbnail"]["included"].as_bool().unwrap_or(false),
            }),
        );
        views.push(Value::Object(view_summary));
    }
    json!({
        "kind": "model-baseline",
        "requested": true,
        "captured": true,
        "baselineId": insert.id,
        "revision": snapshot["revision"],
        "generation": snapshot["generation"],
        "readOnly": true,
        "scope": snapshot["scope"],
        "targets": snapshot["targets"],
        "counts": snapshot["counts"],
        "surface": snapshot["surface"],
        "views": Value::Array(views),
        "cache": {
            "maxBaselines": MAX_BASELINE_ENTRIES,
            "ttlSeconds": BASELINE_TTL_MS / 1000,
            "maxBytes": MAX_BASELINE_BYTES,
            "eviction": "oldest-first",
            "storedCount": insert.stored_count,
            "storedBytes": insert.stored_bytes,
            "entryBytes": insert.size_bytes,
        },
        "note": "Baseline stored immutably in memory for this editor session, grant and project generation; masks and optional thumbnails stay in the cache, not in this receipt. No archive or filesystem path is stored.",
    })
}

async fn capture_baseline_snapshot(
    transport: &dyn SceneTransport,
    cache: &std::sync::Mutex<BaselineCache>,
    pinned: u64,
    generation: &str,
    checks: &[VisibilityCheck],
) -> Result<Result<(Value, BaselineInsert), BaselineCaptureFailure>, CallToolResult> {
    let mut groups: Vec<VisibilityGroup> = Vec::new();
    for check in checks {
        if let Some(group) = groups.iter_mut().find(|group| {
            group.camera == check.camera
                && group.clip_id == check.clip_id
                && group.frame == check.frame
                && group.animated == check.animated
        }) {
            for id in &check.target_ids {
                if !group.target_ids.iter().any(|existing| existing == id) {
                    group.target_ids.push(id.clone());
                }
            }
            if check.deliberate_crop {
                for id in &check.target_ids {
                    if !group.deliberate_crop_targets.iter().any(|existing| existing == id) {
                        group.deliberate_crop_targets.push(id.clone());
                    }
                }
            }
        } else {
            groups.push(VisibilityGroup {
                camera: check.camera.clone(),
                clip_id: check.clip_id.clone(),
                frame: check.frame,
                animated: check.animated,
                target_ids: check.target_ids.clone(),
                deliberate_crop_targets: if check.deliberate_crop {
                    check.target_ids.clone()
                } else {
                    Vec::new()
                },
            });
        }
    }
    if groups.is_empty() || groups.len() > MAX_BASELINE_VIEWS {
        return Err(tool_argument_error(
            &format!(
                "review_model.captureBaseline accepts 1 to {MAX_BASELINE_VIEWS} fixed views from visibilityChecks (offending path: captureBaseline)."
            ),
            "captureBaseline",
            BASELINE_GUIDANCE,
        ));
    }
    let mut views: Vec<Value> = Vec::with_capacity(groups.len());
    let mut first_metrics: Option<Value> = None;
    for group in &groups {
        let mut render_request = Map::new();
        render_request.insert("baseRevision".to_owned(), json!(pinned));
        render_request.insert("width".to_owned(), json!(BASELINE_VIEW_SIZE));
        render_request.insert("height".to_owned(), json!(BASELINE_VIEW_SIZE));
        match &group.camera {
            VisibilityCamera::CameraId(id) => {
                render_request.insert("cameraId".to_owned(), json!(id));
            }
            VisibilityCamera::View(view) => {
                render_request.insert("view".to_owned(), json!(view));
            }
        }
        if let Some(clip_id) = &group.clip_id {
            render_request.insert("clipId".to_owned(), json!(clip_id));
        }
        if let Some(frame) = group.frame {
            render_request.insert("frame".to_owned(), json!(frame));
        }
        if group.animated {
            render_request.insert("animated".to_owned(), json!(true));
        }
        if !group.deliberate_crop_targets.is_empty() {
            render_request.insert(
                "deliberateCropTargets".to_owned(),
                json!(group.deliberate_crop_targets),
            );
        }
        render_request.insert(
            "visiblePixelTargets".to_owned(),
            json!(group.target_ids),
        );
        render_request.insert("visiblePixelMasks".to_owned(), json!(true));
        let render_value = match transport.render(Value::Object(render_request)).await {
            Ok(value) => value,
            Err(error) => {
                if matches!(
                    error.code.as_str(),
                    codes::ACCESS_DENIED
                        | codes::SESSION_ENDED
                        | codes::PROJECT_REPLACED
                        | codes::SCENE_RESET
                        | codes::APP_UNAVAILABLE
                ) {
                    if let Ok(mut cache) = cache.lock() {
                        cache.invalidate_revoked();
                    }
                }
                return Ok(Err(BaselineCaptureFailure::Transport {
                    code: error.code,
                    message: error.message,
                }));
            }
        };
        match render_value.get("ok").and_then(Value::as_bool) {
            Some(true) => {}
            Some(false) => {
                let code = render_value
                    .get("code")
                    .and_then(Value::as_str)
                    .unwrap_or("invalid-arguments");
                let message = render_value
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("baseline capture render failed");
                if code == "stale-revision" {
                    return Err(tool_error(
                        "stale-revision",
                        &format!(
                            "review_model pinned revision {pinned} but baseline capture reported stale-revision; no baseline was stored. Reinspect and retry. {BASELINE_GUIDANCE}"
                        ),
                    ));
                }
                return Err(tool_error(
                    "invalid-arguments",
                    &format!(
                        "Baseline capture scope is invalid ({code}: {message}); no baseline was stored. {BASELINE_GUIDANCE}"
                    ),
                ));
            }
            None => {
                return Ok(Err(BaselineCaptureFailure::Unsupported(
                    "render.result",
                )))
            }
        }
        let revision = response_revision(&render_value).ok_or_else(|| {
            incompatible("The Modler app returned an unexpected baseline capture render result.")
        })?;
        if revision != pinned {
            return Err(stale_revision(pinned, revision));
        }
        let metrics = match project_baseline_metrics(&render_value, &group.target_ids) {
            Ok(metrics) => metrics,
            Err(failure) => return Ok(Err(failure)),
        };
        let view = match project_capture_view(group, &render_value) {
            Ok(view) => view,
            Err(failure) => return Ok(Err(failure)),
        };
        if first_metrics.is_none() {
            first_metrics = Some(metrics);
        }
        views.push(view);
    }
    let metrics = first_metrics.expect("at least one captured view");
    let snapshot = json!({
        "kind": "model-baseline",
        "revision": pinned,
        "generation": generation,
        "readOnly": true,
        "scope": metrics["scope"],
        "targets": metrics["targets"],
        "counts": metrics["scene"]["counts"],
        "surface": metrics["scene"]["surface"],
        "views": Value::Array(views),
        "cachePolicy": {
            "maxBaselines": MAX_BASELINE_ENTRIES,
            "ttlSeconds": BASELINE_TTL_MS / 1000,
            "maxBytes": MAX_BASELINE_BYTES,
            "eviction": "oldest-first",
            "scope": "editor session, grant and project generation",
        },
        "note": "Immutable read-only baseline stored in memory; masks are bit-packed row-major MSB-first base64 at the reported sample size. No archive or filesystem path is stored.",
    });
    let (insert, stored) = {
        let mut guard = cache.lock().unwrap_or_else(|error| error.into_inner());
        let now = guard.now_ms();
        match guard.capture(generation, snapshot.clone(), now) {
            Ok(insert) => {
                let stored = guard
                    .lookup(generation, &insert.id)
                    .unwrap_or_else(|_| snapshot);
                (insert, stored)
            }
            Err(BaselineCaptureError::TooLarge { size_bytes }) => {
                return Err(tool_error(
                    "invalid-arguments",
                    &format!(
                        "Baseline snapshot is {size_bytes} bytes, above the {MAX_BASELINE_BYTES}-byte per-session cache limit; reduce views or targets and capture again. {BASELINE_GUIDANCE}"
                    ),
                ));
            }
        }
    };
    Ok(Ok((stored, insert)))
}

fn decode_bits_base64(input: &str) -> Option<Vec<u8>> {
    let mut output = Vec::new();
    let mut buffer: u32 = 0;
    let mut bits: u32 = 0;
    for byte in input.bytes() {
        if byte == b'=' {
            continue;
        }
        let value = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return None,
        };
        buffer = (buffer << 6) | u32::from(value);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            output.push(((buffer >> bits) & 0xff) as u8);
            buffer &= (1u32 << bits).wrapping_sub(1);
        }
    }
    if bits >= 6 {
        return None;
    }
    Some(output)
}

fn mask_iou(base: Option<&Value>, current: Option<&Value>) -> Value {
    let base_text = base.and_then(Value::as_str);
    let current_text = current.and_then(Value::as_str);
    let (Some(base_text), Some(current_text)) = (base_text, current_text) else {
        return json!({
            "status": "unmeasured",
            "reason": "mask-unavailable",
            "iou": null,
        });
    };
    let (Some(base_bytes), Some(current_bytes)) = (
        decode_bits_base64(base_text),
        decode_bits_base64(current_text),
    ) else {
        return json!({
            "status": "unmeasured",
            "reason": "mask-invalid",
            "iou": null,
        });
    };
    if base_bytes.len() != current_bytes.len() {
        return json!({
            "status": "unmeasured",
            "reason": "mask-size-changed",
            "iou": null,
        });
    }
    let mut baseline_pixels = 0u64;
    let mut current_pixels = 0u64;
    let mut intersection = 0u64;
    let mut union = 0u64;
    for (left, right) in base_bytes.iter().zip(current_bytes.iter()) {
        baseline_pixels += u64::from(left.count_ones());
        current_pixels += u64::from(right.count_ones());
        intersection += u64::from((left & right).count_ones());
        union += u64::from((left | right).count_ones());
    }
    if union == 0 {
        return json!({
            "status": "unmeasured",
            "reason": "empty-union",
            "baselinePixels": baseline_pixels,
            "currentPixels": current_pixels,
            "intersection": 0,
            "union": 0,
            "iou": null,
        });
    }
    json!({
        "status": "measured",
        "baselinePixels": baseline_pixels,
        "currentPixels": current_pixels,
        "intersection": intersection,
        "union": union,
        "iou": round_ratio(intersection as f64 / union as f64),
    })
}

fn round_ratio(value: f64) -> f64 {
    let rounded = (value * 1_000_000.0).round() / 1_000_000.0;
    if rounded == 0.0 {
        0.0
    } else {
        rounded
    }
}

fn round_delta(value: f64) -> f64 {
    let rounded = (value * 1_000_000.0).round() / 1_000_000.0;
    if rounded == 0.0 {
        0.0
    } else {
        rounded
    }
}

const COUNT_FIELDS: [&str; 10] = [
    "partCount",
    "groupCount",
    "faceCount",
    "paintableFaceCount",
    "clipCount",
    "materialCount",
    "vertexCount",
    "triangleCount",
    "mappedFaceCount",
    "normalMappedFaceCount",
];

fn compare_counts(base: Option<&Value>, current: Option<&Value>) -> Value {
    let Some(base_value) = base else {
        return json!({
            "status": "unmeasured",
            "reason": "baseline-counts-missing",
            "baseline": Value::Null,
            "current": current.cloned().unwrap_or(Value::Null),
            "delta": Value::Null,
        });
    };
    let Some(current_value) = current else {
        return json!({
            "status": "unmeasured",
            "reason": "current-counts-missing",
            "baseline": base_value,
            "current": Value::Null,
            "delta": Value::Null,
        });
    };
    let mut baseline = Map::new();
    let mut current_out = Map::new();
    let mut delta = Map::new();
    let mut complete = true;
    for field in COUNT_FIELDS {
        let b = base_value.get(field).and_then(Value::as_u64);
        let c = current_value.get(field).and_then(Value::as_u64);
        match (b, c) {
            (Some(b), Some(c)) => {
                baseline.insert(field.to_owned(), json!(b));
                current_out.insert(field.to_owned(), json!(c));
                let diff = c as i128 - b as i128;
                delta.insert(field.to_owned(), json!(diff as i64));
            }
            _ => {
                complete = false;
                baseline.insert(field.to_owned(), Value::Null);
                current_out.insert(field.to_owned(), Value::Null);
                delta.insert(field.to_owned(), Value::Null);
            }
        }
    }
    json!({
        "status": if complete { "measured" } else { "partial" },
        "baseline": Value::Object(baseline),
        "current": Value::Object(current_out),
        "delta": Value::Object(delta),
    })
}

fn surface_fraction_delta(
    base_surface: &Value,
    current_surface: &Value,
    fraction_field: &str,
) -> (Value, &'static str, Value, Value) {
    let base_fraction = base_surface
        .get(fraction_field)
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite());
    let current_fraction = current_surface
        .get(fraction_field)
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite());
    let base_reason = base_surface.get("unmeasuredReason").cloned().unwrap_or(Value::Null);
    let current_reason = current_surface.get("unmeasuredReason").cloned().unwrap_or(Value::Null);
    match (base_fraction, current_fraction) {
        (Some(base), Some(current)) => (
            json!(round_delta(current - base)),
            "measured",
            base_reason,
            current_reason,
        ),
        (None, _) => (
            Value::Null,
            "unmeasured",
            base_reason,
            current_reason,
        ),
        (_, None) => (
            Value::Null,
            "unmeasured",
            base_reason,
            current_reason,
        ),
    }
}

fn compare_surface(base: Option<&Value>, current: Option<&Value>) -> Value {
    let Some(base_value) = base else {
        return json!({
            "status": "unmeasured",
            "reason": "baseline-surface-missing",
            "baseline": Value::Null,
            "current": current.cloned().unwrap_or(Value::Null),
            "delta": Value::Null,
        });
    };
    let Some(current_value) = current else {
        return json!({
            "status": "unmeasured",
            "reason": "current-surface-missing",
            "baseline": base_value,
            "current": Value::Null,
            "delta": Value::Null,
        });
    };
    let number_field = |value: &Value, field: &str| -> Option<f64> {
        value
            .get(field)
            .and_then(Value::as_f64)
            .filter(|number| number.is_finite())
    };
    let area_delta = |field: &str| -> Value {
        match (number_field(base_value, field), number_field(current_value, field)) {
            (Some(base), Some(current)) => json!(round_delta(current - base)),
            _ => Value::Null,
        }
    };
    let base_measured = number_field(base_value, "measuredArea").unwrap_or(0.0);
    let current_measured = number_field(current_value, "measuredArea").unwrap_or(0.0);
    let (mapped_fraction_delta, mapped_status, base_mapped_reason, current_mapped_reason) =
        surface_fraction_delta(base_value, current_value, "mappedAreaFraction");
    let (
        normal_fraction_delta,
        normal_status,
        base_normal_reason,
        current_normal_reason,
    ) = surface_fraction_delta(base_value, current_value, "normalMappedAreaFraction");
    let mapped_measured = base_measured > 0.0
        && current_measured > 0.0
        && mapped_status == "measured";
    let normal_measured = base_measured > 0.0
        && current_measured > 0.0
        && normal_status == "measured";
    let mut delta = Map::new();
    delta.insert("measuredArea".to_owned(), area_delta("measuredArea"));
    delta.insert("mappedArea".to_owned(), area_delta("mappedArea"));
    delta.insert("normalMappedArea".to_owned(), area_delta("normalMappedArea"));
    delta.insert("mappedAreaFraction".to_owned(), mapped_fraction_delta);
    delta.insert(
        "mappedAreaFractionStatus".to_owned(),
        json!(if mapped_measured { "measured" } else { "unmeasured" }),
    );
    delta.insert(
        "mappedAreaFractionUnmeasured".to_owned(),
        if mapped_measured {
            Value::Null
        } else {
            json!({
                "baselineReason": base_mapped_reason,
                "currentReason": current_mapped_reason,
                "denominator": if base_measured <= 0.0 || current_measured <= 0.0 {
                    "empty-denominator"
                } else {
                    "unmeasured"
                },
            })
        },
    );
    delta.insert("normalMappedAreaFraction".to_owned(), normal_fraction_delta);
    delta.insert(
        "normalMappedAreaFractionStatus".to_owned(),
        json!(if normal_measured { "measured" } else { "unmeasured" }),
    );
    delta.insert(
        "normalMappedAreaFractionUnmeasured".to_owned(),
        if normal_measured {
            Value::Null
        } else {
            json!({
                "baselineReason": base_normal_reason,
                "currentReason": current_normal_reason,
                "denominator": if base_measured <= 0.0 || current_measured <= 0.0 {
                    "empty-denominator"
                } else {
                    "unmeasured"
                },
            })
        },
    );
    for field in [
        "faceCount",
        "mappedFaceCount",
        "paintableFaceCount",
        "normalMappedFaceCount",
    ] {
        let base = base_value.get(field).and_then(Value::as_u64);
        let current = current_value.get(field).and_then(Value::as_u64);
        delta.insert(
            field.to_owned(),
            match (base, current) {
                (Some(b), Some(c)) => json!(c as i128 as i64 - b as i128 as i64),
                _ => Value::Null,
            },
        );
    }
    json!({
        "status": "measured",
        "baseline": base_value,
        "current": current_value,
        "delta": Value::Object(delta),
        "caveats": [
            "mapped and normal-mapped world surface fractions are area ratios only; a higher UV fraction cannot prove that markings survived",
            "empty measured denominators are reported as unmeasured, never as a zero fraction delta",
        ],
    })
}

fn appearance_lighting(app: Option<&Value>) -> Option<Value> {
    app.and_then(|value| value.get("lighting"))
        .filter(|value| value.is_object())
        .cloned()
}

fn appearance_mean_rgb(
    app: Option<&Value>,
    scope: &str,
    target_id: Option<&str>,
) -> Option<[f64; 3]> {
    let app = app?;
    let entry = match target_id {
        None => app.get(scope),
        Some(id) => app.get("targets").and_then(|targets| targets.get(id)),
    }?;
    let rgb = entry.get("meanRgb")?.as_array()?;
    if rgb.len() != 3 {
        return None;
    }
    let channels = rgb
        .iter()
        .map(Value::as_f64)
        .collect::<Option<Vec<_>>>()?;
    Some([channels[0], channels[1], channels[2]])
}

fn appearance_color_delta(
    baseline: [f64; 3],
    current: [f64; 3],
) -> ([f64; 3], bool) {
    let delta = [
        round_delta(current[0] - baseline[0]),
        round_delta(current[1] - baseline[1]),
        round_delta(current[2] - baseline[2]),
    ];
    let changed = delta
        .iter()
        .any(|channel| channel.abs() >= 0.5);
    (delta, changed)
}

fn compare_color_appearance(
    baseline: Option<[f64; 3]>,
    current: Option<[f64; 3]>,
    coverage_constant: bool,
    lighting_changed: bool,
    lighting_unmeasured: bool,
) -> Value {
    if !coverage_constant {
        return json!({
            "status": "skipped",
            "reason": "coverage-changed",
            "coverageConstant": false,
            "lightingChanged": lighting_changed,
            "confounded": lighting_changed,
        });
    }
    if baseline.is_none() || current.is_none() {
        return json!({
            "status": "unmeasured",
            "reason": "mean-color-unavailable",
            "coverageConstant": true,
            "lightingChanged": lighting_changed,
            "confounded": lighting_changed,
        });
    }
    if lighting_unmeasured {
        return json!({
            "status": "unmeasured",
            "reason": "lighting-unavailable",
            "coverageConstant": true,
            "lightingChanged": false,
            "confounded": false,
        });
    }
    let (baseline, current) = (baseline.unwrap(), current.unwrap());
    let (delta, changed) = appearance_color_delta(baseline, current);
    if lighting_changed {
        json!({
            "status": "confounded",
            "reason": "lighting-changed",
            "coverageConstant": true,
            "lightingChanged": true,
            "confounded": true,
            "baselineMeanRgb": baseline,
            "currentMeanRgb": current,
            "deltaRgb": delta,
            "channelChanged": changed,
            "note": "Lighting changed between baseline and current render; fixed-view color change is confounded and cannot establish repaint or visual improvement.",
        })
    } else {
        json!({
            "status": if changed { "changed" } else { "unchanged" },
            "coverageConstant": true,
            "lightingChanged": false,
            "confounded": false,
            "baselineMeanRgb": baseline,
            "currentMeanRgb": current,
            "deltaRgb": delta,
            "note": "Fixed-view mean color over identical visible coverage; numeric color delta never proves visual improvement.",
        })
    }
}

fn compare_appearance_scope(
    base_app: Option<&Value>,
    current_app: Option<&Value>,
    target_id: Option<&str>,
    coverage_constant: bool,
    lighting_changed: bool,
    lighting_unmeasured: bool,
) -> Value {
    if !coverage_constant {
        return compare_color_appearance(None, None, false, lighting_changed, lighting_unmeasured);
    }
    if base_app.is_none() || current_app.is_none() {
        return json!({
            "status": "unmeasured",
            "reason": "appearance-unavailable",
            "coverageConstant": true,
            "lightingChanged": lighting_changed,
            "confounded": lighting_changed,
        });
    }
    let baseline = appearance_mean_rgb(base_app, "scene", target_id);
    let current = appearance_mean_rgb(current_app, "scene", target_id);
    compare_color_appearance(
        baseline,
        current,
        true,
        lighting_changed,
        lighting_unmeasured,
    )
}

fn current_target_visibility(render: &Value, target_id: &str) -> Value {
    let visible_pixels = render["visiblePixels"]["visibility"][target_id]
        .get("visiblePixels")
        .and_then(Value::as_u64)
        .or_else(|| {
            render["visiblePixels"]["counts"][target_id]
                .as_u64()
        });
    let silhouette_pixels = render["visiblePixels"]["visibility"][target_id]
        .get("silhouettePixels")
        .and_then(Value::as_u64)
        .or_else(|| {
            render["visiblePixels"]["silhouettes"][target_id]
                .as_u64()
        });
    let ratio = render["visiblePixels"]["visibility"][target_id]
        .get("visibilityRatio")
        .and_then(Value::as_f64)
        .or_else(|| {
            match (visible_pixels, silhouette_pixels) {
                (Some(visible), Some(silhouette)) if silhouette > 0 => {
                    Some(visible as f64 / silhouette as f64)
                }
                _ => None,
            }
        });
    let approximate = render["visiblePixels"]["visibility"][target_id]
        .get("approximate")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let status = match (visible_pixels, silhouette_pixels) {
        (_, Some(0)) => "unmeasurable",
        (Some(0), Some(_)) => "occluded",
        (Some(visible), Some(silhouette)) if visible >= silhouette => "visible",
        (Some(_), Some(_)) => "partial",
        _ => "unmeasured",
    };
    json!({
        "status": status,
        "visiblePixels": visible_pixels,
        "silhouettePixels": silhouette_pixels,
        "visibilityRatio": ratio.map(round_ratio),
        "approximate": approximate,
    })
}

fn push_unique_string(list: &mut Vec<String>, value: &str) {
    if !list.iter().any(|existing| existing == value) {
        list.push(value.to_owned());
    }
}

fn compare_view_flag_finding(
    code: &str,
    view_key: &str,
    reason: &str,
    extra: Value,
) -> Value {
    let mut map = Map::new();
    map.insert("code".to_owned(), json!(code));
    map.insert("evidence".to_owned(), json!("measured"));
    map.insert("view".to_owned(), json!(view_key));
    map.insert("reason".to_owned(), json!(reason));
    map.insert(
        "note".to_owned(),
        json!("Baseline view correspondence is uncertain; affected deltas were skipped and no zero value is reported."),
    );
    if let Value::Object(extra) = extra {
        for (key, value) in extra {
            map.insert(key, value);
        }
    }
    Value::Object(map)
}

fn skipped_compare_view(
    view: &Value,
    reason: &str,
    flag: &str,
    detail: &str,
) -> Value {
    let key = view
        .get("key")
        .and_then(Value::as_str)
        .unwrap_or("unknown-view");
    let finding_code = match flag {
        "camera-missing" => "compare-camera-missing",
        "camera-changed" => "compare-camera-changed",
        "pose-incompatible" => "compare-pose-incompatible",
        "camera-matrices-mismatch" => "compare-camera-matrices-mismatch",
        _ => "compare-view-unavailable",
    };
    json!({
        "key": key,
        "camera": view.get("camera").cloned().unwrap_or(Value::Null),
        "pose": view.get("pose").cloned().unwrap_or(Value::Null),
        "viewport": view.get("viewport").cloned().unwrap_or(Value::Null),
        "status": "skipped",
        "reason": reason,
        "flags": [flag],
        "skippedDeltas": [{
            "view": key,
            "reason": reason,
            "detail": detail,
        }],
        "findings": [compare_view_flag_finding(
            finding_code,
            key,
            reason,
            json!({ "detail": detail, "camera": view.get("camera").cloned().unwrap_or(Value::Null) }),
        )],
        "targets": {},
        "silhouetteIoU": { "status": "unmeasured", "reason": reason, "iou": null },
    })
}

fn composition_bounds_field(composition: &Value, field: &str) -> Option<f64> {
    composition
        .get("occupiedBounds")
        .and_then(|bounds| bounds.get(field))
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite())
}

fn composition_fraction(composition: &Value, field: &str) -> Option<f64> {
    composition
        .get(field)
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite())
}

fn composition_contrast_reason(composition: &Value) -> Option<String> {
    composition
        .pointer("/contrast/reason")
        .and_then(Value::as_str)
        .map(str::to_owned)
}

fn compare_composition_targets(
    baseline: Option<&Value>,
    current: Option<&Value>,
    lighting_changed: bool,
    lighting_unmeasured: bool,
    resolution_matched: bool,
) -> Option<Value> {
    if baseline.is_none() && current.is_none() {
        return None;
    }
    let mut flags: Vec<String> = Vec::new();
    for composition in [baseline, current].into_iter().flatten() {
        for flag in composition_flags(composition) {
            push_unique_string(&mut flags, &flag);
        }
    }
    if lighting_changed {
        push_unique_string(&mut flags, "lighting-changed");
    }
    if lighting_unmeasured {
        push_unique_string(&mut flags, "lighting-unmeasured");
    }
    if !resolution_matched {
        push_unique_string(&mut flags, "resolution-changed");
    }
    if baseline.is_none() || current.is_none() {
        push_unique_string(&mut flags, "missing-composition");
    }
    let mut caveats: Vec<String> = Vec::new();
    if lighting_changed {
        push_unique_string(&mut caveats, "lighting-changed");
    }
    if lighting_unmeasured {
        push_unique_string(&mut caveats, "lighting-unmeasured");
    }
    if !resolution_matched {
        push_unique_string(&mut caveats, "resolution-changed");
    }
    for flag in &flags {
        if matches!(
            flag.as_str(),
            "occluded"
                | "clipped"
                | "deliberate-crop"
                | "transparent"
                | "transparent-foreground"
                | "missing-masks"
                | "missing-composition"
                | "subpixel-mask"
                | "unknown-background"
                | "unmeasurable"
        ) {
            push_unique_string(&mut caveats, flag);
        }
    }
    let base_margin = baseline.and_then(composition_margin_min);
    let current_margin = current.and_then(composition_margin_min);
    let base_visible = baseline.and_then(|value| composition_fraction(value, "visibleFraction"));
    let current_visible = current.and_then(|value| composition_fraction(value, "visibleFraction"));
    let base_frame = baseline.and_then(|value| composition_fraction(value, "occupiedFrameFraction"));
    let current_frame =
        current.and_then(|value| composition_fraction(value, "occupiedFrameFraction"));
    let delta = |left: Option<f64>, right: Option<f64>| -> Value {
        match (left, right) {
            (Some(base), Some(current)) if resolution_matched => {
                json!(round_delta(current - base))
            }
            _ => Value::Null,
        }
    };
    let bound_delta = |field: &str| -> Value {
        match (
            baseline.and_then(|value| composition_bounds_field(value, field)),
            current.and_then(|value| composition_bounds_field(value, field)),
        ) {
            (Some(base), Some(current)) if resolution_matched => {
                json!(round_delta(current - base))
            }
            _ => Value::Null,
        }
    };
    let base_contrast = baseline.and_then(composition_contrast_mean);
    let current_contrast = current.and_then(composition_contrast_mean);
    let contrast_status = if !resolution_matched {
        "unmeasured"
    } else if lighting_changed {
        "confounded-lighting"
    } else if lighting_unmeasured {
        "lighting-unmeasured"
    } else if base_contrast.is_some() && current_contrast.is_some() {
        "measured"
    } else {
        "unmeasured"
    };
    let contrast_delta = if contrast_status == "measured" {
        match (base_contrast, current_contrast) {
            (Some(base), Some(current)) => json!(round_delta(current - base)),
            _ => Value::Null,
        }
    } else {
        Value::Null
    };
    let contrast_caveat = match contrast_status {
        "confounded-lighting" => Some(
            "Lighting inputs changed between baseline and comparison; edge-contrast deltas are confounded and were not computed.",
        ),
        "lighting-unmeasured" => Some(
            "Lighting inputs were unavailable for one side; edge-contrast deltas are unverified.",
        ),
        "unmeasured" => {
            if !resolution_matched {
                Some("Resolution or sample dimensions changed; edge-contrast deltas were skipped.")
            } else {
                current
                    .and_then(composition_contrast_reason)
                    .or_else(|| baseline.and_then(composition_contrast_reason))
                    .map(|reason| match reason.as_str() {
                        "unknown-background" => {
                            "Transparent/unrendered background pixels make edge contrast unmeasured (unknown-background)."
                        }
                        "no-visible-silhouette-edge" => {
                            "No visible silhouette-to-background edge was sampled; edge contrast is unmeasured."
                        }
                        "zero-silhouette" => {
                            "Zero silhouette in framing; edge contrast is unmeasured."
                        }
                        "frame-unavailable" => {
                            "Rendered frame pixels were unavailable; edge contrast is unmeasured."
                        }
                        _ => "Edge contrast was unmeasured for at least one sampled frame.",
                    })
            }
        }
        _ => None,
    };
    let status = match (baseline.is_some(), current.is_some(), resolution_matched) {
        (true, true, true) => "compared",
        _ => "partial",
    };
    let reason = match (baseline.is_some(), current.is_some(), resolution_matched) {
        (_, _, false) => Some("resolution-changed"),
        (false, _, _) => Some("baseline-composition-unmeasured"),
        (_, false, _) => Some("current-composition-unmeasured"),
        _ => None,
    };
    let mut comparison = Map::new();
    comparison.insert("status".to_owned(), json!(status));
    if let Some(reason) = reason {
        comparison.insert("reason".to_owned(), json!(reason));
    }
    comparison.insert(
        "baseline".to_owned(),
        baseline.cloned().unwrap_or(Value::Null),
    );
    comparison.insert(
        "current".to_owned(),
        current.cloned().unwrap_or(Value::Null),
    );
    comparison.insert(
        "delta".to_owned(),
        json!({
            "status": if resolution_matched && baseline.is_some() && current.is_some() {
                "measured"
            } else {
                "skipped"
            },
            "minEdgeMargin": delta(base_margin, current_margin),
            "visibleFraction": delta(base_visible, current_visible),
            "occupiedFrameFraction": delta(base_frame, current_frame),
            "minX": bound_delta("minX"),
            "minY": bound_delta("minY"),
            "maxX": bound_delta("maxX"),
            "maxY": bound_delta("maxY"),
        }),
    );
    comparison.insert(
        "contrast".to_owned(),
        json!({
            "status": contrast_status,
            "baselineMeanAbsoluteDelta": base_contrast.map(round_ratio),
            "currentMeanAbsoluteDelta": current_contrast.map(round_ratio),
            "delta": contrast_delta,
            "caveat": contrast_caveat,
        }),
    );
    comparison.insert("flags".to_owned(), json!(flags));
    comparison.insert("caveats".to_owned(), json!(caveats));
    Some(Value::Object(comparison))
}

async fn compare_baseline_view(
    transport: &dyn SceneTransport,
    pinned: u64,
    baseline_id: &str,
    view_index: usize,
    view: &Value,
    fallback_scene_counts: Option<&Value>,
    fallback_scene_surface: Option<&Value>,
) -> Result<Value, CallToolResult> {
    let Some(_view_object) = view.as_object() else {
        return Ok(skipped_compare_view(
            view,
            "invalid-baseline-view",
            "invalid-baseline-view",
            "The stored baseline view record is malformed.",
        ));
    };
    let key = view
        .get("key")
        .and_then(Value::as_str)
        .unwrap_or("unknown-view")
        .to_owned();
    let matrices = view.get("cameraMatrices").and_then(Value::as_object);
    let Some(matrices) = matrices else {
        return Ok(skipped_compare_view(
            view,
            "camera-matrices-missing",
            "camera-missing",
            "The stored baseline view has no camera matrices.",
        ));
    };
    let Some(view_matrix) = matrices.get("viewMatrix").filter(|value| value.is_array()) else {
        return Ok(skipped_compare_view(
            view,
            "camera-matrices-missing",
            "camera-missing",
            "The stored baseline view has no view matrix.",
        ));
    };
    let Some(projection_matrix) = matrices
        .get("projectionMatrix")
        .filter(|value| value.is_array())
    else {
        return Ok(skipped_compare_view(
            view,
            "camera-matrices-missing",
            "camera-missing",
            "The stored baseline view has no projection matrix.",
        ));
    };
    let pivot = matrices
        .get("pivot")
        .filter(|value| value.is_object())
        .cloned()
        .unwrap_or_else(|| json!({ "x": 0.0, "y": 0.0, "z": 0.0 }));
    let angle_degrees = matrices
        .get("angleDegrees")
        .and_then(Value::as_f64)
        .or_else(|| matrices.get("renderHeadingDegrees").and_then(Value::as_f64))
        .unwrap_or(0.0);
    let pose = view.get("pose").cloned().unwrap_or_else(|| json!({ "rest": true }));
    let pose_clip = pose.get("clipId").and_then(Value::as_str).map(str::to_owned);
    let pose_frame = pose.get("frame").and_then(Value::as_u64);
    let animated = matrices.get("animated").and_then(Value::as_bool) == Some(true)
        || pose.get("animated").and_then(Value::as_bool) == Some(true);
    if pose_clip.is_some() && pose_frame.is_none() {
        return Ok(skipped_compare_view(
            view,
            "pose-incompatible",
            "pose-incompatible",
            "The stored baseline pose names a clip without a frame.",
        ));
    }
    let viewport = view.get("viewport").cloned().unwrap_or(Value::Null);
    let width = viewport
        .get("width")
        .and_then(Value::as_u64)
        .filter(|value| (16..=1024).contains(value))
        .unwrap_or(BASELINE_VIEW_SIZE);
    let height = viewport
        .get("height")
        .and_then(Value::as_u64)
        .filter(|value| (16..=1024).contains(value))
        .unwrap_or(BASELINE_VIEW_SIZE);
    let base_targets = view
        .get("targets")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let mut target_ids: Vec<String> = view
        .get("scope")
        .and_then(|scope| scope.get("targetIds"))
        .and_then(Value::as_array)
        .map(|ids| {
            ids.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    if target_ids.is_empty() {
        target_ids = base_targets.keys().cloned().collect();
    }
    let mut stored_camera = Map::new();
    stored_camera.insert("viewMatrix".to_owned(), view_matrix.clone());
    stored_camera.insert("projectionMatrix".to_owned(), projection_matrix.clone());
    stored_camera.insert("pivot".to_owned(), pivot);
    stored_camera.insert("angleDegrees".to_owned(), json!(angle_degrees));
    for field in ["renderHeadingDegrees", "rasterProjection", "framing"] {
        if let Some(value) = matrices.get(field) {
            let target_field = if field == "framing" { "framing" } else { field };
            stored_camera.insert(target_field.to_owned(), value.clone());
        }
    }
    if !animated {
        if let Some(camera_id) = matrices.get("cameraId").and_then(Value::as_str) {
            stored_camera.insert("cameraId".to_owned(), json!(camera_id));
        }
        if let Some(fixed_camera) = matrices
            .get("fixedCamera")
            .filter(|value| value.is_object())
        {
            stored_camera.insert("expectedFixedCamera".to_owned(), fixed_camera.clone());
        }
    }
    stored_camera.insert("tolerateMissingTargets".to_owned(), json!(true));
    let mut render_request = Map::new();
    render_request.insert("baseRevision".to_owned(), json!(pinned));
    render_request.insert("width".to_owned(), json!(width));
    render_request.insert("height".to_owned(), json!(height));
    render_request.insert("visiblePixelTargets".to_owned(), json!(target_ids));
    render_request.insert("visiblePixelMasks".to_owned(), json!(true));
    render_request.insert(
        "storedCamera".to_owned(),
        Value::Object(stored_camera),
    );
    if let Some(clip_id) = &pose_clip {
        render_request.insert("clipId".to_owned(), json!(clip_id));
    }
    if let Some(frame) = pose_frame {
        render_request.insert("frame".to_owned(), json!(frame));
    }
    let render_value = match transport.render(Value::Object(render_request)).await {
        Ok(value) => value,
        Err(error) => return Err(transport_error_result(error)),
    };
    if render_value.get("ok").and_then(Value::as_bool) == Some(false) {
        let code = render_value
            .get("code")
            .and_then(Value::as_str)
            .unwrap_or("render-failed");
        let message = render_value
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("baseline comparison render failed");
        if code == "stale-revision" {
            return Err(tool_error(
                "stale-revision",
                &format!(
                    "review_model pinned revision {pinned} but baseline comparison render reported stale-revision; no comparison rows were mixed. Reinspect and retry."
                ),
            ));
        }
        let (reason, flag) = match code {
            "camera-missing" | "unknown-camera" => ("camera-missing", "camera-missing"),
            "camera-changed" => ("camera-changed", "camera-changed"),
            "unknown-clip" => ("pose-incompatible", "pose-incompatible"),
            "invalid-arguments" if pose_clip.is_some() || pose_frame.is_some() => {
                ("pose-incompatible", "pose-incompatible")
            }
            "empty-scene" => ("no-geometry", "scene-empty"),
            _ => ("render-failed", "render-failed"),
        };
        let mut skipped = skipped_compare_view(view, reason, flag, message);
        if flag == "pose-incompatible" {
            skipped["poseStatus"] = json!("incompatible");
        }
        return Ok(skipped);
    }
    let Some(revision) = response_revision(&render_value) else {
        return Err(incompatible(
            "The Modler app returned an unexpected baseline comparison render result.",
        ));
    };
    if revision != pinned {
        return Err(stale_revision(pinned, revision));
    }
    let matrices_reused = render_value.get("viewMatrix") == Some(view_matrix)
        && render_value.get("projectionMatrix") == Some(projection_matrix);
    if !matrices_reused {
        return Ok(skipped_compare_view(
            view,
            "camera-matrices-mismatch",
            "camera-matrices-mismatch",
            "The comparison render did not reuse the stored fixed camera matrices.",
        ));
    }
    let base_app = view.get("appearance");
    let current_app = render_value.get("appearance");
    let base_lighting = appearance_lighting(base_app);
    let current_lighting = appearance_lighting(current_app);
    let lighting_unmeasured = base_lighting.is_none() || current_lighting.is_none();
    let lighting_changed = match (&base_lighting, &current_lighting) {
        (Some(base), Some(current)) => base != current,
        _ => false,
    };
    let resolution_matched = match (
        view.pointer("/viewport/sampleWidth").and_then(Value::as_u64),
        view.pointer("/viewport/sampleHeight").and_then(Value::as_u64),
        render_value
            .pointer("/visiblePixels/sampleWidth")
            .and_then(Value::as_u64),
        render_value
            .pointer("/visiblePixels/sampleHeight")
            .and_then(Value::as_u64),
    ) {
        (Some(base_width), Some(base_height), Some(current_width), Some(current_height)) => {
            base_width == current_width && base_height == current_height
        }
        _ => true,
    };
    let base_masks = view.get("masks");
    let current_masks = render_value
        .get("visiblePixels")
        .and_then(|value| value.get("masks"));
    let base_scene_mask = base_masks
        .and_then(|masks| masks.get("scene"))
        .and_then(Value::as_str)
        .filter(|mask| !mask.is_empty());
    let current_scene_mask = current_masks
        .and_then(|masks| masks.get("scene"))
        .and_then(Value::as_str)
        .filter(|mask| !mask.is_empty());
    let missing_masks = base_scene_mask.is_none() || current_scene_mask.is_none();
    let scene_iou = mask_iou(
        base_masks.and_then(|masks| masks.get("scene")),
        current_masks.and_then(|masks| masks.get("scene")),
    );
    let current_targets_metrics = render_value
        .get("baselineMetrics")
        .and_then(|value| value.get("targets"))
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let missing_targets: Vec<String> = render_value
        .get("missingVisiblePixelTargets")
        .and_then(Value::as_array)
        .map(|ids| {
            ids.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    let mut flags: Vec<String> = Vec::new();
    let mut skipped_deltas: Vec<Value> = Vec::new();
    let mut findings: Vec<Value> = Vec::new();
    if missing_masks {
        push_unique_string(&mut flags, "missing-masks");
        skipped_deltas.push(json!({
            "view": key,
            "scope": "scene",
            "reason": "missing-masks",
            "detail": "Baseline or current render omitted binary silhouette/visible masks; mask IoU cannot be measured.",
        }));
        findings.push(json!({
            "code": "compare-missing-masks",
            "evidence": "measured",
            "view": key,
            "note": "Baseline or current render omitted binary ID masks; silhouette IoU and mask-based coverage checks are unavailable rather than assumed identical.",
        }));
    }
    if lighting_changed {
        push_unique_string(&mut flags, "lighting-changed");
    }
    if let Some(iou) = scene_iou.get("iou").and_then(Value::as_f64) {
        if iou < 0.999999 {
            findings.push(json!({
                "code": "compare-silhouette-change",
                "evidence": "measured",
                "view": key,
                "scope": "scene",
                "baselinePixels": scene_iou["baselinePixels"],
                "currentPixels": scene_iou["currentPixels"],
                "intersection": scene_iou["intersection"],
                "union": scene_iou["union"],
                "iou": iou,
                "note": "Scene silhouette masks changed under the stored fixed camera; inspect the paired view or preview before treating this as an improvement.",
            }));
        }
    }
    let scene_visible_constant = base_masks
        .and_then(|masks| masks.get("scene"))
        .and_then(Value::as_str)
        .zip(
            current_masks
                .and_then(|masks| masks.get("scene"))
                .and_then(Value::as_str),
        )
        .is_some_and(|(left, right)| left == right)
        && current_app
            .and_then(|app| app.get("scene"))
            .and_then(|scene| scene.get("visiblePixels"))
            .and_then(Value::as_u64)
            .unwrap_or(0)
            > 0;
    let scene_appearance = compare_appearance_scope(
        base_app,
        current_app,
        None,
        scene_visible_constant,
        lighting_changed,
        lighting_unmeasured,
    );
    if scene_appearance.get("status").and_then(Value::as_str) == Some("skipped") {
        skipped_deltas.push(json!({
            "view": key,
            "scope": "scene",
            "reason": "appearance-coverage-changed",
            "detail": scene_appearance.get("reason").cloned().unwrap_or(Value::Null),
        }));
    }
    if scene_appearance.get("status").and_then(Value::as_str) == Some("changed") {
        findings.push(json!({
            "code": "compare-appearance-change",
            "evidence": "measured",
            "view": key,
            "scope": "scene",
            "baselineMeanRgb": scene_appearance["baselineMeanRgb"],
            "currentMeanRgb": scene_appearance["currentMeanRgb"],
            "deltaRgb": scene_appearance["deltaRgb"],
            "note": "Fixed-view mean color changed at constant visible coverage; verify markings visually and never infer visual improvement from the numeric delta alone.",
        }));
    }
    if lighting_changed && !lighting_unmeasured {
        findings.push(json!({
            "code": "compare-lighting-confounded",
            "evidence": "measured",
            "view": key,
            "confounded": true,
            "note": "Lighting inputs changed between baseline and comparison; fixed-view color changes are reported as confounded and cannot establish repaint or visual improvement.",
        }));
    }
    let mut target_rows = Map::new();
    let mut deleted_targets: Vec<String> = Vec::new();
    let mut membership_changed = false;
    for target_id in &target_ids {
        let Some(base_row) = base_targets.get(target_id) else {
            target_rows.insert(
                target_id.clone(),
                json!({
                    "status": "skipped",
                    "reason": "baseline-target-missing",
                }),
            );
            skipped_deltas.push(json!({
                "view": key,
                "target": target_id,
                "reason": "baseline-target-missing",
            }));
            continue;
        };
        let base_member_ids: Vec<String> = base_row
            .get("memberPartIds")
            .and_then(Value::as_array)
            .map(|ids| {
                ids.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect()
            })
            .unwrap_or_default();
        let current_metric = current_targets_metrics.get(target_id);
        if missing_targets.iter().any(|id| id == target_id) || current_metric.is_none() {
            deleted_targets.push(target_id.clone());
            push_unique_string(&mut flags, "target-deleted");
            skipped_deltas.push(json!({
                "view": key,
                "target": target_id,
                "reason": "target-deleted",
            }));
            findings.push(json!({
                "code": "compare-target-deleted",
                "evidence": "measured",
                "view": key,
                "nodeId": target_id,
                "affectedIds": [target_id],
                "baselineMemberPartIds": base_member_ids,
                "note": "The baseline target no longer exists; its visibility, silhouette, geometry and appearance deltas were skipped rather than reported as zero.",
            }));
            target_rows.insert(
                target_id.clone(),
                json!({
                    "status": "skipped",
                    "reason": "target-deleted",
                    "baselineMemberPartIds": base_member_ids,
                }),
            );
            continue;
        }
        let current_metric = current_metric.unwrap();
        let current_member_ids: Vec<String> = current_metric
            .get("memberPartIds")
            .and_then(Value::as_array)
            .map(|ids| {
                ids.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect()
            })
            .unwrap_or_default();
        if current_member_ids != base_member_ids {
            membership_changed = true;
            push_unique_string(&mut flags, "membership-changed");
            skipped_deltas.push(json!({
                "view": key,
                "target": target_id,
                "reason": "membership-changed",
            }));
            findings.push(json!({
                "code": "compare-membership-changed",
                "evidence": "measured",
                "view": key,
                "nodeId": target_id,
                "affectedIds": [target_id],
                "baselineMemberPartIds": base_member_ids,
                "currentMemberPartIds": current_member_ids,
                "note": "The target scope membership changed; per-target delta correspondence is uncertain and was skipped.",
            }));
            target_rows.insert(
                target_id.clone(),
                json!({
                    "status": "skipped",
                    "reason": "membership-changed",
                    "kind": current_metric.get("kind").cloned().unwrap_or(Value::Null),
                    "baselineMemberPartIds": base_member_ids,
                    "currentMemberPartIds": current_member_ids,
                }),
            );
            continue;
        }
        let counts = compare_counts(
            base_row.get("counts"),
            current_metric.get("counts"),
        );
        let surface = compare_surface(
            base_row.get("surface"),
            current_metric.get("surface"),
        );
        let baseline_visibility = json!({
            "status": base_row.get("status").cloned().unwrap_or(Value::Null),
            "visiblePixels": base_row.get("visiblePixels").cloned().unwrap_or(Value::Null),
            "silhouettePixels": base_row.get("silhouettePixels").cloned().unwrap_or(Value::Null),
            "visibilityRatio": base_row.get("visibilityRatio").cloned().unwrap_or(Value::Null),
            "approximate": base_row.get("approximate").cloned().unwrap_or(Value::Null),
        });
        let current_visibility = current_target_visibility(&render_value, target_id);
        let base_composition = base_row
            .get("composition")
            .filter(|value| value.is_object());
        let current_composition = render_value
            .pointer("/visiblePixels/composition/targets")
            .and_then(Value::as_object)
            .and_then(|targets| targets.get(target_id))
            .filter(|value| value.is_object());
        let composition_comparison = compare_composition_targets(
            base_composition,
            current_composition,
            lighting_changed,
            lighting_unmeasured,
            resolution_matched,
        );
        if let Some(composition) = &composition_comparison {
            if let Some(composition_flags) = composition.get("flags").and_then(Value::as_array) {
                for flag in composition_flags.iter().filter_map(Value::as_str) {
                    let flag_name = match flag {
                        "occluded" => "composition-occluded",
                        "clipped" => "composition-clipped",
                        "deliberate-crop" => "composition-deliberate-crop",
                        "transparent" => "composition-transparent",
                        "transparent-foreground" => "composition-transparent-foreground",
                        "missing-masks" => "composition-missing-masks",
                        "missing-composition" => "composition-missing-composition",
                        "subpixel-mask" => "composition-subpixel-mask",
                        "unknown-background" => "composition-unknown-background",
                        "unmeasurable" => "composition-unmeasured",
                        "lighting-changed" => "composition-lighting-confounded",
                        "resolution-changed" => "composition-resolution-changed",
                        other => other,
                    };
                    push_unique_string(&mut flags, flag_name);
                }
            }
            let has_flags = composition
                .get("flags")
                .and_then(Value::as_array)
                .is_some_and(|flags| !flags.is_empty());
            let delta = &composition["delta"];
            let has_delta = [
                "minEdgeMargin",
                "visibleFraction",
                "occupiedFrameFraction",
                "minX",
                "minY",
                "maxX",
                "maxY",
            ]
            .iter()
            .any(|field| {
                delta
                    .get(*field)
                    .and_then(Value::as_f64)
                    .is_some_and(|value| value.abs() > 0.000_001)
            });
            if has_flags || has_delta {
                findings.push(json!({
                    "code": "compare-composition-evidence",
                    "evidence": "measured",
                    "view": key,
                    "nodeId": target_id,
                    "affectedIds": [target_id],
                    "composition": composition.clone(),
                    "note": "Measured framing and local edge-contrast evidence for one matched sampled frame; flags are separate descriptive caveats and numeric delta never proves visual improvement or an artistic score.",
                }));
            }
        }
        let base_visible = base_row
            .get("visiblePixels")
            .and_then(Value::as_u64);
        let current_visible = current_visibility
            .get("visiblePixels")
            .and_then(Value::as_u64);
        let visible_delta = match (base_visible, current_visible) {
            (Some(base), Some(current)) => Some(current as i128 - base as i128),
            _ => None,
        };
        let base_ratio = base_row
            .get("visibilityRatio")
            .and_then(Value::as_f64);
        let current_ratio = current_visibility
            .get("visibilityRatio")
            .and_then(Value::as_f64);
        let ratio_delta = match (base_ratio, current_ratio) {
            (Some(base), Some(current)) => Some(round_ratio(current - base)),
            _ => None,
        };
        let change = match (visible_delta, current_visibility["status"].as_str()) {
            (Some(delta), _) if delta < 0 => "loss",
            (Some(delta), _) if delta > 0 => "gain",
            (Some(_), Some("unmeasurable")) => "unmeasured",
            (Some(_), _) => "none",
            _ => "unmeasured",
        };
        if let Some(delta) = visible_delta {
            if delta != 0 {
                let code = if delta < 0 {
                    "compare-visibility-loss"
                } else {
                    "compare-visibility-gain"
                };
                findings.push(json!({
                    "code": code,
                    "evidence": "measured",
                    "view": key,
                    "nodeId": target_id,
                    "affectedIds": [target_id],
                    "baselineVisiblePixels": base_visible,
                    "currentVisiblePixels": current_visible,
                    "delta": delta as i64,
                    "baselineStatus": baseline_visibility["status"],
                    "currentStatus": current_visibility["status"],
                    "note": if delta < 0 {
                        "Target visible pixels decreased under the stored fixed framing; inspect the occluder or geometry before any repair."
                    } else {
                        "Target visible pixels increased under the stored fixed framing; a numeric gain never proves visual improvement by itself."
                    },
                }));
            }
        }
        let target_silhouette_iou = mask_iou(
            base_row
                .get("masks")
                .and_then(|masks| masks.get("silhouette")),
            current_masks
                .and_then(|masks| masks.get("silhouette"))
                .and_then(|silhouette| silhouette.get(target_id)),
        );
        if let Some(iou) = target_silhouette_iou.get("iou").and_then(Value::as_f64) {
            if iou < 0.999999 {
                findings.push(json!({
                    "code": "compare-silhouette-change",
                    "evidence": "measured",
                    "view": key,
                    "scope": "target",
                    "nodeId": target_id,
                    "affectedIds": [target_id],
                    "baselinePixels": target_silhouette_iou["baselinePixels"],
                    "currentPixels": target_silhouette_iou["currentPixels"],
                    "intersection": target_silhouette_iou["intersection"],
                    "union": target_silhouette_iou["union"],
                    "iou": iou,
                    "note": "Target silhouette mask changed under the stored fixed camera; inspect the paired view before treating this as an improvement.",
                }));
            }
        }
        let mapped_delta = surface["delta"]["mappedAreaFraction"].as_f64();
        let mapped_face_delta = surface["delta"]["mappedFaceCount"].as_i64();
        if surface["delta"]["mappedAreaFractionStatus"].as_str() == Some("measured")
            && mapped_delta.is_some_and(|value| value < -0.000001)
            || mapped_face_delta.is_some_and(|value| value < 0)
        {
            findings.push(json!({
                "code": "compare-mapped-area-regression",
                "evidence": "measured",
                "view": key,
                "nodeId": target_id,
                "affectedIds": [target_id],
                "baselineMappedAreaFraction": surface["baseline"]["mappedAreaFraction"],
                "currentMappedAreaFraction": surface["current"]["mappedAreaFraction"],
                "deltaMappedAreaFraction": surface["delta"]["mappedAreaFraction"],
                "deltaMappedFaceCount": surface["delta"]["mappedFaceCount"],
                "deltaFaceCount": surface["delta"]["faceCount"],
                "note": "Mapped world surface area fraction or mapped face count decreased; a higher UV fraction cannot prove markings survived and geometry counts alone do not prove paint retention.",
            }));
        } else if surface["delta"]["mappedAreaFractionStatus"].as_str() == Some("measured")
            && mapped_delta.is_some_and(|value| value > 0.000001)
        {
            findings.push(json!({
                "code": "compare-mapped-area-increase",
                "evidence": "measured",
                "view": key,
                "nodeId": target_id,
                "affectedIds": [target_id],
                "baselineMappedAreaFraction": surface["baseline"]["mappedAreaFraction"],
                "currentMappedAreaFraction": surface["current"]["mappedAreaFraction"],
                "deltaMappedAreaFraction": surface["delta"]["mappedAreaFraction"],
                "deltaFaceCount": surface["delta"]["faceCount"],
                "note": "Mapped world surface area fraction increased; a higher UV fraction cannot prove that markings survived or were painted correctly.",
            }));
        }
        let normal_delta = surface["delta"]["normalMappedAreaFraction"].as_f64();
        if surface["delta"]["normalMappedAreaFractionStatus"].as_str() == Some("measured")
            && normal_delta.is_some_and(|value| value.abs() > 0.000001)
        {
            let regression = normal_delta.unwrap_or(0.0) < 0.0;
            findings.push(json!({
                "code": if regression {
                    "compare-normal-mapped-area-regression"
                } else {
                    "compare-normal-mapped-area-increase"
                },
                "evidence": "measured",
                "view": key,
                "nodeId": target_id,
                "affectedIds": [target_id],
                "baselineNormalMappedAreaFraction": surface["baseline"]["normalMappedAreaFraction"],
                "currentNormalMappedAreaFraction": surface["current"]["normalMappedAreaFraction"],
                "deltaNormalMappedAreaFraction": surface["delta"]["normalMappedAreaFraction"],
                "note": "Normal-mapped world surface area fraction is tracked independently from mapped UV area.",
            }));
        }
        if let (Some(face_delta), Some(tri_delta)) = (
            surface["delta"]["faceCount"].as_i64(),
            counts["delta"]["triangleCount"].as_i64(),
        ) {
            if face_delta != 0 || tri_delta != 0 {
                findings.push(json!({
                    "code": "compare-count-change",
                    "evidence": "measured",
                    "view": key,
                    "nodeId": target_id,
                    "affectedIds": [target_id],
                    "deltaFaceCount": face_delta,
                    "deltaTriangleCount": tri_delta,
                    "deltaPartCount": counts["delta"]["partCount"],
                    "note": "Measured geometry counts changed; counts alone are not a quality or improvement claim.",
                }));
            }
        }
        let base_visible_mask = base_row
            .get("masks")
            .and_then(|masks| masks.get("visible"));
        let current_visible_mask = current_masks
            .and_then(|masks| masks.get("visible"))
            .and_then(|visible| visible.get(target_id));
        let coverage_constant = base_visible_mask
            .and_then(Value::as_str)
            .zip(current_visible_mask.and_then(Value::as_str))
            .is_some_and(|(left, right)| left == right)
            && base_visible.is_some_and(|value| value > 0)
            && base_visible == current_visible;
        let target_appearance = compare_appearance_scope(
            base_app,
            current_app,
            Some(target_id),
            coverage_constant,
            lighting_changed,
            lighting_unmeasured,
        );
        if target_appearance.get("status").and_then(Value::as_str) == Some("skipped") {
            skipped_deltas.push(json!({
                "view": key,
                "target": target_id,
                "reason": "appearance-coverage-changed",
                "detail": target_appearance.get("reason").cloned().unwrap_or(Value::Null),
            }));
        }
        if target_appearance.get("status").and_then(Value::as_str) == Some("changed") {
            findings.push(json!({
                "code": "compare-appearance-change",
                "evidence": "measured",
                "view": key,
                "scope": "target",
                "nodeId": target_id,
                "affectedIds": [target_id],
                "baselineMeanRgb": target_appearance["baselineMeanRgb"],
                "currentMeanRgb": target_appearance["currentMeanRgb"],
                "deltaRgb": target_appearance["deltaRgb"],
                "note": "Fixed-view mean color changed at constant visible coverage; verify markings visually and never infer visual improvement from the numeric delta alone.",
            }));
        }
        target_rows.insert(
            target_id.clone(),
            json!({
                "status": "compared",
                "kind": current_metric.get("kind").cloned().unwrap_or(Value::Null),
                "memberPartIds": current_member_ids,
                "counts": counts,
                "surface": surface,
                "visibility": {
                    "baseline": baseline_visibility,
                    "current": current_visibility,
                    "delta": {
                        "visiblePixels": visible_delta.map(|value| value as i64),
                        "visibilityRatio": ratio_delta,
                    },
                    "change": change,
                },
                "silhouetteIoU": target_silhouette_iou,
                "appearance": target_appearance,
                "composition": composition_comparison
                    .clone()
                    .unwrap_or_else(|| json!({
                        "status": "unmeasured",
                        "reason": "composition-unavailable",
                    })),
            }),
        );
    }
    let scope_membership_changed = membership_changed || !deleted_targets.is_empty();
    let current_scope = render_value
        .get("baselineMetrics")
        .and_then(|value| value.get("scope"))
        .cloned()
        .unwrap_or(Value::Null);
    let scope = if scope_membership_changed {
        json!({
            "status": "skipped",
            "reason": "membership-changed",
            "baselineTargetIds": view.get("scope").and_then(|scope| scope.get("targetIds")).cloned().unwrap_or(Value::Null),
            "currentTargetIds": current_scope.get("targetIds").cloned().unwrap_or(Value::Null),
            "deletedTargetIds": deleted_targets,
        })
    } else {
        json!({
            "status": "measured",
            "counts": compare_counts(
                view.get("scope").and_then(|scope| scope.get("counts")),
                current_scope.get("counts"),
            ),
            "surface": compare_surface(
                view.get("scope").and_then(|scope| scope.get("surface")),
                current_scope.get("surface"),
            ),
        })
    };
    let base_scene_counts = view
        .get("scene")
        .and_then(|scene| scene.get("counts"))
        .or_else(|| if view_index == 0 { fallback_scene_counts } else { None });
    let base_scene_surface = view
        .get("scene")
        .and_then(|scene| scene.get("surface"))
        .or_else(|| if view_index == 0 { fallback_scene_surface } else { None });
    let current_scene_counts = render_value
        .get("baselineMetrics")
        .and_then(|value| value.get("scene"))
        .and_then(|scene| scene.get("counts"));
    let current_scene_surface = render_value
        .get("baselineMetrics")
        .and_then(|value| value.get("scene"))
        .and_then(|scene| scene.get("surface"));
    let scene = json!({
        "counts": compare_counts(base_scene_counts, current_scene_counts),
        "surface": compare_surface(base_scene_surface, current_scene_surface),
    });
    // Surface findings are only explicit at target scope above; add a scope/
    // scene-level surface regression finding once for the whole scene when
    // no target carried the change (for example a deleted or extra part).
    let scene_counts = &scene["counts"];
    let scene_surface = &scene["surface"];
    if target_ids.is_empty() {
        if let (Some(face_delta), Some(tri_delta)) = (
            scene_surface["delta"]["faceCount"].as_i64(),
            scene_counts["delta"]["triangleCount"].as_i64(),
        ) {
            if face_delta != 0 || tri_delta != 0 {
                findings.push(json!({
                    "code": "compare-count-change",
                    "evidence": "measured",
                    "view": key,
                    "scope": "scene",
                    "affectedIds": [],
                    "deltaFaceCount": face_delta,
                    "deltaTriangleCount": tri_delta,
                    "note": "Measured scene geometry counts changed; counts alone are not a quality or improvement claim.",
                }));
            }
        }
    }
    let status = if !deleted_targets.is_empty() || membership_changed {
        "partial"
    } else {
        "compared"
    };
    if !deleted_targets.is_empty() {
        push_unique_string(&mut flags, "target-deleted");
    }
    let mut view_flags = flags.iter().map(|flag| json!(flag)).collect::<Vec<_>>();
    if view_flags.is_empty() {
        view_flags = Vec::new();
    }
    Ok(json!({
        "key": key,
        "baselineId": baseline_id,
        "camera": view.get("camera").cloned().unwrap_or(Value::Null),
        "pose": pose,
        "poseStatus": "same",
        "animated": animated,
        "viewport": viewport,
        "status": status,
        "cameraMatricesReused": true,
        "silhouetteIoU": scene_iou,
        "appearance": {
            "lighting": {
                "changed": lighting_changed,
                "unmeasured": lighting_unmeasured,
                "baseline": base_lighting,
                "current": current_lighting,
            },
            "confounded": lighting_changed,
            "scene": scene_appearance,
            "targets": target_rows.iter().filter_map(|(id, row)| {
                row.get("appearance").map(|appearance| (id.clone(), appearance.clone()))
            }).collect::<Map<String, Value>>(),
        },
        "scene": scene,
        "scope": scope,
        "targets": Value::Object(target_rows),
        "missingTargetIds": missing_targets,
        "deletedTargetIds": deleted_targets,
        "flags": view_flags,
        "skippedDeltas": skipped_deltas,
        "findings": findings,
    }))
}

fn aggregate_worst_sampled_frames(views: &[Value]) -> Value {
    let mut rows: Vec<(Option<f64>, Option<f64>, String, Value)> = Vec::new();
    let mut confounded_contrast = 0u64;
    for view in views {
        let view_key = view.get("key").and_then(Value::as_str).unwrap_or("view");
        let Some(targets) = view.get("targets").and_then(Value::as_object) else {
            continue;
        };
        for (target_id, target) in targets {
            let Some(composition) = target.get("composition").filter(|value| value.is_object())
            else {
                continue;
            };
            let status = composition.get("status").and_then(Value::as_str);
            if status != Some("compared") && status != Some("partial") {
                continue;
            }
            let Some(current) = composition.get("current").filter(|value| value.is_object())
            else {
                continue;
            };
            let contrast_status = composition
                .pointer("/contrast/status")
                .and_then(Value::as_str)
                .unwrap_or("unmeasured");
            let margin = composition_margin_min(current);
            let contrast = if contrast_status == "measured" {
                composition_contrast_mean(current)
            } else {
                if matches!(contrast_status, "confounded-lighting" | "lighting-unmeasured") {
                    confounded_contrast += 1;
                }
                None
            };
            let flags = composition_flags(current);
            let sample_id = format!("{view_key}|target:{target_id}");
            let mut row = Map::new();
            row.insert("id".to_owned(), json!(sample_id));
            row.insert("targetId".to_owned(), json!(target_id));
            row.insert("view".to_owned(), json!(view_key));
            if let Some(camera) = view.get("camera") {
                row.insert("camera".to_owned(), camera.clone());
            }
            if let Some(pose) = view.get("pose") {
                row.insert("pose".to_owned(), pose.clone());
            }
            row.insert("digest".to_owned(), composition_digest(current));
            if let Some(value) = margin {
                row.insert("minEdgeMargin".to_owned(), json!(round_ratio(value)));
            }
            row.insert("contrastStatus".to_owned(), json!(contrast_status));
            if let Some(value) = contrast {
                row.insert("meanAbsoluteDelta".to_owned(), json!(round_ratio(value)));
                row.insert("separation".to_owned(), json!(round_ratio(value)));
            }
            if let Some(status) = current.get("status") {
                row.insert("compositionStatus".to_owned(), status.clone());
            }
            if flags.iter().any(|flag| flag == "clipped")
                || current.pointer("/clipping/clipped").and_then(Value::as_bool) == Some(true)
            {
                row.insert("clipped".to_owned(), json!(true));
            }
            if flags.iter().any(|flag| flag == "occluded") {
                row.insert("occluded".to_owned(), json!(true));
            }
            if flags.iter().any(|flag| flag == "deliberate-crop") {
                row.insert("deliberateCrop".to_owned(), json!(true));
            }
            if flags.iter().any(|flag| flag == "transparent-foreground") {
                row.insert("transparentForeground".to_owned(), json!(true));
            }
            if flags.iter().any(|flag| flag == "missing-masks") {
                row.insert("missingMasks".to_owned(), json!(true));
            }
            if !flags.is_empty() {
                row.insert("flags".to_owned(), json!(flags));
            }
            rows.push((margin, contrast, sample_id, Value::Object(row)));
        }
    }
    let sampled_frames = rows.len();
    let measured_margin = rows.iter().filter(|(margin, _, _, _)| margin.is_some()).count();
    let measured_contrast = rows
        .iter()
        .filter(|(_, contrast, _, _)| contrast.is_some())
        .count();
    let mut margin_rows: Vec<(f64, String, Value)> = rows
        .iter()
        .filter_map(|(margin, _, id, row)| {
            margin.map(|value| (value, id.clone(), row.clone()))
        })
        .collect();
    margin_rows.sort_by(|left, right| {
        left.0
            .partial_cmp(&right.0)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| left.1.cmp(&right.1))
    });
    let mut contrast_rows: Vec<(f64, String, Value)> = rows
        .iter()
        .filter_map(|(_, contrast, id, row)| {
            contrast.map(|value| (value, id.clone(), row.clone()))
        })
        .collect();
    contrast_rows.sort_by(|left, right| {
        left.0
            .partial_cmp(&right.0)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| left.1.cmp(&right.1))
    });
    json!({
        "sampledFrames": sampled_frames,
        "measuredMarginCount": measured_margin,
        "measuredContrastCount": measured_contrast,
        "confoundedContrastFrames": confounded_contrast,
        "byWeakestMargin": margin_rows
            .into_iter()
            .take(MAX_WORST_SAMPLED_FRAMES)
            .map(|(_, _, row)| row)
            .collect::<Vec<_>>(),
        "byWeakestContrast": contrast_rows
            .into_iter()
            .take(MAX_WORST_SAMPLED_FRAMES)
            .map(|(_, _, row)| row)
            .collect::<Vec<_>>(),
        "note": "Worst sampled matched frames only; unsampled poses are never inferred; weak margin and edge contrast are separate descriptive measurements, not a combined or universal artistic score.",
    })
}

fn aggregate_baseline_comparison(snapshot: &Value, current_revision: u64, views: Vec<Value>) -> Value {
    let baseline_id = snapshot
        .get("baselineId")
        .and_then(Value::as_str)
        .unwrap_or("");
    let mut flags: Vec<String> = Vec::new();
    let mut findings: Vec<Value> = Vec::new();
    let mut skipped_deltas: Vec<Value> = Vec::new();
    let mut views_compared = 0u64;
    let mut views_skipped = 0u64;
    let mut targets_compared = 0u64;
    let mut targets_skipped = 0u64;
    let mut visibility_loss_count = 0u64;
    let mut visibility_gain_count = 0u64;
    let mut appearance_changed_count = 0u64;
    let mut appearance_confounded = false;
    let mut silhouette_values: Vec<f64> = Vec::new();
    let mut scene_comparison: Option<Value> = None;
    let mut scope_comparison: Option<Value> = None;
    let mut composition_flag_count = 0u64;
    for view in &views {
        let status = view.get("status").and_then(Value::as_str).unwrap_or("");
        if status == "skipped" {
            views_skipped += 1;
            if let Some(iou) = view
                .get("silhouetteIoU")
                .and_then(|value| value.get("iou"))
                .and_then(Value::as_f64)
            {
                silhouette_values.push(iou);
            }
        } else {
            views_compared += 1;
            if scene_comparison.is_none() {
                scene_comparison = view.get("scene").cloned();
                scope_comparison = view.get("scope").cloned();
            }
            if let Some(iou) = view
                .get("silhouetteIoU")
                .and_then(|value| value.get("iou"))
                .and_then(Value::as_f64)
            {
                silhouette_values.push(iou);
            }
            if let Some(targets) = view.get("targets").and_then(Value::as_object) {
                for (id, row) in targets {
                    match row.get("status").and_then(Value::as_str) {
                        Some("compared") => {
                            targets_compared += 1;
                            match row["visibility"]["change"].as_str() {
                                Some("loss") => visibility_loss_count += 1,
                                Some("gain") => visibility_gain_count += 1,
                                _ => {}
                            }
                            if row["appearance"]["status"].as_str() == Some("changed") {
                                appearance_changed_count += 1;
                            }
                            if row["appearance"]["confounded"].as_bool() == Some(true) {
                                appearance_confounded = true;
                            }
                        }
                        _ => {
                            targets_skipped += 1;
                            let _ = id;
                        }
                    }
                }
            }
        }
        if let Some(view_flags) = view.get("flags").and_then(Value::as_array) {
            for flag in view_flags.iter().filter_map(Value::as_str) {
                if flag.starts_with("composition-") {
                    composition_flag_count += 1;
                }
                push_unique_string(&mut flags, flag);
            }
        }
        if let Some(view_findings) = view.get("findings").and_then(Value::as_array) {
            findings.extend(view_findings.iter().cloned());
        }
        if let Some(view_skipped) = view.get("skippedDeltas").and_then(Value::as_array) {
            skipped_deltas.extend(view_skipped.iter().cloned());
        }
        if view["appearance"]["confounded"].as_bool() == Some(true) {
            appearance_confounded = true;
        }
    }
    let mean_iou = if silhouette_values.is_empty() {
        Value::Null
    } else {
        json!(round_ratio(
            silhouette_values.iter().sum::<f64>() / silhouette_values.len() as f64
        ))
    };
    let status = if views_skipped > 0 || !skipped_deltas.is_empty() || appearance_confounded {
        "partial"
    } else {
        "complete"
    };
    let mut caveats = vec![
        json!("Comparison reuses stored fixed camera matrices without auto-fitting; skipped deltas where cameras, poses, targets or membership were uncertain."),
        json!("Silhouette IoU comes from bit-packed masks at the captured sample size; visibility counts are pixel-center samples."),
        json!("Mapped world surface area fractions are area ratios only; a higher UV fraction cannot prove markings survived."),
        json!("Appearance compares fixed-view mean visible RGB at constant coverage; lighting changes are reported as confounders."),
        json!("Numeric deltas (silhouette, visibility, counts, area, color) never prove visual improvement; inspect paired images or render previews."),
        json!("Composition evidence compares matched sampled frames only (stored fixed camera matrices, resolution and pose); occlusion, clipping, deliberate crops, transparency, transparent foreground, missing masks/composition, subpixel masks, unknown background and lighting/matrix changes are separate flags; unsampled poses are never inferred and weak margins/edge separation are not a universal artistic score."),
    ];
    if appearance_confounded {
        caveats.push(json!("Lighting changed between capture and comparison, so color differences are confounded."));
    }
    let mut summary = Map::new();
    summary.insert("viewsTotal".to_owned(), json!(views.len()));
    summary.insert("viewsCompared".to_owned(), json!(views_compared));
    summary.insert("viewsSkipped".to_owned(), json!(views_skipped));
    summary.insert("meanSilhouetteIoU".to_owned(), mean_iou);
    summary.insert("targetsCompared".to_owned(), json!(targets_compared));
    summary.insert("targetsSkipped".to_owned(), json!(targets_skipped));
    summary.insert("visibilityLossCount".to_owned(), json!(visibility_loss_count));
    summary.insert("visibilityGainCount".to_owned(), json!(visibility_gain_count));
    summary.insert("appearanceChangedCount".to_owned(), json!(appearance_changed_count));
    summary.insert("lightingConfounded".to_owned(), json!(appearance_confounded));
    summary.insert("skippedDeltas".to_owned(), json!(skipped_deltas.len()));
    summary.insert("compositionFlagCount".to_owned(), json!(composition_flag_count));
    summary.insert("flags".to_owned(), json!(flags));
    let worst_sampled_frames = aggregate_worst_sampled_frames(&views);
    json!({
        "kind": "model-baseline-comparison",
        "requested": true,
        "baselineId": baseline_id,
        "baselineRevision": snapshot.get("revision").cloned().unwrap_or(Value::Null),
        "currentRevision": current_revision,
        "generation": snapshot.get("generation").cloned().unwrap_or(Value::Null),
        "readOnly": true,
        "status": status,
        "summary": Value::Object(summary),
        "baseline": {
            "scope": snapshot.get("scope").cloned().unwrap_or(Value::Null),
            "targets": snapshot.get("targets").cloned().unwrap_or(Value::Null),
            "counts": snapshot.get("counts").cloned().unwrap_or(Value::Null),
            "surface": snapshot.get("surface").cloned().unwrap_or(Value::Null),
        },
        "scene": scene_comparison.unwrap_or_else(|| json!({
            "counts": { "status": "unmeasured", "reason": "no-comparable-view" },
            "surface": { "status": "unmeasured", "reason": "no-comparable-view" },
        })),
        "scope": scope_comparison.unwrap_or(Value::Null),
        "views": Value::Array(views),
        "worstSampledFrames": worst_sampled_frames,
        "flags": flags,
        "skippedDeltas": skipped_deltas,
        "findings": findings,
        "caveats": caveats,
    })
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
    visibility_requested: bool,
    focus_requested: bool,
    focus_count: u64,
    focus_spatial_measured: u64,
    focus_partial_count: u64,
    comparison_requested: bool,
    comparison_partial: bool,
    comparison_skipped_deltas: u64,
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
        if self.visibility_requested {
            map.insert("visibility".to_owned(), json!("complete"));
        }
        if self.focus_requested {
            map.insert(
                "focus".to_owned(),
                json!({
                    "ids": self.focus_count,
                    "spatialMeasured": self.focus_spatial_measured,
                    "partial": self.focus_partial_count,
                    "boundsScope": "selected-parts-only-partial",
                }),
            );
        }
        if self.comparison_requested {
            map.insert(
                "comparison".to_owned(),
                json!(status(self.comparison_partial)),
            );
            map.insert(
                "comparisonSkippedDeltas".to_owned(),
                json!(self.comparison_skipped_deltas),
            );
        }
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
    let focus_requested = review["facts"]["focus"]["requested"]
        .as_bool()
        .unwrap_or(false);
    let focus_nodes = review["facts"]["focus"]["nodes"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let focus_count = focus_nodes.len() as u64;
    let focus_spatial_measured = focus_nodes
        .iter()
        .filter(|node| {
            node["spatial"]["measured"].as_bool() == Some(true)
        })
        .count() as u64;
    let focus_partial_count = focus_nodes
        .iter()
        .filter(|node| {
            node.get("reasons")
                .and_then(Value::as_array)
                .is_some_and(|reasons| !reasons.is_empty())
        })
        .count() as u64;
    let comparison = &review["baselineComparison"];
    let comparison_requested = comparison
        .get("requested")
        .and_then(Value::as_bool)
        == Some(true);
    let comparison_partial = comparison
        .get("status")
        .and_then(Value::as_str)
        == Some("partial");
    let comparison_skipped_deltas = comparison
        .get("skippedDeltas")
        .and_then(Value::as_array)
        .map(|entries| entries.len() as u64)
        .unwrap_or(0);
    SummaryCoverage {
        spatial_measured,
        spatial_total,
        spatial_complete,
        contact_partial: check_partial("contact-graph"),
        intersections_partial: check_partial("intersections")
            || check_partial("focus-intersections"),
        geometry_partial: check_partial("geometry")
            || check_partial("focus-geometry"),
        materials_partial: check_partial("materials"),
        visibility_requested: review["facts"]["visibility"]["requested"]
            .as_bool()
            .unwrap_or(false),
        focus_requested,
        focus_count,
        focus_spatial_measured,
        focus_partial_count,
        comparison_requested,
        comparison_partial,
        comparison_skipped_deltas,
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
            "facesScanned",
            "facePairsChecked",
            "facePairBudget",
            "maxFacesPerPart",
            "pageLimit",
        ] {
            if let Some(value) = entry.get(field).filter(|value| !value.is_null()) {
                map.insert(field.to_owned(), value.clone());
            }
        }
        if let Some(ids) = entry.get("affectedIds").and_then(Value::as_array) {
            map.insert("affectedIdCount".to_owned(), json!(ids.len()));
        }
        if let Some(ids) = entry.get("scopeIds").and_then(Value::as_array) {
            map.insert("scopeIdCount".to_owned(), json!(ids.len()));
        }
        if let Some(ids) = entry
            .get("truncatedFacePartIds")
            .and_then(Value::as_array)
        {
            map.insert(
                "truncatedFacePartIdCount".to_owned(),
                json!(ids.len()),
            );
        }
        if check == "focus-geometry" {
            let surface_search = &geometry["surfaceEvidence"]["search"];
            for field in [
                "facesScanned",
                "facePairsChecked",
                "facePairBudget",
                "maxFacesPerPart",
            ] {
                if !map.contains_key(field) {
                    if let Some(value) =
                        surface_search.get(field).filter(|value| value.is_u64())
                    {
                        map.insert(field.to_owned(), value.clone());
                    }
                }
            }
            if let Some(ids) = surface_search
                .get("truncatedFacePartIds")
                .and_then(Value::as_array)
            {
                map.insert(
                    "truncatedFacePartIdCount".to_owned(),
                    json!(ids.len()),
                );
            }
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
    if review["facts"]["focus"]["requested"].as_bool() == Some(true) {
        limitations.push(
            "focused measurements cover only the selected focusIds/detailPairs and remaining sampled parts; focused bounds are partial; bounds alone never prove a defect; overhang is a projected span measurement and near-coplanar candidates are warnings, not defect proof; intentional contact or overlap alone warrants no defect claim"
                .to_owned(),
        );
        if incomplete
            .iter()
            .any(|entry| entry.get("check").and_then(Value::as_str) == Some("focus-intersections"))
        {
            limitations.push(format!(
                "focused intersection checks incomplete ({}); unchecked focus pairs are not called disconnected or defect-free",
                incomplete_labels(incomplete, "focus-intersections")
            ));
        }
        if incomplete
            .iter()
            .any(|entry| entry.get("check").and_then(Value::as_str) == Some("focus-geometry"))
        {
            limitations.push(format!(
                "focused surface geometry checks incomplete ({}); unchecked focus candidates are not called defect-free",
                incomplete_labels(incomplete, "focus-geometry")
            ));
        }
        if coverage.contact_partial {
            limitations.push(
                "focused contact coverage is partial; unchecked focused parts are not labeled isolated or defect-free"
                    .to_owned(),
            );
        }
    }
    if coverage.visibility_requested {
        limitations.push(
            "visibility counts are pixel-center samples at the reported sample size; alpha/masked and subpixel (1-3 px) targets are approximated; zero silhouette means unmeasurable in framing, zero visible with positive silhouette means occluded in that view; composition evidence reports occupied bounds, normalized edge margins, visible fraction and local silhouette-edge luminance contrast with separate occlusion, clipping, deliberate-crop, transparency, transparent-foreground, missing-masks, missing-composition, subpixel-mask, unknown-background and lighting-change flags; sampled frames only, unsampled poses are never inferred and coverage is never claimed complete beyond sampled frames; repeat calls at the same baseRevision and framing to page more frames or views within existing visibility limits"
                .to_owned(),
        );
    }
    if coverage.comparison_requested {
        limitations.push(
            "baseline comparison reuses stored fixed camera matrices without auto-fitting and requires matched matrices; skipped deltas where cameras, poses, targets, membership or masks are uncertain; silhouette IoU uses bit-packed masks at the captured sample size; mapped and normal-mapped area fractions are ratios only and a higher UV fraction cannot prove markings survived; fixed-view mean color is confounded by lighting changes; composition compares matched sampled frames only and reports occlusion, clipping, deliberate crops, transparency, foreground, missing masks/composition, subpixel masks, unknown background and lighting/matrix changes separately; unsampled poses are never inferred and numeric deltas never prove visual improvement"
                .to_owned(),
        );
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
    revision: u64,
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

    // 1b. Fixed-framing baseline comparison findings (ranked with measured
    // facts; no defect or improvement claim is inferred from a delta).
    if let Some(comparison_findings) = review["baselineComparison"]["findings"].as_array() {
        for finding in comparison_findings {
            let code = finding.get("code").and_then(Value::as_str).unwrap_or("compare");
            let view = finding.get("view").and_then(Value::as_str).unwrap_or("");
            let target = finding
                .get("nodeId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let key = format!("comparison:{code}:{view}:{target}");
            push_summary_finding(
                &mut findings,
                &mut seen,
                &mut collapsed,
                key,
                finding.clone(),
            );
        }
    }

    // 2. Measured visibility losses in requested views/poses. A zero
    // silhouette is unmeasurable in framing, not evidence of occlusion; a
    // zero visible count with a positive silhouette is occluded in that view.
    let visibility_checks = review["facts"]["visibility"]["checks"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    for wanted_status in ["occluded", "unmeasurable"] {
        for check in visibility_checks {
            let Some(targets) = check.get("targets").and_then(Value::as_array) else {
                continue;
            };
            let selector_key = if let Some(id) = check.get("cameraId").and_then(Value::as_str) {
                format!("camera:{id}")
            } else if let Some(view) = check.get("view").and_then(Value::as_str) {
                format!("view:{view}")
            } else {
                "view:unknown".to_owned()
            };
            let clip_key = check
                .get("clipId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let frame_key = check
                .get("frame")
                .and_then(Value::as_u64)
                .map(|frame| frame.to_string())
                .unwrap_or_default();
            for target in targets {
                if target.get("status").and_then(Value::as_str) != Some(wanted_status) {
                    continue;
                }
                let Some(node_id) = target.get("id").and_then(Value::as_str) else {
                    continue;
                };
                let key = format!(
                    "visibility:{selector_key}:{clip_key}:{frame_key}:{node_id}"
                );
                let mut map = Map::new();
                map.insert(
                    "code".to_owned(),
                    json!(if wanted_status == "occluded" {
                        "target-occluded"
                    } else {
                        "target-unmeasurable"
                    }),
                );
                map.insert("evidence".to_owned(), json!("measured"));
                map.insert("nodeId".to_owned(), json!(node_id));
                if let Some(value) = check.get("cameraId") {
                    map.insert("cameraId".to_owned(), value.clone());
                } else if let Some(value) = check.get("view") {
                    map.insert("view".to_owned(), value.clone());
                }
                for field in ["clipId", "frame"] {
                    if let Some(value) = check.get(field).filter(|value| !value.is_null()) {
                        map.insert(field.to_owned(), value.clone());
                    }
                }
                for field in [
                    "visiblePixels",
                    "silhouettePixels",
                    "visibilityRatio",
                    "approximate",
                    "reason",
                ] {
                    if let Some(value) = target.get(field) {
                        map.insert(field.to_owned(), value.clone());
                    }
                }
                for field in ["sampleWidth", "sampleHeight"] {
                    if let Some(value) = check.get(field) {
                        map.insert(field.to_owned(), value.clone());
                    }
                }
                let target_caveats = target
                    .get("caveats")
                    .and_then(Value::as_array)
                    .filter(|entries| !entries.is_empty())
                    .cloned()
                    .unwrap_or_else(|| {
                        if target.get("approximate").and_then(Value::as_bool) == Some(true) {
                            check
                                .get("caveats")
                                .and_then(Value::as_array)
                                .cloned()
                                .unwrap_or_default()
                        } else {
                            Vec::new()
                        }
                    });
                if !target_caveats.is_empty() {
                    map.insert("caveats".to_owned(), Value::Array(target_caveats));
                }
                map.insert(
                    "next".to_owned(),
                    json!({
                        "tool": "inspect_object",
                        "arguments": { "nodeId": node_id, "baseRevision": revision }
                    }),
                );
                push_summary_finding(
                    &mut findings,
                    &mut seen,
                    &mut collapsed,
                    key,
                    Value::Object(map),
                );
            }
        }
    }

    // 3. Confirmed measured triangle intersections.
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
        map.insert("defectClaim".to_owned(), json!(false));
        map.insert("affectedIds".to_owned(), part_ids);
        if let Some(count) = row
            .get("triangleIntersections")
            .filter(|value| value.is_u64())
        {
            map.insert("triangleIntersections".to_owned(), count.clone());
        }
        map.insert(
            "note".to_owned(),
            json!("Measured triangle intersection fact; intentional contact or overlap is allowed and no defect is claimed."),
        );
        push_summary_finding(
            &mut findings,
            &mut seen,
            &mut collapsed,
            key,
            Value::Object(map),
        );
    }

    // 3b. Focused detail/support overhang measurements (projected spans in
    // the support face plane; a measurement, not a defect claim).
    for row in review["facts"]["geometry"]["surfaceEvidence"]["detailPairs"]
        .as_array()
        .into_iter()
        .flatten()
    {
        if row.get("status").and_then(Value::as_str) != Some("measured") {
            continue;
        }
        if row.get("withinSupport").and_then(Value::as_bool) != Some(false) {
            continue;
        }
        let detail_id = row
            .get("detailId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let support_id = row
            .get("supportId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let key = format!("detail-overhang:{detail_id}::{support_id}");
        let mut map = Map::new();
        map.insert("code".to_owned(), json!("detail-overhang"));
        map.insert("evidence".to_owned(), json!("measured"));
        map.insert("basis".to_owned(), json!("projected-span-measurement"));
        map.insert("defectClaim".to_owned(), json!(false));
        map.insert(
            "affectedIds".to_owned(),
            json!([detail_id, support_id]),
        );
        for field in [
            "supportFaceId",
            "supportNormal",
            "supportPlaneOffset",
            "detailSpan",
            "supportSpan",
            "overhang",
            "detailPlaneDistance",
            "tolerance",
        ] {
            if let Some(value) = row.get(field) {
                map.insert(field.to_owned(), value.clone());
            }
        }
        map.insert(
            "note".to_owned(),
            json!("Projected span overhang measurement in the support face plane; overhang alone is not a defect claim."),
        );
        push_summary_finding(
            &mut findings,
            &mut seen,
            &mut collapsed,
            key,
            Value::Object(map),
        );
    }

    // 3b2. Focused detail/support plane-gap measurements.
    for row in review["facts"]["geometry"]["surfaceEvidence"]["detailPairs"]
        .as_array()
        .into_iter()
        .flatten()
    {
        if row.get("status").and_then(Value::as_str) != Some("measured") {
            continue;
        }
        let min_distance = row["detailPlaneDistance"]["min"]
            .as_f64()
            .unwrap_or(0.0);
        let tolerance = row["tolerance"].as_f64().unwrap_or(0.0);
        if min_distance <= tolerance {
            continue;
        }
        let detail_id = row
            .get("detailId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let support_id = row
            .get("supportId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let key = format!("detail-gap:{detail_id}::{support_id}");
        let mut map = Map::new();
        map.insert("code".to_owned(), json!("detail-gap"));
        map.insert("evidence".to_owned(), json!("measured"));
        map.insert("basis".to_owned(), json!("support-plane-distance"));
        map.insert("defectClaim".to_owned(), json!(false));
        map.insert(
            "affectedIds".to_owned(),
            json!([detail_id, support_id]),
        );
        map.insert("gap".to_owned(), json!(normalized(min_distance)));
        map.insert("tolerance".to_owned(), json!(tolerance));
        if let Some(value) = row.get("detailPlaneDistance") {
            map.insert("detailPlaneDistance".to_owned(), value.clone());
        }
        map.insert(
            "note".to_owned(),
            json!("Measured support-plane separation; an intentional gap is not a defect claim."),
        );
        push_summary_finding(
            &mut findings,
            &mut seen,
            &mut collapsed,
            key,
            Value::Object(map),
        );
    }

    // 3c. Focused geometry enclosure/buried candidates (AABB containment is
    // candidate evidence; bounds alone never prove a part is buried).
    for candidate in review["facts"]["focus"]["candidates"]
        .as_array()
        .into_iter()
        .flatten()
    {
        if candidate.get("kind").and_then(Value::as_str) != Some("enclosed-part") {
            continue;
        }
        let part_id = candidate
            .get("partId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let container_id = candidate
            .get("containerPartId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let key = format!("possible-enclosure:{part_id}::{container_id}");
        let mut map = Map::new();
        map.insert("code".to_owned(), json!("possible-enclosure"));
        map.insert("evidence".to_owned(), json!("candidate"));
        map.insert("basis".to_owned(), json!("geometry-bounds"));
        map.insert("defectClaim".to_owned(), json!(false));
        map.insert(
            "affectedIds".to_owned(),
            json!([part_id, container_id]),
        );
        for field in ["containment", "confidence", "possiblyVisibleRisk"] {
            if let Some(value) = candidate.get(field) {
                map.insert(field.to_owned(), value.clone());
            }
        }
        if let Some(ratio) = candidate
            .get("evidence")
            .and_then(|evidence| evidence.get("volumeRatio"))
            .filter(|value| value.is_number())
        {
            map.insert("volumeRatio".to_owned(), ratio.clone());
        }
        map.insert(
            "note".to_owned(),
            json!("World AABB containment candidate; bounds alone do not prove the part is fully buried or invisible."),
        );
        push_summary_finding(
            &mut findings,
            &mut seen,
            &mut collapsed,
            key,
            Value::Object(map),
        );
    }

    // 3d. Focused possible near-coplanar face pairs: requires overlapping
    // projected faces, nearly parallel normals and a small plane distance.
    for row in review["facts"]["geometry"]["surfaceEvidence"]["coplanar"]["candidates"]
        .as_array()
        .into_iter()
        .flatten()
    {
        let part_ids = row["partIds"].clone();
        let face_ids = row["faceIds"].clone();
        let key = format!(
            "near-coplanar:{}:{}",
            compact_json(&part_ids),
            compact_json(&face_ids)
        );
        let mut map = Map::new();
        map.insert("code".to_owned(), json!("near-coplanar-pair"));
        map.insert("evidence".to_owned(), json!("candidate"));
        map.insert("basis".to_owned(), json!("face-planes"));
        map.insert("warning".to_owned(), json!(true));
        map.insert("defectClaim".to_owned(), json!(false));
        map.insert("affectedIds".to_owned(), part_ids);
        for field in [
            "faceIds",
            "normalAngleDegrees",
            "parallelDeviationDegrees",
            "planeDistance",
            "overlapArea",
            "tolerance",
            "angleToleranceDegrees",
        ] {
            if let Some(value) = row.get(field) {
                map.insert(field.to_owned(), value.clone());
            }
        }
        map.insert(
            "note".to_owned(),
            json!("Overlapping projected faces with nearly parallel normals and small plane distance; possible coplanarity candidate, not defect proof."),
        );
        push_summary_finding(
            &mut findings,
            &mut seen,
            &mut collapsed,
            key,
            Value::Object(map),
        );
    }

    // 4. Measured near-gap heuristic candidates.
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
        map.insert("defectClaim".to_owned(), json!(false));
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
            "defectClaim": false,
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
        map.insert("defectClaim".to_owned(), json!(false));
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
            "target-occluded" | "target-unmeasurable" => {
                if let Some(id) = finding
                    .get("nodeId")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
                    .or_else(|| finding_affected_ids(finding).into_iter().next())
                {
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
            "compare-visibility-loss" | "compare-visibility-gain"
            | "compare-appearance-change" | "compare-silhouette-change"
            | "compare-count-change" | "compare-mapped-area-regression"
            | "compare-mapped-area-increase"
            | "compare-normal-mapped-area-regression"
            | "compare-normal-mapped-area-increase" => {
                if let Some(id) = finding
                    .get("nodeId")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
                    .or_else(|| finding_affected_ids(finding).into_iter().next())
                {
                    push_next_call(
                        &mut calls,
                        &mut seen,
                        json!({
                            "tool": "inspect_object",
                            "arguments": { "nodeId": id, "baseRevision": revision }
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
            "compare-camera-missing" | "compare-camera-changed"
            | "compare-pose-incompatible" | "compare-target-deleted"
            | "compare-membership-changed" | "compare-lighting-confounded"
            | "compare-camera-matrices-mismatch"
            | "compare-view-unavailable" => {
                push_next_call(
                    &mut calls,
                    &mut seen,
                    json!({
                        "tool": "review_model",
                        "arguments": { "baseRevision": revision, "includePreview": true }
                    }),
                );
            }
            "aabb-overlap" | "near-gap" | "possible-isolation"
            | "detail-overhang" | "detail-gap" | "near-coplanar-pair"
            | "possible-enclosure" => {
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
        let first_focus = review["facts"]["focus"]["nodes"]
            .as_array()
            .and_then(|nodes| nodes.first())
            .and_then(|node| node.get("id"))
            .and_then(Value::as_str)
            .map(str::to_owned);
        let first_part = first_focus.or_else(|| {
            review["facts"]["dimensions"]["parts"]
                .as_array()
                .and_then(|parts| parts.first())
                .and_then(|part| part.get("id"))
                .and_then(Value::as_str)
                .map(str::to_owned)
        });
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
    if calls.is_empty() && review["facts"]["focus"]["requested"].as_bool() == Some(true) {
        if let Some(id) = review["facts"]["focus"]["nodes"]
            .as_array()
            .and_then(|nodes| nodes.first())
            .and_then(|node| node.get("id"))
            .and_then(Value::as_str)
        {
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

fn summarize_visibility_rows(review: &Value) -> Vec<Value> {
    let mut rows: Vec<Value> = Vec::new();
    let checks = review["facts"]["visibility"]["checks"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    for wanted_status in ["occluded", "unmeasurable", "partial", "visible"] {
        for check in checks {
            let Some(targets) = check.get("targets").and_then(Value::as_array) else {
                continue;
            };
            for target in targets {
                if target.get("status").and_then(Value::as_str) != Some(wanted_status) {
                    continue;
                }
                let mut row = Map::new();
                if let Some(index) = check.get("index") {
                    row.insert("check".to_owned(), index.clone());
                }
                if let Some(value) = check.get("cameraId") {
                    row.insert("cameraId".to_owned(), value.clone());
                } else if let Some(value) = check.get("view") {
                    row.insert("view".to_owned(), value.clone());
                }
                for field in ["clipId", "frame"] {
                    if let Some(value) = check.get(field).filter(|value| !value.is_null()) {
                        row.insert(field.to_owned(), value.clone());
                    }
                }
                for field in [
                    "id",
                    "visiblePixels",
                    "silhouettePixels",
                    "visibilityRatio",
                    "status",
                ] {
                    if let Some(value) = target.get(field) {
                        row.insert(field.to_owned(), value.clone());
                    }
                }
                if target.get("approximate").and_then(Value::as_bool) == Some(true) {
                    row.insert("approximate".to_owned(), json!(true));
                }
                if let Some(caveats) = target
                    .get("caveats")
                    .and_then(Value::as_array)
                    .filter(|entries| !entries.is_empty())
                {
                    row.insert("caveats".to_owned(), Value::Array(caveats.clone()));
                }
                if let (Some(width), Some(height)) = (
                    check.get("sampleWidth").and_then(Value::as_u64),
                    check.get("sampleHeight").and_then(Value::as_u64),
                ) {
                    row.insert("sample".to_owned(), json!([width, height]));
                }
                if let Some(composition) = target
                    .get("composition")
                    .filter(|value| value.is_object())
                {
                    if let Some(margin) = composition_margin_min(composition) {
                        row.insert("margin".to_owned(), json!(round_ratio(margin)));
                    }
                    if let Some(contrast) = composition_contrast_mean(composition) {
                        row.insert("contrast".to_owned(), json!(round_ratio(contrast)));
                    }
                    let flags = composition_flags(composition);
                    if !flags.is_empty() {
                        row.insert("compositionFlags".to_owned(), json!(flags));
                    }
                    let digest = composition_digest(composition);
                    if digest.is_string() {
                        row.insert("digest".to_owned(), digest);
                    }
                }
                rows.push(Value::Object(row));
            }
        }
    }
    rows
}

fn summarize_compact_categories(evidence: &Value) -> Value {
    let Some(categories) = evidence.get("categories").and_then(Value::as_object) else {
        return json!({});
    };
    let mut compact = Map::new();
    for (field, entry) in categories {
        if !field.ends_with("Count") || entry.as_u64().unwrap_or(0) == 0 {
            continue;
        }
        let base = field.trim_end_matches("Count");
        if base == "missing_masks" {
            // Structured evidence keeps exact missing-mask ids; the bounded
            // text summary stays within its 4 KiB budget.
            continue;
        }
        let mut row = Map::new();
        row.insert("count".to_owned(), entry.clone());
        if let Some(detail) = categories.get(base) {
            if let Some(ids) = detail.get("ids").and_then(Value::as_array) {
                let listed: Vec<Value> = ids.iter().take(2).cloned().collect();
                let omitted = detail
                    .get("omittedCount")
                    .and_then(Value::as_u64)
                    .unwrap_or(0)
                    + ids.len().saturating_sub(listed.len()) as u64;
                row.insert("ids".to_owned(), Value::Array(listed));
                row.insert("omittedCount".to_owned(), json!(omitted));
            }
        }
        compact.insert(base.to_owned(), Value::Object(row));
    }
    Value::Object(compact)
}

fn summarize_visibility_frame_evidence(review: &Value) -> Option<Value> {
    let evidence = review["facts"]["visibility"]
        .get("frameEvidence")
        .filter(|value| value.is_object())?;
    let compact_rows = |field: &str| -> Vec<Value> {
        evidence
            .get(field)
            .and_then(Value::as_array)
            .map(|rows| {
                rows.iter()
                    .take(2)
                    .map(|row| {
                        let mut compact = Map::new();
                        for key in [
                            "id",
                            "digest",
                            "targetId",
                            "cameraId",
                            "view",
                            "clipId",
                            "frame",
                            "minEdgeMargin",
                            "meanAbsoluteDelta",
                            "contrastStatus",
                        ] {
                            if let Some(value) = row.get(key).filter(|value| !value.is_null()) {
                                compact.insert(key.to_owned(), value.clone());
                            }
                        }
                        for key in [
                            "clipped",
                            "occluded",
                            "deliberateCrop",
                            "transparentForeground",
                            "missingMasks",
                            "missingComposition",
                        ] {
                            if row.get(key).and_then(Value::as_bool) == Some(true) {
                                compact.insert(key.to_owned(), json!(true));
                            }
                        }
                        if let Some(flags) = row.get("flags") {
                            compact.insert("flags".to_owned(), flags.clone());
                        }
                        Value::Object(compact)
                    })
                    .collect()
            })
            .unwrap_or_default()
    };
    let coverage = evidence
        .get("coverage")
        .filter(|value| value.is_object())
        .filter(|value| value.get("status").and_then(Value::as_str) != Some("not-applicable"))
        .map(|coverage| {
            json!({
                "status": coverage["status"],
                "complete": coverage["complete"],
                "plannedSampleCount": coverage["plannedSampleCount"],
                "coveredSampleCount": coverage["coveredSampleCount"],
                "unsampledSampleCount": coverage["unsampledSampleCount"],
                "reasons": coverage["reasons"],
                "clips": coverage["clips"].as_array().map(|rows| {
                    rows.iter().take(2).map(|row| json!({
                        "clipId": row["clipId"],
                        "plannedSampleCount": row["plannedSampleCount"],
                        "unsampledSampleCount": row["unsampledSampleCount"],
                        "complete": row["complete"],
                    })).collect::<Vec<_>>()
                }).unwrap_or_default(),
            })
        });
    let mut summary = Map::new();
    summary.insert("sampledFrames".to_owned(), evidence["sampledFrames"].clone());
    summary.insert(
        "measuredMarginCount".to_owned(),
        evidence["measuredMarginCount"].clone(),
    );
    summary.insert(
        "measuredContrastCount".to_owned(),
        evidence["measuredContrastCount"].clone(),
    );
    summary.insert(
        "byWeakestMargin".to_owned(),
        Value::Array(compact_rows("byWeakestMargin")),
    );
    summary.insert(
        "byWeakestContrast".to_owned(),
        Value::Array(compact_rows("byWeakestContrast")),
    );
    let categories = summarize_compact_categories(evidence);
    if categories.as_object().is_some_and(|object| !object.is_empty()) {
        summary.insert("categories".to_owned(), categories);
    }
    if let Some(coverage) = coverage {
        summary.insert("coverage".to_owned(), coverage);
    }
    summary.insert(
        "note".to_owned(),
        json!("sampled frames only; unsampled poses are not inferred; weak margin and edge contrast/separation are separate descriptive measurements, not an artistic score"),
    );
    Some(Value::Object(summary))
}

fn summarize_visibility_seam_evidence(review: &Value) -> Option<Value> {
    let rows = review["facts"]["visibility"]["seamEvidence"].as_array()?;
    if rows.is_empty() {
        return None;
    }
    let compact: Vec<Value> = rows
        .iter()
        .take(2)
        .map(|row| {
            let issues: Vec<Value> = row
                .get("issues")
                .and_then(Value::as_array)
                .map(|issues| {
                    issues
                        .iter()
                        .take(2)
                        .map(|issue| {
                            json!({
                                "code": issue["code"],
                                "advisory": issue["advisory"],
                                "measured": issue["measured"],
                                "tolerance": issue["tolerance"],
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();
            let sample_id = |role: &str| -> Value {
                row.pointer(&format!("/samples/{role}/sampleId"))
                    .cloned()
                    .unwrap_or(Value::Null)
            };
            json!({
                "available": row["available"],
                "reason": row["reason"],
                "seamKind": row["seamKind"],
                "sourceId": row["sourceId"],
                "clipId": row["clipId"],
                "authoredStartFrame": row["authoredStartFrame"],
                "authoredBoundaryFrame": row["authoredBoundaryFrame"],
                "scheduleSampleCount": row["scheduleSampleCount"],
                "boundaryDisplayed": row["boundaryDisplayed"],
                "boundaryOmitted": row["boundaryOmitted"],
                "boundarySampleIds": {
                    "lastDisplayed": sample_id("lastDisplayed"),
                    "boundary": sample_id("boundary"),
                    "firstDisplayed": sample_id("firstDisplayed"),
                },
                "issues": issues,
                "issueCount": row["issues"].as_array().map(Vec::len).unwrap_or(0),
                "issuesOmitted": row["issuesOmitted"],
                "caveat": "advisory seam evidence; unsampled frames are never inferred",
            })
        })
        .collect();
    Some(json!({
        "rows": compact,
        "total": rows.len(),
        "omitted": rows.len().saturating_sub(compact.len()),
    }))
}

fn summarize_focus_rows(review: &Value) -> Vec<Value> {
    let mut rows: Vec<Value> = Vec::new();
    for node in review["facts"]["focus"]["nodes"]
        .as_array()
        .into_iter()
        .flatten()
    {
        let Some(id) = node.get("id").and_then(Value::as_str) else {
            continue;
        };
        let mut row = Map::new();
        row.insert("id".to_owned(), json!(id));
        row.insert(
            "spatial".to_owned(),
            json!(if node["spatial"]["measured"].as_bool() == Some(true) {
                "measured"
            } else {
                "no-mesh-vertices"
            }),
        );
        for section in ["intersections", "contact", "geometry"] {
            if let Some(status) = node[section].get("status").and_then(Value::as_str) {
                row.insert(section.to_owned(), json!(status));
            }
        }
        if let Some(reasons) = node
            .get("reasons")
            .and_then(Value::as_array)
            .filter(|reasons| !reasons.is_empty())
        {
            row.insert("reasons".to_owned(), Value::Array(reasons.clone()));
        }
        rows.push(Value::Object(row));
    }
    rows
}

fn summarize_baseline(review: &Value) -> Option<Value> {
    let baseline = review.get("baseline")?;
    if baseline.get("requested").and_then(Value::as_bool) != Some(true) {
        return None;
    }
    if baseline.get("captured").and_then(Value::as_bool) == Some(true) {
        let scope = &baseline["scope"];
        let surface = &scope["surface"];
        let counts = &scope["counts"];
        let views = baseline["views"].as_array().map(Vec::len).unwrap_or(0);
        let cache = &baseline["cache"];
        return Some(json!({
            "captured": true,
            "baselineId": baseline["baselineId"],
            "views": views,
            "targetIds": scope["targetIds"],
            "counts": {
                "partCount": counts["partCount"],
                "faceCount": counts["faceCount"],
                "triangleCount": counts["triangleCount"],
                "mappedFaceCount": counts["mappedFaceCount"],
            },
            "surface": {
                "measuredArea": surface["measuredArea"],
                "mappedAreaFraction": surface["mappedAreaFraction"],
                "normalMappedAreaFraction": surface["normalMappedAreaFraction"],
                "unmeasuredReason": surface["unmeasuredReason"],
            },
            "cache": {
                "storedCount": cache["storedCount"],
                "storedBytes": cache["storedBytes"],
                "ttlSeconds": cache["ttlSeconds"],
            },
        }));
    }
    Some(json!({
        "captured": false,
        "reason": baseline["reason"],
        "detail": baseline["detail"],
        "guidance": "Capture a fresh baseline with captureBaseline:true and 1-3 visibilityChecks views.",
    }))
}

fn summarize_comparison(review: &Value) -> Option<Value> {
    let comparison = review.get("baselineComparison")?;
    if comparison.get("requested").and_then(Value::as_bool) != Some(true) {
        return None;
    }
    let summary = &comparison["summary"];
    let scene = &comparison["scene"];
    let counts_delta = &scene["counts"]["delta"];
    let surface_delta = &scene["surface"]["delta"];
    let mut counts = Map::new();
    for field in [
        "faceCount",
        "triangleCount",
        "partCount",
        "mappedFaceCount",
        "normalMappedFaceCount",
    ] {
        counts.insert(field.to_owned(), counts_delta[field].clone());
    }
    let mut surface = Map::new();
    for field in [
        "measuredArea",
        "mappedArea",
        "mappedAreaFraction",
        "mappedAreaFractionStatus",
        "mappedAreaFractionUnmeasured",
        "normalMappedArea",
        "normalMappedAreaFraction",
        "normalMappedAreaFractionStatus",
        "normalMappedAreaFractionUnmeasured",
    ] {
        surface.insert(field.to_owned(), surface_delta[field].clone());
    }
    let worst_rows = |field: &str| -> Vec<Value> {
        comparison["worstSampledFrames"][field]
            .as_array()
            .map(|rows| {
                rows.iter()
                    .take(2)
                    .map(|row| {
                        let mut compact = Map::new();
                        for key in [
                            "id",
                            "digest",
                            "targetId",
                            "view",
                            "minEdgeMargin",
                            "meanAbsoluteDelta",
                            "contrastStatus",
                        ] {
                            if let Some(value) = row.get(key).filter(|value| !value.is_null()) {
                                compact.insert(key.to_owned(), value.clone());
                            }
                        }
                        if let Some(flags) = row.get("flags") {
                            compact.insert("flags".to_owned(), flags.clone());
                        }
                        Value::Object(compact)
                    })
                    .collect()
            })
            .unwrap_or_default()
    };
    let frame_comparison = comparison
        .get("worstSampledFrames")
        .filter(|value| value.is_object())
        .map(|worst| {
            json!({
                "sampledFrames": worst["sampledFrames"],
                "measuredMarginCount": worst["measuredMarginCount"],
                "measuredContrastCount": worst["measuredContrastCount"],
                "confoundedContrastFrames": worst["confoundedContrastFrames"],
                "byWeakestMargin": worst_rows("byWeakestMargin"),
                "byWeakestContrast": worst_rows("byWeakestContrast"),
                "note": "matched sampled frames only; unsampled poses are not inferred; separate descriptive measurements, no universal artistic score",
            })
        });
    let mut result = json!({
        "baselineId": comparison["baselineId"],
        "status": comparison["status"],
        "views": {
            "total": summary["viewsTotal"],
            "compared": summary["viewsCompared"],
            "skipped": summary["viewsSkipped"],
        },
        "meanSilhouetteIoU": summary["meanSilhouetteIoU"],
        "countsDelta": Value::Object(counts),
        "surfaceDelta": Value::Object(surface),
        "visibility": {
            "loss": summary["visibilityLossCount"],
            "gain": summary["visibilityGainCount"],
        },
        "appearance": {
            "changed": summary["appearanceChangedCount"],
            "lightingConfounded": summary["lightingConfounded"],
        },
        "targetsCompared": summary["targetsCompared"],
        "targetsSkipped": summary["targetsSkipped"],
        "skippedDeltas": summary["skippedDeltas"],
        "flags": comparison["flags"],
        "compositionFlags": summary["compositionFlagCount"],
        "note": "Numeric deltas never prove visual improvement; inspect paired views or render a preview.",
    });
    if let Some(frame_comparison) = frame_comparison {
        result["frameComparison"] = frame_comparison;
    }
    Some(result)
}

fn summarize_handoff(review: &Value) -> Option<Value> {
    let handoff = review.get("handoff")?;
    let limits = &handoff["reviewLimits"];
    let mut map = Map::new();
    map.insert("protectedIds".to_owned(), handoff["protectedIds"].clone());
    map.insert(
        "protectedIdsSource".to_owned(),
        handoff["protectedIdsSource"].clone(),
    );
    map.insert("acceptedViews".to_owned(), handoff["acceptedViews"].clone());
    map.insert(
        "acceptedViewsSource".to_owned(),
        handoff["acceptedViewsSource"].clone(),
    );
    if !handoff["finishIntent"].is_null() {
        map.insert("finishIntent".to_owned(), handoff["finishIntent"].clone());
    }
    map.insert(
        "reviewLimits".to_owned(),
        json!({
            "maxReviewRounds": limits["maxReviewRounds"],
            "maxRetriesPerFinding": limits["maxRetriesPerFinding"],
            "maxFindings": limits["maxFindings"],
            "source": limits["source"],
        }),
    );
    map.insert("kind".to_owned(), handoff["kind"].clone());
    map.insert("submittable".to_owned(), json!(false));
    map.insert(
        "note".to_owned(),
        json!("non-submittable summary, not specialist_handoff; carry fields into strict handoff; read-only"),
    );
    Some(Value::Object(map))
}

fn summarize_scoped_review(review: &Value) -> Option<Value> {
    let scoped = review.get("scopedReview")?;
    let routes: Vec<Value> = scoped["route"]
        .as_array()
        .map(|rows| {
            rows.iter()
                .map(|row| {
                    json!({
                        "ownerRole": row["ownerRole"],
                        "count": row["count"],
                        "findingCodes": row["findingCodes"],
                        "affectedIds": row["affectedIds"],
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    Some(json!({
        "trigger": scoped["trigger"],
        "affectedIds": scoped["affectedIds"],
        "neighborIds": scoped["neighborIds"],
        "neighborsTruncated": scoped["neighborsTruncated"],
        "views": scoped["views"],
        "route": routes,
        "sameViewRecheck": scoped["sameViewRecheck"],
        "note": "route findings to the owning stage and recheck the same accepted views within existing budgets",
    }))
}

fn summarize_candidate_comparison(review: &Value) -> Option<Value> {
    let comparison = review.get("candidateComparison")?;
    let rows: Vec<Value> = comparison["candidates"]
        .as_array()
        .map(|rows| {
            rows.iter()
                .map(|row| {
                    json!({
                        "id": row["id"],
                        "previewDigest": row["previewDigest"],
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    Some(json!({
        "kind": comparison["kind"],
        "status": comparison["status"],
        "framingMatched": comparison["framingMatched"],
        "lightingConsistent": comparison["lightingConsistent"],
        "candidateCount": comparison["candidateCount"],
        "candidates": rows,
        "chosenCandidateId": null,
        "note": "read-only candidate comparison; choose one and commit only its exact batch + previewDigest at the pinned revision",
    }))
}

fn build_summary_value(
    revision: u64,
    coverage: &SummaryCoverage,
    incomplete: &[Value],
    limitations: &[String],
    findings: &[Value],
    total_findings: usize,
    collapsed_findings: usize,
    focus_rows: &[Value],
    total_focus_rows: usize,
    visibility_rows: &[Value],
    total_visibility_rows: usize,
    next_calls: &[Value],
    baseline: Option<&Value>,
    comparison: Option<&Value>,
    handoff: Option<&Value>,
    scoped_review: Option<&Value>,
    candidates: Option<&Value>,
    frame_evidence: Option<&Value>,
    seam_evidence: Option<&Value>,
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
    if coverage.focus_requested {
        map.insert("focus".to_owned(), Value::Array(focus_rows.to_vec()));
        map.insert(
            "omittedFocus".to_owned(),
            json!(total_focus_rows.saturating_sub(focus_rows.len())),
        );
    }
    if coverage.visibility_requested {
        map.insert(
            "visibility".to_owned(),
            Value::Array(visibility_rows.to_vec()),
        );
        map.insert(
            "omittedVisibility".to_owned(),
            json!(total_visibility_rows.saturating_sub(visibility_rows.len())),
        );
    }
    if let Some(baseline) = baseline {
        map.insert("baseline".to_owned(), baseline.clone());
    }
    if let Some(comparison) = comparison {
        map.insert("comparison".to_owned(), comparison.clone());
    }
    if let Some(candidates) = candidates {
        map.insert("candidates".to_owned(), candidates.clone());
    }
    if let Some(handoff) = handoff {
        map.insert("handoff".to_owned(), handoff.clone());
    }
    if let Some(scoped_review) = scoped_review {
        map.insert("scopedReview".to_owned(), scoped_review.clone());
    }
    if let Some(frame_evidence) = frame_evidence {
        map.insert("frameEvidence".to_owned(), frame_evidence.clone());
    }
    if let Some(seam_evidence) = seam_evidence {
        map.insert("seamEvidence".to_owned(), seam_evidence.clone());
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
    let (findings, collapsed) = summarize_findings(review, &coverage, revision);
    let focus_rows = summarize_focus_rows(review);
    let visibility_rows = summarize_visibility_rows(review);
    let baseline_summary = summarize_baseline(review);
    let comparison_summary = summarize_comparison(review);
    let candidates_summary = summarize_candidate_comparison(review);
    let handoff_summary = summarize_handoff(review);
    let scoped_summary = summarize_scoped_review(review);
    let frame_evidence_summary = summarize_visibility_frame_evidence(review);
    let seam_evidence_summary = summarize_visibility_seam_evidence(review);
    let total_findings = findings.len();
    let total_focus = focus_rows.len();
    let total_visibility = visibility_rows.len();
    let mut kept_findings = 0usize;
    let mut kept_focus = 0usize;
    let mut kept_visibility = 0usize;
    let mut best: Option<String> = None;
    loop {
        let next_calls = summarize_next_calls(
            revision,
            &findings[..kept_findings],
            &coverage,
            review,
            preview_included,
        );
        let summary = build_summary_value(
            revision,
            &coverage,
            &incomplete,
            &limitations,
            &findings[..kept_findings],
            total_findings,
            collapsed,
            &focus_rows[..kept_focus],
            total_focus,
            &visibility_rows[..kept_visibility],
            total_visibility,
            &next_calls,
            baseline_summary.as_ref(),
            comparison_summary.as_ref(),
            handoff_summary.as_ref(),
            scoped_summary.as_ref(),
            candidates_summary.as_ref(),
            frame_evidence_summary.as_ref(),
            seam_evidence_summary.as_ref(),
        );
        let text = compact_json(&summary);
        if text.len() <= MAX_REVIEW_TEXT_BYTES {
            best = Some(text);
            if kept_focus < total_focus {
                kept_focus += 1;
                continue;
            }
            if kept_findings < total_findings {
                kept_findings += 1;
                continue;
            }
            if kept_visibility < total_visibility {
                kept_visibility += 1;
                continue;
            }
            break;
        }
        if kept_findings == 0 && kept_focus == 0 && kept_visibility == 0 {
            let mut fallback = json!({
                "revision": revision,
                "coverage": coverage.value(&incomplete),
                "incomplete": incomplete.clone(),
                "limitations": [
                    "bounded summary omitted optional detail; full evidence remains in structuredContent",
                    "sampled visibility and baseline evidence: unsampled poses are never inferred and coverage is never claimed complete beyond sampled frames"
                ],
                "findings": [],
                "omittedFindings": total_findings,
                "omittedFocus": total_focus,
                "omittedVisibility": total_visibility,
                "next": [{ "tool": "inspect_scene", "arguments": { "query": { "kind": "summary" } } }]
            });
            if let Some(comparison) = &comparison_summary {
                fallback["comparison"] = comparison.clone();
            }
            if let Some(candidates) = &candidates_summary {
                fallback["candidates"] = candidates.clone();
            }
            if let Some(handoff) = &handoff_summary {
                fallback["handoff"] = handoff.clone();
            }
            if let Some(frame_evidence) = &frame_evidence_summary {
                fallback["frameEvidence"] = frame_evidence.clone();
            }
            if let Some(seam_evidence) = &seam_evidence_summary {
                fallback["seamEvidence"] = seam_evidence.clone();
            }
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

fn record_dimension_bounds(
    id: &str,
    bounds: Option<([f64; 3], [f64; 3])>,
    part_dimensions: &mut Vec<Value>,
    unbounded_part_ids: &mut Vec<String>,
    bounds_min: &mut [f64; 3],
    bounds_max: &mut [f64; 3],
    dimensioned_parts: &mut usize,
) -> Result<(), CallToolResult> {
    let Some((min, max)) = bounds else {
        unbounded_part_ids.push(id.to_owned());
        return Ok(());
    };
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
    *dimensioned_parts += 1;
    part_dimensions.push(json!({
        "id": id,
        "size": { "x": size[0], "y": size[1], "z": size[2] },
        "min": { "x": min[0], "y": min[1], "z": min[2] },
        "max": { "x": max[0], "y": max[1], "z": max[2] },
    }));
    Ok(())
}

fn finding_owner_role(code: &str) -> &'static str {
    match code {
        "compare-appearance-change"
        | "compare-mapped-area-regression"
        | "compare-mapped-area-increase"
        | "compare-normal-mapped-area-regression"
        | "compare-normal-mapped-area-increase"
        | "palette-markings" => "surface",
        "compare-pose-incompatible" => "animation",
        _ => "geometry",
    }
}

fn baseline_view_labels(snapshot: &Value) -> Vec<String> {
    let mut labels: Vec<String> = Vec::new();
    for view in snapshot
        .get("views")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let label = view
            .get("camera")
            .and_then(|camera| {
                camera
                    .get("cameraId")
                    .and_then(Value::as_str)
                    .or_else(|| camera.get("view").and_then(Value::as_str))
            })
            .or_else(|| view.get("key").and_then(Value::as_str));
        if let Some(label) = label.filter(|label| !label.trim().is_empty()) {
            if !labels.iter().any(|existing| existing == label) {
                labels.push(label.to_owned());
            }
        }
    }
    labels
}

fn visibility_check_labels(checks: &[VisibilityCheck]) -> Vec<String> {
    let mut labels: Vec<String> = Vec::new();
    for check in checks {
        let label = match &check.camera {
            VisibilityCamera::CameraId(id) => id.clone(),
            VisibilityCamera::View(view) => view.clone(),
        };
        if !labels.iter().any(|existing| existing == &label) {
            labels.push(label);
        }
    }
    labels
}

fn derive_accepted_views(
    request: &ReviewRequest,
    baseline_snapshot: Option<&Value>,
) -> (Vec<String>, &'static str) {
    if let Some(views) = &request.accepted_views {
        return (views.clone(), "request");
    }
    if let Some(views) = &request.views {
        return (views.clone(), "preview");
    }
    if let Some(snapshot) = baseline_snapshot {
        let labels = baseline_view_labels(snapshot);
        if !labels.is_empty() {
            return (labels, "baseline");
        }
    }
    if let Some(checks) = &request.visibility_checks {
        let labels = visibility_check_labels(checks);
        if !labels.is_empty() {
            return (labels, "visibilityChecks");
        }
    }
    (Vec::new(), "none")
}

fn finding_route_ids(finding: &Value) -> Vec<String> {
    let mut ids: Vec<String> = Vec::new();
    if let Some(id) = finding.get("nodeId").and_then(Value::as_str) {
        if !ids.iter().any(|existing| existing == id) {
            ids.push(id.to_owned());
        }
    }
    for id in finding_affected_ids(finding) {
        if !ids.iter().any(|existing| existing == &id) {
            ids.push(id);
        }
    }
    ids
}

fn is_structural_comparison_code(code: &str) -> bool {
    matches!(
        code,
        "compare-count-change"
            | "compare-silhouette-change"
            | "compare-visibility-loss"
            | "compare-target-deleted"
            | "compare-membership-changed"
    )
}

fn build_scoped_review(
    review: &Value,
    request: &ReviewRequest,
    summary_findings: &[Value],
    contact_pairs: &[Value],
    accepted_views: &[String],
) -> Option<Value> {
    let comparison_findings: Vec<Value> = review
        .get("baselineComparison")
        .and_then(|comparison| comparison.get("findings"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut structural_ids: Vec<String> = Vec::new();
    for finding in &comparison_findings {
        let code = finding.get("code").and_then(Value::as_str).unwrap_or("");
        if !is_structural_comparison_code(code) {
            continue;
        }
        for id in finding_route_ids(finding) {
            if !structural_ids.iter().any(|existing| existing == &id) {
                structural_ids.push(id);
            }
        }
    }
    let mut affected_ids: Vec<String> = Vec::new();
    for id in request
        .affected_ids
        .iter()
        .chain(structural_ids.iter())
    {
        if !affected_ids.iter().any(|existing| existing == id) {
            affected_ids.push(id.clone());
        }
    }
    let mut neighbor_ids: Vec<String> = Vec::new();
    let mut neighbors_truncated = false;
    for pair in contact_pairs {
        let Some(part_ids) = pair.get("partIds").and_then(Value::as_array) else {
            continue;
        };
        let Some(first) = part_ids.first().and_then(Value::as_str) else {
            continue;
        };
        let Some(second) = part_ids.get(1).and_then(Value::as_str) else {
            continue;
        };
        for (anchor, other) in [(first, second), (second, first)] {
            if !affected_ids.iter().any(|existing| existing == anchor)
                || affected_ids.iter().any(|existing| existing == other)
                || neighbor_ids.iter().any(|existing| existing == other)
            {
                continue;
            }
            if neighbor_ids.len() >= MAX_SCOPED_NEIGHBORS {
                neighbors_truncated = true;
                continue;
            }
            neighbor_ids.push(other.to_owned());
        }
    }

    const ROLES: [&str; 3] = ["geometry", "surface", "animation"];
    struct RouteAccumulator {
        codes: Vec<String>,
        affected: Vec<String>,
        count: u64,
    }
    let mut routes: Vec<(&'static str, RouteAccumulator)> = Vec::new();
    for finding in summary_findings.iter().chain(comparison_findings.iter()) {
        let Some(code) = finding.get("code").and_then(Value::as_str) else {
            continue;
        };
        let role = finding_owner_role(code);
        let slot = match routes.iter().position(|(existing, _)| *existing == role) {
            Some(index) => index,
            None => {
                routes.push((
                    role,
                    RouteAccumulator {
                        codes: Vec::new(),
                        affected: Vec::new(),
                        count: 0,
                    },
                ));
                routes.len() - 1
            }
        };
        let accumulator = &mut routes[slot].1;
        accumulator.count += 1;
        if accumulator.codes.len() < MAX_ROUTE_FINDING_CODES
            && !accumulator.codes.iter().any(|existing| existing == code)
        {
            accumulator.codes.push(code.to_owned());
        }
        for id in finding_route_ids(finding) {
            if accumulator.affected.len() < MAX_ROUTE_AFFECTED_IDS
                && !accumulator.affected.iter().any(|existing| existing == &id)
            {
                accumulator.affected.push(id);
            }
        }
    }
    routes.sort_by_key(|(role, _)| {
        ROLES
            .iter()
            .position(|candidate| candidate == role)
            .unwrap_or(ROLES.len())
    });
    if affected_ids.is_empty() && routes.is_empty() {
        return None;
    }
    let trigger = if !request.affected_ids.is_empty() || !structural_ids.is_empty() {
        "structural-change"
    } else {
        "review-findings"
    };
    let route_rows: Vec<Value> = routes
        .into_iter()
        .map(|(role, accumulator)| {
            json!({
                "ownerRole": role,
                "count": accumulator.count,
                "findingCodes": accumulator.codes,
                "affectedIds": accumulator.affected,
                "sameViewRecheck": true,
                "verification": "Owner stage repairs the routed finding, then a fresh reviewer rechecks the same accepted views at the repaired revision within existing review loop and retry limits.",
            })
        })
        .collect();
    Some(json!({
        "kind": "scoped-neighbor-review",
        "trigger": trigger,
        "sameViewRecheck": true,
        "affectedIds": affected_ids,
        "neighborIds": neighbor_ids,
        "neighborsTruncated": neighbors_truncated,
        "neighborSource": "contact-graph",
        "views": accepted_views,
        "reviewLimits": request.review_limits.to_json(),
        "route": route_rows,
        "writesPerformed": false,
        "note": "Scoped review covers the affected ids and their direct contact-graph neighbors after a structural change; findings route to their owning stage and recheck the same accepted views within existing budgets. This review never edits or repairs the scene.",
    }))
}

fn build_handoff_value(
    request: &ReviewRequest,
    pinned: u64,
    baseline_snapshot: Option<&Value>,
    scoped_review_requested: bool,
) -> Value {
    let (accepted_views, accepted_views_source) =
        derive_accepted_views(request, baseline_snapshot);
    let (protected_ids, protected_ids_source) = if !request.protected_ids.is_empty() {
        (request.protected_ids.clone(), "request")
    } else if !request.focus_ids.is_empty() {
        (request.focus_ids.clone(), "focusIds")
    } else {
        (Vec::new(), "none")
    };
    json!({
        "kind": "review-handoff-summary",
        "submittable": false,
        "specialistHandoffCompatible": false,
        "requiredSpecialistHandoffFields": [
            "version",
            "fromRole",
            "nextRole",
            "baseline",
            "changes",
            "outstandingFindings"
        ],
        "revision": pinned,
        "readOnly": true,
        "protectedIds": protected_ids,
        "protectedIdsSource": protected_ids_source,
        "acceptedViews": accepted_views,
        "acceptedViewsSource": accepted_views_source,
        "finishIntent": request.finish_intent.clone(),
        "reviewLimits": request.review_limits.to_json(),
        "scopedReviewRequested": scoped_review_requested,
        "writesPerformed": false,
        "note": "Non-submittable review handoff summary: this is not a specialist_handoff request and specialist_handoff rejects these fields. Carry protected IDs, accepted views, finish intent and review limits as inputs when authoring a strict specialist_handoff with version, fromRole, nextRole, baseline, changes and outstandingFindings for the next writer/reviewer at this revision. Protected ids are declared brief intent and are not independently verified here; review_model never writes, changes roles or permissions, or grants approvals.",
    })
}

async fn execute_review(
    transport: &dyn SceneTransport,
    cache: &std::sync::Mutex<BaselineCache>,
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
    let generation = summary
        .get("generation")
        .and_then(Value::as_str)
        .filter(|generation| !generation.trim().is_empty())
        .map(str::to_owned);
    if let Some(generation) = &generation {
        let mut guard = cache.lock().unwrap_or_else(|error| error.into_inner());
        let now = guard.now_ms();
        guard.observe_generation(generation, now);
    }
    // Baseline comparison handle lookup happens once, scoped to the editor
    // session, grant and project generation. Unknown, stale, expired,
    // evicted, replaced or revoked handles reject with fresh-capture
    // guidance; arbitrary historical revisions are never accepted instead.
    let compare_snapshot = if let Some(handle) = &request.compare_to {
        let Some(generation) = &generation else {
            return Err(tool_error(
                "unknown-baseline",
                &format!(
                    "Baseline handle {handle} cannot be compared because the summary reported no project generation. {BASELINE_GUIDANCE}"
                ),
            ));
        };
        let mut guard = cache.lock().unwrap_or_else(|error| error.into_inner());
        match guard.lookup(generation, handle) {
            Ok(snapshot) => Some(snapshot),
            Err(error) => {
                return Err(tool_error(error.code(), &error.message(handle)));
            }
        }
    } else {
        None
    };

    // 1b. Optional visibility checks: one native ID pass per distinct
    // view/pose, pinned to the same baseRevision. All occluders stay present
    // (no isolation); each returned render must match baseRevision.
    let visibility_facts = match &request.visibility_checks {
        Some(checks) => execute_visibility_checks(transport, pinned, checks).await?,
        None => json!({
            "requested": false,
            "note": "No visibilityChecks supplied; pass visibilityChecks with cameraId or view, targetIds and optional clipId/frame to measure target visibility."
        }),
    };
    let visibility_requested = visibility_facts
        .get("requested")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    // 1c. Focused parts: read explicit focusIds and detail pair endpoints
    // first (before general sampling) and validate they are stored parts.
    let mut focused_part_ids: Vec<String> = Vec::new();
    for id in request
        .focus_ids
        .iter()
        .chain(request.detail_pairs.iter().flat_map(|pair| {
            [&pair.detail_id, &pair.support_id]
        }))
    {
        if !focused_part_ids.iter().any(|existing| existing == id) {
            focused_part_ids.push(id.clone());
        }
    }
    let focus_requested = !focused_part_ids.is_empty();
    let focus_set: HashSet<String> = focused_part_ids.iter().cloned().collect();
    let mut focus_spatial: Vec<(String, Option<([f64; 3], [f64; 3])>)> = Vec::new();
    if focus_requested {
        for id in &focused_part_ids {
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
                return Err(tool_error(
                    "invalid-arguments",
                    &format!(
                        "review_model focusIds/detailPairs must name stored part ids; \"{id}\" is not a part."
                    ),
                ));
            }
            let bounds = spatial_world_bounds(&response)?;
            focus_spatial.push((id.clone(), bounds));
        }
    }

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

    // 2b. Focused intersections: scoped query so focused parts beyond page or
    // pair budgets still receive explicit coverage or a reason.
    let mut focus_intersection_rows: Vec<Value> = Vec::new();
    let mut focus_intersections_partial = false;
    let mut focus_intersections_reason: Option<String> = None;
    if focus_requested {
        let mut cursor: Option<Value> = None;
        let mut pages = 0usize;
        loop {
            let mut query = Map::new();
            query.insert("kind".to_owned(), json!("intersections"));
            query.insert("nodeIds".to_owned(), json!(&focused_part_ids));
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
                focus_intersection_rows.push(project_intersection(item)?);
            }
            pages += 1;
            let next = response.get("nextCursor").cloned().unwrap_or(Value::Null);
            if next.is_null() {
                break;
            }
            if pages >= MAX_QUERY_PAGES {
                focus_intersections_partial = true;
                focus_intersections_reason = Some("page-budget".to_owned());
                push_incomplete(
                    &mut incomplete_checks,
                    "focus-intersections",
                    "page-budget",
                    json!({
                        "nextCursor": next,
                        "pageLimit": MAX_QUERY_PAGES,
                        "scopeIds": focused_part_ids,
                    }),
                );
                break;
            }
            cursor = Some(next);
        }
        for row in &focus_intersection_rows {
            let pair_id = row.get("pairId").and_then(Value::as_str).unwrap_or("");
            if let Some(existing) = intersection_rows
                .iter_mut()
                .find(|candidate| {
                    candidate.get("pairId").and_then(Value::as_str) == Some(pair_id)
                })
            {
                if existing.get("status").and_then(Value::as_str)
                    == Some("aabb-only")
                    && row.get("status").and_then(Value::as_str)
                        == Some("intersecting")
                {
                    *existing = row.clone();
                }
            } else {
                intersection_rows.push(row.clone());
            }
        }
    }

    // 3. Contact graph: bounded pages of pairs, first-page components/evidence.
    let mut contact_pairs: Vec<Value> = Vec::new();
    let mut first_contact: Option<Value> = None;
    let mut contact_pages_partial = false;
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
            contact_pages_partial = true;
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

    // 4. Geometry budgets and candidates (totals and candidates are global),
    // plus optional native surface evidence for focused parts/detail pairs.
    let geometry_query = if focus_requested {
        let mut query = Map::new();
        query.insert("kind".to_owned(), json!("geometry"));
        query.insert("surfaceNodeIds".to_owned(), json!(&focused_part_ids));
        if !request.detail_pairs.is_empty() {
            query.insert(
                "detailPairs".to_owned(),
                Value::Array(
                    request
                        .detail_pairs
                        .iter()
                        .map(|pair| {
                            json!({
                                "detailId": pair.detail_id,
                                "supportId": pair.support_id,
                            })
                        })
                        .collect(),
                ),
            );
        }
        Value::Object(query)
    } else {
        json!({ "kind": "geometry" })
    };
    let geometry = inspect_pinned(
        transport,
        pinned,
        geometry_query,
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
    let surface_evidence = if focus_requested {
        let raw = geometry
            .get("surfaceEvidence")
            .ok_or_else(|| {
                incompatible(
                    "The Modler app returned an incomplete review surface evidence row.",
                )
            })?;
        let evidence = project_surface_evidence(raw, request)?;
        if evidence["search"]["truncated"].as_bool() == Some(true) {
            let mut extra = Map::new();
            extra.insert(
                "incompleteReason".to_owned(),
                evidence["search"]["incompleteReason"].clone(),
            );
            for field in [
                "facesScanned",
                "facePairsChecked",
                "facePairBudget",
                "maxFacesPerPart",
            ] {
                extra.insert(field.to_owned(), evidence["search"][field].clone());
            }
            extra.insert(
                "truncatedFacePartIds".to_owned(),
                evidence["search"]["truncatedFacePartIds"].clone(),
            );
            push_incomplete(
                &mut incomplete_checks,
                "focus-geometry",
                "surface-search-truncated",
                Value::Object(extra),
            );
        }
        Some(evidence)
    } else {
        None
    };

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

    // 6. Parts: ids for bounded per-part spatial measurement. Focused parts
    // were measured before general sampling; the general sample fills only
    // the remaining budget and excludes focused ids.
    let mut part_ids: Vec<String> = Vec::new();
    let mut general_part_ids: Vec<String> = Vec::new();
    let mut general_sample_limit = 0usize;
    let mut parts_complete = true;
    let enumerated_part_count;
    if focus_requested {
        general_sample_limit =
            MAX_REVIEW_PARTS.saturating_sub(focus_spatial.len().min(MAX_REVIEW_PARTS));
        let mut seen_ids: Vec<String> = Vec::new();
        if general_sample_limit > 0 {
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
                    inspect_pinned(transport, pinned, Value::Object(query), "parts")
                        .await?;
                for row in array_field(&response, "items")? {
                    let id = string_id(row, "id")?;
                    if !seen_ids.iter().any(|existing| existing == &id) {
                        seen_ids.push(id.clone());
                    }
                    if !focus_set.contains(&id)
                        && general_part_ids.len() < general_sample_limit
                        && !general_part_ids.iter().any(|existing| existing == &id)
                    {
                        general_part_ids.push(id);
                    }
                    if general_part_ids.len() >= general_sample_limit {
                        break;
                    }
                }
                pages += 1;
                let next = response.get("nextCursor").cloned().unwrap_or(Value::Null);
                if general_part_ids.len() >= general_sample_limit || next.is_null() {
                    if next.is_null() && seen_ids.len() as u64 != total_parts {
                        parts_complete = false;
                        push_incomplete(
                            &mut incomplete_checks,
                            "parts",
                            "count-mismatch",
                            json!({
                                "expectedPartCount": total_parts,
                                "collectedPartCount": seen_ids.len(),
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
        enumerated_part_count = focus_spatial.len() + general_part_ids.len();
    } else {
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
                    inspect_pinned(transport, pinned, Value::Object(query), "parts")
                        .await?;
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
        enumerated_part_count = part_ids.len();
    }
    if total_parts > MAX_REVIEW_PARTS as u64 {
        parts_complete = false;
        push_incomplete(
            &mut incomplete_checks,
            "spatial",
            "part-budget",
            json!({
                "measuredPartCount": enumerated_part_count,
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
    if focus_requested {
        for (id, bounds) in &focus_spatial {
            record_dimension_bounds(
                id,
                *bounds,
                &mut part_dimensions,
                &mut unbounded_part_ids,
                &mut bounds_min,
                &mut bounds_max,
                &mut dimensioned_parts,
            )?;
        }
        for id in &general_part_ids {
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
            let bounds = spatial_world_bounds(&response)?;
            record_dimension_bounds(
                id,
                bounds,
                &mut part_dimensions,
                &mut unbounded_part_ids,
                &mut bounds_min,
                &mut bounds_max,
                &mut dimensioned_parts,
            )?;
        }
    } else {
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
            let bounds = spatial_world_bounds(&response)?;
            record_dimension_bounds(
                id,
                bounds,
                &mut part_dimensions,
                &mut unbounded_part_ids,
                &mut bounds_min,
                &mut bounds_max,
                &mut dimensioned_parts,
            )?;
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
                "enumeratedPartCount": enumerated_part_count,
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
            "enumeratedPartCount": enumerated_part_count,
            "scenePartCount": total_parts,
            "complete": dimensions_complete,
            "parts": [],
            "unboundedPartIds": unbounded_part_ids,
        }),
    };

    // Focused coverage: every requested focused part receives measured facts
    // or explicit reasons when a bounded search/page/surface pass was partial.
    let focused_candidates: Vec<Value> = if focus_requested {
        geometry_candidates
            .iter()
            .filter(|candidate| {
                let kind = candidate.get("kind").and_then(Value::as_str).unwrap_or("");
                match kind {
                    "enclosed-part" | "hidden-part" => candidate
                        .get("partId")
                        .and_then(Value::as_str)
                        .is_some_and(|id| focus_set.contains(id)),
                    "duplicate-mesh" => candidate
                        .get("evidence")
                        .and_then(|evidence| evidence.get("partIds"))
                        .and_then(Value::as_array)
                        .is_some_and(|ids| {
                            ids.iter().filter_map(Value::as_str).any(|id| focus_set.contains(id))
                        }),
                    _ => false,
                }
            })
            .cloned()
            .collect()
    } else {
        Vec::new()
    };
    let focus_facts: Option<Value> = if focus_requested {
        let mut contact_reasons: Vec<String> = Vec::new();
        if search_truncated {
            let reason = search
                .get("incompleteReason")
                .and_then(Value::as_str)
                .unwrap_or("truncated");
            contact_reasons.push(format!("contact-search-truncated:{reason}"));
        }
        if contact_pages_partial {
            contact_reasons.push("contact-page-budget".to_owned());
        }
        if isolated_truncated {
            contact_reasons.push("contact-isolated-ids-truncated".to_owned());
        }
        let focus_contact_partial = !contact_reasons.is_empty();
        let mut geometry_reasons: Vec<String> = Vec::new();
        if geometry_search_truncated {
            geometry_reasons.push("geometry-search-truncated".to_owned());
        }
        if geometry_candidates_truncated {
            geometry_reasons.push("geometry-candidates-truncated".to_owned());
        }
        if !geometry_ranked_rows_complete {
            geometry_reasons.push("geometry-ranked-rows-incomplete".to_owned());
        }
        let surface_search_truncated = surface_evidence
            .as_ref()
            .and_then(|evidence| evidence.get("search"))
            .and_then(|search| search.get("truncated"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if surface_search_truncated {
            let reason = surface_evidence
                .as_ref()
                .and_then(|evidence| evidence.get("search"))
                .and_then(|search| search.get("incompleteReason"))
                .and_then(Value::as_str)
                .unwrap_or("truncated");
            geometry_reasons.push(format!("surface-search-truncated:{reason}"));
        }
        let focus_geometry_partial = !geometry_reasons.is_empty();
        let spatial_map: HashMap<&str, Option<([f64; 3], [f64; 3])>> = focus_spatial
            .iter()
            .map(|(id, bounds)| (id.as_str(), *bounds))
            .collect();
        let mut nodes: Vec<Value> = Vec::with_capacity(focused_part_ids.len());
        for id in &focused_part_ids {
            let bounds = spatial_map.get(id.as_str()).copied().flatten();
            let spatial = match bounds {
                Some((min, max)) => json!({
                    "status": "measured",
                    "source": "focus",
                    "measured": true,
                    "scope": "focused-selected",
                    "min": { "x": normalized(min[0]), "y": normalized(min[1]), "z": normalized(min[2]) },
                    "max": { "x": normalized(max[0]), "y": normalized(max[1]), "z": normalized(max[2]) },
                }),
                None => json!({
                    "status": "measured",
                    "source": "focus",
                    "measured": false,
                    "scope": "focused-selected",
                    "reason": "no-mesh-vertices",
                }),
            };
            let mut confirmed_count = 0usize;
            let mut aabb_count = 0usize;
            let mut confirmed_pair_ids: Vec<String> = Vec::new();
            let mut aabb_pair_ids: Vec<String> = Vec::new();
            for row in &intersection_rows {
                let involves = row
                    .get("partIds")
                    .and_then(Value::as_array)
                    .is_some_and(|ids| {
                        ids.iter().filter_map(Value::as_str).any(|part| part == id)
                    });
                if !involves {
                    continue;
                }
                let pair_id = row
                    .get("pairId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                match row.get("status").and_then(Value::as_str) {
                    Some("intersecting") => {
                        confirmed_count += 1;
                        confirmed_pair_ids.push(pair_id);
                    }
                    Some("aabb-only") => {
                        aabb_count += 1;
                        aabb_pair_ids.push(pair_id);
                    }
                    _ => {}
                }
            }
            let intersections = if focus_intersections_partial {
                let mut map = Map::new();
                map.insert("status".to_owned(), json!("partial"));
                map.insert(
                    "reason".to_owned(),
                    json!(focus_intersections_reason
                        .clone()
                        .unwrap_or_else(|| "page-budget".to_owned())),
                );
                map.insert("confirmedPairCount".to_owned(), json!(confirmed_count));
                map.insert("aabbOnlyPairCount".to_owned(), json!(aabb_count));
                map.insert("confirmedPairIds".to_owned(), json!(confirmed_pair_ids));
                map.insert("aabbOnlyPairIds".to_owned(), json!(aabb_pair_ids));
                Value::Object(map)
            } else {
                json!({
                    "status": "measured",
                    "confirmedPairCount": confirmed_count,
                    "aabbOnlyPairCount": aabb_count,
                    "confirmedPairIds": confirmed_pair_ids,
                    "aabbOnlyPairIds": aabb_pair_ids,
                })
            };
            let mut touching_pairs = 0usize;
            let mut contact_count = 0usize;
            let mut near_gap_count = 0usize;
            for pair in &contact_pairs {
                let involves = pair
                    .get("partIds")
                    .and_then(Value::as_array)
                    .is_some_and(|ids| {
                        ids.iter().filter_map(Value::as_str).any(|part| part == id)
                    });
                if !involves {
                    continue;
                }
                touching_pairs += 1;
                match pair.get("relation").and_then(Value::as_str) {
                    Some("contact") => contact_count += 1,
                    Some("near-gap") => near_gap_count += 1,
                    _ => {}
                }
            }
            let listed_isolated = isolated_ids
                .iter()
                .filter_map(Value::as_str)
                .any(|isolated| isolated == id);
            let contact = if focus_contact_partial {
                json!({
                    "status": "partial",
                    "reasons": &contact_reasons,
                    "touchingPairCount": touching_pairs,
                    "contactPairCount": contact_count,
                    "nearGapPairCount": near_gap_count,
                    "listedIsolatedCandidate": listed_isolated,
                    "isolationCandidate": Value::Null,
                })
            } else {
                json!({
                    "status": "measured",
                    "touchingPairCount": touching_pairs,
                    "contactPairCount": contact_count,
                    "nearGapPairCount": near_gap_count,
                    "isolationCandidate": listed_isolated,
                    "isolationBasis": "heuristic",
                })
            };
            let enclosure_ids: Vec<String> = focused_candidates
                .iter()
                .filter_map(|candidate| {
                    if candidate.get("kind").and_then(Value::as_str)
                        == Some("enclosed-part")
                        && candidate.get("partId").and_then(Value::as_str)
                            == Some(id.as_str())
                    {
                        candidate
                            .get("containerPartId")
                            .and_then(Value::as_str)
                            .map(str::to_owned)
                    } else {
                        None
                    }
                })
                .collect();
            let mut candidate_kinds: Vec<String> = Vec::new();
            for candidate in &focused_candidates {
                let kind = candidate.get("kind").and_then(Value::as_str).unwrap_or("");
                let touches = match kind {
                    "enclosed-part" | "hidden-part" => candidate
                        .get("partId")
                        .and_then(Value::as_str)
                        == Some(id.as_str()),
                    "duplicate-mesh" => candidate
                        .get("evidence")
                        .and_then(|evidence| evidence.get("partIds"))
                        .and_then(Value::as_array)
                        .is_some_and(|ids| {
                            ids.iter().filter_map(Value::as_str).any(|part| part == id)
                        }),
                    _ => false,
                };
                if touches && !candidate_kinds.iter().any(|existing| existing == kind) {
                    candidate_kinds.push(kind.to_owned());
                }
            }
            let geometry = if focus_geometry_partial {
                json!({
                    "status": "partial",
                    "reasons": &geometry_reasons,
                    "enclosureCandidateIds": enclosure_ids,
                    "candidateKinds": candidate_kinds,
                })
            } else {
                json!({
                    "status": "measured",
                    "enclosureCandidateIds": enclosure_ids,
                    "candidateKinds": candidate_kinds,
                })
            };
            let mut reasons: Vec<String> = Vec::new();
            if let Some(entry) = intersections.get("reason").and_then(Value::as_str) {
                let label = format!("intersections:{entry}");
                if !reasons.contains(&label) {
                    reasons.push(label);
                }
            }
            if focus_contact_partial {
                for reason in &contact_reasons {
                    let label = format!("contact:{reason}");
                    if !reasons.contains(&label) {
                        reasons.push(label);
                    }
                }
            }
            if focus_geometry_partial {
                for reason in &geometry_reasons {
                    let label = format!("geometry:{reason}");
                    if !reasons.contains(&label) {
                        reasons.push(label);
                    }
                }
            }
            nodes.push(json!({
                "id": id,
                "spatial": spatial,
                "intersections": intersections,
                "contact": contact,
                "geometry": geometry,
                "reasons": reasons,
            }));
        }
        Some(json!({
            "requested": true,
            "focusIds": &request.focus_ids,
            "detailPairs": request.detail_pairs.iter().map(|pair| json!({
                "detailId": pair.detail_id,
                "supportId": pair.support_id,
            })).collect::<Vec<_>>(),
            "focusedPartIds": focused_part_ids,
            "nodes": nodes,
            "candidates": focused_candidates,
            "sampling": {
                "focusReadBeforeGeneral": true,
                "generalSamplePartIds": general_part_ids,
                "generalSampleLimit": general_sample_limit,
                "totalSampledPartCount": enumerated_part_count,
                "scenePartCount": total_parts,
                "boundsScope": "selected-parts-only-partial",
            },
        }))
    } else {
        None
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

    // Suggested actions derived only from measured visibility results and
    // measured/heuristic findings.
    let mut actions: Vec<String> = visibility_actions(&visibility_facts);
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
    if let Some(evidence) = &surface_evidence {
        for row in evidence["detailPairs"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|row| {
                row.get("status").and_then(Value::as_str) == Some("measured")
                    && row.get("withinSupport").and_then(Value::as_bool) == Some(false)
            })
            .take(2)
        {
            let detail = row.get("detailId").and_then(Value::as_str).unwrap_or("");
            let support = row.get("supportId").and_then(Value::as_str).unwrap_or("");
            let overhang = row["overhang"]["max"].as_f64().unwrap_or(0.0);
            let tolerance = row["tolerance"].as_f64().unwrap_or(0.0);
            actions.push(format!(
                "Detail {detail} overhangs support {support} by up to {} m in the support face plane (tolerance {} m); adjust placement if unintended. Overhang is a projected span measurement, not a defect claim; no automatic repair was applied.",
                fmt_meters(overhang),
                fmt_meters(tolerance),
            ));
        }
        for row in evidence["detailPairs"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|row| {
                row.get("status").and_then(Value::as_str) == Some("measured")
                    && row["detailPlaneDistance"]["min"]
                        .as_f64()
                        .is_some_and(|distance| {
                            distance > row["tolerance"].as_f64().unwrap_or(0.0)
                        })
            })
            .take(2)
        {
            let detail = row.get("detailId").and_then(Value::as_str).unwrap_or("");
            let support = row.get("supportId").and_then(Value::as_str).unwrap_or("");
            let gap = row["detailPlaneDistance"]["min"].as_f64().unwrap_or(0.0);
            actions.push(format!(
                "Detail {detail} is separated from support {support} plane by {} m; intentional gaps are allowed and this measurement is not a defect claim. No automatic repair was applied.",
                fmt_meters(gap),
            ));
        }
        for row in evidence["coplanar"]["candidates"]
            .as_array()
            .into_iter()
            .flatten()
            .take(2)
        {
            let ids = ids_text(row.get("partIds").unwrap_or(&Value::Null));
            let distance = row["planeDistance"].as_f64().unwrap_or(0.0);
            let tolerance = row["tolerance"].as_f64().unwrap_or(0.0);
            let deviation = row["parallelDeviationDegrees"].as_f64().unwrap_or(0.0);
            let angle_tolerance = row["angleToleranceDegrees"].as_f64().unwrap_or(0.0);
            actions.push(format!(
                "Possible near-coplanar faces between {ids}: plane distance {} m (tolerance {} m), normal deviation {} deg (tolerance {} deg), overlapping projection. Inspect faces before treating this candidate warning as a defect; no automatic repair was applied.",
                fmt_meters(distance),
                fmt_meters(tolerance),
                fmt_meters(deviation),
                fmt_meters(angle_tolerance),
            ));
        }
    }
    if let Some(focus) = &focus_facts {
        for candidate in focus["candidates"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|candidate| {
                candidate.get("kind").and_then(Value::as_str) == Some("enclosed-part")
            })
            .take(2)
        {
            let part = candidate.get("partId").and_then(Value::as_str).unwrap_or("");
            let container = candidate
                .get("containerPartId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let confidence = candidate
                .get("confidence")
                .and_then(Value::as_str)
                .unwrap_or("candidate");
            actions.push(format!(
                "Part {part} is enclosed by {container} in world AABBs ({confidence} candidate); bounds alone do not prove the part is buried or invisible. Inspect with inspect_object or preview before any removal. No automatic repair was applied."
            ));
        }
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
            if visibility_requested {
                "No flagged findings within the checked bounds and tolerances; requested visibility checks measured the listed targets and views. Use includePreview:true for a visual check or narrower scoped queries for more detail. No edits or repairs were attempted."
            } else {
                "No flagged findings within the checked bounds and tolerances; use includePreview:true for a visual check or narrower scoped queries for more detail. No edits or repairs were attempted."
            }
            .to_owned(),
        );
    }
    actions.truncate(MAX_SUGGESTED_ACTIONS);

    // Fixed-framing baseline comparison (2uz.4): each stored view is
    // re-rendered through the stored fixed matrices without auto-fitting.
    // Missing cameras, incompatible poses, deleted targets and changed
    // membership are flagged and affected deltas are skipped, never zeroed.
    let baseline_comparison = if let (Some(handle), Some(snapshot)) =
        (&request.compare_to, &compare_snapshot)
    {
        let stored_views = snapshot
            .get("views")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let fallback_counts = snapshot.get("counts");
        let fallback_surface = snapshot.get("surface");
        let mut views = Vec::with_capacity(stored_views.len());
        for (index, view) in stored_views.iter().enumerate() {
            views.push(
                compare_baseline_view(
                    transport,
                    pinned,
                    handle,
                    index,
                    view,
                    fallback_counts,
                    fallback_surface,
                )
                .await?,
            );
        }
        Some(aggregate_baseline_comparison(snapshot, pinned, views))
    } else {
        None
    };

    // Optional preview at the same pinned revision. Candidate alternatives
    // use the existing provisional previewBatch render path and are compared
    // at shared controls; no candidate is preferred or committed.
    let mut candidate_images: Vec<(String, String)> = Vec::new();
    let mut candidate_comparison: Option<Value> = None;
    let (preview_value, preview_png, preview_rendered) = if let Some(candidates) = &request.candidates {
        let mut preview_arguments = Map::new();
        preview_arguments.insert("baseRevision".to_owned(), json!(pinned));
        if let Some(views) = &request.views {
            preview_arguments.insert("views".to_owned(), json!(views));
        }
        let (native_request, plan) =
            compact_render_preview::translate_request(&preview_arguments).map_err(|error| {
                tool_argument_error(&error.message, error.path, &error.guidance)
            })?;
        let comparison = compact_render_preview::compare_candidates(
            transport,
            native_request,
            &plan,
            candidates,
        )
        .await?;
        let mut metadata = comparison.metadata;
        candidate_images = comparison.images;
        if let Some(object) = metadata.as_object_mut() {
            object.insert("included".to_owned(), json!(true));
        }
        candidate_comparison = Some(metadata.clone());
        (metadata, None, true)
    } else if request.include_preview {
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
        (metadata, Some(png), true)
    } else {
        (
            json!({
                "included": false,
                "revision": pinned,
                "note": "No preview rendered because includePreview is false; pass includePreview:true for a same-revision contact sheet or candidates for a fixed-framing candidate comparison.",
            }),
            None,
            false,
        )
    };

    let baseline = if request.capture_baseline {
        match &generation {
            None => json!({
                "requested": true,
                "captured": false,
                "reason": "unsupported-measurement",
                "detail": "The Modler app summary did not report a project generation token; no baseline was stored.",
                "guidance": BASELINE_GUIDANCE,
            }),
            Some(generation) => {
                let checks = request
                    .visibility_checks
                    .as_ref()
                    .expect("captureBaseline scope validated at parse");
                match capture_baseline_snapshot(
                    transport,
                    cache,
                    pinned,
                    generation,
                    checks,
                )
                .await?
                {
                    Ok((snapshot, insert)) => baseline_receipt(&snapshot, &insert),
                    Err(failure) => json!({
                        "requested": true,
                        "captured": false,
                        "reason": capture_failure_reason(&failure),
                        "detail": capture_failure_message(&failure),
                        "guidance": BASELINE_GUIDANCE,
                    }),
                }
            }
        }
    } else {
        json!({
            "requested": false,
            "note": "No baseline captured; pass captureBaseline:true with 1-3 visibilityChecks fixed views before edits to store an opaque baselineId.",
        })
    };

    let incomplete = json!({
        "any": !incomplete_checks.is_empty(),
        "checks": incomplete_checks,
    });

    let mut geometry_facts = json!({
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
        "largestParts": geometry["parts"].as_array().into_iter().flatten().take(5)
            .map(|row| json!({"partId":row["partId"],"triangles":row["triangleCount"]})).collect::<Vec<_>>(),
        "largestGroups": geometry["groups"].as_array().into_iter().flatten().take(5)
            .map(|row| json!({"groupId":row["groupId"],"triangles":row["triangleCount"]})).collect::<Vec<_>>(),
        "savingsQuery": {"kind":"simplify-job","action":"start","rankSavings":true},
    });
    if let Some(evidence) = &surface_evidence {
        geometry_facts["surfaceEvidence"] = evidence.clone();
    }
    let mut review = json!({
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
            "geometry": geometry_facts,
            "materials": {
                "source": "materials",
                "count": material_count,
                "complete": materials_complete,
                "usedCount": material_used,
                "unusedIds": material_unused_ids,
            },
            "targetComparison": target_comparison,
            "visibility": visibility_facts,
        },
        "heuristics": {
            "note": "Heuristic flags and geometry candidates are derived from measured gaps, isolation and bounds; they are not defect or quality claims and bounds alone never prove a defect.",
            "suspiciousGaps": suspicious_gaps,
        },
        "incomplete": incomplete,
        "suggestedActions": actions,
        "preview": preview_value,
        "baseline": baseline,
        "note": "Read-only review at one pinned revision using bounded native inspect_scene queries and optional render_preview; no edits, repairs or automatic fixes were attempted.",
    });
    if let Some(focus) = &focus_facts {
        if let Some(facts) = review["facts"].as_object_mut() {
            facts.insert("focus".to_owned(), focus.clone());
        }
    }
    if let Some(comparison) = baseline_comparison {
        if let Some(object) = review.as_object_mut() {
            object.insert(
                "baselineComparison".to_owned(),
                comparison,
            );
        }
    }
    if let Some(comparison) = candidate_comparison {
        if let Some(object) = review.as_object_mut() {
            object.insert("candidateComparison".to_owned(), comparison);
        }
    }
    let coverage_for_routes = summarize_coverage(&review);
    let (route_findings, _) = summarize_findings(&review, &coverage_for_routes, pinned);
    let (accepted_views, _) = derive_accepted_views(request, compare_snapshot.as_ref());
    let contact_pairs_for_scope: Vec<Value> = review["facts"]["gaps"]["pairs"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    let scoped_review = build_scoped_review(
        &review,
        request,
        &route_findings,
        &contact_pairs_for_scope,
        &accepted_views,
    );
    if let Some(scoped) = &scoped_review {
        if let Some(object) = review.as_object_mut() {
            object.insert("scopedReview".to_owned(), scoped.clone());
        }
    }
    let handoff = build_handoff_value(
        request,
        pinned,
        compare_snapshot.as_ref(),
        scoped_review.is_some(),
    );
    if let Some(object) = review.as_object_mut() {
        object.insert("handoff".to_owned(), handoff);
    }

    let text = bounded_review_text(&review, pinned, preview_rendered);
    let mut result = CallToolResult::structured(review);
    let mut content = vec![ContentBlock::text(text)];
    if let Some(png) = preview_png {
        content.push(ContentBlock::image(png, "image/png"));
    }
    for (_candidate_id, png) in candidate_images {
        content.push(ContentBlock::image(png, "image/png"));
    }
    result.content = content;
    result.is_error = Some(false);
    Ok(result)
}

/// Clear cached baselines when a transport failure reports revocation,
/// project replacement or an ended scene session.
fn clear_baseline_cache_on_revocation(server: &SceneServer, result: &CallToolResult) {
    if result.is_error != Some(true) {
        return;
    }
    let code = result
        .structured_content
        .as_ref()
        .and_then(|value| value.get("code"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if matches!(
        code,
        codes::ACCESS_DENIED
            | codes::SESSION_ENDED
            | codes::PROJECT_REPLACED
            | codes::SCENE_RESET
            | codes::APP_UNAVAILABLE
    ) {
        let mut guard = server
            .baseline_cache
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        guard.invalidate_revoked();
    }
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
    let role = server.enforcement_role();
    if let Some(role) = role {
        if let Err(denial) =
            crate::specialist::validate_role_render_arguments(role, &arguments)
        {
            return crate::specialist::role_denial_result(role, denial);
        }
    }
    let request = match ReviewRequest::parse(&arguments, role) {
        Ok(request) => request,
        Err(error) => {
            return tool_argument_error(&error.message, error.path, &error.guidance);
        }
    };
    let result = match execute_review(server.transport.as_ref(), &server.baseline_cache, &request).await {
        Ok(result) => result,
        Err(result) => result,
    };
    clear_baseline_cache_on_revocation(server, &result);
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine as _;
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
        render_replies: Mutex<VecDeque<Value>>,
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
                if let Some(reply) = self.render_replies.lock().unwrap().pop_front() {
                    return Ok(reply);
                }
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

    fn specialist_review_server(
        transport: Arc<MockTransport>,
        role: &str,
    ) -> SceneServer {
        let config = include_str!("../fixtures/specialist-config-role-director.json")
            .replacen(
                "\"role\": \"director\"",
                &format!("\"role\": \"{role}\""),
                1,
            );
        let host = Arc::new(
            crate::specialist::SpecialistHost::from_json_str(&config)
                .expect("role fixture config is valid"),
        );
        SceneServer::with_profile(transport, CatalogProfile::Compact).with_specialist(host)
    }

    fn visibility_reply(
        revision: u64,
        targets: &[(&str, u64, u64, Option<f64>, bool)],
        caveats: &[&str],
    ) -> Value {
        let mut counts = Map::new();
        let mut silhouettes = Map::new();
        let mut visibility = Map::new();
        for (id, visible, silhouette, ratio, approximate) in targets {
            counts.insert((*id).to_owned(), json!(visible));
            silhouettes.insert((*id).to_owned(), json!(silhouette));
            visibility.insert(
                (*id).to_owned(),
                json!({
                    "visiblePixels": visible,
                    "silhouettePixels": silhouette,
                    "visibilityRatio": match ratio {
                        Some(value) => json!(value),
                        None => Value::Null,
                    },
                    "approximate": approximate,
                }),
            );
        }
        json!({
            "ok": true,
            "revision": revision,
            "width": 256,
            "height": 256,
            "png": "iVBORw0KGgo=",
            "visiblePixels": {
                "sampleWidth": 256,
                "sampleHeight": 256,
                "counts": counts,
                "silhouettes": silhouettes,
                "visibility": visibility,
                "caveats": caveats,
            }
        })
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

    #[tokio::test]
    async fn visibility_occluded_then_restored_reports_measured_pixels_without_image() {
        let args = json!({
            "baseRevision": 7,
            "visibilityChecks": [{
                "cameraId": "front-camera",
                "targetIds": ["window"],
                "clipId": "idle",
                "frame": 0
            }]
        });
        let expected_render = json!({
            "baseRevision": 7,
            "width": 256,
            "height": 256,
            "cameraId": "front-camera",
            "clipId": "idle",
            "frame": 0,
            "visiblePixelTargets": ["window"],
            "visiblePixelMasks": true
        });

        let mut hidden = MockTransport::with_script(base_script(
            "review-model-intersections-empty.json",
            "review-model-contact-correct.json",
            "review-model-spatial-cap-correct.json",
            0.0,
            0.05,
        ));
        hidden.render_reply =
            Mutex::new(Some(fixture("review-model-visibility-occluded.json")));
        let (result, transport) = run_review(Arc::new(hidden), args.clone()).await;
        assert_eq!(result.is_error, Some(false));
        assert!(image_blocks(&result).is_empty(), "text-only review has no image");
        assert_eq!(result.content.len(), 1);
        let texts = text_blocks(&result);
        assert!(texts[0].len() <= MAX_REVIEW_TEXT_BYTES);
        let summary: Value = serde_json::from_str(&texts[0]).unwrap();
        assert_eq!(summary["coverage"]["visibility"], "complete");
        assert_eq!(summary["findings"][0]["code"], "target-occluded");
        assert_eq!(summary["findings"][0]["evidence"], "measured");
        assert_eq!(summary["findings"][0]["nodeId"], "window");
        assert_eq!(summary["findings"][0]["cameraId"], "front-camera");
        assert_eq!(summary["findings"][0]["clipId"], "idle");
        assert_eq!(summary["findings"][0]["frame"], 0);
        assert_eq!(summary["findings"][0]["visiblePixels"], 0);
        assert_eq!(summary["findings"][0]["silhouettePixels"], 460);
        assert_eq!(summary["findings"][0]["sampleWidth"], 256);
        assert_eq!(summary["findings"][0]["sampleHeight"], 256);
        assert_eq!(summary["findings"][0]["approximate"], false);
        assert_eq!(summary["findings"][0]["next"]["tool"], "inspect_object");
        assert_eq!(summary["findings"][0]["next"]["arguments"]["nodeId"], "window");
        assert_eq!(summary["findings"][0]["next"]["arguments"]["baseRevision"], 7);
        assert_eq!(summary["visibility"][0]["id"], "window");
        assert_eq!(summary["visibility"][0]["visiblePixels"], 0);
        assert_eq!(summary["visibility"][0]["silhouettePixels"], 460);
        assert_eq!(summary["visibility"][0]["status"], "occluded");
        assert_eq!(summary["visibility"][0]["sample"], json!([256, 256]));
        assert_eq!(summary["omittedVisibility"], 0);
        assert!(summary["next"]
            .as_array()
            .unwrap()
            .iter()
            .any(|call| call["tool"] == "inspect_object"
                && call["arguments"]["nodeId"] == "window"
                && call["arguments"]["baseRevision"] == 7));

        let value = structured(&result);
        let visibility = &value["facts"]["visibility"];
        assert_eq!(visibility["requested"], true);
        assert_eq!(visibility["distinctViews"], 1);
        assert_eq!(visibility["posePasses"], 1);
        let check = &visibility["checks"][0];
        assert_eq!(check["index"], 0);
        assert_eq!(check["cameraId"], "front-camera");
        assert_eq!(check["clipId"], "idle");
        assert_eq!(check["frame"], 0);
        assert_eq!(check["sampleWidth"], 256);
        assert_eq!(check["sampleHeight"], 256);
        let window = &check["targets"][0];
        assert_eq!(window["id"], "window");
        assert_eq!(window["visiblePixels"], 0);
        assert_eq!(window["silhouettePixels"], 460);
        assert_eq!(window["visibilityRatio"].as_f64(), Some(0.0));
        assert_eq!(window["status"], "occluded");
        assert_eq!(window["reason"], "zero-visible-positive-silhouette");
        assert_eq!(window["approximate"], false);
        assert_eq!(window["next"]["tool"], "inspect_object");
        assert!(value["suggestedActions"][0]
            .as_str()
            .unwrap()
            .contains("occluded"));
        assert!(value["suggestedActions"][0]
            .as_str()
            .unwrap()
            .contains("no automatic repair was applied"));
        assert_eq!(
            transport.renders.lock().unwrap().as_slice(),
            &[expected_render.clone()]
        );
        assert_eq!(transport.queries.lock().unwrap().len(), 9);
        assert_no_apply(&transport);

        let mut restored = MockTransport::with_script(base_script(
            "review-model-intersections-empty.json",
            "review-model-contact-correct.json",
            "review-model-spatial-cap-correct.json",
            0.0,
            0.05,
        ));
        restored.render_reply =
            Mutex::new(Some(fixture("review-model-visibility-restored.json")));
        let (result, transport) = run_review(Arc::new(restored), args).await;
        assert_eq!(result.is_error, Some(false));
        assert!(image_blocks(&result).is_empty());
        let value = structured(&result);
        let check = &value["facts"]["visibility"]["checks"][0];
        let window = &check["targets"][0];
        assert_eq!(window["status"], "visible");
        assert_eq!(window["visiblePixels"], 460);
        assert_eq!(window["silhouettePixels"], 460);
        assert_eq!(window["visibilityRatio"].as_f64(), Some(1.0));
        assert!(window.get("next").is_none());
        let summary: Value =
            serde_json::from_str(&text_blocks(&result)[0]).unwrap();
        assert_eq!(summary["findings"], json!([]));
        assert_eq!(summary["visibility"][0]["status"], "visible");
        assert_eq!(summary["visibility"][0]["visiblePixels"], 460);
        assert_eq!(
            transport.renders.lock().unwrap().as_slice(),
            &[expected_render],
            "hidden and restored measurements use the same fixed camera and frame"
        );
        assert!(value["suggestedActions"][0]
            .as_str()
            .unwrap()
            .contains("visibility checks measured"));
        assert_no_apply(&transport);
    }

    #[tokio::test]
    async fn visibility_distinguishes_zero_silhouette_zero_visible_alpha_and_subpixel() {
        let mut transport = MockTransport::with_script(base_script(
            "review-model-intersections-empty.json",
            "review-model-contact-correct.json",
            "review-model-spatial-cap-correct.json",
            0.0,
            0.05,
        ));
        transport.render_reply =
            Mutex::new(Some(fixture("review-model-visibility-cases.json")));
        let (result, transport) = run_review(
            Arc::new(transport),
            json!({
                "baseRevision": 7,
                "visibilityChecks": [{
                    "view": "front",
                    "targetIds": ["window", "offscreen", "glass", "tiny"]
                }]
            }),
        )
        .await;
        assert_eq!(result.is_error, Some(false));
        assert!(image_blocks(&result).is_empty());
        let value = structured(&result);
        let check = &value["facts"]["visibility"]["checks"][0];
        assert_eq!(check["view"], "front");
        assert_eq!(check["caveats"], json!(["alpha-approximated", "subpixel-target"]));
        let rows = check["targets"].as_array().unwrap();
        let row = |id: &str| {
            rows.iter()
                .find(|row| row["id"] == id)
                .unwrap_or_else(|| panic!("missing visibility row {id}"))
        };
        let window = row("window");
        assert_eq!(window["status"], "occluded");
        assert_eq!(window["reason"], "zero-visible-positive-silhouette");
        assert_eq!(window["visiblePixels"], 0);
        assert_eq!(window["silhouettePixels"], 460);
        assert_eq!(window["visibilityRatio"].as_f64(), Some(0.0));
        assert_eq!(window["approximate"], false);
        assert!(window.get("caveats").is_none());

        let offscreen = row("offscreen");
        assert_eq!(offscreen["status"], "unmeasurable");
        assert_eq!(offscreen["reason"], "zero-silhouette");
        assert_eq!(offscreen["visiblePixels"], 0);
        assert_eq!(offscreen["silhouettePixels"], 0);
        assert_eq!(offscreen["visibilityRatio"], Value::Null);
        assert_eq!(offscreen["approximate"], false);
        assert!(offscreen.get("next").is_some());

        let glass = row("glass");
        assert_eq!(glass["status"], "partial");
        assert_eq!(glass["visiblePixels"], 120);
        assert_eq!(glass["silhouettePixels"], 150);
        assert_eq!(glass["visibilityRatio"], 0.8);
        assert_eq!(glass["approximate"], true);
        assert_eq!(glass["caveats"], json!(["alpha-approximated"]));

        let tiny = row("tiny");
        assert_eq!(tiny["status"], "partial");
        assert_eq!(tiny["visiblePixels"], 1);
        assert_eq!(tiny["silhouettePixels"], 2);
        assert_eq!(tiny["approximate"], true);
        assert_eq!(tiny["caveats"], json!(["subpixel-target"]));

        let texts = text_blocks(&result);
        assert!(texts[0].len() <= MAX_REVIEW_TEXT_BYTES);
        let summary: Value = serde_json::from_str(&texts[0]).unwrap();
        let finding_codes: Vec<(String, String)> = summary["findings"]
            .as_array()
            .unwrap()
            .iter()
            .map(|finding| {
                (
                    finding["code"].as_str().unwrap().to_owned(),
                    finding["nodeId"].as_str().unwrap().to_owned(),
                )
            })
            .collect();
        assert!(finding_codes.contains(&("target-occluded".to_owned(), "window".to_owned())));
        assert!(finding_codes.contains(&("target-unmeasurable".to_owned(), "offscreen".to_owned())));
        assert!(!finding_codes.contains(&("target-occluded".to_owned(), "offscreen".to_owned())));
        assert_eq!(finding_codes.len(), 2);
        let visibility_rows = summary["visibility"].as_array().unwrap();
        assert_eq!(visibility_rows.len(), 4);
        let summary_row = |id: &str| {
            visibility_rows
                .iter()
                .find(|row| row["id"] == id)
                .unwrap_or_else(|| panic!("missing summary visibility row {id}"))
        };
        assert_eq!(summary_row("window")["status"], "occluded");
        assert_eq!(summary_row("offscreen")["status"], "unmeasurable");
        assert_eq!(summary_row("glass")["caveats"], json!(["alpha-approximated"]));
        assert_eq!(summary_row("tiny")["caveats"], json!(["subpixel-target"]));
        assert_eq!(summary_row("glass")["sample"], json!([256, 256]));
        let limitations = summary["limitations"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .collect::<Vec<_>>()
            .join(" ");
        assert!(limitations.contains("zero silhouette means unmeasurable in framing"));
        assert!(limitations.contains("alpha/masked and subpixel (1-3 px) targets are approximated"));
        assert_no_apply(&transport);
    }

    #[tokio::test]
    async fn visibility_composition_evidence_reports_margins_contrast_flags_and_worst_sampled_frames() {
        let mut transport = MockTransport::with_script(base_script(
            "review-model-intersections-empty.json",
            "review-model-contact-correct.json",
            "review-model-spatial-cap-correct.json",
            0.0,
            0.05,
        ));
        transport.render_reply =
            Mutex::new(Some(fixture("review-model-visibility-composition.json")));
        let (result, transport) = run_review(
            Arc::new(transport),
            json!({
                "baseRevision": 7,
                "visibilityChecks": [{
                    "view": "front",
                    "targetIds": ["bow", "stern", "tiny", "glass", "offscreen"]
                }]
            }),
        )
        .await;
        assert_eq!(result.is_error, Some(false));
        assert!(image_blocks(&result).is_empty());
        let render_request = transport.renders.lock().unwrap()[0].clone();
        assert_eq!(render_request["visiblePixelMasks"], true);
        let value = structured(&result);
        let visibility = &value["facts"]["visibility"];
        let check = &visibility["checks"][0];
        let target = |id: &str| {
            check["targets"]
                .as_array()
                .unwrap()
                .iter()
                .find(|row| row["id"] == id)
                .unwrap_or_else(|| panic!("missing composition target {id}"))
        };
        let bow = target("bow");
        assert_eq!(bow["composition"]["status"], "measured");
        assert_eq!(bow["composition"]["occupiedBounds"]["minX"], 0.35);
        assert_eq!(bow["composition"]["edgeMargins"]["min"], 0.25);
        assert_eq!(bow["composition"]["visibleFraction"], 0.75);
        assert_eq!(
            bow["composition"]["contrast"]["status"],
            "measured"
        );
        assert_eq!(bow["composition"]["silhouetteMaskDigest"], "aaaaaaaaaaaaaaaa");
        let stern = target("stern");
        assert_eq!(stern["composition"]["edgeMargins"]["min"], 0.02);
        assert_eq!(stern["composition"]["contrast"]["meanAbsoluteDelta"], 0.03);
        let tiny = target("tiny");
        assert_eq!(tiny["composition"]["flags"], json!(["subpixel-mask"]));
        let glass = target("glass");
        assert_eq!(glass["composition"]["flags"], json!(["transparent"]));
        let offscreen = target("offscreen");
        assert_eq!(offscreen["composition"]["flags"], json!(["unmeasurable"]));
        assert_eq!(offscreen["composition"]["occupiedBounds"], Value::Null);

        let frame_evidence = &visibility["frameEvidence"];
        assert_eq!(frame_evidence["sampledFrames"], 5);
        assert_eq!(frame_evidence["measuredMarginCount"], 4);
        assert_eq!(frame_evidence["measuredContrastCount"], 4);
        let worst_margin = &frame_evidence["byWeakestMargin"][0];
        assert_eq!(worst_margin["targetId"], "stern");
        assert_eq!(worst_margin["id"], "view:front|clip:|frame:|target:stern");
        assert_eq!(worst_margin["digest"], "bbbbbbbbbbbbbbbb");
        assert_eq!(worst_margin["minEdgeMargin"], 0.02);
        let worst_contrast = &frame_evidence["byWeakestContrast"][0];
        assert_eq!(worst_contrast["targetId"], "stern");
        assert_eq!(worst_contrast["digest"], "bbbbbbbbbbbbbbbb");
        assert_eq!(worst_contrast["meanAbsoluteDelta"], 0.03);
        assert!(frame_evidence["paging"]
            .as_str()
            .unwrap()
            .contains("keeping baseRevision and framing selectors fixed"));
        assert!(frame_evidence["flagsNote"]
            .as_str()
            .unwrap()
            .contains("never a combined or universal artistic score"));
        assert_eq!(
            frame_evidence["limits"]["maxChecks"],
            MAX_VISIBILITY_CHECKS
        );

        let texts = text_blocks(&result);
        assert!(texts[0].len() <= MAX_REVIEW_TEXT_BYTES);
        let summary: Value = serde_json::from_str(&texts[0]).unwrap();
        let retained_visibility = summary["visibility"].as_array().unwrap();
        assert!(!retained_visibility.is_empty());
        assert!(retained_visibility
            .iter()
            .all(|row| row["sample"] == json!([256, 256])));
        assert!(summary["omittedVisibility"].is_u64());
        assert!(retained_visibility
            .iter()
            .any(|row| row.get("margin").is_some() && row.get("contrast").is_some()));
        for row in retained_visibility {
            if row["id"] != "offscreen" {
                assert!(row.get("margin").is_some());
                assert!(row.get("contrast").is_some());
                assert_eq!(row["digest"].as_str().unwrap().len(), 16);
            }
        }
        assert_eq!(
            summary["frameEvidence"]["byWeakestMargin"][0]["id"],
            "view:front|clip:|frame:|target:stern"
        );
        assert_eq!(
            summary["frameEvidence"]["byWeakestContrast"][0]["digest"],
            "bbbbbbbbbbbbbbbb"
        );
        let limitations = summary["limitations"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .collect::<Vec<_>>()
            .join(" ");
        assert!(limitations.contains("unsampled poses are never inferred"));
        assert!(limitations.contains("repeat calls at the same baseRevision and framing"));
        assert_no_apply(&transport);
    }

    #[tokio::test]
    async fn visibility_moving_camera_shot_reports_seam_coverage_categories_and_omitted_counts() {
        let mut transport = MockTransport::with_script(base_script(
            "review-model-intersections-empty.json",
            "review-model-contact-correct.json",
            "review-model-spatial-cap-correct.json",
            0.0,
            0.05,
        ));
        transport.render_reply =
            Mutex::new(Some(fixture("review-model-moving-shot-result.json")));
        let (result, transport) = run_review(
            Arc::new(transport),
            json!({
                "baseRevision": 7,
                "visibilityChecks": [{
                    "cameraId": "escort-cam",
                    "clipId": "abyss",
                    "frame": 12,
                    "animated": true,
                    "deliberateCrop": true,
                    "targetIds": ["bow", "canopy"]
                }]
            }),
        )
        .await;
        assert_eq!(result.is_error, Some(false), "{:?}", structured(&result));
        let renders = transport.renders.lock().unwrap();
        assert_eq!(renders.len(), 1);
        assert_eq!(renders[0]["cameraId"], "escort-cam");
        assert_eq!(renders[0]["clipId"], "abyss");
        assert_eq!(renders[0]["frame"], 12);
        assert_eq!(renders[0]["animated"], true);
        assert_eq!(renders[0]["deliberateCropTargets"], json!(["bow", "canopy"]));
        assert_eq!(renders[0]["visiblePixelMasks"], true);
        drop(renders);
        let value = structured(&result);
        let visibility = &value["facts"]["visibility"];
        let check = &visibility["checks"][0];
        assert_eq!(check["animated"], true);
        assert_eq!(check["deliberateCrop"], true);
        assert_eq!(check["maskEvidence"], "present");
        assert_eq!(check["compositionAvailable"], true);
        assert_eq!(check["cameraMatrices"]["viewMatrix"].as_array().unwrap().len(), 16);
        assert_eq!(check["cameraMatrices"]["projectionMatrix"].as_array().unwrap().len(), 16);
        assert_eq!(check["cameraMatrices"]["animatedCamera"]["clipId"], "abyss");
        let bow = check["targets"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["id"] == "bow")
            .unwrap();
        assert_eq!(bow["composition"]["flags"], json!(["clipped", "deliberate-crop"]));
        assert_eq!(bow["composition"]["clipping"]["deliberateCrop"], true);
        let canopy = check["targets"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["id"] == "canopy")
            .unwrap();
        assert_eq!(
            canopy["composition"]["flags"],
            json!(["transparent-foreground"])
        );
        assert!(canopy["composition"]["transparentForegroundPixels"]
            .as_u64()
            .unwrap()
            > 0);

        let evidence = &visibility["frameEvidence"];
        assert_eq!(evidence["sampledFrames"], 2);
        assert_eq!(evidence["measuredMarginCount"], 2);
        assert_eq!(evidence["measuredContrastCount"], 2);
        assert_eq!(evidence["measuredSeparationCount"], 2);
        let clipped_ids = &evidence["categories"]["clipped"];
        assert_eq!(clipped_ids["count"], 1);
        assert_eq!(
            clipped_ids["ids"][0],
            "camera:escort-cam:animated|clip:abyss|frame:12|target:bow"
        );
        assert_eq!(clipped_ids["omittedCount"], 0);
        assert_eq!(
            evidence["categories"]["deliberate_crop"]["ids"][0],
            "camera:escort-cam:animated|clip:abyss|frame:12|target:bow"
        );
        assert_eq!(
            evidence["categories"]["transparent_foreground"]["ids"][0],
            "camera:escort-cam:animated|clip:abyss|frame:12|target:canopy"
        );
        assert_eq!(evidence["categories"]["missing_masksCount"], 0);
        assert_eq!(evidence["categories"]["missing_compositionCount"], 0);
        assert_eq!(evidence["coverage"]["complete"], false);
        assert_eq!(evidence["coverage"]["status"], "incomplete");
        assert_eq!(evidence["coverage"]["unsampledSampleCount"], 3);
        assert_eq!(evidence["coverage"]["reasons"], json!(["unsampled-scheduled-frames"]));
        assert_eq!(evidence["coverage"]["clips"][0]["clipId"], "abyss");
        assert_eq!(
            evidence["coverage"]["clips"][0]["unsampledUniqueFrames"],
            json!([0, 24, 36])
        );
        assert!(evidence["coverage"]["caveat"]
            .as_str()
            .unwrap()
            .contains("never inferred or claimed complete"));
        let seam = &visibility["seamEvidence"][0];
        assert_eq!(seam["available"], true);
        assert_eq!(seam["seamKind"], "loop");
        assert_eq!(seam["sourceId"], "camera:escort-cam:animated");
        assert_eq!(seam["boundaryOmitted"], true);
        assert_eq!(seam["samples"]["boundary"]["sampleId"], "camera:escort-cam:animated@frame:48");
        assert_eq!(seam["samples"]["lastDisplayed"]["sampleId"], "camera:escort-cam:animated@frame:36");
        assert_eq!(seam["issues"][0]["code"], "camera-position-jump");
        let summary = parse_summary(&result);
        assert_eq!(summary["frameEvidence"]["sampledFrames"], 2);
        assert_eq!(summary["frameEvidence"]["coverage"]["complete"], false);
        assert_eq!(summary["frameEvidence"]["coverage"]["unsampledSampleCount"], 3);
        assert_eq!(
            summary["frameEvidence"]["categories"]["clipped"]["ids"][0],
            "camera:escort-cam:animated|clip:abyss|frame:12|target:bow"
        );
        assert_eq!(summary["seamEvidence"]["rows"][0]["seamKind"], "loop");
        assert_eq!(summary["seamEvidence"]["rows"][0]["issueCount"], 2);
        let limitations = summary["limitations"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .collect::<Vec<_>>()
            .join(" ");
        assert!(limitations.contains("unsampled poses are never inferred"));
        assert!(limitations.contains("coverage is never claimed complete beyond sampled frames"));
        assert_no_apply(&transport);
    }

    #[tokio::test]
    async fn visibility_missing_masks_composition_and_clip_coverage_are_flagged_without_full_claims() {
        let mut transport = MockTransport::with_script(base_script(
            "review-model-intersections-empty.json",
            "review-model-contact-correct.json",
            "review-model-spatial-cap-correct.json",
            0.0,
            0.05,
        ));
        transport.render_reply = Mutex::new(Some(visibility_reply(
            7,
            &[("window", 100, 120, Some(0.833333), false)],
            &[],
        )));
        let (result, transport) = run_review(
            Arc::new(transport),
            json!({
                "baseRevision": 7,
                "visibilityChecks": [{
                    "cameraId": "front-camera",
                    "clipId": "idle",
                    "frame": 0,
                    "targetIds": ["window"]
                }]
            }),
        )
        .await;
        assert_eq!(result.is_error, Some(false), "{:?}", structured(&result));
        let value = structured(&result);
        let visibility = &value["facts"]["visibility"];
        let check = &visibility["checks"][0];
        assert_eq!(check["maskEvidence"], "missing");
        assert_eq!(check["compositionAvailable"], false);
        assert_eq!(check["targets"][0]["flags"], json!(["missing-masks", "missing-composition"]));
        assert_eq!(check["targets"][0]["maskEvidence"], "missing");
        let evidence = &visibility["frameEvidence"];
        assert_eq!(evidence["measuredMarginCount"], 0);
        assert_eq!(evidence["measuredContrastCount"], 0);
        assert_eq!(evidence["categories"]["missing_masks"]["count"], 1);
        assert_eq!(
            evidence["categories"]["missing_masks"]["ids"][0],
            "camera:front-camera|clip:idle|frame:0|target:window"
        );
        assert_eq!(evidence["categories"]["missing_composition"]["count"], 1);
        assert_eq!(evidence["coverage"]["complete"], false);
        assert_eq!(evidence["coverage"]["status"], "incomplete");
        assert_eq!(evidence["coverage"]["reasons"], json!(["clip-schedule-unavailable"]));
        assert!(evidence["coverage"]["caveat"]
            .as_str()
            .unwrap()
            .contains("never inferred"));
        let summary = parse_summary(&result);
        assert_eq!(summary["frameEvidence"]["sampledFrames"], 1);
        assert_eq!(summary["frameEvidence"]["coverage"]["complete"], false);
        let limitations = summary["limitations"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .collect::<Vec<_>>()
            .join(" ");
        assert!(limitations.contains("missing-masks"));
        assert!(limitations.contains("unsampled poses are never inferred"));
        assert_no_apply(&transport);

        // Rest-pose checks have no output schedule and never claim coverage.
        let mut rest = MockTransport::with_script(base_script(
            "review-model-intersections-empty.json",
            "review-model-contact-correct.json",
            "review-model-spatial-cap-correct.json",
            0.0,
            0.05,
        ));
        rest.render_reply = Mutex::new(Some(visibility_reply(
            7,
            &[("window", 100, 120, Some(0.833333), false)],
            &[],
        )));
        let (result, _) = run_review(
            Arc::new(rest),
            json!({
                "baseRevision": 7,
                "visibilityChecks": [{"view": "front", "targetIds": ["window"]}]
            }),
        )
        .await;
        let value = structured(&result);
        let coverage = &value["facts"]["visibility"]["frameEvidence"]["coverage"];
        assert_eq!(coverage["status"], "not-applicable");
        assert_eq!(coverage["complete"], false);
        assert_eq!(coverage["reason"], "no-clip-schedule");
    }

    #[tokio::test]
    async fn visibility_animated_camera_baseline_requires_matched_matrices_and_flags_crop_foreground_lighting() {
        let mut baseline_reply = with_composition(
            compare_capture_reply(),
            test_composition_target(
                0.2,
                Some(0.4),
                &["clipped", "deliberate-crop", "transparent-foreground"],
                "aaaaaaaaaaaaaaaa",
            ),
        );
        baseline_reply["cameraId"] = json!("escort-cam");
        baseline_reply["animatedCamera"] = json!({
            "mode": "animated",
            "cameraId": "escort-cam",
            "clipId": "abyss",
            "frame": 12,
            "source": "keys"
        });
        baseline_reply["seam"] = fixture("review-model-moving-shot-result.json")["seam"].clone();
        let mut transport = MockTransport::with_script(two_base_scripts());
        transport.render_replies = Mutex::new(VecDeque::from(vec![
            baseline_reply.clone(),
            baseline_reply.clone(),
            baseline_reply.clone(),
        ]));
        let transport = Arc::new(transport);
        let server = SceneServer::with_profile(transport.clone(), CatalogProfile::Compact);
        let captured = review_model_value(
            &server,
            json!({
                "baseRevision": 7,
                "captureBaseline": true,
                "visibilityChecks": [{
                    "cameraId": "escort-cam",
                    "clipId": "abyss",
                    "frame": 12,
                    "animated": true,
                    "deliberateCrop": true,
                    "targetIds": ["window"]
                }]
            })
            .as_object()
            .unwrap()
            .clone(),
        )
        .await;
        assert_eq!(captured.is_error, Some(false), "{:?}", structured(&captured));
        let captures = transport.renders.lock().unwrap();
        let capture_request = captures.last().unwrap().clone();
        assert_eq!(capture_request["animated"], true);
        assert_eq!(capture_request["deliberateCropTargets"], json!(["window"]));
        drop(captures);
        let captured_value = structured(&captured);
        assert_eq!(
            captured_value["baseline"]["views"][0]["cameraMatrices"]["animated"],
            true
        );
        assert_eq!(
            captured_value["baseline"]["views"][0]["pose"]["animated"],
            true
        );
        let handle = captured_value["baseline"]["baselineId"]
            .as_str()
            .unwrap()
            .to_owned();
        let compared = review_model_value(
            &server,
            json!({"baseRevision": 7, "compareTo": handle})
                .as_object()
                .unwrap()
                .clone(),
        )
        .await;
        assert_eq!(compared.is_error, Some(false), "{:?}", structured(&compared));
        let capture_renders = transport.renders.lock().unwrap();
        let compare_request = capture_renders.last().unwrap().clone();
        assert_eq!(compare_request["visiblePixelMasks"], true);
        assert!(compare_request["storedCamera"].get("cameraId").is_none());
        assert!(compare_request["storedCamera"].get("expectedFixedCamera").is_none());
        assert_eq!(compare_request["storedCamera"]["viewMatrix"].as_array().unwrap().len(), 16);
        drop(capture_renders);
        let comparison = &structured(&compared)["baselineComparison"];
        assert_eq!(comparison["views"][0]["status"], "compared");
        assert_eq!(comparison["views"][0]["cameraMatricesReused"], true);
        assert_eq!(comparison["views"][0]["animated"], true);
        assert!(comparison["views"][0]["flags"]
            .as_array()
            .unwrap()
            .iter()
            .any(|flag| flag == "composition-deliberate-crop"));
        assert!(comparison["views"][0]["flags"]
            .as_array()
            .unwrap()
            .iter()
            .any(|flag| flag == "composition-transparent-foreground"));
        let summary = parse_summary(&compared);
        assert!(summary["limitations"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .collect::<Vec<_>>()
            .join(" ")
            .contains("requires matched matrices"));
        assert_no_apply(&transport);
    }

    #[tokio::test]
    async fn visibility_groups_once_per_distinct_view_pose_and_keeps_requests_pinned() {
        let view_reply = |entries: &[(&str, u64, u64, Option<f64>, bool)]| {
            visibility_reply(7, entries, &[])
        };
        let mut transport = MockTransport::with_script(base_script(
            "review-model-intersections-empty.json",
            "review-model-contact-floating.json",
            "review-model-spatial-cap-correct.json",
            0.0,
            0.05,
        ));
        transport.render_replies = Mutex::new(VecDeque::from(vec![
            view_reply(&[
                ("window", 0, 460, Some(0.0), false),
                ("cover", 400, 400, Some(1.0), false),
            ]),
            view_reply(&[("window", 120, 460, Some(120.0 / 460.0), false)]),
            view_reply(&[("window", 460, 460, Some(1.0), false)]),
        ]));
        let (result, transport) = run_review(
            Arc::new(transport),
            json!({
                "baseRevision": 7,
                "visibilityChecks": [
                    {"view": "front", "targetIds": ["window"]},
                    {"view": "front", "targetIds": ["cover"]},
                    {"view": "front", "targetIds": ["window"], "clipId": "idle", "frame": 0},
                    {"view": "front", "targetIds": ["window"], "clipId": "idle", "frame": 1}
                ]
            }),
        )
        .await;
        assert_eq!(result.is_error, Some(false));
        let renders = transport.renders.lock().unwrap();
        assert_eq!(renders.len(), 3, "same view/pose shares one native ID pass");
        assert_eq!(
            renders[0],
            json!({
                "baseRevision": 7,
                "width": 256,
                "height": 256,
                "view": "front",
                "visiblePixelTargets": ["window", "cover"],
                "visiblePixelMasks": true
            })
        );
        assert_eq!(
            renders[1],
            json!({
                "baseRevision": 7,
                "width": 256,
                "height": 256,
                "view": "front",
                "clipId": "idle",
                "frame": 0,
                "visiblePixelTargets": ["window"],
                "visiblePixelMasks": true
            })
        );
        assert_eq!(
            renders[2],
            json!({
                "baseRevision": 7,
                "width": 256,
                "height": 256,
                "view": "front",
                "clipId": "idle",
                "frame": 1,
                "visiblePixelTargets": ["window"],
                "visiblePixelMasks": true
            })
        );
        drop(renders);
        let value = structured(&result);
        let visibility = &value["facts"]["visibility"];
        assert_eq!(visibility["distinctViews"], 1);
        assert_eq!(visibility["posePasses"], 3);
        let checks = visibility["checks"].as_array().unwrap();
        assert_eq!(checks.len(), 4);
        assert_eq!(checks[0]["targets"].as_array().unwrap().len(), 1);
        assert_eq!(checks[0]["targets"][0]["id"], "window");
        assert_eq!(checks[0]["targets"][0]["status"], "occluded");
        assert_eq!(checks[1]["targets"][0]["id"], "cover");
        assert_eq!(checks[1]["targets"][0]["status"], "visible");
        assert_eq!(checks[2]["clipId"], "idle");
        assert_eq!(checks[2]["frame"], 0);
        assert_eq!(checks[2]["targets"][0]["status"], "partial");
        assert_eq!(checks[3]["clipId"], "idle");
        assert_eq!(checks[3]["frame"], 1);
        assert_eq!(checks[3]["targets"][0]["status"], "visible");
        assert_no_apply(&transport);
    }

    #[tokio::test]
    async fn visibility_render_validation_errors_and_mid_call_revision_changes_abort() {
        let cases = [
            (
                "unknown-part",
                json!({
                    "ok": false,
                    "code": "unknown-part",
                    "message": "render_scene visiblePixelTargets names unknown part or group \"ghost\"."
                }),
            ),
            (
                "unknown-node",
                json!({
                    "ok": false,
                    "code": "unknown-node",
                    "message": "render_scene visiblePixelTargets id \"dup\" is ambiguous: matches both a part and a group."
                }),
            ),
            (
                "unknown-camera",
                json!({
                    "ok": false,
                    "code": "unknown-camera",
                    "message": "unknown camera \"missing-camera\""
                }),
            ),
            (
                "invalid-arguments",
                json!({
                    "ok": false,
                    "code": "invalid-arguments",
                    "message": "render_scene.frame must be an integer from 0 to 4 for clip \"idle\"."
                }),
            ),
            (
                "stale-revision",
                json!({
                    "ok": false,
                    "code": "stale-revision",
                    "message": "Inspect the scene and retry with the current revision."
                }),
            ),
        ];
        for (code, reply) in cases {
            let mut transport = MockTransport::with_script(base_script(
                "review-model-intersections-empty.json",
                "review-model-contact-correct.json",
                "review-model-spatial-cap-correct.json",
                0.0,
                0.05,
            ));
            transport.render_reply = Mutex::new(Some(reply));
            let (result, transport) = run_review(
                Arc::new(transport),
                json!({
                    "baseRevision": 7,
                    "visibilityChecks": [{
                        "cameraId": "front-camera",
                        "targetIds": ["ghost"],
                        "clipId": "idle",
                        "frame": 99
                    }]
                }),
            )
            .await;
            assert_eq!(result.is_error, Some(true), "{code}");
            assert_eq!(structured(&result)["code"], code, "{code}");
            assert!(structured(&result).get("facts").is_none(), "{code}");
            assert!(image_blocks(&result).is_empty(), "{code}");
            assert_eq!(
                transport.queries.lock().unwrap().len(),
                1,
                "{code}: render failure aborts before later review reads"
            );
            assert_eq!(transport.renders.lock().unwrap().len(), 1, "{code}");
            assert_no_apply(&transport);
        }

        let mut raced = MockTransport::with_script(base_script(
            "review-model-intersections-empty.json",
            "review-model-contact-correct.json",
            "review-model-spatial-cap-correct.json",
            0.0,
            0.05,
        ));
        raced.render_reply = Mutex::new(Some(visibility_reply(
            8,
            &[("window", 0, 460, Some(0.0), false)],
            &[],
        )));
        let (result, transport) = run_review(
            Arc::new(raced),
            json!({
                "baseRevision": 7,
                "visibilityChecks": [{
                    "cameraId": "front-camera",
                    "targetIds": ["window"]
                }]
            }),
        )
        .await;
        assert_eq!(result.is_error, Some(true));
        assert_eq!(structured(&result)["code"], "stale-revision");
        assert!(structured(&result).get("facts").is_none());
        assert!(image_blocks(&result).is_empty());
        assert_eq!(transport.renders.lock().unwrap().len(), 1);

        let mut multi_raced = MockTransport::with_script(base_script(
            "review-model-intersections-empty.json",
            "review-model-contact-correct.json",
            "review-model-spatial-cap-correct.json",
            0.0,
            0.05,
        ));
        multi_raced.render_replies = Mutex::new(VecDeque::from(vec![
            visibility_reply(7, &[("window", 0, 460, Some(0.0), false)], &[]),
            visibility_reply(8, &[("window", 460, 460, Some(1.0), false)], &[]),
        ]));
        let (result, transport) = run_review(
            Arc::new(multi_raced),
            json!({
                "baseRevision": 7,
                "visibilityChecks": [
                    {"view": "front", "targetIds": ["window"], "clipId": "idle", "frame": 0},
                    {"view": "front", "targetIds": ["window"], "clipId": "idle", "frame": 1}
                ]
            }),
        )
        .await;
        assert_eq!(result.is_error, Some(true));
        assert_eq!(structured(&result)["code"], "stale-revision");
        assert!(structured(&result).get("facts").is_none());
        assert_eq!(transport.renders.lock().unwrap().len(), 2);
        assert_no_apply(&transport);
    }

    #[tokio::test]
    async fn invalid_visibility_requests_reject_limits_ids_pose_and_view_budget() {
        let sixteen: Vec<String> = (0..16).map(|index| format!("t-{index}")).collect();
        let seventeen: Vec<String> = (0..17).map(|index| format!("t-{index}")).collect();
        let seventeen_checks: Vec<Value> = (0..17)
            .map(|_| json!({"cameraId": "front-camera", "targetIds": ["window"]}))
            .collect();
        let cases = vec![
            json!({"baseRevision": 7, "visibilityChecks": {}}),
            json!({"baseRevision": 7, "visibilityChecks": []}),
            json!({"baseRevision": 7, "visibilityChecks": seventeen_checks}),
            json!({"baseRevision": 7, "visibilityChecks": [{"view": "front", "targetIds": ["window"], "extra": true}]}),
            json!({"baseRevision": 7, "visibilityChecks": [{"view": "front", "cameraId": "camera-1", "targetIds": ["window"]}]}),
            json!({"baseRevision": 7, "visibilityChecks": [{"targetIds": ["window"]}]}),
            json!({"baseRevision": 7, "visibilityChecks": [{"view": "side", "targetIds": ["window"]}]}),
            json!({"baseRevision": 7, "visibilityChecks": [{"cameraId": "  ", "targetIds": ["window"]}]}),
            json!({"baseRevision": 7, "visibilityChecks": [{"view": "front"}]}),
            json!({"baseRevision": 7, "visibilityChecks": [{"view": "front", "targetIds": []}]}),
            json!({"baseRevision": 7, "visibilityChecks": [{"view": "front", "targetIds": ["window", "window"]}]}),
            json!({"baseRevision": 7, "visibilityChecks": [{"view": "front", "targetIds": [1]}]}),
            json!({"baseRevision": 7, "visibilityChecks": [{"view": "front", "targetIds": [" "]}]}),
            json!({"baseRevision": 7, "visibilityChecks": [{"view": "front", "targetIds": seventeen}]}),
            json!({"baseRevision": 7, "visibilityChecks": [{"view": "front", "targetIds": sixteen}, {"view": "front", "clipId": "idle", "frame": 0, "targetIds": ["extra"]}]}),
            json!({"baseRevision": 7, "visibilityChecks": [{"view": "front", "targetIds": ["window"], "clipId": "idle"}]}),
            json!({"baseRevision": 7, "visibilityChecks": [{"view": "front", "targetIds": ["window"], "clipId": "  ", "frame": 0}]}),
            json!({"baseRevision": 7, "visibilityChecks": [{"view": "front", "targetIds": ["window"], "frame": -1}]}),
            json!({"baseRevision": 7, "visibilityChecks": [{"view": "front", "targetIds": ["window"], "frame": 1.5}]}),
            json!({"baseRevision": 7, "visibilityChecks": [{"view": "front", "targetIds": ["window"], "frame": 9_007_199_254_740_992u64}]}),
            json!({"baseRevision": 7, "visibilityChecks": [
                {"view": "front", "targetIds": ["window"]},
                {"view": "back", "targetIds": ["window"]},
                {"view": "left", "targetIds": ["window"]},
                {"view": "right", "targetIds": ["window"]}
            ]}),
        ];
        let transport = Arc::new(MockTransport::default());
        let server = SceneServer::with_profile(transport.clone(), CatalogProfile::Compact);
        for arguments in &cases {
            let result = review_model_value(&server, arguments.as_object().unwrap().clone()).await;
            assert_eq!(result.is_error, Some(true), "{arguments}");
            assert_eq!(structured(&result)["code"], "invalid-arguments", "{arguments}");
            assert_eq!(structured(&result)["details"]["path"], "visibilityChecks", "{arguments}");
        }
        assert!(transport.queries.lock().unwrap().is_empty());
        assert!(transport.renders.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn visibility_bounded_summary_fits_4k_with_findings_coverage_and_next() {
        let ids: Vec<String> = (0..16).map(|index| format!("part-{index:02}")).collect();
        let entries: Vec<(&str, u64, u64, Option<f64>, bool)> = ids
            .iter()
            .map(|id| (id.as_str(), 100, 100, Some(1.0), false))
            .collect();
        let reply = visibility_reply(7, &entries, &[]);
        let mut transport = MockTransport::with_script(base_script(
            "review-model-intersections-empty.json",
            "review-model-contact-correct.json",
            "review-model-spatial-cap-correct.json",
            0.0,
            0.05,
        ));
        transport.render_replies = Mutex::new(VecDeque::from(vec![
            reply.clone(),
            reply.clone(),
            reply,
        ]));
        let (result, transport) = run_review(
            Arc::new(transport),
            json!({
                "baseRevision": 7,
                "target": {
                    "height": 9.0,
                    "absoluteTolerance": 0.01,
                    "relativeTolerance": 0.0
                },
                "visibilityChecks": [
                    {"view": "front", "targetIds": ids},
                    {"view": "back", "targetIds": ids},
                    {"view": "left", "targetIds": ids}
                ]
            }),
        )
        .await;
        assert_eq!(result.is_error, Some(false));
        assert!(image_blocks(&result).is_empty());
        let texts = text_blocks(&result);
        assert_eq!(texts.len(), 1);
        let text = &texts[0];
        assert!(
            text.len() <= MAX_REVIEW_TEXT_BYTES,
            "bounded visibility review text is {} bytes",
            text.len()
        );
        let summary: Value = serde_json::from_str(text).expect("bounded text is complete JSON");
        assert_eq!(summary["revision"], 7);
        assert_eq!(summary["coverage"]["visibility"], "complete");
        assert_eq!(summary["findings"][0]["code"], "target-fail");
        let retained_visibility = summary["visibility"].as_array().unwrap();
        assert!(!retained_visibility.is_empty());
        assert!(summary["omittedVisibility"].as_u64().unwrap() > 0);
        assert!(!summary["next"].as_array().unwrap().is_empty());
        let limitations = summary["limitations"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .collect::<Vec<_>>()
            .join(" ");
        assert!(limitations.contains("visibility counts are pixel-center samples"));
        let renders = transport.renders.lock().unwrap();
        assert_eq!(renders.len(), 3);
        for (request, view) in renders.iter().zip(["front", "back", "left"]) {
            assert_eq!(request["baseRevision"], 7);
            assert_eq!(request["view"], view);
            assert_eq!(request["width"], 256);
            assert_eq!(request["height"], 256);
            assert_eq!(request["visiblePixelTargets"].as_array().unwrap().len(), 16);
            assert!(request.get("cameraId").is_none());
            assert!(request.get("clipId").is_none());
            assert!(request.get("frame").is_none());
        }
        drop(renders);
        let structured_visibility = &structured(&result)["facts"]["visibility"];
        assert_eq!(structured_visibility["requested"], true);
        assert_eq!(structured_visibility["distinctViews"], 3);
        assert_eq!(structured_visibility["posePasses"], 3);
        assert_eq!(structured_visibility["checks"].as_array().unwrap().len(), 3);
        assert_no_apply(&transport);
    }

    fn baseline_mask() -> String {
        "A".repeat(2732)
    }

    fn baseline_reply(
        revision: u64,
        targets: &[(&str, u64, u64, Option<f64>, bool)],
        with_measurements: bool,
    ) -> Value {
        let mask = baseline_mask();
        let mut counts = Map::new();
        let mut silhouettes = Map::new();
        let mut visibility = Map::new();
        let mut visible_masks = Map::new();
        let mut silhouette_masks = Map::new();
        let mut metric_targets = Map::new();
        let mut target_ids = Vec::new();
        let counts_value = json!({
            "partCount": 1,
            "groupCount": 0,
            "faceCount": 6,
            "paintableFaceCount": 2,
            "clipCount": 0,
            "materialCount": 1,
            "vertexCount": 8,
            "triangleCount": 12,
            "mappedFaceCount": 1,
            "normalMappedFaceCount": 1,
        });
        let surface_value = json!({
            "unit": "square-meters",
            "measuredArea": 12.0,
            "mappedArea": 3.0,
            "mappedAreaFraction": 0.25,
            "normalMappedArea": 1.5,
            "normalMappedAreaFraction": 0.125,
            "faceCount": 6,
            "mappedFaceCount": 1,
            "paintableFaceCount": 2,
            "normalMappedFaceCount": 1,
            "unmeasuredReason": null,
        });
        for (id, visible, silhouette, ratio, approximate) in targets {
            counts.insert((*id).to_owned(), json!(visible));
            silhouettes.insert((*id).to_owned(), json!(silhouette));
            visibility.insert(
                (*id).to_owned(),
                json!({
                    "visiblePixels": visible,
                    "silhouettePixels": silhouette,
                    "visibilityRatio": match ratio {
                        Some(value) => json!(value),
                        None => Value::Null,
                    },
                    "approximate": approximate,
                }),
            );
            visible_masks.insert((*id).to_owned(), json!(mask));
            silhouette_masks.insert((*id).to_owned(), json!(mask));
            metric_targets.insert(
                (*id).to_owned(),
                json!({
                    "kind": "part",
                    "memberPartIds": [id],
                    "counts": counts_value,
                    "surface": surface_value,
                }),
            );
            target_ids.push(json!(id));
        }
        let visible_pixels = json!({
            "sampleWidth": 128,
            "sampleHeight": 128,
            "counts": counts,
            "silhouettes": silhouettes,
            "visibility": visibility,
            "caveats": [],
        });
        let mut response = json!({
            "ok": true,
            "revision": revision,
            "width": 128,
            "height": 128,
            "png": "iVBORw0KGgo=",
            "framing": {
                "projection": "orthographic",
                "center": [0.0, 0.0, 0.0],
                "position": [0.0, 0.0, 10.0],
                "distance": 10.0,
                "near": 0.5,
                "far": 20.0,
                "radius": 2.0,
                "rawRadius": 2.0,
                "yawDegrees": 0.0,
                "tiltDegrees": 0.0,
                "padding": 0.0,
                "zoom": 1.0,
                "aspect": 1.0,
                "frustumWidth": 4.0,
                "frustumHeight": 4.0,
                "orthoScale": 32.0,
                "pixelsPerUnit": 32.0,
                "projectedWidth": 2.0,
                "projectedHeight": 2.0,
            },
            "rasterProjection": "orthographic",
            "renderHeadingDegrees": 0.0,
            "viewMatrix": [
                1.0, 0.0, 0.0, 0.0,
                0.0, 1.0, 0.0, 0.0,
                0.0, 0.0, 1.0, 0.0,
                0.0, 0.0, 10.0, 1.0,
            ],
            "projectionMatrix": [
                0.5, 0.0, 0.0, 0.0,
                0.0, 0.5, 0.0, 0.0,
                0.0, 0.0, -0.1, 0.0,
                0.0, 0.0, -1.0, 1.0,
            ],
            "fixedCamera": {
                "mode": "explicit",
                "projection": "orthographic",
                "position": { "x": 0.0, "y": 0.0, "z": 10.0 },
                "target": { "x": 0.0, "y": 0.0, "z": 0.0 },
                "up": { "x": 0.0, "y": 1.0, "z": 0.0 },
                "aspect": 1.0,
                "distance": 10.0,
                "near": 0.5,
                "far": 20.0,
                "fovDegrees": null,
                "orthoHeight": 4.0,
            },
            "cameraId": "front-camera",
            "visiblePixels": visible_pixels,
        });
        if with_measurements {
            response["visiblePixels"]["masks"] = json!({
                "encoding": "bits-base64",
                "scene": mask,
                "visible": Value::Object(visible_masks),
                "silhouette": Value::Object(silhouette_masks),
            });
            response["baselineMetrics"] = json!({
                "scope": {
                    "targetIds": target_ids,
                    "counts": counts_value,
                    "surface": surface_value,
                },
                "targets": Value::Object(metric_targets),
                "scene": {
                    "counts": counts_value,
                    "surface": surface_value,
                },
            });
        }
        response
    }

    fn patch_baseline_count_and_surface_slots(
        reply: &mut Value,
        mut patch: impl FnMut(&mut Value),
    ) {
        patch(&mut reply["baselineMetrics"]["targets"]["window"]["counts"]);
        patch(&mut reply["baselineMetrics"]["targets"]["window"]["surface"]);
        patch(&mut reply["baselineMetrics"]["scope"]["counts"]);
        patch(&mut reply["baselineMetrics"]["scope"]["surface"]);
        patch(&mut reply["baselineMetrics"]["scene"]["counts"]);
        patch(&mut reply["baselineMetrics"]["scene"]["surface"]);
    }

    fn assign_baseline_surface_slots(reply: &mut Value, surface: &Value) {
        reply["baselineMetrics"]["targets"]["window"]["surface"] = surface.clone();
        reply["baselineMetrics"]["scope"]["surface"] = surface.clone();
        reply["baselineMetrics"]["scene"]["surface"] = surface.clone();
    }

    fn compare_mask(prefix_bytes: usize) -> String {
        let mut bytes = vec![0u8; 2048];
        for byte in bytes.iter_mut().take(prefix_bytes.min(2048)) {
            *byte = 0xff;
        }
        base64::engine::general_purpose::STANDARD.encode(bytes)
    }

    fn compare_lighting() -> Value {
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
            "pointLights": [],
        })
    }

    fn compare_capture_reply_for(targets: &[(&str, u64, u64, Option<f64>, bool)]) -> Value {
        let mut reply = baseline_reply(7, targets, true);
        let mask = compare_mask(256);
        reply["visiblePixels"]["masks"]["scene"] = json!(mask);
        for (id, _, _, _, _) in targets {
            reply["visiblePixels"]["masks"]["visible"][*id] = json!(mask);
            reply["visiblePixels"]["masks"]["silhouette"][*id] = json!(mask);
        }
        reply["rasterPivot"] = json!({ "x": 0.0, "y": 0.0, "z": 0.0 });
        reply["rasterAngleDegrees"] = json!(0.0);
        let mut appearance_targets = Map::new();
        for (id, _, _, _, _) in targets {
            appearance_targets.insert(
                (*id).to_owned(),
                json!({ "visiblePixels": 100, "meanRgb": [120.0, 80.0, 40.0] }),
            );
        }
        reply["appearance"] = json!({
            "lighting": compare_lighting(),
            "scene": { "visiblePixels": 100, "meanRgb": [120.0, 80.0, 40.0] },
            "targets": Value::Object(appearance_targets),
            "caveats": [],
        });
        reply
    }

    fn compare_capture_reply() -> Value {
        compare_capture_reply_for(&[("window", 100, 120, Some(0.833333), false)])
    }

    fn test_composition_target(
        margin: f64,
        contrast: Option<f64>,
        flags: &[&str],
        digest: &str,
    ) -> Value {
        let measured = contrast.is_some();
        json!({
            "status": if flags.contains(&"occluded") {
                "occluded"
            } else if flags.contains(&"clipped") {
                "clipped"
            } else {
                "measured"
            },
            "occupiedBounds": {
                "minX": margin,
                "minY": margin,
                "maxX": 1.0 - margin,
                "maxY": 1.0 - margin,
                "width": 1.0 - 2.0 * margin,
                "height": 1.0 - 2.0 * margin,
            },
            "edgeMargins": {
                "left": margin,
                "right": margin,
                "top": margin,
                "bottom": margin,
                "min": margin,
            },
            "visibleFraction": if flags.contains(&"occluded") { 0.0 } else { 0.75 },
            "visibleFrameFraction": 0.02,
            "occupiedFrameFraction": 0.03,
            "silhouettePixels": 120,
            "visiblePixels": if flags.contains(&"occluded") { 0 } else { 90 },
            "clipping": {
                "clipped": flags.contains(&"clipped"),
                "edges": if flags.contains(&"clipped") { json!(["left"]) } else { json!([]) },
            },
            "flags": flags,
            "silhouetteMaskDigest": digest,
            "visibleMaskDigest": digest,
            "contrast": {
                "status": if measured { "measured" } else { "unmeasured" },
                "measure": "mean-absolute-relative-luminance-delta",
                "formula": "mean |L(inside)-L(outside)| over 4-neighbour visible-silhouette to non-silhouette frame pairs",
                "edgeSamples": if measured { 48 } else { 0 },
                "unknownBackgroundEdges": if flags.contains(&"unknown-background") { 48 } else { 0 },
                "meanAbsoluteDelta": contrast,
                "minAbsoluteDelta": contrast,
                "maxAbsoluteDelta": contrast,
                "reason": if measured {
                    Value::Null
                } else if flags.contains(&"unknown-background") {
                    json!("unknown-background")
                } else {
                    json!("no-visible-silhouette-edge")
                },
            },
        })
    }

    fn with_composition(mut reply: Value, composition: Value) -> Value {
        reply["visiblePixels"]["composition"] = json!({
            "unit": "normalized-frame",
            "coordinateSystem": "normalized 0..1 frame edges",
            "sampleWidth": 128,
            "sampleHeight": 128,
            "targets": {
                "window": composition,
            },
            "caveats": [],
        });
        reply
    }

    fn two_base_scripts() -> Vec<(Value, Value)> {
        let mut script = base_script(
            "review-model-intersections-empty.json",
            "review-model-contact-correct.json",
            "review-model-spatial-cap-correct.json",
            0.0,
            0.05,
        );
        script.extend(base_script(
            "review-model-intersections-empty.json",
            "review-model-contact-correct.json",
            "review-model-spatial-cap-correct.json",
            0.0,
            0.05,
        ));
        script
    }

    async fn capture_and_compare(
        capture_reply: Value,
        compare_replies: Vec<Value>,
    ) -> (CallToolResult, Arc<MockTransport>) {
        let mut transport = MockTransport::with_script(two_base_scripts());
        let mut replies = vec![capture_reply.clone(), capture_reply];
        replies.extend(compare_replies);
        transport.render_replies = Mutex::new(replies.into());
        let transport = Arc::new(transport);
        let server = SceneServer::with_profile(transport.clone(), CatalogProfile::Compact);
        let captured = review_model_value(
            &server,
            json!({
                "baseRevision": 7,
                "captureBaseline": true,
                "visibilityChecks": [{"cameraId": "front-camera", "targetIds": ["window"]}]
            })
            .as_object()
            .unwrap()
            .clone(),
        )
        .await;
        assert_eq!(
            captured.is_error,
            Some(false),
            "capture failed: {:?}",
            structured(&captured)
        );
        let handle = structured(&captured)["baseline"]["baselineId"]
            .as_str()
            .unwrap()
            .to_owned();
        let compared = review_model_value(
            &server,
            json!({"baseRevision": 7, "compareTo": handle})
                .as_object()
                .unwrap()
                .clone(),
        )
        .await;
        (compared, transport)
    }

    fn parse_summary(result: &CallToolResult) -> Value {
        let texts = text_blocks(result);
        assert_eq!(texts.len(), 1);
        assert!(
            texts[0].len() <= MAX_REVIEW_TEXT_BYTES,
            "summary {} bytes",
            texts[0].len()
        );
        serde_json::from_str(&texts[0]).expect("bounded summary JSON")
    }

    #[test]
    fn baseline_cache_bounds_ttl_eviction_and_lifecycle_reasons() {
        let now = Arc::new(Mutex::new(0u64));
        let clock_now = now.clone();
        let mut cache = BaselineCache::with_clock(move || *clock_now.lock().unwrap());
        let generation = "project#1.1.session.0";
        let mut ids = Vec::new();
        for index in 0..5u64 {
            let insert = cache
                .capture(
                    generation,
                    json!({ "kind": "test", "index": index }),
                    *now.lock().unwrap(),
                )
                .expect("capture fits");
            ids.push(insert.id);
        }
        assert_eq!(cache.stats(0).0, 4, "at most four baselines");
        assert!(cache.stats(0).1 <= MAX_BASELINE_BYTES);
        assert_eq!(
            cache.lookup(generation, &ids[0]).unwrap_err(),
            BaselineLookupError::Evicted,
            "oldest baseline evicted first"
        );
        assert!(cache.lookup(generation, &ids[4]).is_ok());
        assert!(cache.lookup(generation, &ids[4]).is_ok());
        let missing = cache.lookup(generation, "bl-unknown").unwrap_err();
        assert_eq!(missing, BaselineLookupError::Unknown);
        assert_eq!(missing.code(), "unknown-baseline");
        assert!(missing.message("bl-unknown").contains("Capture a fresh baseline"));

        // 30-minute TTL expiry with the injected clock.
        *now.lock().unwrap() = BASELINE_TTL_MS;
        let expired = cache.lookup(generation, &ids[4]).unwrap_err();
        assert_eq!(expired, BaselineLookupError::Expired);
        assert!(expired.message(&ids[4]).contains("expired after 30 minutes"));
        assert!(expired.message(&ids[4]).contains("Capture a fresh baseline"));

        // Project replacement retires handles by generation.
        let insert = cache
            .capture(generation, json!({ "kind": "test", "index": 9 }), 1)
            .expect("capture fits");
        cache.observe_generation("project#2.1.session.1", 2);
        assert_eq!(
            cache.lookup("project#2.1.session.1", &insert.id).unwrap_err(),
            BaselineLookupError::Replaced
        );
        // Revocation expires remaining entries.
        let insert = cache
            .capture("project#2.1.session.1", json!({ "kind": "test" }), 3)
            .expect("capture fits");
        cache.invalidate_revoked();
        assert_eq!(
            cache.lookup("project#2.1.session.1", &insert.id).unwrap_err(),
            BaselineLookupError::Revoked
        );

        // 8 MiB bound: oversized snapshots reject; a big entry evicts old.
        let big = json!({ "payload": "x".repeat(MAX_BASELINE_BYTES) });
        assert!(matches!(
            cache.capture("project#3", big, 4),
            Err(BaselineCaptureError::TooLarge { .. })
        ));
        let medium = "x".repeat(3 * 1024 * 1024);
        for _ in 0..4 {
            cache
                .capture(
                    "project#3",
                    json!({ "payload": medium }),
                    5,
                )
                .expect("entry under 8 MiB");
        }
        let (count, bytes) = cache.stats(5);
        assert!(count <= 4);
        assert!(bytes <= MAX_BASELINE_BYTES, "bytes {bytes}");
    }

    #[tokio::test]
    async fn capture_baseline_returns_scope_receipt_and_stores_fixed_framing_measurements() {
        let mut script = base_script(
            "review-model-intersections-empty.json",
            "review-model-contact-correct.json",
            "review-model-spatial-cap-correct.json",
            0.0,
            0.05,
        );
        script.extend(base_script(
            "review-model-intersections-empty.json",
            "review-model-contact-correct.json",
            "review-model-spatial-cap-correct.json",
            0.0,
            0.05,
        ));
        let mut transport = MockTransport::with_script(script);
        transport.render_replies = Mutex::new(VecDeque::from(vec![
            baseline_reply(7, &[("window", 0, 120, Some(0.0), false)], true),
            baseline_reply(7, &[("window", 0, 120, Some(0.0), false)], true),
            baseline_reply(7, &[("window", 0, 120, Some(0.0), false)], true),
            baseline_reply(7, &[("window", 0, 120, Some(0.0), false)], true),
        ]));
        let transport = Arc::new(transport);
        let server = SceneServer::with_profile(transport.clone(), CatalogProfile::Compact);
        let arguments = json!({
            "baseRevision": 7,
            "captureBaseline": true,
            "visibilityChecks": [{
                "cameraId": "front-camera",
                "targetIds": ["window"],
                "clipId": "idle",
                "frame": 0
            }]
        });
        let first = review_model_value(&server, arguments.as_object().unwrap().clone()).await;
        assert_eq!(first.is_error, Some(false));
        assert!(image_blocks(&first).is_empty());
        let first_value = structured(&first);
        let baseline = &first_value["baseline"];
        assert_eq!(baseline["captured"], true);
        let baseline_id = baseline["baselineId"].as_str().unwrap().to_owned();
        assert!(baseline_id.starts_with("bl-"));
        assert_eq!(baseline["scope"]["targetIds"], json!(["window"]));
        assert_eq!(baseline["targets"]["window"]["memberPartIds"], json!(["window"]));
        assert_eq!(baseline["scope"]["surface"]["mappedAreaFraction"], 0.25);
        assert_eq!(baseline["scope"]["surface"]["normalMappedAreaFraction"], 0.125);
        assert_eq!(baseline["views"][0]["viewport"]["sampleWidth"], 128);
        assert_eq!(baseline["views"][0]["cameraMatrices"]["viewMatrix"][14], 10.0);
        assert_eq!(baseline["views"][0]["targets"]["window"]["status"], "occluded");
        assert_eq!(baseline["views"][0]["masksStored"], true);
        assert_eq!(baseline["cache"]["storedCount"], 1);
        let texts = text_blocks(&first);
        assert!(texts[0].len() <= MAX_REVIEW_TEXT_BYTES);
        let summary: Value = serde_json::from_str(&texts[0]).unwrap();
        assert_eq!(summary["baseline"]["baselineId"], baseline_id);
        assert_eq!(summary["baseline"]["captured"], true);

        // Stored snapshot keeps masks, camera matrices, pose and thumbnails.
        let snapshot = {
            let mut cache = server.baseline_cache.lock().unwrap();
            cache
                .lookup("project#1.1.session.0", &baseline_id)
                .expect("captured baseline stored")
        };
        assert_eq!(snapshot["views"][0]["camera"]["cameraId"], "front-camera");
        assert_eq!(snapshot["views"][0]["pose"]["clipId"], "idle");
        assert_eq!(snapshot["views"][0]["pose"]["frame"], 0);
        assert_eq!(snapshot["views"][0]["viewport"]["width"], 128);
        assert_eq!(snapshot["views"][0]["cameraMatrices"]["projectionMatrix"].as_array().unwrap().len(), 16);
        assert!(snapshot["views"][0]["masks"]["scene"].as_str().unwrap().len() == 2732);
        assert_eq!(snapshot["views"][0]["targets"]["window"]["masks"]["visible"].as_str().unwrap().len(), 2732);
        assert_eq!(snapshot["views"][0]["thumbnail"]["included"], true);
        assert_eq!(snapshot["views"][0]["thumbnail"]["mimeType"], "image/png");
        let serialized = compact_json(&snapshot);
        assert!(!serialized.contains("/tmp"));
        assert!(snapshot.get("archivePath").is_none());

        // Repeated capture with identical native framing yields a new handle,
        // the same stored measurements, and never writes the scene.
        let second = review_model_value(&server, arguments.as_object().unwrap().clone()).await;
        assert_eq!(second.is_error, Some(false), "{:?}", structured(&second));
        let second_value = structured(&second);
        let second_id = second_value["baseline"]["baselineId"].as_str().unwrap();
        assert_ne!(second_id, baseline_id);
        assert_eq!(
            second_value["baseline"]["views"][0]["cameraMatrices"],
            first_value["baseline"]["views"][0]["cameraMatrices"]
        );
        assert_eq!(
            second_value["baseline"]["scope"],
            first_value["baseline"]["scope"]
        );
        assert_eq!(second_value["baseline"]["cache"]["storedCount"], 2);
        assert_no_apply(&transport);
        let renders = transport.renders.lock().unwrap();
        let capture_renders: Vec<&Value> = renders
            .iter()
            .filter(|render| {
                render.get("visiblePixelMasks") == Some(&json!(true))
                    && render.get("width") == Some(&json!(128))
            })
            .collect();
        assert_eq!(capture_renders.len(), 2);
        for render in capture_renders {
            assert_eq!(render["width"], 128);
            assert_eq!(render["height"], 128);
            assert_eq!(render["cameraId"], "front-camera");
            assert_eq!(render["clipId"], "idle");
            assert_eq!(render["frame"], 0);
            assert_eq!(render["visiblePixelTargets"], json!(["window"]));
            assert_eq!(render["visiblePixelMasks"], true);
        }
    }

    #[tokio::test]
    async fn capture_baseline_rejects_stale_invalid_scope_and_degrades_unsupported_measurement() {
        // Stale revision during capture aborts instead of mixing rows.
        let mut transport = MockTransport::with_script(base_script(
            "review-model-intersections-empty.json",
            "review-model-contact-correct.json",
            "review-model-spatial-cap-correct.json",
            0.0,
            0.05,
        ));
        transport.render_replies = Mutex::new(VecDeque::from(vec![
            visibility_reply(7, &[("window", 0, 120, Some(0.0), false)], &[]),
            baseline_reply(8, &[("window", 0, 120, Some(0.0), false)], true),
        ]));
        let transport = Arc::new(transport);
        let server = SceneServer::with_profile(transport.clone(), CatalogProfile::Compact);
        let arguments = json!({
            "baseRevision": 7,
            "captureBaseline": true,
            "visibilityChecks": [{"cameraId": "front-camera", "targetIds": ["window"]}]
        });
        let stale = review_model_value(&server, arguments.as_object().unwrap().clone()).await;
        assert_eq!(stale.is_error, Some(true));
        assert_eq!(structured(&stale)["code"], "stale-revision");
        assert_eq!(server.baseline_cache.lock().unwrap().stats(0).0, 0);

        // Invalid native scope rejects with fresh-capture guidance.
        let mut transport = MockTransport::with_script(base_script(
            "review-model-intersections-empty.json",
            "review-model-contact-correct.json",
            "review-model-spatial-cap-correct.json",
            0.0,
            0.05,
        ));
        transport.render_replies = Mutex::new(VecDeque::from(vec![
            visibility_reply(7, &[("window", 0, 120, Some(0.0), false)], &[]),
            json!({
                "ok": false,
                "code": "unknown-part",
                "message": "render_scene visiblePixelTargets names unknown part or group \"missing\"."
            }),
        ]));
        let transport = Arc::new(transport);
        let server = SceneServer::with_profile(transport.clone(), CatalogProfile::Compact);
        let invalid = review_model_value(
            &server,
            json!({
                "baseRevision": 7,
                "captureBaseline": true,
                "visibilityChecks": [{"cameraId": "front-camera", "targetIds": ["window"]}]
            })
            .as_object()
            .unwrap()
            .clone(),
        )
        .await;
        assert_eq!(invalid.is_error, Some(true));
        assert_eq!(structured(&invalid)["code"], "invalid-arguments");
        let message = structured(&invalid)["message"].as_str().unwrap();
        assert!(message.contains("unknown-part"));
        assert!(message.contains("Capture a fresh baseline"));

        // Parser rejects missing/malformed/too-wide capture scope before transport.
        for bad in [
            json!({"baseRevision": 7, "captureBaseline": true}),
            json!({"baseRevision": 7, "captureBaseline": "yes", "visibilityChecks": [{"view": "front", "targetIds": ["window"]}]}),
            json!({"baseRevision": 7, "captureBaseline": true, "visibilityChecks": [
                {"view": "front", "targetIds": ["window"], "frame": 0},
                {"view": "front", "targetIds": ["window"], "frame": 1},
                {"view": "front", "targetIds": ["window"], "frame": 2},
                {"view": "front", "targetIds": ["window"], "frame": 3}
            ]}),
        ] {
            let transport = Arc::new(MockTransport::default());
            let server = SceneServer::with_profile(transport.clone(), CatalogProfile::Compact);
            let rejected = review_model_value(&server, bad.as_object().unwrap().clone()).await;
            assert_eq!(rejected.is_error, Some(true));
            assert_eq!(structured(&rejected)["code"], "invalid-arguments");
            assert_eq!(structured(&rejected)["details"]["path"], "captureBaseline");
            assert!(structured(&rejected)["details"]["guidance"]
                .as_str()
                .unwrap()
                .contains("Capture a fresh baseline"));
            assert!(transport.queries.lock().unwrap().is_empty());
        }

        // Unsupported measurement keeps ordinary review available.
        let mut transport = MockTransport::with_script(base_script(
            "review-model-intersections-empty.json",
            "review-model-contact-correct.json",
            "review-model-spatial-cap-correct.json",
            0.0,
            0.05,
        ));
        transport.render_replies = Mutex::new(VecDeque::from(vec![
            visibility_reply(7, &[("window", 0, 120, Some(0.0), false)], &[]),
            baseline_reply(7, &[("window", 0, 120, Some(0.0), false)], false),
        ]));
        let transport = Arc::new(transport);
        let server = SceneServer::with_profile(transport.clone(), CatalogProfile::Compact);
        let degraded = review_model_value(&server, arguments.as_object().unwrap().clone()).await;
        assert_eq!(degraded.is_error, Some(false));
        let value = structured(&degraded);
        assert_eq!(value["facts"]["visibility"]["requested"], true);
        assert_eq!(value["baseline"]["requested"], true);
        assert_eq!(value["baseline"]["captured"], false);
        assert_eq!(value["baseline"]["reason"], "unsupported-measurement");
        assert!(value["baseline"].get("baselineId").is_none());
        assert_eq!(server.baseline_cache.lock().unwrap().stats(0).0, 0);
        let summary: Value =
            serde_json::from_str(&text_blocks(&degraded)[0]).unwrap();
        assert_eq!(summary["baseline"]["captured"], false);
        assert_eq!(summary["baseline"]["reason"], "unsupported-measurement");
        assert!(text_blocks(&degraded)[0].len() <= MAX_REVIEW_TEXT_BYTES);
        assert_no_apply(&transport);
    }

    #[tokio::test]
    async fn capture_baseline_expires_on_injected_clock_replacement_and_revocation() {
        let now = Arc::new(Mutex::new(0u64));
        let clock_now = now.clone();
        let mut transport = MockTransport::with_script(base_script(
            "review-model-intersections-empty.json",
            "review-model-contact-correct.json",
            "review-model-spatial-cap-correct.json",
            0.0,
            0.05,
        ));
        transport.render_replies = Mutex::new(VecDeque::from(vec![
            visibility_reply(7, &[("window", 0, 120, Some(0.0), false)], &[]),
            baseline_reply(7, &[("window", 0, 120, Some(0.0), false)], true),
        ]));
        let transport = Arc::new(transport);
        let server = SceneServer::with_profile(transport, CatalogProfile::Compact);
        server.set_baseline_clock(move || *clock_now.lock().unwrap());
        let result = review_model_value(
            &server,
            json!({
                "baseRevision": 7,
                "captureBaseline": true,
                "visibilityChecks": [{"cameraId": "front-camera", "targetIds": ["window"]}]
            })
            .as_object()
            .unwrap()
            .clone(),
        )
        .await;
        assert_eq!(result.is_error, Some(false));
        let id = structured(&result)["baseline"]["baselineId"]
            .as_str()
            .unwrap()
            .to_owned();
        *now.lock().unwrap() = BASELINE_TTL_MS;
        let expired = {
            let mut cache = server.baseline_cache.lock().unwrap();
            cache.lookup("project#1.1.session.0", &id).unwrap_err()
        };
        assert_eq!(expired, BaselineLookupError::Expired);
        assert!(expired.message(&id).contains("Capture a fresh baseline"));
        // Revocation expires any remaining cached handles.
        let mut cache = server.baseline_cache.lock().unwrap();
        let insert = cache
            .capture("project#1.1.session.0", json!({"kind":"test"}), 1)
            .unwrap();
        cache.invalidate_revoked();
        assert_eq!(
            cache.lookup("project#1.1.session.0", &insert.id).unwrap_err(),
            BaselineLookupError::Revoked
        );
    }

    fn spatial_fixture(id: &str) -> Value {
        let mut row = fixture("review-model-spatial-base.json");
        row["nodeId"] = json!(id);
        row
    }

    fn geometry_with_surface(surface: Value) -> Value {
        let mut geometry = fixture("review-model-geometry.json");
        geometry["surfaceEvidence"] = surface;
        geometry
    }

    fn focus_add_queries(
        script: &mut Vec<(Value, Value)>,
        focus_ids: &[&str],
        detail_pairs: Value,
        geometry: Value,
        contacts: Value,
    ) {
        script.push((
            json!({"kind":"contact-graph","tolerance":0.0,"nearGap":0.05}),
            contacts,
        ));
        let mut geometry_query = Map::new();
        geometry_query.insert("kind".to_owned(), json!("geometry"));
        geometry_query.insert("surfaceNodeIds".to_owned(), json!(focus_ids));
        if detail_pairs.as_array().is_some_and(|pairs| !pairs.is_empty()) {
            geometry_query.insert("detailPairs".to_owned(), detail_pairs.clone());
        }
        script.push((Value::Object(geometry_query), geometry));
        script.push((
            json!({"kind":"materials"}),
            fixture("review-model-materials.json"),
        ));
        script.push((
            json!({"kind":"parts","fields":[]}),
            fixture("review-model-parts.json"),
        ));
    }

    #[tokio::test]
    async fn focus_detail_overhang_and_coplanar_candidate_are_bounded_non_defect_findings() {
        let mut script = vec![
            (json!({"kind":"summary"}), fixture("review-model-summary.json")),
        ];
        for id in ["part-post", "part-cap", "part-base"] {
            script.push((
                json!({"kind":"spatial","nodeId":id}),
                spatial_fixture(id),
            ));
        }
        script.push((
            json!({"kind":"intersections"}),
            fixture("review-model-intersections-empty.json"),
        ));
        script.push((
            json!({"kind":"intersections","nodeIds":["part-post","part-cap","part-base"]}),
            fixture("review-model-intersections-empty.json"),
        ));
        focus_add_queries(
            &mut script,
            &["part-post", "part-cap", "part-base"],
            json!([{"detailId":"part-post","supportId":"part-base"}]),
            geometry_with_surface(fixture("review-model-surface-overhang.json")),
            fixture("review-model-contact-correct.json"),
        );
        let transport = Arc::new(MockTransport::with_script(script));
        let (result, transport) = run_review(
            transport,
            json!({
                "baseRevision": 7,
                "focusIds": ["part-post", "part-cap"],
                "detailPairs": [{"detailId":"part-post","supportId":"part-base"}]
            }),
        )
        .await;
        assert_eq!(result.is_error, Some(false));
        let value = structured(&result);
        assert_eq!(value["facts"]["focus"]["requested"], true);
        assert_eq!(
            value["facts"]["focus"]["focusedPartIds"],
            json!(["part-post", "part-cap", "part-base"])
        );
        assert_eq!(
            value["facts"]["focus"]["sampling"]["focusReadBeforeGeneral"],
            true
        );
        assert_eq!(
            value["facts"]["focus"]["sampling"]["totalSampledPartCount"],
            3
        );
        let nodes = value["facts"]["focus"]["nodes"].as_array().unwrap();
        assert_eq!(nodes.len(), 3);
        assert_eq!(nodes[0]["id"], "part-post");
        assert_eq!(nodes[0]["spatial"]["status"], "measured");
        assert_eq!(nodes[0]["intersections"]["status"], "measured");
        assert_eq!(nodes[0]["contact"]["status"], "measured");
        assert_eq!(nodes[0]["geometry"]["status"], "measured");
        assert_eq!(
            value["facts"]["geometry"]["surfaceEvidence"]["detailPairs"][0]
                ["overhang"]["max"],
            0.25
        );
        let findings = value["facts"]["focus"]["candidates"].as_array().unwrap();
        assert!(findings.is_empty());

        let texts = text_blocks(&result);
        assert_eq!(texts.len(), 1);
        let text = &texts[0];
        assert!(text.len() <= MAX_REVIEW_TEXT_BYTES);
        let summary: Value = serde_json::from_str(text).unwrap();
        assert_eq!(summary["coverage"]["focus"]["ids"], 3);
        assert_eq!(summary["coverage"]["focus"]["spatialMeasured"], 3);
        assert_eq!(summary["coverage"]["focus"]["partial"], 0);
        assert_eq!(summary["focus"].as_array().unwrap().len(), 3);
        assert_eq!(summary["omittedFocus"], 0);
        let codes: Vec<&str> = summary["findings"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|finding| finding["code"].as_str())
            .collect();
        assert_eq!(codes, vec!["detail-overhang", "near-coplanar-pair"]);
        let overhang = &summary["findings"][0];
        assert_eq!(overhang["evidence"], "measured");
        assert_eq!(overhang["defectClaim"], false);
        assert_eq!(overhang["affectedIds"], json!(["part-post", "part-base"]));
        assert_eq!(overhang["overhang"]["max"], 0.25);
        assert_eq!(overhang["tolerance"], 0.001);
        let coplanar = &summary["findings"][1];
        assert_eq!(coplanar["evidence"], "candidate");
        assert_eq!(coplanar["warning"], true);
        assert_eq!(coplanar["defectClaim"], false);
        assert_eq!(coplanar["planeDistance"], 0.0004);
        assert_eq!(coplanar["tolerance"], 0.001);
        assert_eq!(coplanar["angleToleranceDegrees"], 5.0);
        let limitations = summary["limitations"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .collect::<Vec<_>>()
            .join(" ");
        assert!(limitations.contains("bounds alone never prove a defect"));
        assert!(limitations.contains("not defect proof"));
        assert!(!summary["next"].as_array().unwrap().is_empty());
        assert_eq!(transport.queries.lock().unwrap().len(), 10);
        assert_no_apply(&transport);
    }

    #[tokio::test]
    async fn focus_detail_gap_reports_measured_separation_without_defect_claim() {
        let mut surface = fixture("review-model-surface-overhang.json");
        surface["detailPairs"][0]["withinSupport"] = json!(true);
        surface["detailPairs"][0]["overhang"] = json!({
            "u": 0.0,
            "v": 0.0,
            "max": 0.0,
            "sides": {"uMin":0.0,"uMax":0.0,"vMin":0.0,"vMax":0.0}
        });
        surface["detailPairs"][0]["detailPlaneDistance"] = json!({"min":0.05,"max":1.05});
        surface["coplanar"] = json!({
            "candidates": [],
            "totalCandidateCount": 0,
            "candidatesTruncated": false,
            "maxCandidates": 32
        });
        let mut script = vec![
            (json!({"kind":"summary"}), fixture("review-model-summary.json")),
        ];
        for id in ["part-post", "part-base"] {
            script.push((
                json!({"kind":"spatial","nodeId":id}),
                spatial_fixture(id),
            ));
        }
        script.push((
            json!({"kind":"intersections"}),
            fixture("review-model-intersections-empty.json"),
        ));
        script.push((
            json!({"kind":"intersections","nodeIds":["part-post","part-base"]}),
            fixture("review-model-intersections-empty.json"),
        ));
        focus_add_queries(
            &mut script,
            &["part-post", "part-base"],
            json!([{"detailId":"part-post","supportId":"part-base"}]),
            geometry_with_surface(surface),
            fixture("review-model-contact-correct.json"),
        );
        script.push((
            json!({"kind":"spatial","nodeId":"part-cap"}),
            spatial_fixture("part-cap"),
        ));
        let transport = Arc::new(MockTransport::with_script(script));
        let (result, _) = run_review(
            transport,
            json!({
                "baseRevision": 7,
                "detailPairs": [{"detailId":"part-post","supportId":"part-base"}]
            }),
        )
        .await;
        assert_eq!(result.is_error, Some(false));
        let text = &text_blocks(&result)[0];
        assert!(text.len() <= MAX_REVIEW_TEXT_BYTES);
        let summary: Value = serde_json::from_str(text).unwrap();
        let findings = summary["findings"].as_array().unwrap();
        let gap = findings
            .iter()
            .find(|finding| finding["code"] == "detail-gap")
            .expect("detail gap finding");
        assert_eq!(gap["evidence"], "measured");
        assert_eq!(gap["defectClaim"], false);
        assert_eq!(gap["gap"], 0.05);
        assert_eq!(gap["affectedIds"], json!(["part-post", "part-base"]));
        assert!(!findings
            .iter()
            .any(|finding| finding["code"] == "detail-overhang"));
        assert!(!findings
            .iter()
            .any(|finding| finding["code"] == "near-coplanar-pair"));
    }

    #[tokio::test]
    async fn intentional_overlap_is_a_measured_fact_not_a_defect_claim() {
        let mut surface = fixture("review-model-surface-overhang.json");
        surface["detailPairs"][0]["withinSupport"] = json!(true);
        surface["detailPairs"][0]["overhang"] = json!({
            "u": 0.0,
            "v": 0.0,
            "max": 0.0,
            "sides": {"uMin":0.0,"uMax":0.0,"vMin":0.0,"vMax":0.0}
        });
        surface["detailPairs"][0]["detailPlaneDistance"] =
            json!({"min":-0.05,"max":0.25});
        surface["coplanar"] = json!({
            "candidates": [],
            "totalCandidateCount": 0,
            "candidatesTruncated": false,
            "maxCandidates": 32
        });
        let mut overlap = fixture("review-model-intersections-overlap.json");
        overlap["items"][0]["pairIds"] = json!(["part-post", "part-base"]);
        overlap["items"][0]["pairId"] = json!("part-post::part-base");
        overlap["items"][0]["partIds"] = json!(["part-post", "part-base"]);
        let mut surface_fixture = surface;
        surface_fixture["detailPairs"][0]["supportId"] = json!("part-cap");
        // Keep the requested pair ordering: detail part-post, support part-cap.
        let mut script = vec![
            (json!({"kind":"summary"}), fixture("review-model-summary.json")),
        ];
        for id in ["part-post", "part-cap"] {
            script.push((
                json!({"kind":"spatial","nodeId":id}),
                spatial_fixture(id),
            ));
        }
        script.push((json!({"kind":"intersections"}), overlap.clone()));
        script.push((
            json!({"kind":"intersections","nodeIds":["part-post","part-cap"]}),
            overlap,
        ));
        focus_add_queries(
            &mut script,
            &["part-post", "part-cap"],
            json!([{"detailId":"part-post","supportId":"part-cap"}]),
            geometry_with_surface(surface_fixture),
            fixture("review-model-contact-overlap.json"),
        );
        script.push((
            json!({"kind":"spatial","nodeId":"part-base"}),
            spatial_fixture("part-base"),
        ));
        let transport = Arc::new(MockTransport::with_script(script));
        let (result, _) = run_review(
            transport,
            json!({
                "baseRevision": 7,
                "focusIds": ["part-post", "part-cap"],
                "detailPairs": [{"detailId":"part-post","supportId":"part-cap"}]
            }),
        )
        .await;
        assert_eq!(result.is_error, Some(false));
        let value = structured(&result);
        assert_eq!(
            value["facts"]["geometry"]["surfaceEvidence"]["detailPairs"][0]
                ["withinSupport"],
            true
        );
        let summary: Value = serde_json::from_str(&text_blocks(&result)[0]).unwrap();
        let findings = summary["findings"].as_array().unwrap();
        let intersection = findings
            .iter()
            .find(|finding| finding["code"] == "confirmed-intersection")
            .expect("measured intersection");
        assert_eq!(intersection["evidence"], "measured");
        assert_eq!(intersection["defectClaim"], false);
        assert!(intersection["note"]
            .as_str()
            .unwrap()
            .contains("no defect is claimed"));
        assert!(!findings
            .iter()
            .any(|finding| finding["code"] == "detail-overhang"));
        assert!(!findings
            .iter()
            .any(|finding| finding["code"] == "near-coplanar-pair"));
    }

    #[tokio::test]
    async fn truncated_119_part_review_covers_focus_beyond_32_and_never_labels_it_isolated() {
        let mut summary = fixture("review-model-summary.json");
        summary["totals"]["partCount"] = json!(119);
        summary["totals"]["faceCount"] = json!(714);
        let mut contact = fixture("review-model-contact-floating.json");
        contact["measurements"]["scopedPartCount"] = json!(119);
        contact["measurements"]["contactPairCount"] = json!(0);
        contact["measurements"]["isolatedPartCount"] = json!(119);
        contact["measurements"]["componentCount"] = json!(119);
        contact["search"] = json!({
            "pairChecksPerformed": 512,
            "triangleChecksPerformed": 250_000,
            "pairCheckBudget": 512,
            "triangleCheckBudget": 250_000,
            "truncated": true,
            "incompleteReason": "pair-budget"
        });
        contact["pairs"] = json!([]);
        contact["isolatedPartIds"] = json!(["part-118"]);
        contact["totalComponentCount"] = json!(119);
        let mut geometry = fixture("review-model-geometry.json");
        geometry["totals"]["partCount"] = json!(119);
        geometry["searchTruncated"] = json!(true);
        geometry["pairChecksPerformed"] = json!(512);
        geometry["totalCandidateCount"] = json!(1);
        geometry["candidates"] = json!([{
            "kind": "enclosed-part",
            "partId": "part-118",
            "containerPartId": "part-000",
            "containment": "sphere-in-aabb",
            "confidence": "likely",
            "possiblyVisibleRisk": false,
            "evidence": {
                "partAabb": {"min":[-0.2,-0.2,-0.2],"max":[0.2,0.2,0.2]},
                "containerAabb": {"min":[-1,-1,-1],"max":[1,1,1]},
                "intersectingPartIds": [],
                "volumeRatio": 0.008,
                "potentialSavingsTriangles": 12,
                "triangleCount": 12,
                "underAnimatedAncestor": false
            }
        }]);
        let mut surface = fixture("review-model-surface-overhang.json");
        surface["detailPairs"] = json!([]);
        surface["coplanar"] = json!({
            "candidates": [],
            "totalCandidateCount": 0,
            "candidatesTruncated": false,
            "maxCandidates": 32
        });
        surface["search"]["facesScanned"] = json!(512);
        surface["search"]["facePairsChecked"] = json!(50_000);
        surface["search"]["truncated"] = json!(true);
        surface["search"]["incompleteReason"] = json!("face-pair-budget");
        geometry["surfaceEvidence"] = surface;

        let mut script = vec![
            (json!({"kind":"summary"}), summary),
            (
                json!({"kind":"spatial","nodeId":"part-118"}),
                spatial_fixture("part-118"),
            ),
            (
                json!({"kind":"intersections"}),
                fixture("review-model-intersections-empty.json"),
            ),
            (
                json!({"kind":"intersections","nodeIds":["part-118"]}),
                fixture("review-model-intersections-empty.json"),
            ),
            (
                json!({"kind":"contact-graph","tolerance":0.0,"nearGap":0.05}),
                contact,
            ),
            (
                json!({"kind":"geometry","surfaceNodeIds":["part-118"]}),
                geometry,
            ),
            (
                json!({"kind":"materials"}),
                fixture("review-model-materials.json"),
            ),
        ];
        let mut parts = fixture("review-model-parts.json");
        parts["items"] = json!((0..32)
            .map(|index| json!({"id": format!("part-{index:03}")}))
            .collect::<Vec<_>>());
        parts["nextCursor"] = json!({"revision": 7, "offset": 32});
        script.push((json!({"kind":"parts","fields":[]}), parts));
        // Focused part-118 is read before general sampling (slots 31), so the
        // first 31 of 32 general ids are measured; part-031 is beyond budget.
        for index in 0..31 {
            let id = format!("part-{index:03}");
            script.push((
                json!({"kind":"spatial","nodeId":id}),
                spatial_fixture(&id),
            ));
        }
        let transport = Arc::new(MockTransport::with_script(script));
        let (result, transport) = run_review(
            transport,
            json!({"baseRevision": 7, "focusIds": ["part-118"]}),
        )
        .await;
        assert_eq!(result.is_error, Some(false));
        let value = structured(&result);
        let focus_node = &value["facts"]["focus"]["nodes"][0];
        assert_eq!(focus_node["id"], "part-118");
        assert_eq!(focus_node["spatial"]["status"], "measured");
        assert_eq!(focus_node["spatial"]["measured"], true);
        assert_eq!(focus_node["intersections"]["status"], "measured");
        assert_eq!(focus_node["contact"]["status"], "partial");
        assert_eq!(focus_node["contact"]["isolationCandidate"], Value::Null);
        assert_eq!(focus_node["contact"]["listedIsolatedCandidate"], true);
        assert_eq!(focus_node["geometry"]["status"], "partial");
        assert_eq!(
            focus_node["geometry"]["enclosureCandidateIds"],
            json!(["part-000"])
        );
        let reasons = focus_node["reasons"].as_array().unwrap();
        assert!(reasons.iter().any(|reason| reason == "contact:contact-search-truncated:pair-budget"));
        assert!(reasons.iter().any(|reason| reason == "geometry:geometry-search-truncated"));
        assert!(reasons.iter().any(|reason| reason == "geometry:surface-search-truncated:face-pair-budget"));
        assert_eq!(
            value["facts"]["focus"]["sampling"]["totalSampledPartCount"],
            32
        );
        assert_eq!(
            value["facts"]["focus"]["sampling"]["generalSamplePartIds"]
                .as_array()
                .unwrap()
                .len(),
            31
        );

        let text = &text_blocks(&result)[0];
        assert!(text.len() <= MAX_REVIEW_TEXT_BYTES);
        let summary_value: Value = serde_json::from_str(text).unwrap();
        assert_eq!(summary_value["coverage"]["spatial"], json!([32, 119]));
        assert_eq!(summary_value["coverage"]["spatialComplete"], false);
        assert_eq!(summary_value["coverage"]["focus"]["ids"], 1);
        assert_eq!(summary_value["coverage"]["focus"]["spatialMeasured"], 1);
        assert_eq!(summary_value["coverage"]["focus"]["partial"], 1);
        let focus_rows = summary_value["focus"].as_array().unwrap();
        assert_eq!(focus_rows[0]["id"], "part-118");
        assert_eq!(focus_rows[0]["spatial"], "measured");
        assert_eq!(focus_rows[0]["contact"], "partial");
        assert_eq!(focus_rows[0]["geometry"], "partial");
        let incomplete = summary_value["incomplete"].as_array().unwrap();
        assert!(incomplete.iter().any(|entry| {
            entry["check"] == "spatial"
                && entry["reason"] == "part-budget"
                && entry["measuredPartCount"] == 32
                && entry["totalPartCount"] == 119
        }));
        assert!(incomplete.iter().any(|entry| {
            entry["check"] == "focus-geometry"
                && entry["reason"] == "surface-search-truncated"
                && entry["facePairsChecked"] == 50_000
                && entry["facePairBudget"] == 50_000
        }));
        let findings = summary_value["findings"].as_array().unwrap();
        let enclosure = findings
            .iter()
            .find(|finding| finding["code"] == "possible-enclosure")
            .expect("enclosure candidate");
        assert_eq!(enclosure["evidence"], "candidate");
        assert_eq!(enclosure["defectClaim"], false);
        assert_eq!(enclosure["affectedIds"], json!(["part-118", "part-000"]));
        let isolation = findings
            .iter()
            .find(|finding| finding["code"] == "possible-isolation")
            .expect("truncated search isolation candidate");
        assert_eq!(isolation["certainty"], "unverified");
        assert_eq!(isolation["defectClaim"], false);
        assert!(isolation["limitedBy"]
            .as_array()
            .unwrap()
            .iter()
            .any(|reason| reason == "contact"));
        let limitations = summary_value["limitations"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .collect::<Vec<_>>()
            .join(" ");
        assert!(limitations.contains("focused contact coverage is partial"));
        assert!(limitations.contains("focused surface geometry checks incomplete"));
        assert!(limitations.contains("unchecked focus candidates are not called defect-free"));
        assert!(!text.contains("definitely isolated"));
        assert_no_apply(&transport);
    }

    #[tokio::test]
    async fn bounded_focus_review_keeps_focus_coverage_and_omits_low_ranked_findings() {
        let long_a = "零件-长标识-αβγδε-外挂-001".to_owned();
        let long_b = "零件-长标识-δΩθλμ-支撑-002".to_owned();
        let mut surface = fixture("review-model-surface-overhang.json");
        surface["detailPairs"][0]["detailId"] = json!(long_a);
        surface["detailPairs"][0]["supportId"] = json!(long_b);
        surface["coplanar"]["candidates"] = json!([]);
        surface["coplanar"]["totalCandidateCount"] = json!(0);
        let mut intersections = fixture("review-model-intersections-empty.json");
        intersections["items"] = json!((0..20)
            .map(|index| json!({
                "pairId": format!("{long_a}::pair-{index:02}"),
                "partIds": [long_a, format!("pair-{index:02}")],
                "status": "intersecting",
                "aabbOverlap": true,
                "triangleIntersections": index + 1,
                "point": {"x":0.0,"y":1.0,"z":0.0},
                "penetration": {"axis":"y","depth":0.01}
            }))
            .collect::<Vec<_>>());
        let mut parts = fixture("review-model-parts.json");
        parts["items"] = json!([
            {"id": long_a},
            {"id": long_b},
            {"id": "part-extra"}
        ]);
        let mut script = vec![
            (json!({"kind":"summary"}), fixture("review-model-summary.json")),
        ];
        for id in [long_a.as_str(), long_b.as_str()] {
            script.push((
                json!({"kind":"spatial","nodeId":id}),
                spatial_fixture(id),
            ));
        }
        script.push((json!({"kind":"intersections"}), intersections));
        script.push((
            json!({"kind":"intersections","nodeIds":[long_a, long_b]}),
            fixture("review-model-intersections-empty.json"),
        ));
        focus_add_queries(
            &mut script,
            &[long_a.as_str(), long_b.as_str()],
            json!([{"detailId":long_a,"supportId":long_b}]),
            geometry_with_surface(surface),
            fixture("review-model-contact-correct.json"),
        );
        // parts fixture overridden inside focus_add_queries; replace response.
        let last = script.len() - 1;
        script[last].1 = parts;
        script.push((
            json!({"kind":"spatial","nodeId":"part-extra"}),
            spatial_fixture("part-extra"),
        ));
        let transport = Arc::new(MockTransport::with_script(script));
        let (result, _) = run_review(
            transport,
            json!({
                "baseRevision": 7,
                "focusIds": [long_a, long_b],
                "detailPairs": [{"detailId":long_a,"supportId":long_b}]
            }),
        )
        .await;
        assert_eq!(result.is_error, Some(false));
        let texts = text_blocks(&result);
        assert_eq!(texts.len(), 1);
        assert!(texts[0].len() <= MAX_REVIEW_TEXT_BYTES);
        let summary: Value = serde_json::from_str(&texts[0]).unwrap();
        assert!(summary["omittedFindings"].as_u64().unwrap() > 0);
        assert_eq!(summary["coverage"]["focus"]["ids"], 2);
        assert_eq!(summary["focus"].as_array().unwrap().len(), 2);
        assert!(summary["focus"]
            .as_array()
            .unwrap()
            .iter()
            .any(|row| row["id"] == long_a));
        assert!(!summary["next"].as_array().unwrap().is_empty());
        assert!(summary["findings"].as_array().unwrap().iter().all(|finding| {
            finding["affectedIds"]
                .as_array()
                .map(|ids| ids.iter().all(Value::is_string))
                .unwrap_or(true)
        }));
        assert_eq!(result.content.len(), 1);
    }

    #[tokio::test]
    async fn invalid_focus_and_detail_pair_requests_reject_before_transport() {
        let transport = Arc::new(MockTransport::with_script(Vec::new()));
        let invalid = vec![
            json!({"baseRevision":7,"focusIds":"part-a"}),
            json!({"baseRevision":7,"focusIds":[]}),
            json!({"baseRevision":7,"focusIds":[""]}),
            json!({"baseRevision":7,"focusIds":["part-a","part-a"]}),
            json!({"baseRevision":7,"focusIds":(0..17).map(|i| format!("p-{i}")).collect::<Vec<_>>()}),
            json!({"baseRevision":7,"detailPairs":{"detailId":"a","supportId":"b"}}),
            json!({"baseRevision":7,"detailPairs":[]}),
            json!({"baseRevision":7,"detailPairs":[{"detailId":"a"}]}),
            json!({"baseRevision":7,"detailPairs":[{"detailId":"a","supportId":"a"}]}),
            json!({"baseRevision":7,"detailPairs":[{"detailId":"a","supportId":"b","extra":1}]}),
            json!({"baseRevision":7,"detailPairs":[{"detailId":"a","supportId":"b"},{"detailId":"a","supportId":"b"}]}),
            json!({"baseRevision":7,"detailPairs":(0..17).map(|i| json!({"detailId":format!("d-{i}"),"supportId":format!("s-{i}")})).collect::<Vec<_>>()}),
        ];
        for arguments in invalid {
            let (result, _) = run_review(transport.clone(), arguments.clone()).await;
            assert_eq!(result.is_error, Some(true), "{arguments}");
            assert_eq!(
                structured(&result)["code"],
                "invalid-arguments",
                "{arguments}"
            );
        }
        assert!(transport.queries.lock().unwrap().is_empty());
        assert_no_apply(&transport);
    }

    #[tokio::test]
    async fn focus_stale_geometry_evidence_and_non_part_focus_abort_atomically() {
        let mut geometry = fixture("review-model-geometry.json");
        geometry["revision"] = json!(8);
        geometry["surfaceEvidence"] = fixture("review-model-surface-overhang.json");
        let script = vec![
            (json!({"kind":"summary"}), fixture("review-model-summary.json")),
            (
                json!({"kind":"spatial","nodeId":"part-post"}),
                spatial_fixture("part-post"),
            ),
            (
                json!({"kind":"spatial","nodeId":"part-base"}),
                spatial_fixture("part-base"),
            ),
            (
                json!({"kind":"intersections"}),
                fixture("review-model-intersections-empty.json"),
            ),
            (
                json!({"kind":"intersections","nodeIds":["part-post","part-base"]}),
                fixture("review-model-intersections-empty.json"),
            ),
            (
                json!({"kind":"contact-graph","tolerance":0.0,"nearGap":0.05}),
                fixture("review-model-contact-correct.json"),
            ),
            (
                json!({
                    "kind":"geometry",
                    "surfaceNodeIds":["part-post","part-base"],
                    "detailPairs":[{"detailId":"part-post","supportId":"part-base"}]
                }),
                geometry,
            ),
        ];
        let transport = Arc::new(MockTransport::with_script(script));
        let (result, transport) = run_review(
            transport,
            json!({
                "baseRevision": 7,
                "focusIds": ["part-post"],
                "detailPairs": [{"detailId":"part-post","supportId":"part-base"}]
            }),
        )
        .await;
        assert_eq!(result.is_error, Some(true));
        assert_eq!(structured(&result)["code"], "stale-revision");
        assert_no_apply(&transport);

        let mut group_spatial = spatial_fixture("group-root");
        group_spatial["nodeKind"] = json!("group");
        let transport = Arc::new(MockTransport::with_script(vec![
            (json!({"kind":"summary"}), fixture("review-model-summary.json")),
            (
                json!({"kind":"spatial","nodeId":"group-root"}),
                group_spatial,
            ),
        ]));
        let (result, _) = run_review(
            transport.clone(),
            json!({"baseRevision": 7, "focusIds": ["group-root"]}),
        )
        .await;
        assert_eq!(result.is_error, Some(true));
        assert_eq!(structured(&result)["code"], "invalid-arguments");
        assert_eq!(
            structured(&result)["message"],
            "review_model focusIds/detailPairs must name stored part ids; \"group-root\" is not a part."
        );
        assert_no_apply(&transport);
    }

    #[tokio::test]
    async fn compare_identical_baseline_reports_no_change_and_reuses_fixed_matrices() {
        let (result, transport) = capture_and_compare(
            compare_capture_reply(),
            vec![compare_capture_reply()],
        )
        .await;
        assert_eq!(result.is_error, Some(false), "{:?}", structured(&result));
        let value = structured(&result);
        let comparison = &value["baselineComparison"];
        assert_eq!(comparison["requested"], true);
        assert_eq!(comparison["readOnly"], true);
        assert_eq!(comparison["status"], "complete");
        let view = &comparison["views"][0];
        assert_eq!(view["status"], "compared");
        assert_eq!(view["cameraMatricesReused"], true);
        assert_eq!(view["silhouetteIoU"]["iou"], 1.0);
        assert_eq!(view["scene"]["counts"]["delta"]["faceCount"], 0);
        assert_eq!(view["scene"]["counts"]["delta"]["triangleCount"], 0);
        assert_eq!(view["scene"]["surface"]["delta"]["mappedAreaFraction"], 0.0);
        assert_eq!(
            view["scene"]["surface"]["delta"]["normalMappedAreaFraction"],
            0.0
        );
        let target = &view["targets"]["window"];
        assert_eq!(target["status"], "compared");
        assert_eq!(target["visibility"]["change"], "none");
        assert_eq!(target["appearance"]["status"], "unchanged");
        assert_eq!(view["findings"].as_array().unwrap().len(), 0);
        assert_eq!(comparison["findings"].as_array().unwrap().len(), 0);
        let summary = parse_summary(&result);
        assert_eq!(summary["comparison"]["status"], "complete");
        assert_eq!(summary["comparison"]["meanSilhouetteIoU"], 1.0);
        assert_eq!(summary["comparison"]["countsDelta"]["faceCount"], 0);
        assert_eq!(summary["comparison"]["surfaceDelta"]["mappedAreaFraction"], 0.0);
        assert!(!summary["next"].as_array().unwrap().is_empty());
        let renders = transport.renders.lock().unwrap();
        assert_eq!(renders.len(), 3);
        let request = &renders[2];
        assert_eq!(request["baseRevision"], 7);
        assert_eq!(request["width"], 128);
        assert_eq!(request["height"], 128);
        assert_eq!(request["visiblePixelMasks"], true);
        assert_eq!(request["visiblePixelTargets"], json!(["window"]));
        let stored = &request["storedCamera"];
        assert_eq!(stored["viewMatrix"].as_array().unwrap().len(), 16);
        assert_eq!(stored["projectionMatrix"].as_array().unwrap().len(), 16);
        assert_eq!(stored["angleDegrees"], 0.0);
        assert_eq!(stored["pivot"], json!({"x": 0.0, "y": 0.0, "z": 0.0}));
        assert_eq!(stored["cameraId"], "front-camera");
        assert_eq!(stored["tolerateMissingTargets"], true);
        drop(renders);
        assert_no_apply(&transport);
    }

    #[tokio::test]
    async fn compare_composition_evidence_reports_matched_frame_margins_contrast_flags_and_lighting_confounding() {
        let baseline = with_composition(
            compare_capture_reply(),
            test_composition_target(0.25, Some(0.4), &[], "aaaaaaaaaaaaaaaa"),
        );
        let adjusted = with_composition(
            compare_capture_reply(),
            test_composition_target(0.10, Some(0.08), &["clipped"], "bbbbbbbbbbbbbbbb"),
        );
        let (result, transport) = capture_and_compare(
            baseline.clone(),
            vec![adjusted.clone()],
        )
        .await;
        assert_eq!(result.is_error, Some(false), "{:?}", structured(&result));
        let comparison = &structured(&result)["baselineComparison"];
        let target = &comparison["views"][0]["targets"]["window"];
        let composition = &target["composition"];
        assert_eq!(composition["status"], "compared");
        assert_eq!(composition["baseline"]["edgeMargins"]["min"], 0.25);
        assert_eq!(composition["current"]["edgeMargins"]["min"], 0.1);
        assert_eq!(composition["delta"]["minEdgeMargin"], -0.15);
        assert_eq!(composition["delta"]["status"], "measured");
        assert_eq!(composition["contrast"]["status"], "measured");
        assert_eq!(composition["contrast"]["baselineMeanAbsoluteDelta"], 0.4);
        assert_eq!(composition["contrast"]["currentMeanAbsoluteDelta"], 0.08);
        assert_eq!(composition["contrast"]["delta"], -0.32);
        assert_eq!(composition["flags"], json!(["clipped"]));
        assert!(comparison["views"][0]["flags"]
            .as_array()
            .unwrap()
            .iter()
            .any(|flag| flag == "composition-clipped"));
        let worst = &comparison["worstSampledFrames"];
        assert_eq!(worst["sampledFrames"], 1);
        assert_eq!(worst["byWeakestMargin"][0]["targetId"], "window");
        assert_eq!(worst["byWeakestMargin"][0]["digest"], "bbbbbbbbbbbbbbbb");
        assert_eq!(
            worst["byWeakestMargin"][0]["id"],
            "camera:front-camera|clip:|frame:|target:window"
        );
        assert_eq!(worst["byWeakestMargin"][0]["minEdgeMargin"], 0.1);
        assert_eq!(
            worst["byWeakestContrast"][0]["meanAbsoluteDelta"],
            0.08
        );
        assert_eq!(
            worst["byWeakestContrast"][0]["digest"],
            "bbbbbbbbbbbbbbbb"
        );
        let summary = parse_summary(&result);
        assert_eq!(
            summary["comparison"]["frameComparison"]["byWeakestMargin"][0]["digest"],
            "bbbbbbbbbbbbbbbb"
        );
        assert_eq!(
            summary["comparison"]["frameComparison"]["byWeakestContrast"][0]["meanAbsoluteDelta"],
            0.08
        );
        assert!(summary["comparison"]["flags"]
            .as_array()
            .unwrap()
            .iter()
            .any(|flag| flag == "composition-clipped"));
        let limitations = summary["limitations"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .collect::<Vec<_>>()
            .join(" ");
        assert!(limitations.contains("unsampled poses are never inferred"));
        let text = &text_blocks(&result)[0];
        assert!(text.len() <= MAX_REVIEW_TEXT_BYTES);
        assert_no_apply(&transport);

        // Moving light confounds edge-contrast deltas while margin remains measured.
        let mut moved = adjusted.clone();
        moved["appearance"]["lighting"]["pointLights"] = json!([{
            "id": "lamp",
            "color": [255.0, 245.0, 230.0],
            "position": {"x": 3.0, "y": 2.0, "z": 4.0},
            "intensity": 1.0,
            "range": 12.0
        }]);
        let (result, _) = capture_and_compare(baseline.clone(), vec![moved]).await;
        assert_eq!(result.is_error, Some(false));
        let comparison = &structured(&result)["baselineComparison"];
        let composition = &comparison["views"][0]["targets"]["window"]["composition"];
        assert_eq!(composition["contrast"]["status"], "confounded-lighting");
        assert_eq!(composition["contrast"]["delta"], Value::Null);
        assert!(composition["contrast"]["caveat"]
            .as_str()
            .unwrap()
            .contains("confounded"));
        assert!(composition["flags"]
            .as_array()
            .unwrap()
            .iter()
            .any(|flag| flag == "lighting-changed"));
        assert!(comparison["views"][0]["flags"]
            .as_array()
            .unwrap()
            .iter()
            .any(|flag| flag == "composition-lighting-confounded"));
        assert_eq!(
            comparison["worstSampledFrames"]["confoundedContrastFrames"],
            1
        );
        assert_eq!(
            comparison["worstSampledFrames"]["byWeakestContrast"],
            json!([])
        );
        assert_eq!(
            comparison["worstSampledFrames"]["byWeakestMargin"][0]["minEdgeMargin"],
            0.1
        );
        let summary = parse_summary(&result);
        assert_eq!(
            summary["comparison"]["frameComparison"]["confoundedContrastFrames"],
            1
        );
        let text = &text_blocks(&result)[0];
        assert!(text.len() <= MAX_REVIEW_TEXT_BYTES);

        // Unknown background keeps contrast unmeasured and flags it separately.
        let unknown = with_composition(
            compare_capture_reply(),
            test_composition_target(
                0.1,
                None,
                &["unknown-background"],
                "cccccccccccccccc",
            ),
        );
        let (result, _) = capture_and_compare(baseline, vec![unknown]).await;
        assert_eq!(result.is_error, Some(false));
        let comparison = &structured(&result)["baselineComparison"];
        let composition = &comparison["views"][0]["targets"]["window"]["composition"];
        assert_eq!(composition["contrast"]["status"], "unmeasured");
        assert_eq!(composition["contrast"]["delta"], Value::Null);
        assert!(composition["contrast"]["caveat"]
            .as_str()
            .unwrap()
            .contains("unknown-background"));
        assert!(comparison["views"][0]["flags"]
            .as_array()
            .unwrap()
            .iter()
            .any(|flag| flag == "composition-unknown-background"));
        assert_eq!(
            comparison["worstSampledFrames"]["measuredContrastCount"],
            0
        );
        let text = &text_blocks(&result)[0];
        assert!(text.len() <= MAX_REVIEW_TEXT_BYTES);
    }

    #[tokio::test]
    async fn compare_occluded_repainted_and_corrected_variants_report_changes() {
        // Deliberate occluder: visibility loss at the stored fixed framing.
        let mut occluded = compare_capture_reply();
        occluded["visiblePixels"]["visibility"]["window"]["visiblePixels"] = json!(0);
        occluded["visiblePixels"]["visibility"]["window"]["visibilityRatio"] = json!(0.0);
        occluded["visiblePixels"]["visibility"]["window"]["status"] = json!("occluded");
        occluded["visiblePixels"]["counts"]["window"] = json!(0);
        occluded["visiblePixels"]["masks"]["visible"]["window"] = json!(compare_mask(0));
        occluded["appearance"]["targets"]["window"]["visiblePixels"] = json!(0);
        let (result, _) = capture_and_compare(
            compare_capture_reply(),
            vec![occluded],
        )
        .await;
        assert_eq!(result.is_error, Some(false));
        let comparison = &structured(&result)["baselineComparison"];
        let target = &comparison["views"][0]["targets"]["window"];
        assert_eq!(target["visibility"]["change"], "loss");
        assert_eq!(target["visibility"]["delta"]["visiblePixels"], -100);
        assert_eq!(target["visibility"]["current"]["status"], "occluded");
        assert!(comparison["findings"].as_array().unwrap().iter().any(|finding| {
            finding["code"] == "compare-visibility-loss"
                && finding["nodeId"] == "window"
                && finding["delta"] == -100
        }));
        let summary = parse_summary(&result);
        assert_eq!(summary["comparison"]["visibility"]["loss"], 1);
        assert!(summary["findings"].as_array().unwrap().iter().any(|finding| {
            finding["code"] == "compare-visibility-loss"
        }));

        // Repaint: fixed-view color changes at constant coverage.
        let mut repainted = compare_capture_reply();
        repainted["appearance"]["scene"]["meanRgb"] = json!([220.0, 80.0, 40.0]);
        repainted["appearance"]["targets"]["window"]["meanRgb"] = json!([220.0, 80.0, 40.0]);
        let (result, _) = capture_and_compare(
            compare_capture_reply(),
            vec![repainted],
        )
        .await;
        let comparison = &structured(&result)["baselineComparison"];
        let target = &comparison["views"][0]["targets"]["window"];
        assert_eq!(target["appearance"]["status"], "changed");
        assert_eq!(target["appearance"]["deltaRgb"], json!([100.0, 0.0, 0.0]));
        assert_eq!(target["appearance"]["confounded"], false);
        assert!(comparison["findings"].as_array().unwrap().iter().any(|finding| {
            finding["code"] == "compare-appearance-change"
                && finding["deltaRgb"] == json!([100.0, 0.0, 0.0])
        }));
        let summary = parse_summary(&result);
        assert!(summary["comparison"]["appearance"]["changed"].as_u64().unwrap() >= 1);

        // Corrected variant: visibility restored without claiming improvement.
        let mut corrected = compare_capture_reply();
        corrected["visiblePixels"]["visibility"]["window"]["visiblePixels"] = json!(120);
        corrected["visiblePixels"]["visibility"]["window"]["visibilityRatio"] = json!(1.0);
        corrected["visiblePixels"]["visibility"]["window"]["status"] = json!("visible");
        corrected["visiblePixels"]["counts"]["window"] = json!(120);
        corrected["visiblePixels"]["masks"]["scene"] = json!(compare_mask(512));
        corrected["visiblePixels"]["masks"]["visible"]["window"] = json!(compare_mask(512));
        corrected["visiblePixels"]["masks"]["silhouette"]["window"] = json!(compare_mask(512));
        corrected["appearance"]["targets"]["window"]["visiblePixels"] = json!(120);
        let mut baseline_occluded = compare_capture_reply();
        baseline_occluded["visiblePixels"]["visibility"]["window"]["visiblePixels"] = json!(20);
        baseline_occluded["visiblePixels"]["visibility"]["window"]["visibilityRatio"] = json!(0.166667);
        baseline_occluded["visiblePixels"]["counts"]["window"] = json!(20);
        let (result, _) = capture_and_compare(baseline_occluded, vec![corrected]).await;
        let comparison = &structured(&result)["baselineComparison"];
        let target = &comparison["views"][0]["targets"]["window"];
        assert_eq!(target["visibility"]["change"], "gain");
        assert_eq!(target["visibility"]["delta"]["visiblePixels"], 100);
        assert_eq!(comparison["views"][0]["silhouetteIoU"]["iou"], 0.5);
        assert!(comparison["findings"].as_array().unwrap().iter().any(|finding| {
            finding["code"] == "compare-visibility-gain"
                && finding["note"].as_str().unwrap().contains("never proves visual improvement")
        }));
        let summary = parse_summary(&result);
        assert_eq!(summary["comparison"]["visibility"]["gain"], 1);
    }

    #[tokio::test]
    async fn compare_lost_uvs_while_face_count_rises_and_tracks_normal_mapped_area() {
        let mut lost_uv = compare_capture_reply();
        patch_baseline_count_and_surface_slots(&mut lost_uv, |container| {
            container["faceCount"] = json!(18);
            container["triangleCount"] = json!(36);
            container["mappedFaceCount"] = json!(0);
            container["normalMappedFaceCount"] = json!(0);
        });
        let lost_uv_surface = json!({
            "unit": "square-meters",
            "measuredArea": 24.0,
            "mappedArea": 0.0,
            "mappedAreaFraction": 0.0,
            "normalMappedArea": 0.0,
            "normalMappedAreaFraction": 0.0,
            "faceCount": 18,
            "mappedFaceCount": 0,
            "paintableFaceCount": 2,
            "normalMappedFaceCount": 0,
            "unmeasuredReason": null,
        });
        assign_baseline_surface_slots(&mut lost_uv, &lost_uv_surface);
        let (result, _) = capture_and_compare(
            compare_capture_reply(),
            vec![lost_uv],
        )
        .await;
        assert_eq!(result.is_error, Some(false));
        let comparison = &structured(&result)["baselineComparison"];
        let target = &comparison["views"][0]["targets"]["window"];
        assert_eq!(target["counts"]["delta"]["faceCount"], 12);
        assert_eq!(target["counts"]["delta"]["triangleCount"], 24);
        assert_eq!(
            target["surface"]["delta"]["mappedAreaFractionStatus"],
            "measured"
        );
        assert_eq!(target["surface"]["delta"]["mappedAreaFraction"], -0.25);
        assert_eq!(target["surface"]["delta"]["mappedFaceCount"], -1);
        assert_eq!(
            target["surface"]["delta"]["normalMappedAreaFraction"],
            -0.125
        );
        let findings = comparison["findings"].as_array().unwrap();
        assert!(findings.iter().any(|finding| {
            finding["code"] == "compare-mapped-area-regression"
                && finding["deltaFaceCount"] == 12
                && finding["note"]
                    .as_str()
                    .unwrap()
                    .contains("higher UV fraction cannot prove markings survived")
        }));
        assert!(findings.iter().any(|finding| {
            finding["code"] == "compare-normal-mapped-area-regression"
                && finding["deltaNormalMappedAreaFraction"] == -0.125
        }));
        assert!(findings.iter().any(|finding| {
            finding["code"] == "compare-count-change"
                && finding["deltaFaceCount"] == 12
        }));
        let summary = parse_summary(&result);
        assert_eq!(
            summary["comparison"]["surfaceDelta"]["mappedAreaFraction"],
            -0.25
        );
        assert_eq!(
            summary["comparison"]["surfaceDelta"]["normalMappedAreaFraction"],
            -0.125
        );

        // Normal-mapped area tracked independently: mapped UV fraction is
        // unchanged while the normal-mapped fraction drops to zero.
        let mut normal_lost = compare_capture_reply();
        patch_baseline_count_and_surface_slots(&mut normal_lost, |container| {
            container["normalMappedFaceCount"] = json!(0);
        });
        patch_baseline_count_and_surface_slots(&mut normal_lost, |container| {
            if container.get("normalMappedArea").is_some() {
                container["normalMappedArea"] = json!(0.0);
                container["normalMappedAreaFraction"] = json!(0.0);
                container["normalMappedFaceCount"] = json!(0);
            }
        });
        let (result, _) = capture_and_compare(
            compare_capture_reply(),
            vec![normal_lost],
        )
        .await;
        let target = &structured(&result)["baselineComparison"]["views"][0]["targets"]["window"];
        assert_eq!(target["surface"]["delta"]["mappedAreaFraction"], 0.0);
        assert_eq!(
            target["surface"]["delta"]["normalMappedAreaFraction"],
            -0.125
        );
        let findings = structured(&result)["baselineComparison"]["findings"]
            .as_array()
            .unwrap()
            .clone();
        assert!(findings.iter().any(|finding| {
            finding["code"] == "compare-normal-mapped-area-regression"
        }));
        assert!(!findings.iter().any(|finding| {
            finding["code"] == "compare-mapped-area-regression"
        }));
    }

    #[tokio::test]
    async fn compare_flags_missing_cameras_poses_targets_membership_and_skips_deltas() {
        // Deleted target and membership changes skip uncertain target deltas.
        let mut deleted = compare_capture_reply();
        deleted["baselineMetrics"]["targets"]
            .as_object_mut()
            .unwrap()
            .remove("window");
        deleted["visiblePixels"]["visibility"]
            .as_object_mut()
            .unwrap()
            .remove("window");
        deleted["visiblePixels"]["counts"]["window"] = json!(0);
        deleted["visiblePixels"]["masks"]["visible"]
            .as_object_mut()
            .unwrap()
            .remove("window");
        deleted["missingVisiblePixelTargets"] = json!(["window"]);
        let (result, _) = capture_and_compare(
            compare_capture_reply(),
            vec![deleted],
        )
        .await;
        assert_eq!(result.is_error, Some(false));
        let comparison = &structured(&result)["baselineComparison"];
        assert_eq!(comparison["status"], "partial");
        let view = &comparison["views"][0];
        assert_eq!(view["status"], "partial");
        assert_eq!(view["targets"]["window"]["status"], "skipped");
        assert_eq!(view["targets"]["window"]["reason"], "target-deleted");
        assert!(view["targets"]["window"].get("visibility").is_none());
        assert!(view["findings"].as_array().unwrap().iter().any(|finding| {
            finding["code"] == "compare-target-deleted"
                && finding["nodeId"] == "window"
        }));
        assert!(comparison["skippedDeltas"].as_array().unwrap().iter().any(|entry| {
            entry["reason"] == "target-deleted"
        }));
        let summary = parse_summary(&result);
        assert_eq!(summary["coverage"]["comparison"], "partial");
        assert!(summary["comparison"]["flags"].as_array().unwrap().iter().any(|flag| {
            flag == "target-deleted"
        }));

        let mut membership = compare_capture_reply();
        membership["baselineMetrics"]["targets"]["window"]["memberPartIds"] =
            json!(["window", "extra"]);
        let (result, _) = capture_and_compare(
            compare_capture_reply(),
            vec![membership],
        )
        .await;
        let comparison = &structured(&result)["baselineComparison"];
        let view = &comparison["views"][0];
        assert_eq!(view["targets"]["window"]["reason"], "membership-changed");
        assert_eq!(view["scope"]["status"], "skipped");
        assert_eq!(view["scope"]["reason"], "membership-changed");
        assert!(view["findings"].as_array().unwrap().iter().any(|finding| {
            finding["code"] == "compare-membership-changed"
                && finding["currentMemberPartIds"] == json!(["window", "extra"])
        }));

        // Missing or changed saved cameras and incompatible poses skip the view.
        for (code, expected_reason, expected_finding) in [
            ("camera-missing", "camera-missing", "compare-camera-missing"),
            ("camera-changed", "camera-changed", "compare-camera-changed"),
            ("unknown-clip", "pose-incompatible", "compare-pose-incompatible"),
        ] {
            let mut failed = compare_capture_reply();
            failed["ok"] = json!(false);
            failed["code"] = json!(code);
            failed["message"] = json!("stored baseline camera/pose unavailable");
            if code == "unknown-clip" {
                failed.as_object_mut().unwrap().remove("revision");
            }
            let (result, _) = capture_and_compare(
                compare_capture_reply(),
                vec![failed],
            )
            .await;
            assert_eq!(result.is_error, Some(false), "{:?}", structured(&result));
            let comparison = &structured(&result)["baselineComparison"];
            let view = &comparison["views"][0];
            assert_eq!(view["status"], "skipped");
            assert_eq!(view["reason"], expected_reason);
            assert!(view["flags"].as_array().unwrap().iter().any(|flag| flag == expected_reason));
            assert!(view["findings"].as_array().unwrap().iter().any(|finding| {
                finding["code"] == expected_finding
            }));
            assert!(comparison["skippedDeltas"].as_array().unwrap().iter().any(|entry| {
                entry["reason"] == expected_reason
            }));
            let summary = parse_summary(&result);
            assert_eq!(summary["coverage"]["comparison"], "partial");
            assert_eq!(
                summary["comparison"]["views"]["skipped"],
                1
            );
        }

        // A render that fails to reuse stored camera matrices is not trusted.
        let mut mismatched = compare_capture_reply();
        mismatched["viewMatrix"][0] = json!(2.0);
        let (result, _) = capture_and_compare(
            compare_capture_reply(),
            vec![mismatched],
        )
        .await;
        let view = &structured(&result)["baselineComparison"]["views"][0];
        assert_eq!(view["status"], "skipped");
        assert_eq!(view["reason"], "camera-matrices-mismatch");
    }

    #[tokio::test]
    async fn compare_empty_denominators_are_unmeasured_and_lighting_confounds_color() {
        let mut empty_baseline = compare_capture_reply();
        let zero_surface = json!({
            "unit": "square-meters",
            "measuredArea": 0.0,
            "mappedArea": 0.0,
            "mappedAreaFraction": null,
            "normalMappedArea": 0.0,
            "normalMappedAreaFraction": null,
            "faceCount": 0,
            "mappedFaceCount": 0,
            "paintableFaceCount": 0,
            "normalMappedFaceCount": 0,
            "unmeasuredReason": "zero-surface-area",
        });
        assign_baseline_surface_slots(&mut empty_baseline, &zero_surface);
        let mut empty_current = compare_capture_reply();
        assign_baseline_surface_slots(&mut empty_current, &zero_surface);
        let (result, _) = capture_and_compare(empty_baseline, vec![empty_current]).await;
        let view = &structured(&result)["baselineComparison"]["views"][0];
        let surface_delta = &view["scene"]["surface"]["delta"];
        assert_eq!(surface_delta["mappedAreaFraction"], Value::Null);
        assert_eq!(surface_delta["mappedAreaFractionStatus"], "unmeasured");
        assert_eq!(
            surface_delta["mappedAreaFractionUnmeasured"]["denominator"],
            "empty-denominator"
        );
        assert_eq!(surface_delta["normalMappedAreaFraction"], Value::Null);
        assert_eq!(
            surface_delta["normalMappedAreaFractionUnmeasured"]["denominator"],
            "empty-denominator"
        );
        let target_surface = &view["targets"]["window"]["surface"]["delta"];
        assert_eq!(target_surface["mappedAreaFraction"], Value::Null);
        assert_eq!(target_surface["mappedAreaFractionStatus"], "unmeasured");

        // Lighting changes confound fixed-view color differences.
        let mut relit = compare_capture_reply();
        relit["appearance"]["lighting"]["ditheredLighting"] = json!(false);
        relit["appearance"]["lighting"]["directional"] = json!({
            "color": [255.0, 240.0, 220.0],
            "intensity": 2.0,
            "direction": {"x": 0.0, "y": -1.0, "z": 0.0}
        });
        relit["appearance"]["targets"]["window"]["meanRgb"] = json!([200.0, 180.0, 160.0]);
        let (result, _) = capture_and_compare(
            compare_capture_reply(),
            vec![relit],
        )
        .await;
        let comparison = &structured(&result)["baselineComparison"];
        let target = &comparison["views"][0]["targets"]["window"];
        assert_eq!(target["appearance"]["status"], "confounded");
        assert_eq!(target["appearance"]["confounded"], true);
        assert_eq!(comparison["views"][0]["appearance"]["lighting"]["changed"], true);
        assert!(comparison["findings"].as_array().unwrap().iter().any(|finding| {
            finding["code"] == "compare-lighting-confounded"
        }));
        let summary = parse_summary(&result);
        assert_eq!(
            summary["comparison"]["appearance"]["lightingConfounded"],
            true
        );
        assert_eq!(summary["comparison"]["status"], "partial");
    }

    async fn capture_baseline_for_test(
        clock: Option<Arc<Mutex<u64>>>,
    ) -> (SceneServer, Arc<MockTransport>, String) {
        let mut transport = MockTransport::with_script(base_script(
            "review-model-intersections-empty.json",
            "review-model-contact-correct.json",
            "review-model-spatial-cap-correct.json",
            0.0,
            0.05,
        ));
        transport.render_replies = Mutex::new(VecDeque::from(vec![
            compare_capture_reply(),
            compare_capture_reply(),
        ]));
        let transport = Arc::new(transport);
        let server = SceneServer::with_profile(transport.clone(), CatalogProfile::Compact);
        if let Some(clock) = clock {
            server.set_baseline_clock(move || *clock.lock().unwrap());
        }
        let capture = review_model_value(
            &server,
            json!({
                "baseRevision": 7,
                "captureBaseline": true,
                "visibilityChecks": [{"cameraId": "front-camera", "targetIds": ["window"]}]
            })
            .as_object()
            .unwrap()
            .clone(),
        )
        .await;
        assert_eq!(capture.is_error, Some(false));
        let handle = structured(&capture)["baseline"]["baselineId"]
            .as_str()
            .unwrap()
            .to_owned();
        (server, transport, handle)
    }

    fn push_summary_reply(transport: &MockTransport, summary: Value) {
        transport
            .script
            .lock()
            .unwrap()
            .push_back((json!({"kind":"summary"}), summary));
    }

    fn assert_handle_rejection(result: &CallToolResult, code: &str) {
        assert_eq!(result.is_error, Some(true));
        assert_eq!(structured(result)["code"], code);
        assert!(structured(result)["message"]
            .as_str()
            .unwrap()
            .contains("Capture a fresh baseline"));
    }

    #[tokio::test]
    async fn compare_rejects_invalid_args_and_unknown_expired_evicted_replaced_revoked_handles() {
        // Invalid arguments reject before transport and with compareTo path.
        for bad in [
            json!({"baseRevision": 7, "compareTo": ""}),
            json!({"baseRevision": 7, "compareTo": 42}),
            json!({
                "baseRevision": 7,
                "captureBaseline": true,
                "compareTo": "bl-1234",
                "visibilityChecks": [{"cameraId": "front-camera", "targetIds": ["window"]}]
            }),
        ] {
            let transport = Arc::new(MockTransport::default());
            let server = SceneServer::with_profile(transport.clone(), CatalogProfile::Compact);
            let rejected = review_model_value(&server, bad.as_object().unwrap().clone()).await;
            assert_eq!(rejected.is_error, Some(true));
            assert_eq!(structured(&rejected)["code"], "invalid-arguments");
            assert_eq!(structured(&rejected)["details"]["path"], "compareTo");
            assert!(transport.queries.lock().unwrap().is_empty());
        }

        // Unknown handle rejects with fresh-capture guidance.
        let transport = Arc::new(MockTransport::with_script(vec![(
            json!({"kind":"summary"}),
            fixture("review-model-summary.json"),
        )]));
        let server = SceneServer::with_profile(transport, CatalogProfile::Compact);
        let unknown = review_model_value(
            &server,
            json!({"baseRevision": 7, "compareTo": "bl-unknown"})
                .as_object()
                .unwrap()
                .clone(),
        )
        .await;
        assert_handle_rejection(&unknown, "unknown-baseline");

        // Expired handle via injected clock.
        let now = Arc::new(Mutex::new(0u64));
        let (server, transport, handle) =
            capture_baseline_for_test(Some(now.clone())).await;
        *now.lock().unwrap() = BASELINE_TTL_MS;
        push_summary_reply(
            &transport,
            fixture("review-model-summary.json"),
        );
        let expired = review_model_value(
            &server,
            json!({"baseRevision": 7, "compareTo": handle})
                .as_object()
                .unwrap()
                .clone(),
        )
        .await;
        assert_handle_rejection(&expired, "baseline-expired");

        // Evicted handle: adding four newer baselines evicts the original.
        let (server, transport, handle) = capture_baseline_for_test(None).await;
        {
            let mut cache = server.baseline_cache.lock().unwrap();
            for index in 0..4u64 {
                cache
                    .capture(
                        "project#1.1.session.0",
                        json!({"kind":"test","index":index}),
                        1,
                    )
                    .unwrap();
            }
        }
        push_summary_reply(&transport, fixture("review-model-summary.json"));
        let evicted = review_model_value(
            &server,
            json!({"baseRevision": 7, "compareTo": handle})
                .as_object()
                .unwrap()
                .clone(),
        )
        .await;
        assert_handle_rejection(&evicted, "baseline-evicted");

        // Replaced handle via project generation change.
        let (server, transport, handle) = capture_baseline_for_test(None).await;
        let mut replaced_summary = fixture("review-model-summary.json");
        replaced_summary["generation"] = json!("project#2.1.session.1");
        push_summary_reply(&transport, replaced_summary);
        let replaced = review_model_value(
            &server,
            json!({"baseRevision": 7, "compareTo": handle})
                .as_object()
                .unwrap()
                .clone(),
        )
        .await;
        assert_handle_rejection(&replaced, "baseline-replaced");

        // Revoked handle after grant/session loss.
        let (server, transport, handle) = capture_baseline_for_test(None).await;
        {
            let mut cache = server.baseline_cache.lock().unwrap();
            cache.invalidate_revoked();
        }
        push_summary_reply(&transport, fixture("review-model-summary.json"));
        let revoked = review_model_value(
            &server,
            json!({"baseRevision": 7, "compareTo": handle})
                .as_object()
                .unwrap()
                .clone(),
        )
        .await;
        assert_handle_rejection(&revoked, "baseline-revoked");
    }

    #[tokio::test]
    async fn compare_rejects_stale_revision_during_comparison_render() {
        let mut stale = compare_capture_reply();
        stale["ok"] = json!(false);
        stale["code"] = json!("stale-revision");
        stale["message"] = json!("Inspect the scene and retry with the current revision.");
        let (result, transport) = capture_and_compare(
            compare_capture_reply(),
            vec![stale],
        )
        .await;
        assert_eq!(result.is_error, Some(true));
        assert_eq!(structured(&result)["code"], "stale-revision");
        assert!(structured(&result)["message"]
            .as_str()
            .unwrap()
            .contains("no comparison rows were mixed"));
        assert_no_apply(&transport);
    }

    #[tokio::test]
    async fn compare_summary_is_bounded_with_omitted_counts_and_next_calls() {
        let targets: Vec<(&str, u64, u64, Option<f64>, bool)> = (0..16)
            .map(|index| {
                let id = match index {
                    0 => "t0",
                    1 => "t1",
                    2 => "t2",
                    3 => "t3",
                    4 => "t4",
                    5 => "t5",
                    6 => "t6",
                    7 => "t7",
                    8 => "t8",
                    9 => "t9",
                    10 => "t10",
                    11 => "t11",
                    12 => "t12",
                    13 => "t13",
                    14 => "t14",
                    _ => "t15",
                };
                (id, 100, 120, Some(0.833333), false)
            })
            .collect();
        let capture = compare_capture_reply_for(&targets);
        let mut current = compare_capture_reply_for(&targets);
        for (id, _, _, _, _) in &targets {
            current["visiblePixels"]["visibility"][*id]["visiblePixels"] = json!(0);
            current["visiblePixels"]["visibility"][*id]["visibilityRatio"] = json!(0.0);
            current["visiblePixels"]["visibility"][*id]["status"] = json!("occluded");
            current["visiblePixels"]["counts"][*id] = json!(0);
            current["visiblePixels"]["masks"]["visible"][*id] = json!(compare_mask(0));
            current["appearance"]["targets"][*id]["visiblePixels"] = json!(0);
        }
        // Capture targets need all 16 in scope; build custom capture call.
        let mut transport = MockTransport::with_script({
            let mut script = base_script(
                "review-model-intersections-empty.json",
                "review-model-contact-correct.json",
                "review-model-spatial-cap-correct.json",
                0.0,
                0.05,
            );
            script.extend(base_script(
                "review-model-intersections-empty.json",
                "review-model-contact-correct.json",
                "review-model-spatial-cap-correct.json",
                0.0,
                0.05,
            ));
            script
        });
        let mut capture_reply = capture;
        capture_reply["rasterPivot"] = json!({"x":0.0,"y":0.0,"z":0.0});
        capture_reply["appearance"] = json!({
            "lighting": compare_lighting(),
            "scene": {"visiblePixels": 1600, "meanRgb": [120.0,80.0,40.0]},
            "targets": targets.iter().map(|(id, _, _, _, _)| ((*id).to_owned(), json!({"visiblePixels":100,"meanRgb":[120.0,80.0,40.0]}))).collect::<serde_json::Map<String,Value>>(),
            "caveats": []
        });
        transport.render_replies = Mutex::new(VecDeque::from(vec![
            capture_reply.clone(),
            capture_reply,
            current,
        ]));
        let transport = Arc::new(transport);
        let server = SceneServer::with_profile(transport.clone(), CatalogProfile::Compact);
        let ids: Vec<&str> = targets.iter().map(|(id, _, _, _, _)| *id).collect();
        let captured = review_model_value(
            &server,
            json!({
                "baseRevision": 7,
                "captureBaseline": true,
                "visibilityChecks": [{"cameraId": "front-camera", "targetIds": ids}]
            })
            .as_object()
            .unwrap()
            .clone(),
        )
        .await;
        assert_eq!(captured.is_error, Some(false), "{:?}", structured(&captured));
        let handle = structured(&captured)["baseline"]["baselineId"]
            .as_str()
            .unwrap()
            .to_owned();
        let result = review_model_value(
            &server,
            json!({"baseRevision": 7, "compareTo": handle})
                .as_object()
                .unwrap()
                .clone(),
        )
        .await;
        assert_eq!(result.is_error, Some(false), "{:?}", structured(&result));
        let texts = text_blocks(&result);
        assert!(texts[0].len() <= MAX_REVIEW_TEXT_BYTES);
        assert!(texts[0].len() <= 4 * 1024);
        let summary: Value = serde_json::from_str(&texts[0]).unwrap();
        assert!(summary["comparison"].is_object());
        assert_eq!(summary["coverage"]["comparison"], "partial");
        assert!(summary["omittedFindings"].as_u64().unwrap() > 0);
        assert!(!summary["next"].as_array().unwrap().is_empty());
        assert_eq!(summary["comparison"]["views"]["total"], 1);
        assert_eq!(summary["comparison"]["visibility"]["loss"], 16);
        let comparison = &structured(&result)["baselineComparison"];
        assert!(comparison["findings"].as_array().unwrap().len() >= 16);
        assert_no_apply(&transport);
    }

    #[tokio::test]
    async fn composition_handoff_and_scoped_neighbor_review_carry_brief_and_route_findings() {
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
                "protectedIds": ["part-cap", "part-post"],
                "acceptedViews": ["front", "side"],
                "finishIntent": "Compare neutral bow alternatives; reserve matte titanium hull and graphite trim for surface.",
                "reviewLimits": {
                    "maxReviewRounds": 2,
                    "maxRetriesPerFinding": 1,
                    "maxFindings": 8
                },
                "affectedIds": ["part-post"]
            }),
        )
        .await;
        assert_eq!(result.is_error, Some(false), "{:?}", structured(&result));
        let value = structured(&result);
        let handoff = &value["handoff"];
        assert_eq!(handoff["kind"], "review-handoff-summary");
        assert_eq!(handoff["submittable"], false);
        assert_eq!(handoff["specialistHandoffCompatible"], false);
        assert_eq!(
            handoff["requiredSpecialistHandoffFields"],
            json!([
                "version",
                "fromRole",
                "nextRole",
                "baseline",
                "changes",
                "outstandingFindings"
            ])
        );
        assert!(
            serde_json::from_value::<crate::specialist::SpecialistHandoff>(handoff.clone())
                .is_err(),
            "review_model handoff summary must not parse as a strict specialist_handoff request"
        );
        assert_eq!(handoff["revision"], 7);
        assert_eq!(handoff["readOnly"], true);
        assert_eq!(handoff["protectedIds"], json!(["part-cap", "part-post"]));
        assert_eq!(handoff["protectedIdsSource"], "request");
        assert_eq!(handoff["acceptedViews"], json!(["front", "side"]));
        assert_eq!(handoff["acceptedViewsSource"], "request");
        assert!(handoff["finishIntent"]
            .as_str()
            .unwrap()
            .contains("matte titanium hull"));
        assert_eq!(handoff["reviewLimits"]["maxReviewRounds"], 2);
        assert_eq!(handoff["reviewLimits"]["maxRetriesPerFinding"], 1);
        assert_eq!(handoff["reviewLimits"]["maxFindings"], 8);
        assert_eq!(handoff["reviewLimits"]["source"], "request");
        assert_eq!(handoff["writesPerformed"], false);
        assert_eq!(handoff["scopedReviewRequested"], true);

        let scoped = &value["scopedReview"];
        assert_eq!(scoped["kind"], "scoped-neighbor-review");
        assert_eq!(scoped["trigger"], "structural-change");
        assert_eq!(scoped["sameViewRecheck"], true);
        assert_eq!(scoped["affectedIds"], json!(["part-post"]));
        assert_eq!(scoped["neighborIds"], json!(["part-base", "part-cap"]));
        assert_eq!(scoped["neighborsTruncated"], false);
        assert_eq!(scoped["views"], json!(["front", "side"]));
        assert_eq!(scoped["writesPerformed"], false);
        let routes = scoped["route"].as_array().unwrap();
        assert!(!routes.is_empty());
        assert_eq!(routes[0]["ownerRole"], "geometry");
        assert!(routes[0]["findingCodes"].as_array().unwrap().len() >= 1);
        assert!(routes[0]["verification"]
            .as_str()
            .unwrap()
            .contains("same accepted views"));

        let summary: Value = serde_json::from_str(&text_blocks(&result)[0]).unwrap();
        assert_eq!(summary["handoff"]["kind"], "review-handoff-summary");
        assert_eq!(summary["handoff"]["submittable"], false);
        assert_eq!(summary["handoff"]["protectedIds"], json!(["part-cap", "part-post"]));
        assert_eq!(summary["handoff"]["acceptedViews"], json!(["front", "side"]));
        assert_eq!(summary["handoff"]["reviewLimits"]["maxReviewRounds"], 2);
        assert_eq!(summary["scopedReview"]["trigger"], "structural-change");
        assert_eq!(summary["scopedReview"]["neighborIds"], json!(["part-base", "part-cap"]));
        assert!(text_blocks(&result)[0].len() <= MAX_REVIEW_TEXT_BYTES);
        assert_no_apply(&transport);
    }

    #[tokio::test]
    async fn candidate_comparison_returns_read_only_images_handoff_and_bounded_summary() {
        let mut transport = MockTransport::with_script(base_script(
            "review-model-intersections-empty.json",
            "review-model-contact-correct.json",
            "review-model-spatial-cap-correct.json",
            0.0,
            0.05,
        ));
        let mut first = fixture("render-preview-result.json");
        first["previewDigest"] = json!(
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
        );
        // Real contact-sheet responses omit appearance.lighting; the helper
        // probes each candidate through visiblePixelMasks with the same batch.
        let lighting = json!({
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
        });
        let probe = json!({
            "ok": true,
            "revision": 7,
            "width": 256,
            "height": 256,
            "png": "iVBORw0KGgo=",
            "appearance": { "lighting": lighting }
        });
        let mut second = first.clone();
        second["previewDigest"] = json!(
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
        );
        transport.render_replies = Mutex::new(VecDeque::from(vec![
            first,
            probe.clone(),
            second,
            probe,
        ]));
        let transport = Arc::new(transport);
        let (result, transport) = run_review(
            transport,
            json!({
                "baseRevision": 7,
                "protectedIds": ["part-cap"],
                "acceptedViews": ["front", "three-quarter"],
                "finishIntent": "Neutral blockout only.",
                "candidates": [
                    {
                        "id": "bow-a",
                        "previewBatch": {
                            "dslVersion": 1,
                            "baseRevision": 7,
                            "commands": [{
                                "type": "add-part",
                                "partId": "bow-a",
                                "primitive": "box",
                                "position": { "x": 0, "y": 1, "z": 0 }
                            }]
                        }
                    },
                    {
                        "id": "bow-b",
                        "previewBatch": {
                            "dslVersion": 1,
                            "baseRevision": 7,
                            "commands": [{
                                "type": "add-part",
                                "partId": "bow-b",
                                "primitive": "box",
                                "position": { "x": 1, "y": 1, "z": 0 }
                            }]
                        }
                    }
                ]
            }),
        )
        .await;
        assert_eq!(result.is_error, Some(false), "{:?}", structured(&result));
        let value = structured(&result);
        let comparison = &value["candidateComparison"];
        assert_eq!(comparison["kind"], "render-preview-candidates");
        assert_eq!(comparison["status"], "compared");
        assert_eq!(comparison["framingMatched"], true);
        assert_eq!(comparison["lightingConsistent"], true);
        assert_eq!(comparison["lightingStatus"], "matched");
        assert_eq!(comparison["candidates"][0]["lightingSource"], "visiblePixelMasks-probe");
        assert_eq!(comparison["selection"]["chosenCandidateId"], Value::Null);
        assert_eq!(comparison["candidates"].as_array().unwrap().len(), 2);
        assert_eq!(comparison["candidates"][0]["id"], "bow-a");
        assert_eq!(
            comparison["candidates"][1]["previewDigest"],
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
        );
        assert_eq!(value["readOnly"], true);
        assert_eq!(value["handoff"]["protectedIds"], json!(["part-cap"]));
        assert_eq!(value["handoff"]["finishIntent"], "Neutral blockout only.");
        assert!(value.get("baselineComparison").is_none());

        // Text summary first, then two unlabeled candidate images in candidates[] order; no base64 in JSON.
        assert_eq!(result.content.len(), 3);
        assert!(matches!(result.content[0], ContentBlock::Text(_)));
        assert!(matches!(result.content[1], ContentBlock::Image(_)));
        assert!(matches!(result.content[2], ContentBlock::Image(_)));
        let images = image_blocks(&result);
        assert_eq!(images.len(), 2);
        let texts = text_blocks(&result);
        assert!(texts[0].len() <= MAX_REVIEW_TEXT_BYTES);
        let summary: Value = serde_json::from_str(&texts[0]).unwrap();
        assert_eq!(summary["candidates"]["candidateCount"], 2);
        assert_eq!(summary["candidates"]["framingMatched"], true);
        assert_eq!(summary["candidates"]["lightingConsistent"], true);
        assert_eq!(summary["candidates"]["chosenCandidateId"], Value::Null);
        assert_eq!(summary["candidates"]["candidates"][0]["id"], "bow-a");
        assert_eq!(value["preview"]["included"], true);
        assert!(value["preview"].get("png").is_none());
        let renders = transport.renders.lock().unwrap();
        assert_eq!(renders.len(), 4);
        assert_eq!(renders[0]["previewBatch"]["commands"][0]["partId"], "bow-a");
        assert!(renders[0].get("visiblePixelMasks").is_none());
        assert_eq!(renders[1]["previewBatch"]["commands"][0]["partId"], "bow-a");
        assert_eq!(renders[1]["visiblePixelMasks"], true);
        assert!(renders[1].get("views").is_none());
        assert_eq!(renders[2]["previewBatch"]["commands"][0]["partId"], "bow-b");
        assert!(renders[2].get("visiblePixelMasks").is_none());
        assert_eq!(renders[3]["previewBatch"]["commands"][0]["partId"], "bow-b");
        assert_eq!(renders[3]["visiblePixelMasks"], true);
        assert!(renders[3].get("views").is_none());
        assert_no_apply(&transport);
    }

    #[tokio::test]
    async fn role_denies_review_model_candidate_preview_batch_before_parse_review_or_render() {
        for (label, commands, expected_path, forbidden) in [
            (
                "geometry-add-part",
                json!([{
                    "type": "add-part",
                    "partId": "secret-part-id",
                    "primitive": "box",
                    "position": { "x": 0, "y": 1, "z": 0 }
                }]),
                "candidates[0].previewBatch.commands[0].type",
                "secret-part-id",
            ),
            (
                "model-key",
                json!([{
                    "type": "set-key",
                    "clipId": "clip-escort",
                    "nodeId": "secret-node-id",
                    "frame": 0
                }]),
                "candidates[0].previewBatch.commands[0].type",
                "secret-node-id",
            ),
            (
                "nested-model-key",
                json!([{
                    "type": "set-camera-key",
                    "cameraId": "escort-cam",
                    "clipId": "clip-escort",
                    "frame": 0,
                    "eye": { "x": 0, "y": 2, "z": 10 },
                    "rotation": { "x": 0, "y": 0, "z": 0, "w": 1 },
                    "focus": 10,
                    "fovDegrees": 50,
                    "commands": [{
                        "type": "set-key",
                        "clipId": "clip-escort",
                        "nodeId": "secret-node-id",
                        "frame": 0
                    }]
                }]),
                "candidates[0].previewBatch.commands[0].commands[0].type",
                "secret-node-id",
            ),
        ] {
            let transport = Arc::new(MockTransport::default());
            let server = specialist_review_server(
                transport.clone(),
                "cinematographer",
            );
            let denied = review_model_value(
                &server,
                json!({
                    "baseRevision": 7,
                    "candidates": [
                        {
                            "id": "candidate-a",
                            "previewBatch": {
                                "dslVersion": 1,
                                "baseRevision": 7,
                                "commands": commands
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
                })
                .as_object()
                .unwrap()
                .clone(),
            )
            .await;
            assert_eq!(denied.is_error, Some(true), "{label}");
            let value = structured(&denied);
            assert_eq!(
                value["code"],
                crate::specialist::ERR_ROLE_NOT_ALLOWED,
                "{label}: {value}"
            );
            assert_eq!(value["path"], expected_path, "{label}");
            assert_eq!(value["role"], "cinematographer", "{label}");
            let rendered = format!("{value} {}", text_blocks(&denied).join(" "));
            assert!(!rendered.contains(forbidden), "{label}: denial leaked caller id");
            assert!(!rendered.contains("secret-"), "{label}: denial leaked caller id");
            assert!(
                transport.queries.lock().unwrap().is_empty(),
                "{label}: role denial must precede review reads"
            );
            assert!(
                transport.renders.lock().unwrap().is_empty(),
                "{label}: role denial must precede candidate renders"
            );
            assert_no_apply(&transport);
        }
    }

    #[tokio::test]
    async fn cinematographer_camera_only_review_candidates_render_read_only_comparison() {
        let script = base_script(
            "review-model-intersections-empty.json",
            "review-model-contact-correct.json",
            "review-model-spatial-cap-correct.json",
            0.0,
            0.05,
        );
        let mut transport = MockTransport::with_script(script);
        let mut first = fixture("render-preview-result.json");
        first["previewDigest"] = json!(
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
        );
        let lighting = json!({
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
        });
        let probe = json!({
            "ok": true,
            "revision": 7,
            "width": 256,
            "height": 256,
            "png": "iVBORw0KGgo=",
            "appearance": { "lighting": lighting }
        });
        let mut second = first.clone();
        second["previewDigest"] = json!(
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
        );
        transport.render_replies = Mutex::new(VecDeque::from(vec![
            first,
            probe.clone(),
            second,
            probe,
        ]));
        let transport = Arc::new(transport);
        let server = specialist_review_server(transport.clone(), "cinematographer");
        let result = review_model_value(
            &server,
            json!({
                "baseRevision": 7,
                "candidates": [
                    {
                        "id": "cam-a",
                        "previewBatch": {
                            "dslVersion": 1,
                            "baseRevision": 7,
                            "commands": [{
                                "type": "set-camera-key",
                                "cameraId": "escort-cam",
                                "clipId": "clip-escort",
                                "frame": 12,
                                "eye": { "x": 1, "y": 2, "z": 10 },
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
                                "frame": 12,
                                "eye": { "x": 2, "y": 2.4, "z": 9 },
                                "rotation": { "x": 0, "y": 0.1, "z": 0, "w": 0.99498743710662 },
                                "focus": 10,
                                "fovDegrees": 50
                            }]
                        }
                    }
                ]
            })
            .as_object()
            .unwrap()
            .clone(),
        )
        .await;
        assert_eq!(result.is_error, Some(false), "{:?}", structured(&result));
        let value = structured(&result);
        assert_eq!(value["readOnly"], true);
        assert_eq!(value["candidateComparison"]["kind"], "render-preview-candidates");
        assert_eq!(value["candidateComparison"]["status"], "compared");
        assert_eq!(value["candidateComparison"]["candidates"][0]["id"], "cam-a");
        assert_eq!(value["candidateComparison"]["candidates"][1]["id"], "cam-b");
        let renders = transport.renders.lock().unwrap();
        assert_eq!(renders.len(), 4);
        for index in [0usize, 2] {
            assert_eq!(
                renders[index]["previewBatch"]["commands"][0]["type"],
                "set-camera-key"
            );
        }
        assert_no_apply(&transport);
    }

    #[tokio::test]
    async fn composition_arguments_validate_bounds_paths_and_defaults() {
        for (arguments, path) in [
            (
                json!({"baseRevision": 7, "protectedIds": []}),
                "protectedIds",
            ),
            (
                json!({"baseRevision": 7, "protectedIds": ["a", "a"]}),
                "protectedIds",
            ),
            (
                json!({"baseRevision": 7, "acceptedViews": [""]}),
                "acceptedViews",
            ),
            (
                json!({"baseRevision": 7, "finishIntent": "  "}),
                "finishIntent",
            ),
            (
                json!({"baseRevision": 7, "reviewLimits": {"maxReviewRounds": 9}}),
                "reviewLimits",
            ),
            (
                json!({"baseRevision": 7, "reviewLimits": {"maxRetriesPerFinding": 5}}),
                "reviewLimits",
            ),
            (
                json!({"baseRevision": 7, "reviewLimits": {"extra": 1}}),
                "reviewLimits",
            ),
            (
                json!({"baseRevision": 7, "reviewLimits": {}}),
                "reviewLimits",
            ),
            (
                json!({"baseRevision": 7, "affectedIds": []}),
                "affectedIds",
            ),
            (
                json!({"baseRevision": 7, "candidates": [{
                    "id": "bow-a",
                    "previewBatch": {
                        "dslVersion": 1,
                        "baseRevision": 7,
                        "commands": [{
                            "type": "fill-face",
                            "faceId": "f",
                            "color": [1, 2, 3, 4]
                        }]
                    }
                }, {
                    "id": "bow-b",
                    "previewBatch": {
                        "dslVersion": 1,
                        "baseRevision": 7,
                        "commands": [{
                            "type": "add-part",
                            "partId": "bow-b",
                            "primitive": "box",
                            "position": { "x": 0, "y": 0, "z": 0 }
                        }]
                    }
                }]}),
                "candidates",
            ),
        ] {
            let transport = Arc::new(MockTransport::default());
            let (rejected, transport) = run_review(transport, arguments).await;
            assert_eq!(rejected.is_error, Some(true));
            assert_eq!(structured(&rejected)["code"], "invalid-arguments");
            assert_eq!(structured(&rejected)["details"]["path"], path);
            assert!(transport.queries.lock().unwrap().is_empty());
            assert!(transport.renders.lock().unwrap().is_empty());
            assert_no_apply(&transport);
        }

        // Omitted composition fields use bounded defaults and derived views.
        let mut transport = MockTransport::with_script(base_script(
            "review-model-intersections-empty.json",
            "review-model-contact-correct.json",
            "review-model-spatial-cap-correct.json",
            0.0,
            0.05,
        ));
        transport.render_replies = Mutex::new(VecDeque::from(vec![visibility_reply(
            7,
            &[("part-cap", 10, 10, Some(1.0), false)],
            &[],
        )]));
        let transport = Arc::new(transport);
        let (result, transport) = run_review(
            transport,
            json!({
                "baseRevision": 7,
                "visibilityChecks": [{
                    "view": "front",
                    "targetIds": ["part-cap"]
                }]
            }),
        )
        .await;
        assert_eq!(result.is_error, Some(false), "{:?}", structured(&result));
        let value = structured(&result);
        assert_eq!(value["handoff"]["protectedIds"], json!([]));
        assert_eq!(value["handoff"]["protectedIdsSource"], "none");
        assert_eq!(value["handoff"]["acceptedViews"], json!(["front"]));
        assert_eq!(value["handoff"]["acceptedViewsSource"], "visibilityChecks");
        assert_eq!(value["handoff"]["reviewLimits"]["maxReviewRounds"], DEFAULT_MAX_REVIEW_ROUNDS);
        assert_eq!(
            value["handoff"]["reviewLimits"]["maxRetriesPerFinding"],
            DEFAULT_MAX_RETRIES_PER_FINDING
        );
        assert_eq!(value["handoff"]["reviewLimits"]["maxFindings"], DEFAULT_MAX_REVIEW_FINDINGS);
        assert_eq!(value["handoff"]["reviewLimits"]["source"], "defaults");
        assert_no_apply(&transport);
    }
}
