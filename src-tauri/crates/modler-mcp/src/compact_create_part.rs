//! Compact `create_part` adapter: one bounded request compiles to a native
//! `add-part` plus `set-dimensions` EditBatch. Validation before forwarding
//! only rejects unsafe request shapes with fixed guidance; transport.apply
//! forwards the canonical batch so the native planner remains authoritative.

use serde_json::{json, Map, Value};

use crate::compact_adapter::{
    build_edit_batch, euler_degrees_to_quaternion, parse_color, parse_name,
    parse_positive_length, parse_reference_id, parse_rotation_order, parse_safe_revision,
    parse_stable_id, parse_vec3, quaternion_value, reject_unknown_fields, vec3_value,
    CompactArgumentError,
};
use crate::compact_assemble::{parse_placement, placement_commands, PLACEMENT_GUIDANCE};

pub(crate) const PRIMITIVE_KINDS: [&str; 9] = [
    "box",
    "chamfered-box",
    "plane",
    "cylinder",
    "tube",
    "sphere",
    "wedge",
    "pyramid",
    "car-body",
];

const ALLOWED_FIELDS: [&str; 11] = [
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
];

const FIELDS_GUIDANCE: &str = "Allowed fields: baseRevision, partId, primitive, dimensions, position, parentGroupId, rotationDegrees, rotationOrder, color, name, placement.";
const REVISION_GUIDANCE: &str =
    "Use the nonnegative integer revision from inspect_scene; stale revisions reject unchanged. Example: {\"baseRevision\":0}.";
const ID_GUIDANCE: &str = "Use a stable id of 1-128 characters: a letter or digit followed by letters, digits, dot, underscore or hyphen. Example: \"crate-1\".";
const PRIMITIVE_GUIDANCE: &str =
    "Allowed primitives: box, chamfered-box, plane, cylinder, tube, sphere, wedge, pyramid, car-body.";
const DIMENSIONS_GUIDANCE: &str = "dimensions are actual local lengths in meters; provide at least one of x, y, z as a finite number greater than 0. Example: {\"dimensions\":{\"x\":2,\"y\":1,\"z\":1}}.";
const FLAT_AXIS_GUIDANCE: &str = "That primitive has zero native extent on the requested axis. Omit that axis (plane is flat on Y) or choose a primitive with nonzero native extent on it.";
const POSITION_GUIDANCE: &str =
    "position is a parent-local pivot in meters: {\"x\":0,\"y\":0,\"z\":0}. Omit it for the origin.";
const PARENT_GUIDANCE: &str =
    "parentGroupId must be a nonblank existing group id from inspect_scene; omit it for the scene root.";
const ROTATION_GUIDANCE: &str = "rotationDegrees is an exact {\"x\":deg,\"y\":deg,\"z\":deg} record of finite numbers; rotationOrder is required with it: XYZ, XZY, YXZ, YZX, ZXY or ZYX.";
const ORDER_GUIDANCE: &str =
    "rotationOrder is required when rotationDegrees is provided; allowed values: XYZ, XZY, YXZ, YZX, ZXY, ZYX.";
const COLOR_GUIDANCE: &str =
    "Use a hex string like \"#c8963c\" or four integer RGBA channels 0-255 like [200,150,60,255].";
const NAME_GUIDANCE: &str = "name must be nonblank and at most 120 code points.";

fn missing(path: &'static str, guidance: &'static str) -> CompactArgumentError {
    CompactArgumentError::new(path, format!("missing required field {path}"), guidance)
}

fn native_extents(primitive: &str) -> Option<[f64; 3]> {
    let vertices = crate::reference_primitive_vertices(primitive);
    if vertices.is_empty() {
        return None;
    }
    let mut min = [f64::INFINITY; 3];
    let mut max = [f64::NEG_INFINITY; 3];
    for vertex in vertices {
        for (axis, value) in vertex.iter().enumerate() {
            min[axis] = min[axis].min(*value);
            max[axis] = max[axis].max(*value);
        }
    }
    Some([
        (max[0] - min[0]).max(0.0),
        (max[1] - min[1]).max(0.0),
        (max[2] - min[2]).max(0.0),
    ])
}

