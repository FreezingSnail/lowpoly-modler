//! Compact placement adaptation shared by `create_part` and the compact-only
//! `assemble` tool. One bounded placement record compiles to native
//! `place-on-face` plus `align-parts` commands, resolved by the editor
//! planner inside the same atomic transaction as creation. Native validation,
//! locks, keys, face references, budgets and Undo stay authoritative.

use serde_json::{json, Map, Value};

use crate::compact_adapter::{
    build_compact_edit_batch, build_edit_batch, mirror_group_command, mirror_part_command,
    parse_axis, parse_boolean, parse_color, parse_finite_number, parse_name,
    parse_positive_length, parse_reference_id, parse_safe_revision, parse_stable_id, parse_vec3,
    reject_unknown_fields, vec3_value, CompactArgumentError,
};

const LEGACY_FIELDS: [&str; 3] = ["baseRevision", "partId", "placement"];
const ALLOWED_FIELDS: [&str; 18] = [
    "baseRevision",
    "mode",
    "partId",
    "groupId",
    "nodeId",
    "placement",
    "parentGroupId",
    "offset",
    "preserveWorld",
    "from",
    "to",
    "axis",
    "primitive",
    "size",
    "segments",
    "idPrefix",
    "name",
    "color",
];
const PLACEMENT_MODE_FIELDS: [&str; 4] = ["baseRevision", "mode", "partId", "placement"];
const ATTACH_FIELDS: [&str; 6] = [
    "baseRevision",
    "mode",
    "nodeId",
    "parentGroupId",
    "offset",
    "preserveWorld",
];
const FIT_FIELDS: [&str; 6] = ["baseRevision", "mode", "partId", "from", "to", "axis"];
const CONNECT_FIELDS: [&str; 11] = [
    "baseRevision",
    "mode",
    "partId",
    "primitive",
    "from",
    "to",
    "size",
    "segments",
    "parentGroupId",
    "name",
    "color",
];
const MIRROR_FIELDS: [&str; 7] = [
    "baseRevision",
    "mode",
    "partId",
    "groupId",
    "axis",
    "idPrefix",
    "name",
];
const PLACEMENT_FIELDS: [&str; 6] = [
    "relativeTo",
    "face",
    "side",
    "align",
    "gap",
    "axis",
];

const FIELDS_GUIDANCE: &str =
    "Allowed placement fields: baseRevision, partId, placement; other modes use mode with their own fields.";
const MODE_GUIDANCE: &str =
    "mode selects one atomic native operation: placement (default when placement is supplied), attach (reparent without jump), fit (stretch a centered part between world endpoints), connect (new box/cylinder strut between world endpoints) or mirror (copy part/group across a parent-local axis plane).";
const REVISION_GUIDANCE: &str =
    "Use the nonnegative integer revision from inspect_scene; stale revisions reject unchanged. Example: {\"baseRevision\":0}.";
const ID_GUIDANCE: &str = "Use an existing stored part id from inspect_scene. Example: \"cap-1\".";
const NODE_GUIDANCE: &str =
    "nodeId must be an existing stored part or group id from inspect_scene.";
const PARENT_GUIDANCE: &str =
    "parentGroupId must be an existing stored group id from inspect_scene (a part id rejects natively).";
const ATTACH_GUIDANCE: &str =
    "attach reparents nodeId under parentGroupId in one undoable batch. With no offset and preserveWorld true (default) it uses placement-preserving native reparent so the child keeps its world placement without a jump. Pass offset as the child pivot in the new parent frame to use native attach-to-node; preserveWorld defaults true (keep world rotation/scale) and false keeps local rotation/scale verbatim.";
const OFFSET_GUIDANCE: &str =
    "offset is an exact {x,y,z} finite parent-local pivot position in meters.";
const PRESERVE_GUIDANCE: &str =
    "preserveWorld is a boolean: true (default) keeps the child world rotation and scale; false keeps local rotation and scale.";
const SPAN_GUIDANCE: &str =
    "from and to must be exact finite {x,y,z} world endpoints and must differ (a coincident span rejects before forwarding).";
