//! Compact-only `build_assembly` adapter (lowpoly-modler-2uz.5).
//!
//! One revision-pinned request compiles an ordered list of explicit steps
//! (group, create_part, assemble, repeat, style) into one canonical native
//! EditBatch. Reuse compact compilers for each concrete step; validate and
//! resolve explicit ids, palette aliases and material definitions in order;
//! reject duplicate ids, forward references, ambiguous color overrides,
//! nested batches and expansions beyond the native 64-command ceiling with
//! fixed guidance. Preflight goes through the real native
//! `edit-batch-preflight` inspection query; apply forwards once and maps
//! native command issue paths back to the originating step paths.

use std::collections::HashMap;

use serde_json::{json, Map, Value};

use crate::compact_adapter::{
    build_compact_edit_batch, parse_boolean, parse_color, parse_name, parse_reference_id,
    parse_safe_revision, parse_stable_id, reject_unknown_fields, CompactArgumentError,
};
use crate::compact_assemble::compile_assemble;
use crate::compact_create_part::compile_create_part;
use crate::compact_repeat::compile_repeat;
use crate::compact_style_parts::compile_style_parts;
use crate::{codes, SceneTransportError};

const MAX_STEPS: usize = 64;
const MAX_NATIVE_COMMANDS: usize = 64;
const MAX_PALETTE_ENTRIES: usize = 32;

const OPS: [&str; 5] = ["group", "create_part", "assemble", "repeat", "style"];
const STEP_BATCH_FIELDS: [&str; 5] = ["commands", "chunks", "steps", "batch", "dslVersion"];
const TOP_BATCH_FIELDS: [&str; 3] = ["commands", "chunks", "batch"];
const GROUP_FIELDS: [&str; 3] = ["groupId", "name", "parentGroupId"];
const ALLOWED_FIELDS: [&str; 4] = ["baseRevision", "preflight", "palette", "steps"];

const FIELDS_GUIDANCE: &str = "Allowed fields: baseRevision, preflight, palette, steps. Provide ordered explicit steps instead of a nested batch.";
const REVISION_GUIDANCE: &str =
    "Use the nonnegative integer revision from inspect_scene; stale revisions reject unchanged. Example: {\"baseRevision\":0}.";
const PREFLIGHT_GUIDANCE: &str =
    "preflight is an optional boolean: true plans the expanded batch through the read-only native edit-batch-preflight query without applying anything; false/omitted applies once.";
const PALETTE_GUIDANCE: &str =
    "palette is an optional object mapping stable-id aliases to colours (hex string or four integer RGBA channels 0-255), at most 32 entries. Steps refer to aliases with colorRef.";
const STEPS_GUIDANCE: &str =
    "steps must be an array of 1 to 64 ordered step objects; each has op: group, create_part, assemble, repeat or style. Steps cannot be nested batches and cannot carry baseRevision.";
const OP_GUIDANCE: &str = "op must be one of group, create_part, assemble, repeat or style.";
const NESTED_GUIDANCE: &str =
    "Nested batches are not supported. Put each operation in the ordered steps array instead of apply_edits/commands/chunks/dslVersion.";
const DUPLICATE_GUIDANCE: &str =
    "Every explicit part, group and created material id must be defined at most once across the assembly steps. Rename or reuse the earlier id.";
const FORWARD_GUIDANCE: &str =
    "References must name an existing stored id from inspect_scene or an id defined by an earlier step in this assembly. Reorder the steps so the definition comes first.";
const SELF_REFERENCE_GUIDANCE: &str =
    "A step cannot reference an id it defines itself. Reference an existing id or an earlier step's id.";
const COLOR_REF_GUIDANCE: &str =
    "colorRef must be a palette alias defined in the top-level palette object of this same request. Example: {\"palette\":{\"case\":\"#556070\"}} with \"colorRef\":\"case\".";
