//! Compact `style_parts` adapter: one bounded request compiles to native
//! styling commands (`set-part`/`recolor-faces`, material commands, mapped
//! paint and seeded detail presets) in a single revision-pinned EditBatch.
//! Validation before forwarding only rejects unsafe request shapes with fixed
//! guidance; transport.apply forwards the canonical batch so the native
//! planner remains authoritative for references, locks, atlas limits,
//! expansion budgets, issue paths, atomicity and Undo.

use serde_json::{json, Map, Value};

use crate::compact_adapter::{
    build_edit_batch, parse_color, parse_finite_number, parse_name, parse_reference_id,
    parse_safe_revision, parse_stable_id, parse_vec3, reject_unknown_fields, vec3_value,
    CompactArgumentError,
};

const MAX_TARGET_ITEMS: usize = 32;
const MAX_GENERATED_COMMANDS: usize = 64;
const MAX_SCATTER_SEED: u64 = 4_294_967_295;

const STYLE_KINDS: [&str; 7] = [
    "color",
    "material",
    "gradient",
    "stripes",
    "pattern",
    "panels",
    "detail",
];
const MATERIAL_ACTIONS: [&str; 3] = ["reuse", "create", "update"];
const PATTERN_KINDS: [&str; 5] = [
    "window-grid",
    "vent",
    "grille",
    "hazard-bands",
    "dotted-lights",
];
const SLAT_AXES: [&str; 2] = ["horizontal", "vertical"];
const DETAIL_PRESETS: [&str; 4] = ["vent", "access-cover", "machinery", "conduit"];

const ALLOWED_FIELDS: [&str; 31] = [
    "baseRevision",
    "style",
    "partIds",
    "groupId",
    "includeDescendants",
    "faceIds",
    "faceRefs",
    "color",
    "palette",
    "direction",
    "period",
    "phase",
    "pattern",
    "materialId",
    "materialName",
    "materialAction",
    "preset",
    "outputGroupId",
    "idPrefix",
    "seed",
    "density",
    "pitch",
    "maxCount",
    "scale",
    "clearance",
    "columns",
    "rows",
    "axis",
    "border",
    "cross",
    "width",
];

const FIELDS_GUIDANCE: &str = "Allowed fields: baseRevision, style, partIds, groupId, includeDescendants, faceIds, faceRefs, color, palette, direction, period, phase, pattern, materialId, materialName, materialAction, preset, outputGroupId, idPrefix, seed, density, pitch, maxCount, scale, clearance, columns, rows, axis, border, cross, width. Fetch get_modeling_reference for native command details.";
const REVISION_GUIDANCE: &str =
    "Use the nonnegative integer revision from inspect_scene; stale revisions reject unchanged. Example: {\"baseRevision\":0}.";
const STYLE_GUIDANCE: &str = "style must be one of color, material, gradient, stripes, pattern, panels, detail.";
const TARGET_GUIDANCE: &str = "Supply exactly one target selector: partIds (1-32 stored part ids), groupId (+ optional includeDescendants boolean), faceIds (1-32 stored face ids) or faceRefs (1-32 {partId,name} named primitive faces). Do not combine selectors.";
const COLOR_GUIDANCE: &str =
    "Use a hex string like \"#c8963c\" or four integer RGBA channels 0-255 like [200,150,60,255].";
const PALETTE_GUIDANCE: &str = "palette is an array of 2-32 colours; each is a hex string (#rgb/#rgba/#rrggbb/#rrggbbaa) or four integer RGBA channels 0-255.";
const DIRECTION_GUIDANCE: &str = "direction is a finite non-zero {x,y,z} vector; it is normalized by the native paint commands.";
const MATERIAL_ID_GUIDANCE: &str = "materialId is a stable id of 1-128 characters (letter/digit followed by letters, digits, dot, underscore or hyphen) when creating, or a nonblank stored id for reuse/update.";
const MATERIAL_NAME_GUIDANCE: &str = "materialName must be nonblank and at most 120 code points; required when materialAction is create.";
const MATERIAL_ACTION_GUIDANCE: &str = "materialAction is one of reuse (default), create or update. create requires materialName and color; update requires materialName and/or color.";
const FACE_MATERIAL_GUIDANCE: &str = "Named face targets have no native material selector; use partIds, groupId or faceIds.";
const FACE_PAINT_GUIDANCE: &str = "Mapped paint styles require explicit faceIds or faceRefs so any make-face-paintable commands can be planned atomically in the same batch; use color or material for part and group scopes.";
const DETAIL_TARGET_GUIDANCE: &str = "detail style supports faceIds, groupId or a single partId; named faceRefs and multiple partIds have no single native detail-preset target.";
const PERIOD_GUIDANCE: &str = "period must be a finite number greater than 0 and at most 1.";
const PHASE_GUIDANCE: &str = "phase must be a finite number at least 0 and less than 1.";
const DENSITY_GUIDANCE: &str = "density must be finite: panels use 0..1; detail presets use greater than 0 up to 4096.";
const SEED_GUIDANCE: &str = "seed must be an integer from 0 through 4294967295.";
const PATTERN_GUIDANCE: &str =
    "pattern must be one of window-grid, vent, grille, hazard-bands, dotted-lights.";