const FIT_AXIS_GUIDANCE: &str =
    "axis selects a canonical axis: for fit use x, y, z, -x, -y or -z; for mirror use x, y or z.";
const PRIMITIVE_GUIDANCE: &str = "primitive must be box or cylinder for connect.";
const SIZE_GUIDANCE: &str =
    "size is the finite transverse width in meters greater than 0.";
const SEGMENTS_GUIDANCE: &str =
    "segments is optional and allowed only on cylinder struts: 8, 16 or 32.";
const MIRROR_GUIDANCE: &str =
    "mirror duplicates a part or group across a parent-local axis plane through the parent origin, with correct reversed winding. Provide exactly one of partId or groupId, axis x/y/z and stable idPrefix. Generated ids are `${idPrefix}-${sourceId}`; the prefix is never created. Optional name names the mirrored root group or part. Reversed winding and fresh independent geometry are native.";
const PREFIX_GUIDANCE: &str =
    "idPrefix is a stable id base (1-128 characters: letter or digit then letters, digits, dot, underscore or hyphen); generated ids are `${idPrefix}-${sourceId}` and reject on collisions or over-length natively.";
const GROUP_GUIDANCE: &str =
    "groupId must be an existing stored group id from inspect_scene; provide exactly one of partId or groupId.";
const SEGMENTS_BOX_GUIDANCE: &str =
    "segments is only supported for cylinder connect primitives.";
const STABLE_ID_GUIDANCE: &str =
    "partId is a stable id of 1-128 characters: a letter or digit followed by letters, digits, dot, underscore or hyphen.";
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

fn missing(path: &'static str, guidance: &'static str) -> CompactArgumentError {
    CompactArgumentError::new(path, format!("missing required field {path}"), guidance)
}

fn reject_unused_field(
    arguments: &Map<String, Value>,
    mode: &str,
    field: &'static str,
) -> Result<(), CompactArgumentError> {
    if arguments.contains_key(field) {
        return Err(CompactArgumentError::new(
            field,
            format!("{field} is not used by {mode} assemble"),
            FIELDS_GUIDANCE,
        ));
    }
    Ok(())
}

fn reject_fields_outside(
    arguments: &Map<String, Value>,
    allowed: &[&str],
    mode: &str,
) -> Result<(), CompactArgumentError> {
    for field in ALLOWED_FIELDS {
        if !allowed.contains(&field) {
            reject_unused_field(arguments, mode, field)?;
        }
    }
    Ok(())
}

fn parse_revision(arguments: &Map<String, Value>) -> Result<u64, CompactArgumentError> {
    parse_safe_revision(
        arguments
            .get("baseRevision")
            .ok_or_else(|| missing("baseRevision", FIELDS_GUIDANCE))?,
        "baseRevision",
        REVISION_GUIDANCE,
    )
}

fn parse_placement_mode(
    arguments: &Map<String, Value>,
    base_revision: u64,
) -> Result<Value, CompactArgumentError> {
    let part_id = parse_reference_id(
        arguments
            .get("partId")
            .ok_or_else(|| missing("partId", ID_GUIDANCE))?,
        "partId",
        ID_GUIDANCE,
    )?;
    let placement_value = arguments
        .get("placement")
        .ok_or_else(|| missing("placement", PLACEMENT_GUIDANCE))?;
    let placement = parse_placement(placement_value)?;
    let commands = placement_commands(&part_id, &placement);
    Ok(build_edit_batch(base_revision, commands))
}