const AMBIGUOUS_COLOR_GUIDANCE: &str =
    "Set either color or colorRef for a step, never both. Use colorRef for a shared palette alias or color for one literal colour.";
const COLOR_REF_OP_GUIDANCE: &str =
    "colorRef is supported only by create_part, assemble connect and style steps that accept color (color, material, pattern, detail).";
const PARENT_REF_GUIDANCE: &str =
    "parentGroupId must name an existing stored group id or a group id created by an earlier step.";
const EXPANSION_GUIDANCE: &str =
    "The expanded steps produce more than the native 64-command batch ceiling. Split the assembly into smaller build_assembly or apply_edits calls; batches are never silently split.";
const GROUP_FIELDS_GUIDANCE: &str =
    "group step fields: op, groupId, name, optional parentGroupId. Example: {\"op\":\"group\",\"groupId\":\"kiosk\",\"name\":\"Kiosk\"}.";
const GROUP_ID_GUIDANCE: &str =
    "groupId is a stable id of 1-128 characters: a letter or digit followed by letters, digits, dot, underscore or hyphen.";
const GROUP_NAME_GUIDANCE: &str = "name must be nonblank and at most 120 code points.";
const STEP_FIELD_GUIDANCE: &str =
    "Per-step baseRevision is not allowed; pin one baseRevision at the top level of build_assembly.";

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct BuildAssemblyError {
    pub path: String,
    pub message: String,
    pub guidance: String,
}

impl BuildAssemblyError {
    fn new(
        path: impl Into<String>,
        message: impl Into<String>,
        guidance: impl Into<String>,
    ) -> Self {
        Self {
            path: path.into(),
            message: message.into(),
            guidance: guidance.into(),
        }
    }

    fn from_compact(error: CompactArgumentError) -> Self {
        Self::new(error.path, error.message, error.guidance)
    }

    fn at_step(index: usize, error: CompactArgumentError) -> Self {
        let path = if error.path.is_empty() || error.path == "arguments" {
            format!("steps[{index}]")
        } else {
            format!("steps[{index}].{}", error.path)
        };
        Self::new(path, error.message, error.guidance)
    }
}

/// One validated, bounded assembly ready to preflight or apply.
pub(crate) struct AssemblyPlan {
    pub base_revision: u64,
    pub preflight: bool,
    pub batch: Value,
    commands: Vec<Value>,
    command_steps: Vec<usize>,
    step_count: usize,
    declared_part_ids: Vec<String>,
    declared_group_ids: Vec<String>,
    declared_material_ids: Vec<String>,
}

impl AssemblyPlan {
    pub fn command_count(&self) -> usize {
        self.commands.len()
    }

    pub fn step_count(&self) -> usize {
        self.step_count
    }

    pub fn preflight_query(&self) -> Value {
        json!({
            "kind": "edit-batch-preflight",
            "baseRevision": self.base_revision,
            "commands": self.commands,
        })
    }

    /// Error path for a role-policy denial at one compiled command index,
    /// mapped back to the originating `steps[i].op` step.
    pub(crate) fn role_step_path(&self, index: usize) -> String {
        match self.command_steps.get(index) {
            Some(step) => format!("steps[{step}].op"),
            None => format!("commands[{index}].type"),
        }
    }

    fn map_path(&self, path: &str) -> String {
        let Some(rest) = path.strip_prefix("commands[") else {
            return path.to_owned();
        };
        let Some(end) = rest.find(']') else {
            return path.to_owned();
        };
        let Ok(index) = rest[..end].parse::<usize>() else {
            return path.to_owned();
        };
        let Some(&step) = self.command_steps.get(index) else {
            return path.to_owned();
        };
        format!("steps[{step}]{}", &rest[end + 1..])
    }
}

fn missing(path: &str, guidance: &str) -> BuildAssemblyError {
    BuildAssemblyError::new(
        path.to_owned(),
        format!("missing required field {path}"),
        guidance,
    )
}

