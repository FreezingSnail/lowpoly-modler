//! Shared bounded argument parsing for compact-only write adapters.
//!
//! Compact tools validate their small request shape before compiling native
//! EditBatch commands. Errors carry bounded, fixed guidance and never echo
//! caller input; the native editor remains authoritative for revision pins,
//! duplicate ids, locks, budgets, issue paths, atomic commit and Undo.

use serde_json::{json, Map, Value};

pub(crate) const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
pub(crate) const MAX_STABLE_ID_LEN: usize = 128;
pub(crate) const MAX_REFERENCE_ID_LEN: usize = 512;
pub(crate) const MAX_NAME_CODE_POINTS: usize = 120;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct CompactArgumentError {
    pub message: String,
    pub path: &'static str,
    pub guidance: String,
}

impl CompactArgumentError {
    pub(crate) fn new(
        path: &'static str,
        message: impl Into<String>,
        guidance: impl Into<String>,
    ) -> Self {
        Self {
            message: message.into(),
            path,
            guidance: guidance.into(),
        }
    }
}

pub(crate) fn reject_unknown_fields(
    arguments: &Map<String, Value>,
    allowed: &[&str],
    tool: &'static str,
    guidance: &'static str,
) -> Result<(), CompactArgumentError> {
    for key in arguments.keys() {
        if !allowed.iter().any(|field| field == key) {
            return Err(CompactArgumentError::new(
                "arguments",
                format!("{tool} received an unknown field; only documented fields are accepted"),
                guidance,
            ));
        }
    }
    Ok(())
}

pub(crate) fn parse_safe_revision(
    value: &Value,
    path: &'static str,
    guidance: &'static str,
) -> Result<u64, CompactArgumentError> {
    let Some(number) = value.as_u64() else {
        return Err(CompactArgumentError::new(
            path,
            "baseRevision must be a nonnegative safe integer",
            guidance,
        ));
    };
    if number > MAX_SAFE_INTEGER {
        return Err(CompactArgumentError::new(
            path,
            "baseRevision must be a nonnegative safe integer",
            guidance,
        ));
    }
    Ok(number)
}

pub(crate) fn parse_stable_id(
    value: &Value,
    path: &'static str,
    guidance: &'static str,
) -> Result<String, CompactArgumentError> {
    let Some(text) = value.as_str() else {
        return Err(CompactArgumentError::new(
            path,
            "id must be a stable-id string",
            guidance,
        ));
    };
    let valid = !text.is_empty()
        && text.len() <= MAX_STABLE_ID_LEN
        && text
            .as_bytes()
            .first()
            .is_some_and(|byte| byte.is_ascii_alphanumeric())
        && text
            .as_bytes()
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'));
    if !valid {
        return Err(CompactArgumentError::new(
            path,
            "id must use the stable-id grammar",
            guidance,
        ));
    }
    Ok(text.to_owned())
}

pub(crate) fn parse_reference_id(
    value: &Value,
    path: &'static str,
    guidance: &'static str,
) -> Result<String, CompactArgumentError> {
    let Some(text) = value.as_str() else {
        return Err(CompactArgumentError::new(
            path,
            "id must be a nonblank stored id string",
            guidance,
        ));
    };
    if text.trim().is_empty()
        || text.len() > MAX_REFERENCE_ID_LEN
        || text.chars().any(char::is_control)
    {
        return Err(CompactArgumentError::new(
            path,
            "id must be a nonblank stored id string",
            guidance,
        ));
    }
    Ok(text.to_owned())
}

pub(crate) fn parse_name(
    value: &Value,
    path: &'static str,
    guidance: &'static str,
) -> Result<String, CompactArgumentError> {
    let Some(text) = value.as_str() else {
        return Err(CompactArgumentError::new(
            path,
            "name must be a nonblank string",
            guidance,
        ));
    };
    if text.trim().is_empty() || text.chars().count() > MAX_NAME_CODE_POINTS {
        return Err(CompactArgumentError::new(
            path,
            "name must be nonblank and at most 120 code points",
            guidance,
        ));
    }
    Ok(text.to_owned())
}