fn parse_attach_mode(
    arguments: &Map<String, Value>,
    base_revision: u64,
) -> Result<Value, CompactArgumentError> {
    let node_id = parse_reference_id(
        arguments
            .get("nodeId")
            .ok_or_else(|| missing("nodeId", NODE_GUIDANCE))?,
        "nodeId",
        NODE_GUIDANCE,
    )?;
    let parent_group_id = parse_reference_id(
        arguments
            .get("parentGroupId")
            .ok_or_else(|| missing("parentGroupId", PARENT_GUIDANCE))?,
        "parentGroupId",
        PARENT_GUIDANCE,
    )?;
    if node_id == parent_group_id {
        return Err(CompactArgumentError::new(
            "parentGroupId",
            "cannot attach a node to itself or its descendant",
            ATTACH_GUIDANCE,
        ));
    }
    let offset = match arguments.get("offset") {
        None | Some(Value::Null) => None,
        Some(value) => Some(parse_vec3(value, "offset", "offset", OFFSET_GUIDANCE)?),
    };
    let preserve_world = match arguments.get("preserveWorld") {
        None | Some(Value::Null) => None,
        Some(value) => Some(parse_boolean(
            value,
            "preserveWorld",
            "preserveWorld",
            PRESERVE_GUIDANCE,
        )?),
    };
    let placement_preserving = offset.is_none() && preserve_world != Some(false);
    let command = if placement_preserving {
        json!({
            "type": "reparent-node",
            "nodeId": node_id,
            "parentGroupId": parent_group_id,
        })
    } else {
        let mut command = Map::new();
        command.insert("type".to_owned(), json!("attach-to-node"));
        command.insert("nodeId".to_owned(), json!(node_id));
        command.insert("parentGroupId".to_owned(), json!(parent_group_id));
        if let Some(offset) = offset {
            command.insert("offset".to_owned(), vec3_value(offset));
        }
        if let Some(preserve_world) = preserve_world {
            command.insert("preserveWorld".to_owned(), json!(preserve_world));
        }
        Value::Object(command)
    };
    Ok(build_edit_batch(base_revision, vec![command]))
}

fn parse_world_span(
    arguments: &Map<String, Value>,
) -> Result<([f64; 3], [f64; 3]), CompactArgumentError> {
    let from = parse_vec3(
        arguments
            .get("from")
            .ok_or_else(|| missing("from", SPAN_GUIDANCE))?,
        "from",
        "from",
        SPAN_GUIDANCE,
    )?;
    let to = parse_vec3(
        arguments
            .get("to")
            .ok_or_else(|| missing("to", SPAN_GUIDANCE))?,
        "to",
        "to",
        SPAN_GUIDANCE,
    )?;
    let dx = to[0] - from[0];
    let dy = to[1] - from[1];
    let dz = to[2] - from[2];
    let distance = (dx * dx + dy * dy + dz * dz).sqrt();
    if !distance.is_finite() || !(distance > 1e-12) {
        return Err(CompactArgumentError::new(
            "to",
            "from and to must differ (degenerate span)",
            SPAN_GUIDANCE,
        ));
    }
    Ok((from, to))
}

fn parse_fit_axis(value: &Value) -> Result<[f64; 3], CompactArgumentError> {
    let Some(text) = value.as_str() else {
        return Err(CompactArgumentError::new(
            "axis",
            "axis must be a canonical part-local axis x, y, z, -x, -y or -z",
            FIT_AXIS_GUIDANCE,
        ));
    };
    match text {
        "x" => Ok([1.0, 0.0, 0.0]),
        "y" => Ok([0.0, 1.0, 0.0]),
        "z" => Ok([0.0, 0.0, 1.0]),
        "-x" => Ok([-1.0, 0.0, 0.0]),
        "-y" => Ok([0.0, -1.0, 0.0]),
        "-z" => Ok([0.0, 0.0, -1.0]),
        _ => Err(CompactArgumentError::new(
            "axis",
            "axis must be a canonical part-local axis x, y, z, -x, -y or -z",
            FIT_AXIS_GUIDANCE,
        )),
    }
}