fn parse_palette(value: Option<&Value>) -> Result<HashMap<String, [u8; 4]>, BuildAssemblyError> {
    let mut palette = HashMap::new();
    let Some(value) = value else {
        return Ok(palette);
    };
    let Some(object) = value.as_object() else {
        return Err(BuildAssemblyError::new(
            "palette",
            "palette must be an object mapping aliases to colours",
            PALETTE_GUIDANCE,
        ));
    };
    if object.is_empty() || object.len() > MAX_PALETTE_ENTRIES {
        return Err(BuildAssemblyError::new(
            "palette",
            "palette must contain 1 to 32 named colours",
            PALETTE_GUIDANCE,
        ));
    }
    for (key, entry) in object {
        let alias_value = Value::String(key.clone());
        parse_stable_id(&alias_value, "palette", PALETTE_GUIDANCE)
            .map_err(BuildAssemblyError::from_compact)?;
        let color = parse_color(entry, "palette", PALETTE_GUIDANCE)
            .map_err(BuildAssemblyError::from_compact)?;
        palette.insert(key.clone(), color);
    }
    Ok(palette)
}

struct StepDefinitions {
    node_defs: HashMap<String, usize>,
    material_defs: HashMap<String, usize>,
    duplicates: HashMap<usize, String>,
}

fn register_definition(
    map: &mut HashMap<String, usize>,
    duplicates: &mut HashMap<usize, String>,
    index: usize,
    field: &str,
    id: &str,
) {
    match map.get(id) {
        Some(&existing) if existing != index => {
            duplicates.entry(index).or_insert_with(|| field.to_owned());
        }
        _ => {
            map.entry(id.to_owned()).or_insert(index);
        }
    }
}

fn step_op<'a>(
    object: &'a Map<String, Value>,
    index: usize,
) -> Result<&'a str, BuildAssemblyError> {
    let Some(value) = object.get("op") else {
        return Err(missing(&format!("steps[{index}].op"), OP_GUIDANCE));
    };
    let Some(op) = value.as_str() else {
        return Err(BuildAssemblyError::new(
            format!("steps[{index}].op"),
            "step op must be a string naming one operation",
            OP_GUIDANCE,
        ));
    };
    if OPS.contains(&op) {
        return Ok(op);
    }
    if matches!(
        op,
        "apply_edits" | "batch" | "build_assembly" | "transaction"
    ) {
        return Err(BuildAssemblyError::new(
            format!("steps[{index}].op"),
            "nested batch operations are not accepted as steps",
            NESTED_GUIDANCE,
        ));
    }
    Err(BuildAssemblyError::new(
        format!("steps[{index}].op"),
        "step op must be one of group, create_part, assemble, repeat or style",
        OP_GUIDANCE,
    ))
}