pub(crate) fn parse_finite_number(
    value: &Value,
    path: &'static str,
    what: &str,
    guidance: &'static str,
) -> Result<f64, CompactArgumentError> {
    let Some(number) = value.as_f64() else {
        return Err(CompactArgumentError::new(
            path,
            format!("{what} must be a finite number"),
            guidance,
        ));
    };
    if !number.is_finite() {
        return Err(CompactArgumentError::new(
            path,
            format!("{what} must be a finite number"),
            guidance,
        ));
    }
    Ok(number)
}

pub(crate) fn parse_vec3(
    value: &Value,
    path: &'static str,
    what: &'static str,
    guidance: &'static str,
) -> Result<[f64; 3], CompactArgumentError> {
    let Some(object) = value.as_object() else {
        return Err(CompactArgumentError::new(
            path,
            format!("{what} must be an exact {{x,y,z}} record of finite numbers"),
            guidance,
        ));
    };
    if object.len() != 3
        || !object.contains_key("x")
        || !object.contains_key("y")
        || !object.contains_key("z")
    {
        return Err(CompactArgumentError::new(
            path,
            format!("{what} must be an exact {{x,y,z}} record of finite numbers"),
            guidance,
        ));
    }
    let mut result = [0.0; 3];
    for (axis, slot) in ["x", "y", "z"].iter().zip(result.iter_mut()) {
        *slot = parse_finite_number(&object[*axis], path, what, guidance)?;
    }
    Ok(result)
}

pub(crate) fn parse_positive_length(
    value: &Value,
    path: &'static str,
    what: &str,
    guidance: &'static str,
) -> Result<f64, CompactArgumentError> {
    let number = parse_finite_number(value, path, what, guidance)?;
    if number <= 0.0 {
        return Err(CompactArgumentError::new(
            path,
            format!("{what} must be greater than 0"),
            guidance,
        ));
    }
    Ok(number)
}

pub(crate) fn vec3_value(values: [f64; 3]) -> Value {
    json!({ "x": values[0], "y": values[1], "z": values[2] })
}

pub(crate) fn quaternion_value(values: [f64; 4]) -> Value {
    json!({ "x": values[0], "y": values[1], "z": values[2], "w": values[3] })
}

pub(crate) fn parse_axis(
    value: &Value,
    path: &'static str,
    guidance: &'static str,
) -> Result<&'static str, CompactArgumentError> {
    let Some(text) = value.as_str() else {
        return Err(CompactArgumentError::new(
            path,
            "axis must be one of x, y, z",
            guidance,
        ));
    };
    match text {
        "x" => Ok("x"),
        "y" => Ok("y"),
        "z" => Ok("z"),
        _ => Err(CompactArgumentError::new(
            path,
            "axis must be one of x, y, z",
            guidance,
        )),
    }
}

pub(crate) fn parse_boolean(
    value: &Value,
    path: &'static str,
    what: &str,
    guidance: &'static str,
) -> Result<bool, CompactArgumentError> {
    let Some(flag) = value.as_bool() else {
        return Err(CompactArgumentError::new(
            path,
            format!("{what} must be a boolean"),
            guidance,
        ));
    };
    Ok(flag)
}

pub(crate) fn parse_rotation_order(
    value: &Value,
    path: &'static str,
    guidance: &'static str,
) -> Result<&'static str, CompactArgumentError> {
    let Some(text) = value.as_str() else {
        return Err(CompactArgumentError::new(
            path,
            "rotationOrder must be one of XYZ, XZY, YXZ, YZX, ZXY, ZYX",
            guidance,
        ));
    };
    match text {
        "XYZ" => Ok("XYZ"),
        "XZY" => Ok("XZY"),
        "YXZ" => Ok("YXZ"),
        "YZX" => Ok("YZX"),
        "ZXY" => Ok("ZXY"),
        "ZYX" => Ok("ZYX"),
        _ => Err(CompactArgumentError::new(
            path,
            "rotationOrder must be one of XYZ, XZY, YXZ, YZX, ZXY, ZYX",
            guidance,
        )),
    }
}