const PRESET_GUIDANCE: &str = "preset must be one of vent, access-cover, machinery, conduit.";
const DETAIL_FIELDS_GUIDANCE: &str = "detail style requires outputGroupId and idPrefix stable ids plus seed and density.";

pub(crate) struct StylePlan {
    pub kind: &'static str,
    pub batch: Value,
    pub command_count: usize,
}

struct FaceRef {
    part_id: String,
    name: String,
}

enum Targets {
    Parts(Vec<String>),
    Group {
        group_id: String,
        include_descendants: Option<bool>,
    },
    FaceIds(Vec<String>),
    FaceRefs(Vec<FaceRef>),
}

fn missing(path: &'static str, guidance: &'static str) -> CompactArgumentError {
    CompactArgumentError::new(path, format!("missing required field {path}"), guidance)
}

fn present(arguments: &Map<String, Value>, key: &str) -> bool {
    matches!(arguments.get(key), Some(value) if !value.is_null())
}

fn parse_targets(
    arguments: &Map<String, Value>,
) -> Result<Targets, CompactArgumentError> {
    let mut modes = Vec::new();
    for key in ["partIds", "groupId", "faceIds", "faceRefs"] {
        if present(arguments, key) {
            modes.push(key);
        }
    }
    if modes.is_empty() {
        return Err(CompactArgumentError::new(
            "target",
            "style_parts requires exactly one target selector",
            TARGET_GUIDANCE,
        ));
    }
    if modes.len() > 1 {
        return Err(CompactArgumentError::new(
            "target",
            "style_parts accepts exactly one target selector",
            TARGET_GUIDANCE,
        ));
    }
    if present(arguments, "includeDescendants") && modes[0] != "groupId" {
        return Err(CompactArgumentError::new(
            "includeDescendants",
            "includeDescendants is only valid with a groupId target",
            TARGET_GUIDANCE,
        ));
    }

    match modes[0] {
        "partIds" => {
            let values = parse_id_list(
                arguments.get("partIds").unwrap(),
                "partIds",
                TARGET_GUIDANCE,
            )?;
            Ok(Targets::Parts(values))
        }
        "groupId" => {
            let group_id = parse_reference_id(
                arguments.get("groupId").unwrap(),
                "groupId",
                TARGET_GUIDANCE,
            )?;
            let include_descendants = match arguments.get("includeDescendants") {
                None | Some(Value::Null) => None,
                Some(Value::Bool(value)) => Some(*value),
                Some(_) => {
                    return Err(CompactArgumentError::new(
                        "includeDescendants",
                        "includeDescendants must be a boolean",
                        TARGET_GUIDANCE,
                    ));
                }
            };
            Ok(Targets::Group {
                group_id,
                include_descendants,
            })
        }
        "faceIds" => {
            let values = parse_id_list(
                arguments.get("faceIds").unwrap(),
                "faceIds",
                TARGET_GUIDANCE,
            )?;
            Ok(Targets::FaceIds(values))
        }
        "faceRefs" => {
            let values = arguments.get("faceRefs").unwrap();
            let Some(items) = values.as_array() else {
                return Err(CompactArgumentError::new(
                    "faceRefs",
                    "faceRefs must be an array of {partId, name} records",
                    TARGET_GUIDANCE,
                ));
            };
            if items.is_empty() || items.len() > MAX_TARGET_ITEMS {
                return Err(CompactArgumentError::new(
                    "faceRefs",
                    format!("faceRefs must contain 1 to {MAX_TARGET_ITEMS} records"),
                    TARGET_GUIDANCE,
                ));
            }
            let mut refs = Vec::with_capacity(items.len());
            for item in items {
                let Some(object) = item.as_object() else {
                    return Err(CompactArgumentError::new(
                        "faceRefs",
                        "each faceRefs entry must be an exact {partId, name} record",
                        TARGET_GUIDANCE,
                    ));
                };
                if object.len() != 2
                    || !object.contains_key("partId")
                    || !object.contains_key("name")
                {
                    return Err(CompactArgumentError::new(
                        "faceRefs",
                        "each faceRefs entry must be an exact {partId, name} record",
                        TARGET_GUIDANCE,
                    ));
                }
                let part_id = parse_reference_id(
                    object.get("partId").unwrap(),
                    "faceRefs",
                    TARGET_GUIDANCE,
                )?;
                let name = parse_face_name(object.get("name").unwrap())?;
                refs.push(FaceRef { part_id, name });
            }
            Ok(Targets::FaceRefs(refs))
        }
        _ => Err(CompactArgumentError::new(
            "target",
            "style_parts accepts exactly one target selector",
            TARGET_GUIDANCE,
        )),
    }
}

fn parse_face_name(value: &Value) -> Result<String, CompactArgumentError> {
    let Some(text) = value.as_str() else {
        return Err(CompactArgumentError::new(
            "faceRefs",
            "each faceRef name must be a nonblank primitive face suffix",
            TARGET_GUIDANCE,
        ));
    };
    if text.trim().is_empty()
        || text.len() > 128
        || text.chars().any(char::is_whitespace)
        || text.chars().any(char::is_control)
    {
        return Err(CompactArgumentError::new(
            "faceRefs",
            "each faceRef name must be a nonblank primitive face suffix",
            TARGET_GUIDANCE,
        ));
    }
    Ok(text.to_owned())
}