fn collect_definitions(items: &[Value]) -> Result<StepDefinitions, BuildAssemblyError> {
    let mut definitions = StepDefinitions {
        node_defs: HashMap::new(),
        material_defs: HashMap::new(),
        duplicates: HashMap::new(),
    };
    for (index, item) in items.iter().enumerate() {
        let Some(object) = item.as_object() else {
            return Err(BuildAssemblyError::new(
                format!("steps[{index}]"),
                "each assembly step must be an object with op",
                STEPS_GUIDANCE,
            ));
        };
        for field in STEP_BATCH_FIELDS {
            if object.contains_key(field) {
                return Err(BuildAssemblyError::new(
                    format!("steps[{index}].{field}"),
                    "nested batches are not accepted; list explicit ordered steps",
                    NESTED_GUIDANCE,
                ));
            }
        }
        let op = step_op(object, index)?;
        if object.contains_key("baseRevision") {
            return Err(BuildAssemblyError::new(
                format!("steps[{index}].baseRevision"),
                "baseRevision is only allowed at the top level of build_assembly",
                STEP_FIELD_GUIDANCE,
            ));
        }
        match op {
            "group" => {
                if let Some(id) = object.get("groupId").and_then(Value::as_str) {
                    register_definition(
                        &mut definitions.node_defs,
                        &mut definitions.duplicates,
                        index,
                        "groupId",
                        id,
                    );
                }
            }
            "create_part" => {
                if let Some(id) = object.get("partId").and_then(Value::as_str) {
                    register_definition(
                        &mut definitions.node_defs,
                        &mut definitions.duplicates,
                        index,
                        "partId",
                        id,
                    );
                }
            }
            "assemble" => {
                if object.get("mode").and_then(Value::as_str) == Some("connect") {
                    if let Some(id) = object.get("partId").and_then(Value::as_str) {
                        register_definition(
                            &mut definitions.node_defs,
                            &mut definitions.duplicates,
                            index,
                            "partId",
                            id,
                        );
                    }
                }
            }
            "style" => {
                let style = object.get("style").and_then(Value::as_str);
                if style == Some("material") {
                    let action = object
                        .get("materialAction")
                        .and_then(Value::as_str)
                        .unwrap_or("reuse");
                    if action == "create" {
                        if let Some(id) = object.get("materialId").and_then(Value::as_str) {
                            register_definition(
                                &mut definitions.material_defs,
                                &mut definitions.duplicates,
                                index,
                                "materialId",
                                id,
                            );
                        }
                    }
                }
                if style == Some("detail") {
                    if let Some(id) = object.get("outputGroupId").and_then(Value::as_str) {
                        register_definition(
                            &mut definitions.node_defs,
                            &mut definitions.duplicates,
                            index,
                            "outputGroupId",
                            id,
                        );
                    }
                }
            }
            _ => {}
        }
    }
    Ok(definitions)
}

fn check_node_ref(
    definitions: &StepDefinitions,
    index: usize,
    value: Option<&Value>,
    field_path: &str,
) -> Result<(), BuildAssemblyError> {
    let Some(id) = value.and_then(Value::as_str) else {
        return Ok(());
    };
    let Some(&defined_at) = definitions.node_defs.get(id) else {
        return Ok(());
    };
    let path = format!("steps[{index}].{field_path}");
    if defined_at > index {
        return Err(BuildAssemblyError::new(
            path,
            "forward reference: id is defined by a later assembly step",
            FORWARD_GUIDANCE,
        ));
    }
    if defined_at == index {
        return Err(BuildAssemblyError::new(
            path,
            "step cannot reference an id it defines itself",
            SELF_REFERENCE_GUIDANCE,
        ));
    }
    Ok(())
}

fn check_material_ref(
    definitions: &StepDefinitions,
    index: usize,
    value: Option<&Value>,
    field_path: &str,
) -> Result<(), BuildAssemblyError> {
    let Some(id) = value.and_then(Value::as_str) else {
        return Ok(());
    };
    let Some(&defined_at) = definitions.material_defs.get(id) else {
        return Ok(());
    };
    let path = format!("steps[{index}].{field_path}");
    if defined_at > index {
        return Err(BuildAssemblyError::new(
            path,
            "forward reference: material is created by a later assembly step",
            FORWARD_GUIDANCE,
        ));
    }
    if defined_at == index {
        return Err(BuildAssemblyError::new(
            path,
            "step cannot reference a material it defines itself",
            SELF_REFERENCE_GUIDANCE,
        ));
    }
    Ok(())
}

