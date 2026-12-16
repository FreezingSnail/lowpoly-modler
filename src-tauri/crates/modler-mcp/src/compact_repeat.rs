//! Compact `repeat` adapter: one bounded request compiles to one native
//! expansion command (`linear-array`, `radial-array`, `radial-group-array`,
//! `mirror-group` or mirrored `duplicate-part`) and forwards it through the
//! canonical apply path. Request validation only rejects malformed compact
//! shapes with fixed guidance; locks, unknown sources, id collisions,
//! generated-id length and expansion budgets stay native-planner
//! authoritative, and one command commits as one Undo step.
//!
//! All generated ids are documented in the schema and here:
//! - part arrays: new step `k` is `${idPrefix}-${k}`;
//! - radial group arrays: placement `${idPrefix}-${k}`, copied nodes
//!   `${idPrefix}-${k}-${sourceId}`;
//! - mirrors: every mirrored node is `${idPrefix}-${sourceId}`.

use serde_json::{json, Map, Value};

use crate::compact_adapter::{
    build_compact_edit_batch, mirror_group_command, mirror_part_command, parse_axis,
    parse_boolean, parse_finite_number, parse_name, parse_reference_id, parse_safe_revision,
    parse_stable_id, parse_vec3, reject_unknown_fields, vec3_value, CompactArgumentError,
};

const ALLOWED_FIELDS: [&str; 14] = [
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
];

const FIELDS_GUIDANCE: &str = "Allowed fields: baseRevision, kind, partId, groupId, idPrefix, count, includeSource, offset, axis, pivot, sweepDegrees, phaseDegrees, alignRotation, name.";
const REVISION_GUIDANCE: &str =
    "Use the nonnegative integer revision from inspect_scene; stale revisions reject unchanged. Example: {\"baseRevision\":7}.";
const KIND_GUIDANCE: &str =
    "kind selects the native expansion: \"linear\" (part row), \"radial\" (part or group ring) or \"mirror\" (part or group mirror across an axis plane through the parent origin).";
const SOURCE_GUIDANCE: &str =
    "Provide exactly one stored id from inspect_scene: partId for a part source or groupId for a group source. linear requires partId; radial and mirror accept either.";
const PREFIX_GUIDANCE: &str = "idPrefix is a stable id base (1-128 characters: letter or digit then letters, digits, dot, underscore or hyphen). Part arrays create `${idPrefix}-${k}`; radial groups create `${idPrefix}-${k}-${sourceId}`; mirror creates `${idPrefix}-${sourceId}`. The prefix itself is never created.";
const COUNT_GUIDANCE: &str = "count is the total step count including the source when includeSource is true (default): an integer from 1 to 256. Required for linear and radial; omit it for mirror, which creates one mirrored copy.";
const SOURCE_INCLUSION_GUIDANCE: &str =
    "includeSource defaults to true: step 0 is the existing source (kept with its id) and steps 1..count-1 are new copies. false creates count new copies and leaves the source uncounted. Mirror always creates one new copy and never moves the source.";
const OFFSET_GUIDANCE: &str = "linear only: offset is the parent-local spacing {x,y,z} in meters added once per step; step k sits at source position + k*offset.";
const AXIS_GUIDANCE: &str =
    "axis is the parent-local rotation or mirror-plane axis: \"x\", \"y\" or \"z\". Required for radial and mirror.";
const PIVOT_GUIDANCE: &str = "radial only: pivot is the parent-local rotation centre {x,y,z} in meters.";
const SWEEP_GUIDANCE: &str = "radial only: sweepDegrees is the signed total sweep in degrees, absolute value at most 360. |sweepDegrees| = 360 is a seam-free complete circle (divides by total slots so no copy duplicates the source); smaller magnitudes are endpoint-inclusive arcs (divides by slots-1).";
const PHASE_GUIDANCE: &str =
    "radial only: phaseDegrees is the finite initial angle offset in degrees added to every copy step angle; the included source is never moved.";
const ALIGN_GUIDANCE: &str =
    "radial only: alignRotation defaults to true, composing each copy's step axis rotation with the source rotation; false keeps the source rotation verbatim.";
const NAME_GUIDANCE: &str =
    "mirror only: name is an optional nonblank display name (at most 120 code points) for the mirrored root group or mirrored part.";

const MAX_REPEAT_STEPS: u64 = 256;
const MAX_SWEEP_DEGREES: f64 = 360.0;

fn missing(path: &'static str, guidance: &'static str) -> CompactArgumentError {
    CompactArgumentError::new(path, format!("missing required field {path}"), guidance)
}