fn parse_id_list(
    value: &Value,
    path: &'static str,
    guidance: &'static str,
) -> Result<Vec<String>, CompactArgumentError> {
    let Some(items) = value.as_array() else {
        return Err(CompactArgumentError::new(
            path,
            format!("{path} must be an array of stored id strings"),
            guidance,
        ));
    };
    if items.is_empty() || items.len() > MAX_TARGET_ITEMS {
        return Err(CompactArgumentError::new(
            path,
            format!("{path} must contain 1 to {MAX_TARGET_ITEMS} stored id strings"),
            guidance,
        ));
    }
    items
        .iter()
        .map(|item| parse_reference_id(item, path, guidance))
        .collect()
}

fn parse_bool(
    arguments: &Map<String, Value>,
    key: &'static str,
    guidance: &'static str,
) -> Result<Option<bool>, CompactArgumentError> {
    match arguments.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Bool(value)) => Ok(Some(*value)),
        Some(_) => Err(CompactArgumentError::new(
            key,
            format!("{key} must be a boolean"),
            guidance,
        )),
    }
}

fn parse_integer(
    arguments: &Map<String, Value>,
    key: &'static str,
    minimum: u64,
    maximum: u64,
    guidance: &'static str,
) -> Result<Option<u64>, CompactArgumentError> {
    let Some(value) = arguments.get(key) else {
        return Ok(None);
    };
    if value.is_null() {
        return Ok(None);
    }
    let Some(number) = value.as_u64() else {
        return Err(CompactArgumentError::new(
            key,
            format!("{key} must be an integer from {minimum} through {maximum}"),
            guidance,
        ));
    };
    if number < minimum || number > maximum {
        return Err(CompactArgumentError::new(
            key,
            format!("{key} must be an integer from {minimum} through {maximum}"),
            guidance,
        ));
    }
    Ok(Some(number))
}

fn parse_finite_optional(
    arguments: &Map<String, Value>,
    key: &'static str,
    what: &str,
    guidance: &'static str,
) -> Result<Option<f64>, CompactArgumentError> {
    match arguments.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(value) => Ok(Some(parse_finite_number(value, key, what, guidance)?)),
    }
}

fn parse_color_field(
    arguments: &Map<String, Value>,
    key: &'static str,
    required: bool,
    guidance: &'static str,
) -> Result<Option<[u8; 4]>, CompactArgumentError> {
    match arguments.get(key) {
        None | Some(Value::Null) => {
            if required {
                Err(missing(key, guidance))
            } else {
                Ok(None)
            }
        }
        Some(value) => Ok(Some(parse_color(value, key, guidance)?)),
    }
}

fn parse_palette(arguments: &Map<String, Value>) -> Result<Vec<[u8; 4]>, CompactArgumentError> {
    let Some(value) = arguments.get("palette") else {
        return Err(missing("palette", PALETTE_GUIDANCE));
    };
    let Some(items) = value.as_array() else {
        return Err(CompactArgumentError::new(
            "palette",
            "palette must be an array of 2 to 32 colours",
            PALETTE_GUIDANCE,
        ));
    };
    if !(2..=32).contains(&items.len()) {
        return Err(CompactArgumentError::new(
            "palette",
            "palette must be an array of 2 to 32 colours",
            PALETTE_GUIDANCE,
        ));
    }
    items
        .iter()
        .map(|item| parse_color(item, "palette", PALETTE_GUIDANCE))
        .collect()
}

fn parse_direction(arguments: &Map<String, Value>) -> Result<[f64; 3], CompactArgumentError> {
    let direction = match arguments.get("direction") {
        None | Some(Value::Null) => [1.0, 0.0, 0.0],
        Some(value) => parse_vec3(value, "direction", "direction", DIRECTION_GUIDANCE)?,
    };
    let norm = (direction[0] * direction[0]
        + direction[1] * direction[1]
        + direction[2] * direction[2])
        .sqrt();
    if !norm.is_finite() || norm <= 0.0 {
        return Err(CompactArgumentError::new(
            "direction",
            "direction must be a finite non-zero vector",
            DIRECTION_GUIDANCE,
        ));
    }
    Ok(direction)
}

fn parse_pattern_kind(arguments: &Map<String, Value>) -> Result<&'static str, CompactArgumentError> {
    let Some(value) = arguments.get("pattern") else {
        return Err(missing("pattern", PATTERN_GUIDANCE));
    };
    let Some(text) = value.as_str() else {
        return Err(CompactArgumentError::new(
            "pattern",
            "pattern must be one of the native paint-pattern kinds",
            PATTERN_GUIDANCE,
        ));
    };
    match PATTERN_KINDS.iter().copied().find(|kind| *kind == text) {
        Some(kind) => Ok(kind),
        None => Err(CompactArgumentError::new(
            "pattern",
            "pattern must be one of the native paint-pattern kinds",
            PATTERN_GUIDANCE,
        )),
    }
}

fn parse_seed(arguments: &Map<String, Value>) -> Result<u64, CompactArgumentError> {
    parse_integer(arguments, "seed", 0, MAX_SCATTER_SEED, SEED_GUIDANCE)?
        .ok_or_else(|| missing("seed", SEED_GUIDANCE))
}

fn face_ref_value(face_ref: &FaceRef) -> Value {
    json!({ "partId": face_ref.part_id, "name": face_ref.name })
}