fn validate_step_references(
    definitions: &StepDefinitions,
    index: usize,
    op: &str,
    object: &Map<String, Value>,
) -> Result<(), BuildAssemblyError> {
    match op {
        "group" => {
            check_node_ref(
                definitions,
                index,
                object.get("parentGroupId"),
                "parentGroupId",
            )?;
        }
        "create_part" => {
            check_node_ref(
                definitions,
                index,
                object.get("parentGroupId"),
                "parentGroupId",
            )?;
            if let Some(placement) = object.get("placement").and_then(Value::as_object) {
                check_node_ref(
                    definitions,
                    index,
                    placement.get("relativeTo"),
                    "placement.relativeTo",
                )?;
            }
        }
        "assemble" => {
            let mode = object.get("mode").and_then(Value::as_str);
            match mode {
                Some("attach") => {
                    check_node_ref(definitions, index, object.get("nodeId"), "nodeId")?;
                    check_node_ref(
                        definitions,
                        index,
                        object.get("parentGroupId"),
                        "parentGroupId",
                    )?;
                }
                Some("fit") => {
                    check_node_ref(definitions, index, object.get("partId"), "partId")?;
                }
                Some("connect") => {
                    check_node_ref(
                        definitions,
                        index,
                        object.get("parentGroupId"),
                        "parentGroupId",
                    )?;
                }
                Some("mirror") => {
                    check_node_ref(definitions, index, object.get("partId"), "partId")?;
                    check_node_ref(definitions, index, object.get("groupId"), "groupId")?;
                }
                Some("placement") | None => {
                    check_node_ref(definitions, index, object.get("partId"), "partId")?;
                    if let Some(placement) = object.get("placement").and_then(Value::as_object) {
                        check_node_ref(
                            definitions,
                            index,
                            placement.get("relativeTo"),
                            "placement.relativeTo",
                        )?;
                    }
                }
                Some(_) => {}
            }
        }
        "repeat" => {
            check_node_ref(definitions, index, object.get("partId"), "partId")?;
            check_node_ref(definitions, index, object.get("groupId"), "groupId")?;
        }
        "style" => {
            if let Some(ids) = object.get("partIds").and_then(Value::as_array) {
                for id in ids {
                    check_node_ref(definitions, index, Some(id), "partIds")?;
                }
            }
            check_node_ref(definitions, index, object.get("groupId"), "groupId")?;
            if let Some(refs) = object.get("faceRefs").and_then(Value::as_array) {
                for entry in refs {
                    if let Some(entry_object) = entry.as_object() {
                        check_node_ref(definitions, index, entry_object.get("partId"), "faceRefs")?;
                    }
                }
            }
            let style = object.get("style").and_then(Value::as_str);
            if style == Some("material") {
                let action = object
                    .get("materialAction")
                    .and_then(Value::as_str)
                    .unwrap_or("reuse");
                if action != "create" {
                    check_material_ref(definitions, index, object.get("materialId"), "materialId")?;
                }
            }
        }
        _ => {}
    }
    Ok(())
}

fn resolve_color_ref(
    object: &Map<String, Value>,
    index: usize,
    op: &str,
    palette: &HashMap<String, [u8; 4]>,
) -> Result<Option<[u8; 4]>, BuildAssemblyError> {
    let Some(value) = object.get("colorRef") else {
        return Ok(None);
    };
    let allowed = match op {
        "create_part" => true,
        "assemble" => object.get("mode").and_then(Value::as_str) == Some("connect"),
        "style" => matches!(
            object.get("style").and_then(Value::as_str),
            Some("color" | "material" | "pattern" | "detail")
        ),
        _ => false,
    };
    let path = format!("steps[{index}].colorRef");
    if !allowed {
        return Err(BuildAssemblyError::new(
            path,
            "colorRef is not supported by this step",
            COLOR_REF_OP_GUIDANCE,
        ));
    }
    if object.contains_key("color") {
        return Err(BuildAssemblyError::new(
            path,
            "step cannot set both color and colorRef",
            AMBIGUOUS_COLOR_GUIDANCE,
        ));
    }
    let alias_value = value.clone();
    let alias = parse_stable_id(&alias_value, "colorRef", COLOR_REF_GUIDANCE).map_err(|error| {
        BuildAssemblyError::new(path.clone(), error.message, COLOR_REF_GUIDANCE)
    })?;
    let Some(color) = palette.get(&alias) else {
        return Err(BuildAssemblyError::new(
            path,
            "colorRef does not name an entry in the top-level palette",
            COLOR_REF_GUIDANCE,
        ));
    };
    Ok(Some(*color))
}

