//! Compact placement adaptation shared by `create_part` and the compact-only
//! `assemble` tool. One bounded placement record compiles to native
//! `place-on-face` plus `align-parts` commands, resolved by the editor
//! planner inside the same atomic transaction as creation. Native validation,
//! locks, keys, face references, budgets and Undo stay authoritative.

use serde_json::{json, Map, Value};

use crate::compact_adapter::{
    build_edit_batch, parse_finite_number, parse_reference_id, parse_safe_revision,
    parse_vec3, reject_unknown_fields, vec3_value, CompactArgumentError,
};

const ALLOWED_FIELDS: [&str; 3] = ["baseRevision", "partId", "placement"];
const PLACEMENT_FIELDS: [&str; 6] = [
    "relativeTo",
    "face",
    "side",
    "align",
    "gap",
    "axis",
];

const FIELDS_GUIDANCE: &str =
    "Allowed fields: baseRevision, partId, placement.";
const REVISION_GUIDANCE: &str =
    "Use the nonnegative integer revision from inspect_scene; stale revisions reject unchanged. Example: {\"baseRevision\":0}.";
const ID_GUIDANCE: &str = "Use an existing stored part id from inspect_scene. Example: \"cap-1\".";
pub(crate) const PLACEMENT_GUIDANCE: &str = "placement needs relativeTo plus face (exact generated suffix such as top, bottom, front, back, left, right or side-0) or side (on-top, on-bottom, on-front, on-back, on-left, on-right), or relativeTo plus align. gap is clearance meters >=0 along the face normal; align lists world axes x,y,z to center on target (default lateral axes for a named face); axis is an optional node-local contact axis.";
const RELATIVE_GUIDANCE: &str =
    "relativeTo must name an existing part id from inspect_scene, or a stable part id created earlier in the same batch.";
const FACE_GUIDANCE: &str =
    "face must be a nonblank generated face suffix on the target part, for example top, bottom, front, back, left, right or side-0.";
const SIDE_GUIDANCE: &str =
    "side must be one of on-top, on-bottom, on-front, on-back, on-left, on-right.";
const ALIGN_GUIDANCE: &str =
    "align must be an array of distinct world axes from x, y, z; omit it for centered stacking on a named face, or pass [] to skip centering.";
const GAP_GUIDANCE: &str =
    "gap is a finite clearance in meters >= 0 along the face normal; omit it for flush contact.";
const AXIS_GUIDANCE: &str =
    "axis must be an exact {x,y,z} record of finite numbers with nonzero length, pointing into the target face.";
const OVERCONSTRAINED_GUIDANCE: &str =
    "Choose one placement mode: relativeTo with face or side, or relativeTo with align. Do not mix face and side, do not align on the face normal axis, and do not combine placement with an explicit position.";

/// One validated compact placement record ready to compile to native commands.
pub(crate) struct Placement {
    relative_to: String,
    face: Option<String>,
    gap: Option<f64>,
    axis: Option<[f64; 3]>,
    align: Vec<&'static str>,
}

impl Placement {
    pub(crate) fn has_face(&self) -> bool {
        self.face.is_some()
    }
}

fn face_normal_axis(face: &str) -> Option<&'static str> {
    match face {
        "top" | "bottom" | "top-cap" | "bottom-cap" => Some("y"),
        "front" | "back" => Some("z"),
        "left" | "right" => Some("x"),
        _ => None,
    }
}

fn lateral_axes(normal_axis: &str) -> Vec<&'static str> {
    match normal_axis {
        "x" => vec!["y", "z"],
        "y" => vec!["x", "z"],
        "z" => vec!["x", "y"],
        _ => Vec::new(),
    }
}