fn parse_fit_mode(
    arguments: &Map<String, Value>,
    base_revision: u64,
) -> Result<Value, CompactArgumentError> {
    let part_id = parse_reference_id(
        arguments
            .get("partId")
            .ok_or_else(|| missing("partId", ID_GUIDANCE))?,
        "partId",
        ID_GUIDANCE,
    )?;
    let (from, to) = parse_world_span(arguments)?;
    let axis = parse_fit_axis(
        arguments
            .get("axis")
            .ok_or_else(|| missing("axis", AXIS_GUIDANCE))?,
    )?;
    Ok(build_edit_batch(
        base_revision,
        vec![json!({
            "type": "fit-between",
            "nodeId": part_id,
            "axis": vec3_value(axis),
            "from": vec3_value(from),
            "to": vec3_value(to),
        })],
    ))
}

fn parse_segments(
    arguments: &Map<String, Value>,
    primitive: &str,
) -> Result<Option<u64>, CompactArgumentError> {
    let Some(value) = arguments.get("segments") else {
        return Ok(None);
    };
    if primitive != "cylinder" {
        return Err(CompactArgumentError::new(
            "segments",
            "segments is only supported for cylinder connect primitives",
            SEGMENTS_BOX_GUIDANCE,
        ));
    }
    let valid = value
        .as_u64()
        .is_some_and(|segments| matches!(segments, 8 | 16 | 32));
    if !valid {
        return Err(CompactArgumentError::new(
            "segments",
            "segments must be 8, 16 or 32",
            SEGMENTS_GUIDANCE,
        ));
    }
    Ok(value.as_u64())
}

fn parse_connect_mode(
    arguments: &Map<String, Value>,
    base_revision: u64,
) -> Result<Value, CompactArgumentError> {
    let part_id = parse_stable_id(
        arguments
            .get("partId")
            .ok_or_else(|| missing("partId", STABLE_ID_GUIDANCE))?,
        "partId",
        STABLE_ID_GUIDANCE,
    )?;
    let Some(primitive_value) = arguments.get("primitive") else {
        return Err(missing("primitive", PRIMITIVE_GUIDANCE));
    };
    let primitive = match primitive_value.as_str() {
        Some("box") => "box",
        Some("cylinder") => "cylinder",
        _ => {
            return Err(CompactArgumentError::new(
                "primitive",
                "primitive must be box or cylinder",
                PRIMITIVE_GUIDANCE,
            ));
        }
    };
    let (from, to) = parse_world_span(arguments)?;
    let size = parse_positive_length(
        arguments
            .get("size")
            .ok_or_else(|| missing("size", SIZE_GUIDANCE))?,
        "size",
        "size",
        SIZE_GUIDANCE,
    )?;
    let segments = parse_segments(arguments, primitive)?;
    let parent_group_id = match arguments.get("parentGroupId") {
        None | Some(Value::Null) => None,
        Some(value) => Some(parse_reference_id(
            value,
            "parentGroupId",
            PARENT_GUIDANCE,
        )?),
    };
    let name = match arguments.get("name") {
        None | Some(Value::Null) => None,
        Some(value) => Some(parse_name(
            value,
            "name",
            "name must be nonblank and at most 120 code points.",
        )?),
    };
    let color = match arguments.get("color") {
        None | Some(Value::Null) => None,
        Some(value) => Some(parse_color(
            value,
            "color",
            "Use a hex string like \"#c8963c\" or four integer RGBA channels 0-255 like [200,150,60,255].",
        )?),
    };
    let mut command = Map::new();
    command.insert("type".to_owned(), json!("connect-points"));
    command.insert("primitive".to_owned(), json!(primitive));
    command.insert("partId".to_owned(), json!(part_id));
    command.insert("from".to_owned(), vec3_value(from));
    command.insert("to".to_owned(), vec3_value(to));
    command.insert("size".to_owned(), json!(size));
    if let Some(segments) = segments {
        command.insert("segments".to_owned(), json!(segments));
    }
    if let Some(parent_group_id) = parent_group_id {
        command.insert("parentGroupId".to_owned(), json!(parent_group_id));
    }
    if let Some(name) = name {
        command.insert("name".to_owned(), json!(name));
    }
    if let Some(color) = color {
        command.insert("baseColor".to_owned(), json!(color));
    }
    Ok(build_compact_edit_batch(
        base_revision,
        vec![Value::Object(command)],
    ))
}