fn compile_group_step(
    object: &Map<String, Value>,
    index: usize,
) -> Result<Vec<Value>, BuildAssemblyError> {
    let mut args = object.clone();
    args.remove("op");
    reject_unknown_fields(&args, &GROUP_FIELDS, "group", GROUP_FIELDS_GUIDANCE)
        .map_err(|error| BuildAssemblyError::at_step(index, error))?;
    let group_id = parse_stable_id(
        args.get("groupId")
            .ok_or_else(|| missing("groupId", GROUP_ID_GUIDANCE))?,
        "groupId",
        GROUP_ID_GUIDANCE,
    )
    .map_err(|error| BuildAssemblyError::at_step(index, error))?;
    let name = parse_name(
        args.get("name")
            .ok_or_else(|| missing("name", GROUP_NAME_GUIDANCE))?,
        "name",
        GROUP_NAME_GUIDANCE,
    )
    .map_err(|error| BuildAssemblyError::at_step(index, error))?;
    let parent_group_id = match args.get("parentGroupId") {
        None | Some(Value::Null) => None,
        Some(value) => Some(
            parse_reference_id(value, "parentGroupId", PARENT_REF_GUIDANCE)
                .map_err(|error| BuildAssemblyError::at_step(index, error))?,
        ),
    };
    let mut command = Map::new();
    command.insert("type".to_owned(), json!("create-group"));
    command.insert("groupId".to_owned(), json!(group_id));
    command.insert("name".to_owned(), json!(name));
    if let Some(parent_group_id) = parent_group_id {
        command.insert("parentGroupId".to_owned(), json!(parent_group_id));
    }
    Ok(vec![Value::Object(command)])
}

fn compile_step_commands(
    op: &str,
    object: &Map<String, Value>,
    index: usize,
    base_revision: u64,
    color: Option<[u8; 4]>,
) -> Result<Vec<Value>, BuildAssemblyError> {
    if op == "group" {
        return compile_group_step(object, index);
    }
    let mut args = Map::new();
    for (key, value) in object {
        if key == "op" || key == "colorRef" {
            continue;
        }
        args.insert(key.clone(), value.clone());
    }
    if let Some(color) = color {
        args.insert("color".to_owned(), json!(color.to_vec()));
    }
    args.insert("baseRevision".to_owned(), json!(base_revision));
    let batch = match op {
        "create_part" => compile_create_part(&args),
        "assemble" => compile_assemble(&args),
        "repeat" => compile_repeat(&args),
        "style" => compile_style_parts(&args).map(|plan| plan.batch),
        _ => {
            return Err(BuildAssemblyError::new(
                format!("steps[{index}].op"),
                "step op must be one of group, create_part, assemble, repeat or style",
                OP_GUIDANCE,
            ))
        }
    }
    .map_err(|error| BuildAssemblyError::at_step(index, error))?;
    let Some(commands) = batch.get("commands").and_then(Value::as_array) else {
        return Err(BuildAssemblyError::new(
            format!("steps[{index}]"),
            "compact step compiler produced no native commands",
            STEPS_GUIDANCE,
        ));
    };
    Ok(commands.clone())
}