fn selector_face_ids(ids: &[String]) -> Value {
    json!({ "faceIds": ids })
}

fn selector_part_id(id: &str) -> Value {
    json!({ "partId": id })
}

fn selector_group(group_id: &str, include_descendants: Option<bool>) -> Value {
    let mut selector = Map::new();
    selector.insert("groupId".to_owned(), json!(group_id));
    if let Some(include) = include_descendants {
        selector.insert("includeDescendants".to_owned(), json!(include));
    }
    Value::Object(selector)
}

fn make_paintable_face_id(face_id: &str) -> Value {
    json!({ "type": "make-face-paintable", "faceId": face_id })
}

fn make_paintable_face_ref(face_ref: &FaceRef) -> Value {
    json!({ "type": "make-face-paintable", "faceRef": face_ref_value(face_ref) })
}

fn paint_selector_for_face_ids(ids: &[String], common: &Map<String, Value>) -> Value {
    let mut command = Map::new();
    command.insert("type".to_owned(), common.get("type").unwrap().clone());
    command.insert("selector".to_owned(), selector_face_ids(ids));
    for (key, value) in common {
        if key != "type" {
            command.insert(key.clone(), value.clone());
        }
    }
    Value::Object(command)
}

fn paint_selector_for_face_ref(face_ref: &FaceRef, common: &Map<String, Value>) -> Value {
    let mut command = Map::new();
    command.insert("type".to_owned(), common.get("type").unwrap().clone());
    command.insert("faceRef".to_owned(), face_ref_value(face_ref));
    for (key, value) in common {
        if key != "type" {
            command.insert(key.clone(), value.clone());
        }
    }
    Value::Object(command)
}

fn compile_color(
    arguments: &Map<String, Value>,
    targets: Targets,
) -> Result<Vec<Value>, CompactArgumentError> {
    let color = parse_color_field(arguments, "color", true, COLOR_GUIDANCE)?.unwrap();
    let mut commands = Vec::new();
    match targets {
        Targets::Parts(ids) => {
            for part_id in ids {
                commands.push(json!({
                    "type": "set-part",
                    "partId": part_id,
                    "baseColor": color,
                }));
            }
        }
        Targets::Group {
            group_id,
            include_descendants,
        } => {
            commands.push(json!({
                "type": "recolor-faces",
                "selector": selector_group(&group_id, include_descendants),
                "color": color,
            }));
        }
        Targets::FaceIds(ids) => {
            commands.push(json!({
                "type": "recolor-faces",
                "selector": selector_face_ids(&ids),
                "color": color,
            }));
        }
        Targets::FaceRefs(refs) => {
            for face_ref in refs {
                commands.push(make_paintable_face_ref(&face_ref));
                commands.push(json!({
                    "type": "fill-face",
                    "faceRef": face_ref_value(&face_ref),
                    "color": color,
                }));
            }
        }
    }
    Ok(commands)
}

fn compile_material(
    arguments: &Map<String, Value>,
    targets: Targets,
) -> Result<Vec<Value>, CompactArgumentError> {
    let action = match arguments.get("materialAction") {
        None | Some(Value::Null) => "reuse",
        Some(Value::String(text)) => {
            match MATERIAL_ACTIONS.iter().copied().find(|item| *item == text) {
                Some(action) => action,
                None => {
                    return Err(CompactArgumentError::new(
                        "materialAction",
                        "materialAction must be one of reuse, create, update",
                        MATERIAL_ACTION_GUIDANCE,
                    ));
                }
            }
        }
        Some(_) => {
            return Err(CompactArgumentError::new(
                "materialAction",
                "materialAction must be one of reuse, create, update",
                MATERIAL_ACTION_GUIDANCE,
            ));
        }
    };
    let Some(material_id_value) = arguments.get("materialId") else {
        return Err(missing("materialId", MATERIAL_ID_GUIDANCE));
    };
    let material_name = match arguments.get("materialName") {
        None | Some(Value::Null) => None,
        Some(value) => Some(parse_name(value, "materialName", MATERIAL_NAME_GUIDANCE)?),
    };
    let color = parse_color_field(arguments, "color", false, COLOR_GUIDANCE)?;

    let mut commands = Vec::new();
    let material_id = match action {
        "create" => {
            let material_id =
                parse_stable_id(material_id_value, "materialId", MATERIAL_ID_GUIDANCE)?;
            let Some(name) = material_name else {
                return Err(missing("materialName", MATERIAL_NAME_GUIDANCE));
            };
            let Some(color) = color else {
                return Err(missing("color", COLOR_GUIDANCE));
            };
            commands.push(json!({
                "type": "create-material",
                "materialId": material_id,
                "name": name,
                "color": color,
            }));
            material_id
        }
        "update" => {
            let material_id =
                parse_reference_id(material_id_value, "materialId", MATERIAL_ID_GUIDANCE)?;
            if material_name.is_none() && color.is_none() {
                return Err(CompactArgumentError::new(
                    "materialAction",
                    "materialAction update requires materialName and/or color",
                    MATERIAL_ACTION_GUIDANCE,
                ));
            }
            let mut update = Map::new();
            update.insert("type".to_owned(), json!("update-material"));
            update.insert("materialId".to_owned(), json!(material_id));
            if let Some(name) = material_name {
                update.insert("name".to_owned(), json!(name));
            }
            if let Some(color) = color {
                update.insert("color".to_owned(), json!(color));
            }
            commands.push(Value::Object(update));
            material_id
        }
        _ => {
            if material_name.is_some() || color.is_some() {
                return Err(CompactArgumentError::new(
                    "materialAction",
                    "materialAction reuse does not accept materialName or color; use create or update",
                    MATERIAL_ACTION_GUIDANCE,
                ));
            }
            parse_reference_id(material_id_value, "materialId", MATERIAL_ID_GUIDANCE)?
        }
    };

    match targets {
        Targets::Parts(ids) => {
            for part_id in ids {
                commands.push(json!({
                    "type": "assign-material",
                    "selector": selector_part_id(&part_id),
                    "materialId": material_id,
                }));
            }
        }
        Targets::Group {
            group_id,
            include_descendants,
        } => {
            commands.push(json!({
                "type": "assign-material",
                "selector": selector_group(&group_id, include_descendants),
                "materialId": material_id,
            }));
        }
        Targets::FaceIds(ids) => {
            commands.push(json!({
                "type": "assign-material",
                "selector": selector_face_ids(&ids),
                "materialId": material_id,
            }));
        }
        Targets::FaceRefs(_) => {
            return Err(CompactArgumentError::new(
                "faceRefs",
                "material styling does not support named face targets",
                FACE_MATERIAL_GUIDANCE,
            ));
        }
    }
    Ok(commands)
}