fn parse_repeat_count(value: &Value) -> Result<u64, CompactArgumentError> {
    let valid = value
        .as_u64()
        .is_some_and(|count| (1..=MAX_REPEAT_STEPS).contains(&count));
    if !valid {
        return Err(CompactArgumentError::new(
            "count",
            "count must be an integer from 1 to 256",
            COUNT_GUIDANCE,
        ));
    }
    Ok(value.as_u64().unwrap())
}

fn reject_unused(
    arguments: &Map<String, Value>,
    kind: &str,
    field: &'static str,
    guidance: &'static str,
) -> Result<(), CompactArgumentError> {
    if arguments.contains_key(field) {
        return Err(CompactArgumentError::new(
            field,
            format!("{field} is not used by {kind} repeat"),
            guidance,
        ));
    }
    Ok(())
}

fn optional_bool(
    arguments: &Map<String, Value>,
    field: &'static str,
    what: &str,
    guidance: &'static str,
) -> Result<Option<bool>, CompactArgumentError> {
    match arguments.get(field) {
        Some(value) => Ok(Some(parse_boolean(value, field, what, guidance)?)),
        None => Ok(None),
    }
}

pub(crate) fn compile_repeat(
    arguments: &Map<String, Value>,
) -> Result<Value, CompactArgumentError> {
    reject_unknown_fields(arguments, &ALLOWED_FIELDS, "repeat", FIELDS_GUIDANCE)?;

    let base_revision = parse_safe_revision(
        arguments
            .get("baseRevision")
            .ok_or_else(|| missing("baseRevision", FIELDS_GUIDANCE))?,
        "baseRevision",
        REVISION_GUIDANCE,
    )?;

    let kind_value = arguments
        .get("kind")
        .ok_or_else(|| missing("kind", KIND_GUIDANCE))?;
    let Some(kind) = kind_value.as_str() else {
        return Err(CompactArgumentError::new(
            "kind",
            "kind must be one of linear, radial, mirror",
            KIND_GUIDANCE,
        ));
    };
    if !matches!(kind, "linear" | "radial" | "mirror") {
        return Err(CompactArgumentError::new(
            "kind",
            "kind must be one of linear, radial, mirror",
            KIND_GUIDANCE,
        ));
    }

    let id_prefix = parse_stable_id(
        arguments
            .get("idPrefix")
            .ok_or_else(|| missing("idPrefix", PREFIX_GUIDANCE))?,
        "idPrefix",
        PREFIX_GUIDANCE,
    )?;

    let part_id = match arguments.get("partId") {
        Some(value) => Some(parse_reference_id(value, "partId", SOURCE_GUIDANCE)?),
        None => None,
    };
    let group_id = match arguments.get("groupId") {
        Some(value) => Some(parse_reference_id(value, "groupId", SOURCE_GUIDANCE)?),
        None => None,
    };
    if part_id.is_some() && group_id.is_some() {
        return Err(CompactArgumentError::new(
            "groupId",
            "provide exactly one of partId or groupId",
            SOURCE_GUIDANCE,
        ));
    }

    let command = match kind {
        "linear" => {
            for field in [
                "groupId",
                "axis",
                "pivot",
                "sweepDegrees",
                "phaseDegrees",
                "alignRotation",
                "name",
            ] {
                reject_unused(arguments, "linear", field, FIELDS_GUIDANCE)?;
            }
            let part_id = part_id.ok_or_else(|| missing("partId", SOURCE_GUIDANCE))?;
            let offset = parse_vec3(
                arguments
                    .get("offset")
                    .ok_or_else(|| missing("offset", OFFSET_GUIDANCE))?,
                "offset",
                "offset",
                OFFSET_GUIDANCE,
            )?;
            let count = parse_repeat_count(
                arguments
                    .get("count")
                    .ok_or_else(|| missing("count", COUNT_GUIDANCE))?,
            )?;
            let include_source = optional_bool(
                arguments,
                "includeSource",
                "includeSource",
                SOURCE_INCLUSION_GUIDANCE,
            )?;
            let mut command = Map::new();
            command.insert("type".to_owned(), json!("linear-array"));
            command.insert("partId".to_owned(), json!(part_id));
            command.insert("offset".to_owned(), vec3_value(offset));
            command.insert("count".to_owned(), json!(count));
            command.insert("idPrefix".to_owned(), json!(id_prefix));
            if let Some(include_source) = include_source {
                command.insert("includeSource".to_owned(), json!(include_source));
            }
            Value::Object(command)
        }
        "radial" => {
            reject_unused(arguments, "radial", "offset", FIELDS_GUIDANCE)?;
            reject_unused(arguments, "radial", "name", FIELDS_GUIDANCE)?;
            if part_id.is_none() && group_id.is_none() {
                return Err(missing("partId", SOURCE_GUIDANCE));
            }
            let axis = parse_axis(
                arguments
                    .get("axis")
                    .ok_or_else(|| missing("axis", AXIS_GUIDANCE))?,
                "axis",
                AXIS_GUIDANCE,
            )?;
            let pivot = parse_vec3(
                arguments
                    .get("pivot")
                    .ok_or_else(|| missing("pivot", PIVOT_GUIDANCE))?,
                "pivot",
                "pivot",
                PIVOT_GUIDANCE,
            )?;
            let sweep = parse_finite_number(
                arguments
                    .get("sweepDegrees")
                    .ok_or_else(|| missing("sweepDegrees", SWEEP_GUIDANCE))?,
                "sweepDegrees",
                "sweepDegrees",
                SWEEP_GUIDANCE,
            )?;
            if sweep.abs() > MAX_SWEEP_DEGREES {
                return Err(CompactArgumentError::new(
                    "sweepDegrees",
                    "sweepDegrees must have absolute value at most 360",
                    SWEEP_GUIDANCE,
                ));
            }
            let count = parse_repeat_count(
                arguments
                    .get("count")
                    .ok_or_else(|| missing("count", COUNT_GUIDANCE))?,
            )?;
            let phase = match arguments.get("phaseDegrees") {
                Some(value) => Some(parse_finite_number(
                    value,
                    "phaseDegrees",
                    "phaseDegrees",
                    PHASE_GUIDANCE,
                )?),
                None => None,
            };
            let align_rotation = optional_bool(
                arguments,
                "alignRotation",
                "alignRotation",
                ALIGN_GUIDANCE,
            )?;
            let include_source = optional_bool(
                arguments,
                "includeSource",
                "includeSource",
                SOURCE_INCLUSION_GUIDANCE,
            )?;
            let mut command = Map::new();
            if let Some(part_id) = part_id {
                command.insert("type".to_owned(), json!("radial-array"));
                command.insert("partId".to_owned(), json!(part_id));
            } else if let Some(group_id) = group_id {
                command.insert("type".to_owned(), json!("radial-group-array"));
                command.insert("groupId".to_owned(), json!(group_id));
            } else {
                unreachable!("radial source checked above");
            }
            command.insert("axis".to_owned(), json!(axis));
            command.insert("pivot".to_owned(), vec3_value(pivot));
            command.insert("sweepDegrees".to_owned(), json!(sweep));
            command.insert("count".to_owned(), json!(count));
            command.insert("idPrefix".to_owned(), json!(id_prefix));
            if let Some(phase) = phase {
                command.insert("phaseDegrees".to_owned(), json!(phase));
            }
            if let Some(align_rotation) = align_rotation {
                command.insert("alignRotation".to_owned(), json!(align_rotation));
            }
            if let Some(include_source) = include_source {
                command.insert("includeSource".to_owned(), json!(include_source));
            }
            Value::Object(command)
        }
        "mirror" => {
            for field in [
                "count",
                "includeSource",
                "offset",
                "pivot",
                "sweepDegrees",
                "phaseDegrees",
                "alignRotation",
            ] {
                reject_unused(arguments, "mirror", field, FIELDS_GUIDANCE)?;
            }
            if part_id.is_none() && group_id.is_none() {
                return Err(missing("partId", SOURCE_GUIDANCE));
            }
            let axis = parse_axis(
                arguments
                    .get("axis")
                    .ok_or_else(|| missing("axis", AXIS_GUIDANCE))?,
                "axis",
                AXIS_GUIDANCE,
            )?;
            let name = match arguments.get("name") {
                Some(value) => Some(parse_name(value, "name", NAME_GUIDANCE)?),
                None => None,
            };
            if let Some(group_id) = group_id {
                mirror_group_command(&group_id, axis, &id_prefix, name.as_deref())
            } else if let Some(part_id) = part_id {
                mirror_part_command(&part_id, axis, &id_prefix, name.as_deref())
            } else {
                unreachable!("mirror source checked above");
            }
        }
        _ => {
            return Err(CompactArgumentError::new(
                "kind",
                "kind must be one of linear, radial, mirror",
                KIND_GUIDANCE,
            ));
        }
    };

    Ok(build_compact_edit_batch(base_revision, vec![command]))
}