fn parse_mirror_mode(
    arguments: &Map<String, Value>,
    base_revision: u64,
) -> Result<Value, CompactArgumentError> {
    let part_id = match arguments.get("partId") {
        Some(value) => Some(parse_reference_id(value, "partId", ID_GUIDANCE)?),
        None => None,
    };
    let group_id = match arguments.get("groupId") {
        Some(value) => Some(parse_reference_id(value, "groupId", GROUP_GUIDANCE)?),
        None => None,
    };
    if part_id.is_some() && group_id.is_some() {
        return Err(CompactArgumentError::new(
            "groupId",
            "provide exactly one of partId or groupId",
            MIRROR_GUIDANCE,
        ));
    }
    if part_id.is_none() && group_id.is_none() {
        return Err(missing("partId", MIRROR_GUIDANCE));
    }
    let axis = parse_axis(
        arguments
            .get("axis")
            .ok_or_else(|| missing("axis", AXIS_GUIDANCE))?,
        "axis",
        AXIS_GUIDANCE,
    )?;
    let id_prefix = parse_stable_id(
        arguments
            .get("idPrefix")
            .ok_or_else(|| missing("idPrefix", PREFIX_GUIDANCE))?,
        "idPrefix",
        PREFIX_GUIDANCE,
    )?;
    let name = match arguments.get("name") {
        None | Some(Value::Null) => None,
        Some(value) => Some(parse_name(
            value,
            "name",
            "name must be nonblank and at most 120 code points.",
        )?),
    };
    let command = if let Some(group_id) = group_id {
        mirror_group_command(&group_id, axis, &id_prefix, name.as_deref())
    } else if let Some(part_id) = part_id {
        mirror_part_command(&part_id, axis, &id_prefix, name.as_deref())
    } else {
        unreachable!("mirror source checked above");
    };
    Ok(build_compact_edit_batch(base_revision, vec![command]))
}

pub(crate) fn compile_assemble(
    arguments: &Map<String, Value>,
) -> Result<Value, CompactArgumentError> {
    // Legacy placement calls omit `mode`; preserve their exact validation and
    // forwarding shape (no compact result), while explicit modes are strict.
    if !arguments.contains_key("mode") {
        reject_unknown_fields(arguments, &LEGACY_FIELDS, "assemble", FIELDS_GUIDANCE)?;
        let base_revision = parse_revision(arguments)?;
        return parse_placement_mode(arguments, base_revision);
    }

    reject_unknown_fields(arguments, &ALLOWED_FIELDS, "assemble", FIELDS_GUIDANCE)?;
    let Some(mode_value) = arguments.get("mode") else {
        unreachable!("mode presence checked above");
    };
    let Some(mode) = mode_value.as_str() else {
        return Err(CompactArgumentError::new(
            "mode",
            "mode must be one of placement, attach, fit, connect, mirror",
            MODE_GUIDANCE,
        ));
    };
    if !matches!(mode, "placement" | "attach" | "fit" | "connect" | "mirror") {
        return Err(CompactArgumentError::new(
            "mode",
            "mode must be one of placement, attach, fit, connect, mirror",
            MODE_GUIDANCE,
        ));
    }
    let allowed: &[&str] = match mode {
        "placement" => &PLACEMENT_MODE_FIELDS,
        "attach" => &ATTACH_FIELDS,
        "fit" => &FIT_FIELDS,
        "connect" => &CONNECT_FIELDS,
        "mirror" => &MIRROR_FIELDS,
        _ => unreachable!("mode checked above"),
    };
    reject_fields_outside(arguments, allowed, mode)?;
    let base_revision = parse_revision(arguments)?;
    match mode {
        "placement" => parse_placement_mode(arguments, base_revision),
        "attach" => parse_attach_mode(arguments, base_revision),
        "fit" => parse_fit_mode(arguments, base_revision),
        "connect" => parse_connect_mode(arguments, base_revision),
        "mirror" => parse_mirror_mode(arguments, base_revision),
        _ => unreachable!("mode checked above"),
    }
}