fn compile_gradient(
    arguments: &Map<String, Value>,
    targets: Targets,
) -> Result<Vec<Value>, CompactArgumentError> {
    let Targets::FaceIds(ids) = targets else {
        return Err(CompactArgumentError::new(
            "target",
            "gradient styling requires a faceIds target",
            FACE_PAINT_GUIDANCE,
        ));
    };
    let palette = parse_palette(arguments)?;
    let direction = parse_direction(arguments)?;
    let last = (palette.len() - 1) as f64;
    let stops: Vec<Value> = palette
        .iter()
        .enumerate()
        .map(|(index, color)| {
            json!({
                "offset": index as f64 / last,
                "color": color,
            })
        })
        .collect();
    let mut commands: Vec<Value> = ids
        .iter()
        .map(|face_id| make_paintable_face_id(face_id))
        .collect();
    commands.push(json!({
        "type": "paint-gradient",
        "selector": selector_face_ids(&ids),
        "direction": vec3_value(direction),
        "stops": stops,
    }));
    Ok(commands)
}

fn compile_stripes(
    arguments: &Map<String, Value>,
    targets: Targets,
) -> Result<Vec<Value>, CompactArgumentError> {
    let Targets::FaceIds(ids) = targets else {
        return Err(CompactArgumentError::new(
            "target",
            "stripes styling requires a faceIds target",
            FACE_PAINT_GUIDANCE,
        ));
    };
    let palette = parse_palette(arguments)?;
    let direction = parse_direction(arguments)?;
    let Some(period_value) = arguments.get("period") else {
        return Err(missing("period", PERIOD_GUIDANCE));
    };
    let period = parse_finite_number(period_value, "period", "period", PERIOD_GUIDANCE)?;
    if period <= 0.0 || period > 1.0 {
        return Err(CompactArgumentError::new(
            "period",
            "period must be greater than 0 and at most 1",
            PERIOD_GUIDANCE,
        ));
    }
    let phase = match parse_finite_optional(arguments, "phase", "phase", PHASE_GUIDANCE)? {
        Some(value) if (0.0..1.0).contains(&value) => Some(value),
        Some(_) => {
            return Err(CompactArgumentError::new(
                "phase",
                "phase must be at least 0 and less than 1",
                PHASE_GUIDANCE,
            ));
        }
        None => None,
    };
    let mut commands: Vec<Value> = ids
        .iter()
        .map(|face_id| make_paintable_face_id(face_id))
        .collect();
    let mut command = Map::new();
    command.insert("type".to_owned(), json!("paint-stripes"));
    command.insert("selector".to_owned(), selector_face_ids(&ids));
    command.insert("direction".to_owned(), vec3_value(direction));
    command.insert("colors".to_owned(), json!(palette));
    command.insert("period".to_owned(), json!(period));
    if let Some(phase) = phase {
        command.insert("phase".to_owned(), json!(phase));
    }
    commands.push(Value::Object(command));
    Ok(commands)
}