/// Convert explicit Euler degrees and order to an XYZW quaternion using the
/// editor's fixed Three.js Euler convention (XYZ = qx * qy * qz).
pub(crate) fn euler_degrees_to_quaternion(
    degrees: [f64; 3],
    order: &str,
    path: &'static str,
    guidance: &'static str,
) -> Result<[f64; 4], CompactArgumentError> {
    let half_x = degrees[0].to_radians() / 2.0;
    let half_y = degrees[1].to_radians() / 2.0;
    let half_z = degrees[2].to_radians() / 2.0;
    let (s1, c1) = (half_x.sin(), half_x.cos());
    let (s2, c2) = (half_y.sin(), half_y.cos());
    let (s3, c3) = (half_z.sin(), half_z.cos());
    let [x, y, z, w] = match order {
        "XYZ" => [
            s1 * c2 * c3 + c1 * s2 * s3,
            c1 * s2 * c3 - s1 * c2 * s3,
            c1 * c2 * s3 + s1 * s2 * c3,
            c1 * c2 * c3 - s1 * s2 * s3,
        ],
        "YXZ" => [
            s1 * c2 * c3 + c1 * s2 * s3,
            c1 * s2 * c3 - s1 * c2 * s3,
            c1 * c2 * s3 - s1 * s2 * c3,
            c1 * c2 * c3 + s1 * s2 * s3,
        ],
        "ZXY" => [
            s1 * c2 * c3 - c1 * s2 * s3,
            c1 * s2 * c3 + s1 * c2 * s3,
            c1 * c2 * s3 + s1 * s2 * c3,
            c1 * c2 * c3 - s1 * s2 * s3,
        ],
        "ZYX" => [
            s1 * c2 * c3 - c1 * s2 * s3,
            c1 * s2 * c3 + s1 * c2 * s3,
            c1 * c2 * s3 - s1 * s2 * c3,
            c1 * c2 * c3 + s1 * s2 * s3,
        ],
        "YZX" => [
            s1 * c2 * c3 + c1 * s2 * s3,
            c1 * s2 * c3 + s1 * c2 * s3,
            c1 * c2 * s3 - s1 * s2 * c3,
            c1 * c2 * c3 - s1 * s2 * s3,
        ],
        "XZY" => [
            s1 * c2 * c3 - c1 * s2 * s3,
            c1 * s2 * c3 - s1 * c2 * s3,
            c1 * c2 * s3 + s1 * s2 * c3,
            c1 * c2 * c3 + s1 * s2 * s3,
        ],
        _ => {
            return Err(CompactArgumentError::new(
                path,
                "rotationOrder must be one of XYZ, XZY, YXZ, YZX, ZXY, ZYX",
                guidance,
            ));
        }
    };
    let norm = (x * x + y * y + z * z + w * w).sqrt();
    if !norm.is_finite() || norm <= 1e-8 {
        return Err(CompactArgumentError::new(
            path,
            "rotationDegrees produced an invalid rotation",
            guidance,
        ));
    }
    Ok([x, y, z, w])
}

pub(crate) fn parse_color(
    value: &Value,
    path: &'static str,
    guidance: &'static str,
) -> Result<[u8; 4], CompactArgumentError> {
    let message =
        "color must be a hex string (#rgb, #rgba, #rrggbb, #rrggbbaa) or four integer RGBA channels 0-255";
    if let Some(text) = value.as_str() {
        if let Some(color) = parse_hex_color(text) {
            return Ok(color);
        }
        return Err(CompactArgumentError::new(path, message, guidance));
    }
    if let Some(items) = value.as_array() {
        if items.len() != 4 {
            return Err(CompactArgumentError::new(path, message, guidance));
        }
        let mut color = [0u8; 4];
        for (slot, item) in color.iter_mut().zip(items.iter()) {
            let Some(channel) = item.as_u64() else {
                return Err(CompactArgumentError::new(path, message, guidance));
            };
            if channel > 255 {
                return Err(CompactArgumentError::new(path, message, guidance));
            }
            *slot = channel as u8;
        }
        return Ok(color);
    }
    Err(CompactArgumentError::new(path, message, guidance))
}