/// Compile one revision-pinned assembly request into one canonical native
/// EditBatch. Pure validation and compilation; no transport calls here.
pub(crate) fn compile_build_assembly(
    arguments: &Map<String, Value>,
) -> Result<AssemblyPlan, BuildAssemblyError> {
    for field in TOP_BATCH_FIELDS {
        if arguments.contains_key(field) {
            return Err(BuildAssemblyError::new(
                field,
                "nested batches are not accepted; list explicit ordered steps",
                NESTED_GUIDANCE,
            ));
        }
    }
    reject_unknown_fields(
        arguments,
        &ALLOWED_FIELDS,
        "build_assembly",
        FIELDS_GUIDANCE,
    )
    .map_err(BuildAssemblyError::from_compact)?;

    let base_revision = parse_safe_revision(
        arguments
            .get("baseRevision")
            .ok_or_else(|| missing("baseRevision", REVISION_GUIDANCE))?,
        "baseRevision",
        REVISION_GUIDANCE,
    )
    .map_err(BuildAssemblyError::from_compact)?;

    let preflight = match arguments.get("preflight") {
        None | Some(Value::Null) => false,
        Some(value) => parse_boolean(value, "preflight", "preflight", PREFLIGHT_GUIDANCE)
            .map_err(BuildAssemblyError::from_compact)?,
    };

    let palette = parse_palette(arguments.get("palette"))?;

    let steps_value = arguments
        .get("steps")
        .ok_or_else(|| missing("steps", STEPS_GUIDANCE))?;
    let Some(items) = steps_value.as_array() else {
        return Err(BuildAssemblyError::new(
            "steps",
            "steps must be an array of 1 to 64 ordered step objects",
            STEPS_GUIDANCE,
        ));
    };
    if items.is_empty() || items.len() > MAX_STEPS {
        return Err(BuildAssemblyError::new(
            "steps",
            "steps must contain 1 to 64 ordered step objects",
            STEPS_GUIDANCE,
        ));
    }

    let definitions = collect_definitions(items)?;
    let mut commands: Vec<Value> = Vec::new();
    let mut command_steps: Vec<usize> = Vec::new();
    let mut declared_part_ids = Vec::new();
    let mut declared_group_ids = Vec::new();
    let mut declared_material_ids = Vec::new();

    for (index, item) in items.iter().enumerate() {
        let object = item
            .as_object()
            .expect("step objects were validated in collect_definitions");
        if let Some(field) = definitions.duplicates.get(&index) {
            return Err(BuildAssemblyError::new(
                format!("steps[{index}].{field}"),
                "duplicate id defined by more than one assembly step",
                DUPLICATE_GUIDANCE,
            ));
        }
        let op = step_op(object, index)?;
        validate_step_references(&definitions, index, op, object)?;
        let color = resolve_color_ref(object, index, op, &palette)?;
        let step_commands = compile_step_commands(op, object, index, base_revision, color)?;
        if commands.len() + step_commands.len() > MAX_NATIVE_COMMANDS {
            return Err(BuildAssemblyError::new(
                format!("steps[{index}]"),
                "assembly expands beyond the native 64-command batch ceiling",
                EXPANSION_GUIDANCE,
            ));
        }
        for command in step_commands {
            command_steps.push(index);
            commands.push(command);
        }
        match op {
            "group" => {
                if let Some(id) = object.get("groupId").and_then(Value::as_str) {
                    declared_group_ids.push(id.to_owned());
                }
            }
            "create_part" => {
                if let Some(id) = object.get("partId").and_then(Value::as_str) {
                    declared_part_ids.push(id.to_owned());
                }
            }
            "assemble" => {
                if object.get("mode").and_then(Value::as_str) == Some("connect") {
                    if let Some(id) = object.get("partId").and_then(Value::as_str) {
                        declared_part_ids.push(id.to_owned());
                    }
                }
            }
            "style" => {
                let style = object.get("style").and_then(Value::as_str);
                if style == Some("material")
                    && object
                        .get("materialAction")
                        .and_then(Value::as_str)
                        .unwrap_or("reuse")
                        == "create"
                {
                    if let Some(id) = object.get("materialId").and_then(Value::as_str) {
                        declared_material_ids.push(id.to_owned());
                    }
                }
                if style == Some("detail") {
                    if let Some(id) = object.get("outputGroupId").and_then(Value::as_str) {
                        declared_group_ids.push(id.to_owned());
                    }
                }
            }
            _ => {}
        }
    }

    let batch = build_compact_edit_batch(base_revision, commands.clone());
    Ok(AssemblyPlan {
        base_revision,
        preflight,
        batch,
        commands,
        command_steps,
        step_count: items.len(),
        declared_part_ids,
        declared_group_ids,
        declared_material_ids,
    })
}