fn compile_pattern(
    arguments: &Map<String, Value>,
    targets: Targets,
) -> Result<Vec<Value>, CompactArgumentError> {
    let pattern = parse_pattern_kind(arguments)?;
    let color = parse_color_field(arguments, "color", true, COLOR_GUIDANCE)?.unwrap();
    let columns = parse_integer(
        arguments,
        "columns",
        1,
        64,
        "columns must be an integer from 1 through 64.",
    )?;
    let rows = parse_integer(
        arguments,
        "rows",
        1,
        64,
        "rows must be an integer from 1 through 64.",
    )?;
    let phase = parse_integer(
        arguments,
        "phase",
        0,
        1,
        "phase must be the integer 0 or 1 for paint-pattern.",
    )?;
    let pitch = parse_integer(
        arguments,
        "pitch",
        1,
        1024,
        "pitch must be an integer from 1 through 1024.",
    )?;
    let width = parse_integer(
        arguments,
        "width",
        1,
        1024,
        "width must be an integer from 1 through 1024.",
    )?;
    let axis = match arguments.get("axis") {
        None | Some(Value::Null) => None,
        Some(Value::String(text)) => {
            match SLAT_AXES.iter().copied().find(|axis| *axis == text) {
                Some(axis) => Some(axis),
                None => {
                    return Err(CompactArgumentError::new(
                        "axis",
                        "axis must be horizontal or vertical",
                        "axis must be horizontal or vertical.",
                    ));
                }
            }
        }
        Some(_) => {
            return Err(CompactArgumentError::new(
                "axis",
                "axis must be horizontal or vertical",
                "axis must be horizontal or vertical.",
            ));
        }
    };
    let border = parse_bool(
        arguments,
        "border",
        "border must be a boolean for paint-pattern.",
    )?;
    let cross = parse_bool(
        arguments,
        "cross",
        "cross must be a boolean for paint-pattern.",
    )?;

    let mut common = Map::new();
    common.insert("type".to_owned(), json!("paint-pattern"));
    common.insert("pattern".to_owned(), json!(pattern));
    common.insert("color".to_owned(), json!(color));
    if let Some(columns) = columns {
        common.insert("columns".to_owned(), json!(columns));
    }
    if let Some(rows) = rows {
        common.insert("rows".to_owned(), json!(rows));
    }
    if let Some(phase) = phase {
        common.insert("phase".to_owned(), json!(phase));
    }
    if let Some(pitch) = pitch {
        common.insert("pitch".to_owned(), json!(pitch));
    }
    if let Some(axis) = axis {
        common.insert("axis".to_owned(), json!(axis));
    }
    if let Some(width) = width {
        common.insert("width".to_owned(), json!(width));
    }
    if let Some(border) = border {
        common.insert("border".to_owned(), json!(border));
    }
    if let Some(cross) = cross {
        common.insert("cross".to_owned(), json!(cross));
    }

    let mut commands = Vec::new();
    match targets {
        Targets::FaceIds(ids) => {
            for face_id in &ids {
                commands.push(make_paintable_face_id(face_id));
            }
            commands.push(paint_selector_for_face_ids(&ids, &common));
        }
        Targets::FaceRefs(refs) => {
            for face_ref in &refs {
                commands.push(make_paintable_face_ref(face_ref));
            }
            for face_ref in &refs {
                commands.push(paint_selector_for_face_ref(face_ref, &common));
            }
        }
        _ => {
            return Err(CompactArgumentError::new(
                "target",
                "pattern styling requires faceIds or faceRefs",
                FACE_PAINT_GUIDANCE,
            ));
        }
    }
    Ok(commands)
}

fn compile_panels(
    arguments: &Map<String, Value>,
    targets: Targets,
) -> Result<Vec<Value>, CompactArgumentError> {
    let palette = parse_palette(arguments)?;
    let seed = parse_seed(arguments)?;
    let Some(density_value) = arguments.get("density") else {
        return Err(missing("density", DENSITY_GUIDANCE));
    };
    let density =
        parse_finite_number(density_value, "density", "density", DENSITY_GUIDANCE)?;
    if !(0.0..=1.0).contains(&density) {
        return Err(CompactArgumentError::new(
            "density",
            "density for panels must be from 0 through 1",
            DENSITY_GUIDANCE,
        ));
    }
    let pitch = parse_integer(
        arguments,
        "pitch",
        1,
        1024,
        "pitch must be an integer from 1 through 1024.",
    )?;

    let mut common = Map::new();
    common.insert("type".to_owned(), json!("industrial-panels"));
    common.insert("seed".to_owned(), json!(seed));
    common.insert("density".to_owned(), json!(density));
    common.insert("palette".to_owned(), json!(palette));
    if let Some(pitch) = pitch {
        common.insert("pitch".to_owned(), json!(pitch));
    }

    let mut commands = Vec::new();
    match targets {
        Targets::FaceIds(ids) => {
            for face_id in &ids {
                commands.push(make_paintable_face_id(face_id));
            }
            commands.push(paint_selector_for_face_ids(&ids, &common));
        }
        Targets::FaceRefs(refs) => {
            for face_ref in &refs {
                commands.push(make_paintable_face_ref(face_ref));
            }
            for face_ref in &refs {
                commands.push(paint_selector_for_face_ref(face_ref, &common));
            }
        }
        _ => {
            return Err(CompactArgumentError::new(
                "target",
                "panels styling requires faceIds or faceRefs",
                FACE_PAINT_GUIDANCE,
            ));
        }
    }
    Ok(commands)
}