fn parse_hex_color(text: &str) -> Option<[u8; 4]> {
    let hex = text.strip_prefix('#')?;
    if !hex.is_ascii() {
        return None;
    }
    let bytes = hex.as_bytes();
    let nibble = |byte: u8| match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    };
    let pair = |high: u8, low: u8| -> Option<u8> { Some(nibble(high)? * 16 + nibble(low)?) };
    match bytes.len() {
        3 => {
            let r = nibble(bytes[0])?;
            let g = nibble(bytes[1])?;
            let b = nibble(bytes[2])?;
            Some([r * 17, g * 17, b * 17, 255])
        }
        4 => {
            let r = nibble(bytes[0])?;
            let g = nibble(bytes[1])?;
            let b = nibble(bytes[2])?;
            let a = nibble(bytes[3])?;
            Some([r * 17, g * 17, b * 17, a * 17])
        }
        6 => Some([
            pair(bytes[0], bytes[1])?,
            pair(bytes[2], bytes[3])?,
            pair(bytes[4], bytes[5])?,
            255,
        ]),
        8 => Some([
            pair(bytes[0], bytes[1])?,
            pair(bytes[2], bytes[3])?,
            pair(bytes[4], bytes[5])?,
            pair(bytes[6], bytes[7])?,
        ]),
        _ => None,
    }
}

pub(crate) fn build_edit_batch(base_revision: u64, commands: Vec<Value>) -> Value {
    json!({
        "dslVersion": 1,
        "baseRevision": base_revision,
        "commands": commands,
    })
}

/// Native edit batch that asks the planner for the bounded compact diff
/// (`compact.added` counts, bounded id lists and totals). Used by compact
/// repeat-style adapters whose result needs exact returned counts.
pub(crate) fn build_compact_edit_batch(base_revision: u64, commands: Vec<Value>) -> Value {
    json!({
        "dslVersion": 1,
        "baseRevision": base_revision,
        "includeCompactResult": true,
        "commands": commands,
    })
}

/// Shared native `mirror-group` command builder. Compact `repeat` mirrors
/// groups through this helper and future `assemble` symmetry can append the
/// same command inside its own transaction, so both share one native
/// expansion, lock, collision and Undo path.
pub(crate) fn mirror_group_command(
    group_id: &str,
    axis: &str,
    id_prefix: &str,
    name: Option<&str>,
) -> Value {
    let mut command = Map::new();
    command.insert("type".to_owned(), json!("mirror-group"));
    command.insert("groupId".to_owned(), json!(group_id));
    command.insert("axis".to_owned(), json!(axis));
    command.insert("idPrefix".to_owned(), json!(id_prefix));
    if let Some(name) = name {
        command.insert("name".to_owned(), json!(name));
    }
    Value::Object(command)
}

/// Shared native single-part mirror command builder (`duplicate-part` with
/// `mirrorAxis`). The mirrored copy keeps the source id behind the prefix:
/// source `post` with prefix `mir` becomes `mir-post`.
pub(crate) fn mirror_part_command(
    part_id: &str,
    axis: &str,
    id_prefix: &str,
    name: Option<&str>,
) -> Value {
    let mut command = Map::new();
    command.insert("type".to_owned(), json!("duplicate-part"));
    command.insert("partId".to_owned(), json!(part_id));
    command.insert(
        "newPartId".to_owned(),
        json!(format!("{id_prefix}-{part_id}")),
    );
    command.insert("mirrorAxis".to_owned(), json!(axis));
    if let Some(name) = name {
        command.insert("name".to_owned(), json!(name));
    }
    Value::Object(command)
}