fn parse_align(value: &Value) -> Result<Vec<&'static str>, CompactArgumentError> {
    let Some(items) = value.as_array() else {
        return Err(CompactArgumentError::new(
            "placement.align",
            "placement.align must be an array of world axes",
            ALIGN_GUIDANCE,
        ));
    };
    let mut axes: Vec<&'static str> = Vec::new();
    for item in items {
        let Some(text) = item.as_str() else {
            return Err(CompactArgumentError::new(
                "placement.align",
                "placement.align must be an array of world axes",
                ALIGN_GUIDANCE,
            ));
        };
        let axis = match text {
            "x" => "x",
            "y" => "y",
            "z" => "z",
            _ => {
                return Err(CompactArgumentError::new(
                    "placement.align",
                    "placement.align accepts only x, y and z",
                    ALIGN_GUIDANCE,
                ));
            }
        };
        if axes.contains(&axis) {
            return Err(CompactArgumentError::new(
                "placement.align",
                "placement.align axes must be distinct",
                ALIGN_GUIDANCE,
            ));
        }
        axes.push(axis);
    }
    Ok(axes)
}

fn parse_side(value: &Value) -> Result<&'static str, CompactArgumentError> {
    let Some(text) = value.as_str() else {
        return Err(CompactArgumentError::new(
            "placement.side",
            "placement.side must be one of the named sides",
            SIDE_GUIDANCE,
        ));
    };
    match text {
        "on-top" => Ok("top"),
        "on-bottom" => Ok("bottom"),
        "on-front" => Ok("front"),
        "on-back" => Ok("back"),
        "on-left" => Ok("left"),
        "on-right" => Ok("right"),
        _ => Err(CompactArgumentError::new(
            "placement.side",
            "placement.side must be one of the named sides",
            SIDE_GUIDANCE,
        )),
    }
}

fn parse_face(value: &Value) -> Result<String, CompactArgumentError> {
    let Some(text) = value.as_str() else {
        return Err(CompactArgumentError::new(
            "placement.face",
            "placement.face must be a generated face suffix",
            FACE_GUIDANCE,
        ));
    };
    if text.trim().is_empty()
        || text.len() > 128
        || text.chars().any(|ch| ch.is_whitespace() || ch.is_control())
    {
        return Err(CompactArgumentError::new(
            "placement.face",
            "placement.face must be a generated face suffix",
            FACE_GUIDANCE,
        ));
    }
    Ok(text.to_owned())
}

pub(crate) fn parse_placement(
    value: &Value,
) -> Result<Placement, CompactArgumentError> {
    let Some(object) = value.as_object() else {
        return Err(CompactArgumentError::new(
            "placement",
            "placement must be an object",
            PLACEMENT_GUIDANCE,
        ));
    };
    reject_unknown_fields(object, &PLACEMENT_FIELDS, "placement", PLACEMENT_GUIDANCE)
        .map_err(|mut error| {
            error.path = "placement";
            error
        })?;

    let relative_to = parse_reference_id(
        object
            .get("relativeTo")
            .ok_or_else(|| {
                CompactArgumentError::new(
                    "placement.relativeTo",
                    "missing required field placement.relativeTo",
                    RELATIVE_GUIDANCE,
                )
            })?,
        "placement.relativeTo",
        RELATIVE_GUIDANCE,
    )?;

    let face_from_face = match object.get("face") {
        None | Some(Value::Null) => None,
        Some(value) => Some(parse_face(value)?),
    };
    let face_from_side = match object.get("side") {
        None | Some(Value::Null) => None,
        Some(value) => Some(parse_side(value)?.to_owned()),
    };
    if face_from_face.is_some() && face_from_side.is_some() {
        return Err(CompactArgumentError::new(
            "placement",
            "placement must not supply both face and side",
            OVERCONSTRAINED_GUIDANCE,
        ));
    }
    let face = face_from_face.or(face_from_side);

    let normal_axis = face.as_deref().and_then(face_normal_axis);
    let align = match object.get("align") {
        Some(value) => {
            let axes = parse_align(value)?;
            if let Some(axis) = normal_axis {
                if axes.contains(&axis) {
                    return Err(CompactArgumentError::new(
                        "placement.align",
                        "placement cannot align on the face normal axis",
                        OVERCONSTRAINED_GUIDANCE,
                    ));
                }
            }
            axes
        }
        None => match (face.as_ref(), normal_axis) {
            (Some(_), Some(axis)) => lateral_axes(axis),
            _ if face.is_some() => Vec::new(),
            _ => {
                return Err(CompactArgumentError::new(
                    "placement",
                    "placement without a face requires align",
                    PLACEMENT_GUIDANCE,
                ));
            }
        },
    };

    if face.is_none() && align.is_empty() {
        return Err(CompactArgumentError::new(
            "placement",
            "placement must choose a face, a side or at least one align axis",
            PLACEMENT_GUIDANCE,
        ));
    }

    let gap = match object.get("gap") {
        None | Some(Value::Null) => None,
        Some(value) => {
            if face.is_none() {
                return Err(CompactArgumentError::new(
                    "placement.gap",
                    "placement.gap requires a face or side",
                    GAP_GUIDANCE,
                ));
            }
            let gap = parse_finite_number(value, "placement.gap", "placement.gap", GAP_GUIDANCE)?;
            if gap < 0.0 {
                return Err(CompactArgumentError::new(
                    "placement.gap",
                    "placement.gap must be greater than or equal to 0",
                    GAP_GUIDANCE,
                ));
            }
            Some(gap)
        }
    };

    let axis = match object.get("axis") {
        None | Some(Value::Null) => None,
        Some(value) => {
            if face.is_none() {
                return Err(CompactArgumentError::new(
                    "placement.axis",
                    "placement.axis requires a face or side",
                    AXIS_GUIDANCE,
                ));
            }
            let axis = parse_vec3(value, "placement.axis", "placement.axis", AXIS_GUIDANCE)?;
            let length = (axis[0] * axis[0] + axis[1] * axis[1] + axis[2] * axis[2]).sqrt();
            if !length.is_finite() || length <= 0.0 {
                return Err(CompactArgumentError::new(
                    "placement.axis",
                    "placement.axis must have nonzero length",
                    AXIS_GUIDANCE,
                ));
            }
            Some(axis)
        }
    };

    Ok(Placement {
        relative_to,
        face,
        gap,
        axis,
        align,
    })
}