fn compile_detail(
    arguments: &Map<String, Value>,
    targets: Targets,
) -> Result<Vec<Value>, CompactArgumentError> {
    let Some(preset_value) = arguments.get("preset") else {
        return Err(missing("preset", PRESET_GUIDANCE));
    };
    let Some(preset_text) = preset_value.as_str() else {
        return Err(CompactArgumentError::new(
            "preset",
            "preset must be one of the native detail presets",
            PRESET_GUIDANCE,
        ));
    };
    let Some(preset) = DETAIL_PRESETS.iter().copied().find(|item| *item == preset_text) else {
        return Err(CompactArgumentError::new(
            "preset",
            "preset must be one of the native detail presets",
            PRESET_GUIDANCE,
        ));
    };
    let output_group_id = parse_stable_id(
        arguments
            .get("outputGroupId")
            .ok_or_else(|| missing("outputGroupId", DETAIL_FIELDS_GUIDANCE))?,
        "outputGroupId",
        DETAIL_FIELDS_GUIDANCE,
    )?;
    let id_prefix = parse_stable_id(
        arguments
            .get("idPrefix")
            .ok_or_else(|| missing("idPrefix", DETAIL_FIELDS_GUIDANCE))?,
        "idPrefix",
        DETAIL_FIELDS_GUIDANCE,
    )?;
    let seed = parse_seed(arguments)?;
    let Some(density_value) = arguments.get("density") else {
        return Err(missing("density", DENSITY_GUIDANCE));
    };
    let density =
        parse_finite_number(density_value, "density", "density", DENSITY_GUIDANCE)?;
    if density <= 0.0 || density > 4096.0 {
        return Err(CompactArgumentError::new(
            "density",
            "density for detail presets must be greater than 0 and at most 4096",
            DENSITY_GUIDANCE,
        ));
    }
    let max_count = parse_integer(
        arguments,
        "maxCount",
        1,
        256,
        "maxCount must be an integer from 1 through 256.",
    )?;
    let scale = parse_finite_optional(
        arguments,
        "scale",
        "scale",
        "scale must be a finite number greater than 0 and at most 1000.",
    )?;
    if let Some(scale) = scale {
        if scale <= 0.0 || scale > 1000.0 {
            return Err(CompactArgumentError::new(
                "scale",
                "scale must be greater than 0 and at most 1000",
                "scale must be a finite number greater than 0 and at most 1000.",
            ));
        }
    }
    let clearance = parse_finite_optional(
        arguments,
        "clearance",
        "clearance",
        "clearance must be a finite number at least 0.",
    )?;
    if let Some(clearance) = clearance {
        if clearance < 0.0 {
            return Err(CompactArgumentError::new(
                "clearance",
                "clearance must be at least 0",
                "clearance must be a finite number at least 0.",
            ));
        }
    }
    let base_color = parse_color_field(arguments, "color", false, COLOR_GUIDANCE)?;

    let mut command = Map::new();
    command.insert("type".to_owned(), json!("detail-preset"));
    command.insert("preset".to_owned(), json!(preset));
    command.insert("groupId".to_owned(), json!(output_group_id));
    command.insert("idPrefix".to_owned(), json!(id_prefix));
    command.insert("seed".to_owned(), json!(seed));
    command.insert("density".to_owned(), json!(density));
    if let Some(max_count) = max_count {
        command.insert("maxCount".to_owned(), json!(max_count));
    }
    if let Some(scale) = scale {
        command.insert("scale".to_owned(), json!(scale));
    }
    if let Some(clearance) = clearance {
        command.insert("clearance".to_owned(), json!(clearance));
    }
    if let Some(color) = base_color {
        command.insert("baseColor".to_owned(), json!(color));
    }
    match targets {
        Targets::FaceIds(ids) => {
            command.insert("faceIds".to_owned(), json!(ids));
        }
        Targets::Group {
            group_id,
            include_descendants,
        } => {
            command.insert(
                "selector".to_owned(),
                selector_group(&group_id, include_descendants),
            );
        }
        Targets::Parts(ids) => {
            if ids.len() != 1 {
                return Err(CompactArgumentError::new(
                    "partIds",
                    "detail styling accepts at most one explicit partId",
                    DETAIL_TARGET_GUIDANCE,
                ));
            }
            command.insert("selector".to_owned(), selector_part_id(&ids[0]));
        }
        Targets::FaceRefs(_) => {
            return Err(CompactArgumentError::new(
                "faceRefs",
                "detail styling does not support named face targets",
                DETAIL_TARGET_GUIDANCE,
            ));
        }
    }
    Ok(vec![Value::Object(command)])
}

pub(crate) fn compile_style_parts(
    arguments: &Map<String, Value>,
) -> Result<StylePlan, CompactArgumentError> {
    reject_unknown_fields(arguments, &ALLOWED_FIELDS, "style_parts", FIELDS_GUIDANCE)?;

    let base_revision = parse_safe_revision(
        arguments
            .get("baseRevision")
            .ok_or_else(|| missing("baseRevision", REVISION_GUIDANCE))?,
        "baseRevision",
        REVISION_GUIDANCE,
    )?;
    let Some(style_value) = arguments.get("style") else {
        return Err(missing("style", STYLE_GUIDANCE));
    };
    let Some(style_text) = style_value.as_str() else {
        return Err(CompactArgumentError::new(
            "style",
            "style must be one of the compact styling kinds",
            STYLE_GUIDANCE,
        ));
    };
    let Some(style) = STYLE_KINDS.iter().copied().find(|kind| *kind == style_text) else {
        return Err(CompactArgumentError::new(
            "style",
            "style must be one of the compact styling kinds",
            STYLE_GUIDANCE,
        ));
    };
    let targets = parse_targets(arguments)?;

    let commands = match style {
        "color" => compile_color(arguments, targets)?,
        "material" => compile_material(arguments, targets)?,
        "gradient" => compile_gradient(arguments, targets)?,
        "stripes" => compile_stripes(arguments, targets)?,
        "pattern" => compile_pattern(arguments, targets)?,
        "panels" => compile_panels(arguments, targets)?,
        "detail" => compile_detail(arguments, targets)?,
        _ => unreachable!("style kind is validated against the fixed list"),
    };
    if commands.is_empty() {
        return Err(CompactArgumentError::new(
            "target",
            "style_parts produced no native commands",
            TARGET_GUIDANCE,
        ));
    }
    if commands.len() > MAX_GENERATED_COMMANDS {
        return Err(CompactArgumentError::new(
            "target",
            "style_parts expands beyond the native 64-command batch limit; split the request",
            TARGET_GUIDANCE,
        ));
    }
    let command_count = commands.len();
    Ok(StylePlan {
        kind: style,
        batch: build_edit_batch(base_revision, commands),
        command_count,
    })
}