struct Dimensions {
    x: Option<f64>,
    y: Option<f64>,
    z: Option<f64>,
}

impl Dimensions {
    fn to_value(&self) -> Value {
        let mut map = Map::new();
        if let Some(value) = self.x {
            map.insert("x".to_owned(), json!(value));
        }
        if let Some(value) = self.y {
            map.insert("y".to_owned(), json!(value));
        }
        if let Some(value) = self.z {
            map.insert("z".to_owned(), json!(value));
        }
        Value::Object(map)
    }
}

fn parse_dimensions(
    value: &Value,
    native: [f64; 3],
) -> Result<Dimensions, CompactArgumentError> {
    let Some(object) = value.as_object() else {
        return Err(CompactArgumentError::new(
            "dimensions",
            "dimensions must be an object with at least one of x, y, z",
            DIMENSIONS_GUIDANCE,
        ));
    };
    for key in object.keys() {
        if !matches!(key.as_str(), "x" | "y" | "z") {
            return Err(CompactArgumentError::new(
                "dimensions",
                "dimensions accepts only x, y and z",
                DIMENSIONS_GUIDANCE,
            ));
        }
    }
    if object.is_empty() {
        return Err(CompactArgumentError::new(
            "dimensions",
            "dimensions must provide at least one axis",
            DIMENSIONS_GUIDANCE,
        ));
    }
    let parse_axis = |axis: &'static str, native_extent: f64, path: &'static str| {
        let Some(entry) = object.get(axis) else {
            return Ok(None);
        };
        if native_extent <= 0.0 {
            return Err(CompactArgumentError::new(
                path,
                format!("dimensions.{axis} cannot size a zero-native-extent axis"),
                FLAT_AXIS_GUIDANCE,
            ));
        }
        let length = parse_positive_length(
            entry,
            path,
            &format!("dimensions.{axis}"),
            DIMENSIONS_GUIDANCE,
        )?;
        Ok(Some(length))
    };
    let x = parse_axis("x", native[0], "dimensions.x")?;
    let y = parse_axis("y", native[1], "dimensions.y")?;
    let z = parse_axis("z", native[2], "dimensions.z")?;
    Ok(Dimensions { x, y, z })
}