fn map_path_string(plan: &AssemblyPlan, path: &str) -> String {
    plan.map_path(path)
}

/// Map native `commands[i]` issue paths back onto the originating step
/// paths (`steps[j]...`) without changing result codes or remaining fields.
pub(crate) fn map_native_result(mut value: Value, plan: &AssemblyPlan) -> Value {
    let Some(object) = value.as_object_mut() else {
        return value;
    };
    if let Some(path) = object.get("path").and_then(Value::as_str) {
        let mapped = map_path_string(plan, path);
        if mapped != path {
            object.insert("path".to_owned(), Value::String(mapped));
        }
    }
    if let Some(issues) = object.get_mut("issues").and_then(Value::as_array_mut) {
        for issue in issues {
            let Some(issue_object) = issue.as_object_mut() else {
                continue;
            };
            if let Some(path) = issue_object.get("path").and_then(Value::as_str) {
                let mapped = map_path_string(plan, path);
                if mapped != path {
                    issue_object.insert("path".to_owned(), Value::String(mapped));
                }
            }
        }
    }
    value
}

/// Map any native command-index path inside a transport error's sanitized
/// details back to the originating step path.
pub(crate) fn map_transport_error(
    mut error: SceneTransportError,
    plan: &AssemblyPlan,
) -> SceneTransportError {
    if let Some(details) = &mut error.details {
        details.path = map_path_string(plan, &details.path);
    }
    error
}

/// Add a bounded assembly summary to a successful result while preserving
/// the native revision, affected ids, compact block and label semantics.
pub(crate) fn with_assembly_report(mut value: Value, plan: &AssemblyPlan) -> Value {
    if value.get("ok").and_then(Value::as_bool) != Some(true) {
        return value;
    }
    let mut counts = Map::new();
    if let Some(affected) = value.get("affected").and_then(Value::as_object) {
        let labels = [
            ("partIds", "parts"),
            ("faceIds", "faces"),
            ("groupIds", "groups"),
            ("materialIds", "materials"),
            ("textureIds", "textures"),
            ("clipIds", "clips"),
            ("cameraIds", "cameras"),
            ("vertexIds", "vertices"),
        ];
        for (key, label) in labels {
            if let Some(items) = affected.get(key).and_then(Value::as_array) {
                counts.insert(label.to_owned(), json!(items.len()));
            }
        }
    }
    let mut declared = Map::new();
    if !plan.declared_part_ids.is_empty() {
        declared.insert("partIds".to_owned(), json!(plan.declared_part_ids));
    }
    if !plan.declared_group_ids.is_empty() {
        declared.insert("groupIds".to_owned(), json!(plan.declared_group_ids));
    }
    if !plan.declared_material_ids.is_empty() {
        declared.insert("materialIds".to_owned(), json!(plan.declared_material_ids));
    }
    let mut report = Map::new();
    report.insert("steps".to_owned(), json!(plan.step_count()));
    report.insert("commands".to_owned(), json!(plan.command_count()));
    if !counts.is_empty() {
        report.insert("counts".to_owned(), Value::Object(counts));
    }
    if !declared.is_empty() {
        report.insert("declared".to_owned(), Value::Object(declared));
    }
    if let Some(object) = value.as_object_mut() {
        object.insert("assembly".to_owned(), Value::Object(report));
    }
    value
}

/// Shape a preflight result as a tool result: failures keep the native
/// `ok:false` payload and become tool errors, successes pass through with
/// the bounded assembly summary.
pub(crate) fn preflight_result(value: Value) -> crate::CallToolResult {
    match value.get("ok").and_then(Value::as_bool) {
        Some(ok) => crate::tool_result(value, !ok),
        None => crate::tool_error(
            codes::INCOMPATIBLE,
            "The Modler app returned an unexpected preflight result.",
        ),
    }
}