/// Compile one placement into native placement commands that move `node_id`
/// relative to the validated target. `create_part` appends these after
/// `add-part` and `set-dimensions`, so the new stable id resolves in the same
/// atomic batch.
pub(crate) fn placement_commands(node_id: &str, placement: &Placement) -> Vec<Value> {
    let mut commands = Vec::new();
    if let Some(face) = &placement.face {
        let mut command = Map::new();
        command.insert("type".to_owned(), json!("place-on-face"));
        command.insert("nodeId".to_owned(), json!(node_id));
        command.insert(
            "faceRef".to_owned(),
            json!({ "partId": placement.relative_to, "name": face }),
        );
        if let Some(gap) = placement.gap {
            command.insert("gap".to_owned(), json!(gap));
        }
        if let Some(axis) = placement.axis {
            command.insert("axis".to_owned(), vec3_value(axis));
        }
        commands.push(Value::Object(command));
    }
    for axis in &placement.align {
        commands.push(json!({
            "type": "align-parts",
            "partIds": [node_id, placement.relative_to],
            "anchorId": placement.relative_to,
            "axis": axis,
        }));
    }
    commands
}

pub(crate) fn compile_assemble(
    arguments: &Map<String, Value>,
) -> Result<Value, CompactArgumentError> {
    reject_unknown_fields(arguments, &ALLOWED_FIELDS, "assemble", FIELDS_GUIDANCE)?;

    let base_revision = parse_safe_revision(
        arguments
            .get("baseRevision")
            .ok_or_else(|| {
                CompactArgumentError::new(
                    "baseRevision",
                    "missing required field baseRevision",
                    REVISION_GUIDANCE,
                )
            })?,
        "baseRevision",
        REVISION_GUIDANCE,
    )?;

    let part_id = parse_reference_id(
        arguments
            .get("partId")
            .ok_or_else(|| {
                CompactArgumentError::new(
                    "partId",
                    "missing required field partId",
                    ID_GUIDANCE,
                )
            })?,
        "partId",
        ID_GUIDANCE,
    )?;

    let placement_value = arguments.get("placement").ok_or_else(|| {
        CompactArgumentError::new(
            "placement",
            "missing required field placement",
            PLACEMENT_GUIDANCE,
        )
    })?;
    let placement = parse_placement(placement_value)?;
    let commands = placement_commands(&part_id, &placement);
    Ok(build_edit_batch(base_revision, commands))
}