pub(crate) fn compile_create_part(
    arguments: &Map<String, Value>,
) -> Result<Value, CompactArgumentError> {
    reject_unknown_fields(arguments, &ALLOWED_FIELDS, "create_part", FIELDS_GUIDANCE)?;

    let base_revision = parse_safe_revision(
        arguments
            .get("baseRevision")
            .ok_or_else(|| missing("baseRevision", FIELDS_GUIDANCE))?,
        "baseRevision",
        REVISION_GUIDANCE,
    )?;

    let part_id = parse_stable_id(
        arguments
            .get("partId")
            .ok_or_else(|| missing("partId", ID_GUIDANCE))?,
        "partId",
        ID_GUIDANCE,
    )?;

    let primitive_value = arguments
        .get("primitive")
        .ok_or_else(|| missing("primitive", PRIMITIVE_GUIDANCE))?;
    let Some(primitive) = primitive_value.as_str() else {
        return Err(CompactArgumentError::new(
            "primitive",
            "primitive must be one of the native primitive kinds",
            PRIMITIVE_GUIDANCE,
        ));
    };
    if !PRIMITIVE_KINDS.contains(&primitive) {
        return Err(CompactArgumentError::new(
            "primitive",
            "primitive must be one of the native primitive kinds",
            PRIMITIVE_GUIDANCE,
        ));
    }
    let native = native_extents(primitive).ok_or_else(|| {
        CompactArgumentError::new(
            "primitive",
            "primitive must be one of the native primitive kinds",
            PRIMITIVE_GUIDANCE,
        )
    })?;

    let dimensions = parse_dimensions(
        arguments
            .get("dimensions")
            .ok_or_else(|| missing("dimensions", DIMENSIONS_GUIDANCE))?,
        native,
    )?;

    let position_provided = arguments.contains_key("position");
    let position = match arguments.get("position") {
        Some(value) => parse_vec3(value, "position", "position", POSITION_GUIDANCE)?,
        None => [0.0, 0.0, 0.0],
    };

    let parent_group_id = match arguments.get("parentGroupId") {
        None | Some(Value::Null) => None,
        Some(value) => Some(parse_reference_id(
            value,
            "parentGroupId",
            PARENT_GUIDANCE,
        )?),
    };

    let rotation = match (
        arguments.get("rotationDegrees"),
        arguments.get("rotationOrder"),
    ) {
        (None, None) => None,
        (Some(_), None) => {
            return Err(CompactArgumentError::new(
                "rotationOrder",
                "rotationOrder is required when rotationDegrees is provided",
                ORDER_GUIDANCE,
            ));
        }
        (None, Some(_)) => {
            return Err(CompactArgumentError::new(
                "rotationOrder",
                "rotationOrder requires rotationDegrees",
                ORDER_GUIDANCE,
            ));
        }
        (Some(degrees_value), Some(order_value)) => {
            let degrees = parse_vec3(
                degrees_value,
                "rotationDegrees",
                "rotationDegrees",
                ROTATION_GUIDANCE,
            )?;
            let order = parse_rotation_order(order_value, "rotationOrder", ORDER_GUIDANCE)?;
            let quaternion = euler_degrees_to_quaternion(
                degrees,
                order,
                "rotationDegrees",
                ROTATION_GUIDANCE,
            )?;
            Some(quaternion)
        }
    };

    let base_color = match arguments.get("color") {
        Some(value) => Some(parse_color(value, "color", COLOR_GUIDANCE)?),
        None => None,
    };
    let name = match arguments.get("name") {
        Some(value) => Some(parse_name(value, "name", NAME_GUIDANCE)?),
        None => None,
    };
    let placement = match arguments.get("placement") {
        None | Some(Value::Null) => None,
        Some(value) => Some(parse_placement(value)?),
    };
    if let Some(placement) = &placement {
        if position_provided {
            return Err(CompactArgumentError::new(
                "placement",
                "placement cannot be combined with an explicit position",
                PLACEMENT_GUIDANCE,
            ));
        }
        if placement.has_face() && arguments.contains_key("rotationDegrees") {
            return Err(CompactArgumentError::new(
                "placement",
                "face placement cannot be combined with explicit rotationDegrees",
                PLACEMENT_GUIDANCE,
            ));
        }
    }

    let mut add_part = Map::new();
    add_part.insert("type".to_owned(), json!("add-part"));
    add_part.insert("primitive".to_owned(), json!(primitive));
    add_part.insert("position".to_owned(), vec3_value(position));
    add_part.insert("partId".to_owned(), json!(part_id));
    if let Some(quaternion) = rotation {
        add_part.insert("rotation".to_owned(), quaternion_value(quaternion));
    }
    if let Some(name) = name {
        add_part.insert("name".to_owned(), json!(name));
    }
    if let Some(color) = base_color {
        add_part.insert("baseColor".to_owned(), json!(color));
    }
    if let Some(parent_group_id) = parent_group_id {
        add_part.insert("parentGroupId".to_owned(), json!(parent_group_id));
    }

    let mut set_dimensions = Map::new();
    set_dimensions.insert("type".to_owned(), json!("set-dimensions"));
    set_dimensions.insert("partId".to_owned(), json!(part_id));
    set_dimensions.insert("dimensions".to_owned(), dimensions.to_value());

    let mut commands = vec![
        Value::Object(add_part),
        Value::Object(set_dimensions),
    ];
    if let Some(placement) = &placement {
        commands.extend(placement_commands(&part_id, placement));
    }

    Ok(build_edit_batch(base_revision, commands))
}