/// Add a bounded styling summary to a successful native apply result without
/// altering its revision, affected ids, label or compact-success semantics.
pub(crate) fn with_style_report(mut value: Value, plan: &StylePlan) -> Value {
    if value.get("ok").and_then(Value::as_bool) != Some(true) {
        return value;
    }
    let mut counts = Map::new();
    if let Some(affected) = value.get("affected").and_then(Value::as_object) {
        let count_list = |key: &str, label: &str, counts: &mut Map<String, Value>| {
            if let Some(items) = affected.get(key).and_then(Value::as_array) {
                counts.insert(label.to_owned(), json!(items.len()));
            }
        };
        count_list("partIds", "parts", &mut counts);
        count_list("faceIds", "faces", &mut counts);
        count_list("textureIds", "textures", &mut counts);
        count_list("materialIds", "materials", &mut counts);
        count_list("groupIds", "groups", &mut counts);
    }
    if let Some(object) = value.as_object_mut() {
        object.insert(
            "style".to_owned(),
            json!({
                "kind": plan.kind,
                "commands": plan.command_count,
                "counts": Value::Object(counts),
            }),
        );
    }
    value
}

#[cfg(test)]
mod tests {
    use super::*;

    fn arguments(value: Value) -> Map<String, Value> {
        value.as_object().expect("object arguments").clone()
    }

    #[test]
    fn material_create_reuse_and_update_use_explicit_palette_material_ids() {
        let created = compile_style_parts(&arguments(json!({
            "baseRevision": 7,
            "style": "material",
            "materialAction": "create",
            "materialId": "finish-titanium",
            "materialName": "Titanium",
            "color": "#b8c4ce",
            "partIds": ["assembly-a-1", "assembly-a-2"]
        })))
        .expect("create plan");
        assert_eq!(
            created.batch,
            json!({
                "dslVersion": 1,
                "baseRevision": 7,
                "commands": [
                    {
                        "type": "create-material",
                        "materialId": "finish-titanium",
                        "name": "Titanium",
                        "color": [184, 196, 206, 255]
                    },
                    {
                        "type": "assign-material",
                        "selector": { "partId": "assembly-a-1" },
                        "materialId": "finish-titanium"
                    },
                    {
                        "type": "assign-material",
                        "selector": { "partId": "assembly-a-2" },
                        "materialId": "finish-titanium"
                    }
                ]
            })
        );

        let reused = compile_style_parts(&arguments(json!({
            "baseRevision": 8,
            "style": "material",
            "materialId": "finish-titanium",
            "groupId": "assembly-b"
        })))
        .expect("reuse plan");
        assert_eq!(
            reused.batch["commands"],
            json!([{
                "type": "assign-material",
                "selector": { "groupId": "assembly-b" },
                "materialId": "finish-titanium"
            }])
        );

        // Updating a palette material patches only name and colour; omitted
        // appearance fields (emissive, emissiveStrength, alphaMode, metallic,
        // roughness) are preserved by the native update-material command.
        let updated = compile_style_parts(&arguments(json!({
            "baseRevision": 9,
            "style": "material",
            "materialAction": "update",
            "materialId": "finish-titanium",
            "color": "#c6d0d8",
            "partIds": ["assembly-b-1"]
        })))
        .expect("update plan");
        assert_eq!(
            updated.batch["commands"],
            json!([
                {
                    "type": "update-material",
                    "materialId": "finish-titanium",
                    "color": [198, 208, 216, 255]
                },
                {
                    "type": "assign-material",
                    "selector": { "partId": "assembly-b-1" },
                    "materialId": "finish-titanium"
                }
            ])
        );
    }

    #[test]
    fn material_reuse_rejects_colour_and_name_and_unknown_material_remains_native() {
        let error = compile_style_parts(&arguments(json!({
            "baseRevision": 7,
            "style": "material",
            "materialId": "finish-titanium",
            "color": "#b8c4ce",
            "partIds": ["assembly-a-1"]
        })))
        .err()
        .expect("reuse rejects colour");
        assert_eq!(error.path, "materialAction");
        assert!(error.message.contains("reuse does not accept"));

        let update_missing = compile_style_parts(&arguments(json!({
            "baseRevision": 7,
            "style": "material",
            "materialAction": "update",
            "materialId": "finish-titanium",
            "partIds": ["assembly-a-1"]
        })))
        .err()
        .expect("update requires name or colour");
        assert_eq!(update_missing.path, "materialAction");
    }
}
