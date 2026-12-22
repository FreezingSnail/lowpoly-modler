//! Compact-only `inspect_object` projection (lowpoly-modler-dtw.9).
//!
//! Combines existing read-only `inspect_scene` queries (`spatial` and
//! `contact-graph`) into one compact, revision-consistent object read for a
//! stored part/group or the current selection. Nothing here mutates the scene
//! and no mesh vertices, edges or face loops are ever projected into the
//! result. Every underlying query response is pinned to the first inspected
//! revision; a changed revision fails with `stale-revision` instead of mixing
//! rows from different revisions.
//!
//! Selection resolution: no native inspection query returns selected ids
//! (the `summary` query reports counts only). The compact helper therefore
//! projects `selection` from one internal full `inspect_scene` read and drops
//! every mesh/group/part/face row before returning to the agent. The agent
//! receives only selected ids and revision; no face rows cross the tool
//! boundary.

use serde_json::{json, Map, Value};

use crate::{
    codes, tool_error, tool_result, transport_error_result, CatalogProfile, JsonObject,
    SceneServer, SceneTransport,
};

const SELECTION_NOTE: &str = "Selected ids are projected helper-side from one internal full inspection because no targeted selection query exists; no mesh or face rows are returned.";

const OBJECT_NOTE: &str = "Uses existing spatial and contact-graph queries pinned to one revision; no mesh/face rows are returned and the scene is never changed.";

/// Validate and dispatch one compact-only `inspect_object` call.
pub(crate) async fn inspect_object_value(
    server: &SceneServer,
    arguments: JsonObject,
) -> crate::CallToolResult {
    if server.catalog_profile != CatalogProfile::Compact {
        return tool_error(
            "invalid-arguments",
            "inspect_object is only advertised by the compact catalog profile.",
        );
    }
    let request = match InspectObjectRequest::parse(&arguments) {
        Ok(request) => request,
        Err(message) => return tool_error("invalid-arguments", message),
    };
    let transport = server.transport.as_ref();
    if request.selection {
        inspect_selection(transport, request.base_revision).await
    } else {
        inspect_node(
            transport,
            request.node_id.as_deref().unwrap(),
            request.base_revision,
        )
        .await
    }
}

struct InspectObjectRequest {
    node_id: Option<String>,
    selection: bool,
    base_revision: Option<u64>,
}

impl InspectObjectRequest {
    fn parse(arguments: &JsonObject) -> Result<Self, &'static str> {
        const INVALID: &str = "inspect_object accepts { nodeId } or { selection: true }, optionally with baseRevision as a non-negative safe integer.";
        for key in arguments.keys() {
            if !matches!(key.as_str(), "nodeId" | "selection" | "baseRevision") {
                return Err(INVALID);
            }
        }
        let base_revision = match arguments.get("baseRevision") {
            None => None,
            Some(Value::Number(number)) => match number.as_u64() {
                Some(revision) if revision <= 9_007_199_254_740_991 => Some(revision),
                _ => return Err(INVALID),
            },
            Some(_) => return Err(INVALID),
        };
        let selection = match arguments.get("selection") {
            None => false,
            Some(Value::Bool(selection)) => *selection,
            Some(_) => return Err(INVALID),
        };
        let node_id = match arguments.get("nodeId") {
            None => None,
            Some(Value::String(id))
                if !id.trim().is_empty() && id.len() <= 256 && !id.contains('\0') =>
            {
                Some(id.clone())
            }
            Some(_) => return Err(INVALID),
        };
        if selection && node_id.is_some() {
            return Err(INVALID);
        }
        if !selection && node_id.is_none() {
            return Err(INVALID);
        }
        Ok(Self {
            node_id,
            selection,
            base_revision,
        })
    }
}

fn query_map(value: Value) -> Map<String, Value> {
    match value {
        Value::Object(map) => map,
        _ => unreachable!("query literals are objects"),
    }
}

fn incompatible(message: &'static str) -> crate::CallToolResult {
    tool_error(codes::INCOMPATIBLE, message)
}

fn stale_revision(pinned: u64, current: u64) -> crate::CallToolResult {
    tool_error(
        "stale-revision",
        &format!(
            "inspect_object pinned revision {pinned} but an inspection reported revision {current}; no rows were mixed. Reinspect and retry."
        ),
    )
}

fn response_revision(value: &Value) -> Option<u64> {
    value.get("revision").and_then(Value::as_u64)
}

async fn inspect_queries(
    transport: &dyn SceneTransport,
    queries: Vec<(&'static str, Value)>,
    base_revision: Option<u64>,
) -> Result<Vec<Value>, crate::CallToolResult> {
    let mut pinned: Option<u64> = None;
    let mut responses = Vec::with_capacity(queries.len());
    for (label, query) in queries {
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
        if let Some(base) = base_revision {
            if revision != base {
                return Err(stale_revision(base, revision));
            }
        }
        match pinned {
            None => pinned = Some(revision),
            Some(pinned) if pinned != revision => {
                return Err(stale_revision(pinned, revision));
            }
            Some(_) => {}
        }
        let kind_ok = matches!(
            (label, response.get("kind").and_then(Value::as_str)),
            ("spatial", Some("spatial")) | ("contact-graph", Some("contact-graph"))
        );
        if !kind_ok {
            return Err(incompatible(
                "The Modler app returned an unexpected object inspection row.",
            ));
        }
        responses.push(response);
    }
    Ok(responses)
}

async fn inspect_selection(
    transport: &dyn SceneTransport,
    base_revision: Option<u64>,
) -> crate::CallToolResult {
    let response = match transport.inspect(None).await {
        Ok(response) => response,
        Err(error) => return transport_error_result(error),
    };
    let revision = match response_revision(&response) {
        Some(revision) => revision,
        None => {
            return incompatible(
                "The Modler app returned a full inspection without a valid revision.",
            )
        }
    };
    if let Some(base) = base_revision {
        if revision != base {
            return stale_revision(base, revision);
        }
    }
    let selection = match response.get("selection").and_then(Value::as_object) {
        Some(selection) => selection,
        None => {
            return incompatible(
                "The Modler app returned a full inspection without a selection record.",
            )
        }
    };
    let part_ids = match selection.get("partIds").and_then(Value::as_array) {
        Some(ids) => ids.clone(),
        None => return incompatible("The Modler app returned an unexpected selection record."),
    };
    let group_ids = match selection.get("groupIds").and_then(Value::as_array) {
        Some(ids) => ids.clone(),
        None => return incompatible("The Modler app returned an unexpected selection record."),
    };
    let face_ids = match selection.get("faceIds").and_then(Value::as_array) {
        Some(ids) => ids.clone(),
        None => return incompatible("The Modler app returned an unexpected selection record."),
    };
    let all_strings = |ids: &[Value]| ids.iter().all(|id| id.is_string());
    if !all_strings(&part_ids) || !all_strings(&group_ids) || !all_strings(&face_ids) {
        return incompatible("The Modler app returned an unexpected selection record.");
    }
    let value = json!({
        "kind": "selection",
        "revision": revision,
        "selection": {
            "partIds": part_ids,
            "groupIds": group_ids,
            "faceIds": face_ids,
        },
        "counts": {
            "partCount": part_ids.len(),
            "groupCount": group_ids.len(),
            "faceCount": face_ids.len(),
        },
        "note": SELECTION_NOTE,
    });
    tool_result(value, false)
}

async fn inspect_node(
    transport: &dyn SceneTransport,
    node_id: &str,
    base_revision: Option<u64>,
) -> crate::CallToolResult {
    let first_query = json!({ "kind": "spatial", "nodeId": node_id });
    let first =
        match inspect_queries(transport, vec![("spatial", first_query)], base_revision).await {
            Ok(mut responses) => responses.remove(0),
            Err(result) => return result,
        };
    let revision = match response_revision(&first) {
        Some(revision) => revision,
        None => return incompatible("The Modler app returned a spatial row without a revision."),
    };
    let node_id_returned = first.get("nodeId").and_then(Value::as_str);
    if node_id_returned != Some(node_id) {
        return incompatible("The Modler app returned a spatial row for another node.");
    }
    let node_kind = match first.get("nodeKind").and_then(Value::as_str) {
        Some(kind @ ("part" | "group")) => kind,
        _ => return incompatible("The Modler app returned an unexpected spatial node kind."),
    };
    let is_group = node_kind == "group";

    let row = if is_group {
        let second_query =
            json!({ "kind": "spatial", "nodeId": node_id, "includeDescendants": true });
        match inspect_queries(transport, vec![("spatial", second_query)], Some(revision)).await {
            Ok(mut responses) => {
                let second = responses.remove(0);
                if second.get("nodeId").and_then(Value::as_str) != Some(node_id)
                    || second.get("nodeKind").and_then(Value::as_str) != Some("group")
                {
                    return incompatible("The Modler app returned a spatial row for another node.");
                }
                second
            }
            Err(result) => return result,
        }
    } else {
        first
    };

    let contact_query = if is_group {
        json!({
            "kind": "contact-graph",
            "groupId": node_id,
            "includeDescendants": true,
        })
    } else {
        json!({ "kind": "contact-graph" })
    };
    let contact = match inspect_queries(
        transport,
        vec![("contact-graph", contact_query)],
        Some(revision),
    )
    .await
    {
        Ok(mut responses) => responses.remove(0),
        Err(result) => return result,
    };

    let object = match project_object(&row, is_group, revision) {
        Ok(object) => object,
        Err(result) => return result,
    };
    let contact = match project_contact(&contact, node_id, is_group, revision) {
        Ok(contact) => contact,
        Err(result) => return result,
    };
    let value = json!({
        "kind": "object",
        "revision": revision,
        "coordinateFrames": {
            "units": "meters",
            "up": "+Y",
            "front": "+Z",
            "local": "parent-local node transform and node-local bounds",
            "world": "world-space node transform and measured mesh-vertex bounds",
            "boundsSource": "mesh-bounds (measured transformed mesh vertices, not primitive or renderer bounds)",
        },
        "object": object,
        "contact": contact,
        "note": OBJECT_NOTE,
    });
    tool_result(value, false)
}

fn vec3_parts(value: &Value) -> Option<(f64, f64, f64)> {
    let object = value.as_object()?;
    let x = object.get("x")?.as_f64()?;
    let y = object.get("y")?.as_f64()?;
    let z = object.get("z")?.as_f64()?;
    if x.is_finite() && y.is_finite() && z.is_finite() {
        Some((x, y, z))
    } else {
        None
    }
}

fn project_bounds(
    row: &Value,
    is_group: bool,
) -> Result<(Value, &'static str), crate::CallToolResult> {
    match row.get("bounds") {
        None | Some(Value::Null) => Ok((
            Value::Null,
            if is_group {
                "empty-group"
            } else {
                "no-mesh-vertices"
            },
        )),
        Some(Value::Object(bounds)) => {
            let local = bounds
                .get("local")
                .cloned()
                .ok_or_else(|| incompatible("The Modler app returned incomplete mesh bounds."))?;
            let world = bounds
                .get("world")
                .cloned()
                .ok_or_else(|| incompatible("The Modler app returned incomplete mesh bounds."))?;
            let _local_min = local
                .get("min")
                .and_then(vec3_parts)
                .ok_or_else(|| incompatible("The Modler app returned incomplete mesh bounds."))?;
            let _local_max = local
                .get("max")
                .and_then(vec3_parts)
                .ok_or_else(|| incompatible("The Modler app returned incomplete mesh bounds."))?;
            let world_min = world
                .get("min")
                .and_then(vec3_parts)
                .ok_or_else(|| incompatible("The Modler app returned incomplete mesh bounds."))?;
            let world_max = world
                .get("max")
                .and_then(vec3_parts)
                .ok_or_else(|| incompatible("The Modler app returned incomplete mesh bounds."))?;
            let size = if let Some((x, y, z)) = world.get("size").and_then(vec3_parts) {
                (x, y, z)
            } else {
                (
                    world_max.0 - world_min.0,
                    world_max.1 - world_min.1,
                    world_max.2 - world_min.2,
                )
            };
            let center = json!({
                "x": (world_min.0 + world_max.0) / 2.0,
                "y": (world_min.1 + world_max.1) / 2.0,
                "z": (world_min.2 + world_max.2) / 2.0,
            });
            let world_size = json!({ "x": size.0, "y": size.1, "z": size.2 });
            let value = json!({
                "source": "mesh-bounds",
                "scope": if is_group { "group-descendants" } else { "part-mesh" },
                "local": local,
                "world": world,
                "worldCenter": center,
                "worldSize": world_size,
                "extents": { "x": size.0, "y": size.1, "z": size.2 },
                "top": world_max.1,
                "bottom": world_min.1,
                "height": size.1,
                "verticalAxis": "+Y",
                "vertexCount": bounds.get("vertexCount").cloned().unwrap_or(json!(0)),
                "oriented": bounds.get("oriented").cloned().unwrap_or(Value::Null),
                "orientedDiagnostic": bounds.get("orientedDiagnostic").cloned().unwrap_or(Value::Null),
            });
            Ok((value, "measured"))
        }
        Some(_) => Err(incompatible(
            "The Modler app returned an unexpected bounds record.",
        )),
    }
}

fn project_object(
    row: &Value,
    is_group: bool,
    revision: u64,
) -> Result<Value, crate::CallToolResult> {
    let id = row
        .get("nodeId")
        .and_then(Value::as_str)
        .ok_or_else(|| incompatible("The Modler app returned an unexpected spatial row."))?;
    let node_kind = row
        .get("nodeKind")
        .and_then(Value::as_str)
        .ok_or_else(|| incompatible("The Modler app returned an unexpected spatial row."))?;
    let name = row
        .get("name")
        .cloned()
        .ok_or_else(|| incompatible("The Modler app returned an unexpected spatial row."))?;
    let parent_group_id = row
        .get("parentGroupId")
        .cloned()
        .ok_or_else(|| incompatible("The Modler app returned an unexpected spatial row."))?;
    let local = row
        .get("local")
        .cloned()
        .ok_or_else(|| incompatible("The Modler app returned an unexpected spatial row."))?;
    let world_matrix = row
        .get("worldMatrix")
        .cloned()
        .ok_or_else(|| incompatible("The Modler app returned an unexpected spatial row."))?;
    let world_pivot = row
        .get("worldPivot")
        .cloned()
        .ok_or_else(|| incompatible("The Modler app returned an unexpected spatial row."))?;
    let basis = row
        .get("basis")
        .cloned()
        .ok_or_else(|| incompatible("The Modler app returned an unexpected spatial row."))?;
    let determinant = row
        .get("determinant")
        .cloned()
        .ok_or_else(|| incompatible("The Modler app returned an unexpected spatial row."))?;
    let world_trs = row.get("worldTrs").cloned().unwrap_or(Value::Null);
    let world_trs_diagnostic = row
        .get("worldTrsDiagnostic")
        .cloned()
        .unwrap_or(Value::Null);
    let (bounds, bounds_state) = project_bounds(row, is_group)?;
    Ok(json!({
        "id": id,
        "nodeKind": node_kind,
        "name": name,
        "parentGroupId": parent_group_id,
        "revision": revision,
        "local": local,
        "world": {
            "pivot": world_pivot,
            "matrix": world_matrix,
            "basis": basis,
            "determinant": determinant,
            "trs": world_trs,
            "trsDiagnostic": world_trs_diagnostic,
        },
        "boundsScope": if is_group { "group-descendants" } else { "part-mesh" },
        "bounds": bounds,
        "boundsState": bounds_state,
        "boundsNote": if bounds_state == "empty-group" {
            "Group bounds are null because includeDescendants measured no descendant mesh vertices; transforms are still valid."
        } else if bounds_state == "no-mesh-vertices" {
            "Part bounds are null because the part has no mesh vertices; transforms are still valid."
        } else {
            "Bounds are measured from transformed mesh vertices; local is node-local and world is world-space."
        },
    }))
}

fn array_field(value: &Value, field: &str) -> Option<Vec<Value>> {
    match value.get(field) {
        None => Some(Vec::new()),
        Some(Value::Array(items)) => Some(items.clone()),
        Some(_) => None,
    }
}

fn bool_field(value: &Value, field: &str) -> bool {
    value.get(field).and_then(Value::as_bool).unwrap_or(false)
}

fn project_pair_row(row: &Value) -> Option<Value> {
    let object = row.as_object()?;
    let part_ids = object.get("partIds")?.as_array()?;
    if part_ids.len() != 2 || !part_ids.iter().all(Value::is_string) {
        return None;
    }
    let mut projected = Map::new();
    for field in [
        "pairId",
        "partIds",
        "relation",
        "gap",
        "boundsOverlap",
        "contactPoint",
        "complete",
        "hiddenPartIds",
    ] {
        if let Some(value) = object.get(field) {
            projected.insert(field.to_owned(), value.clone());
        }
    }
    Some(Value::Object(projected))
}

fn project_contact(
    response: &Value,
    target: &str,
    is_group: bool,
    revision: u64,
) -> Result<Value, crate::CallToolResult> {
    if response_revision(response) != Some(revision) {
        return Err(stale_revision(
            revision,
            response_revision(response).unwrap_or(revision + 1),
        ));
    }
    let pairs = array_field(response, "pairs")
        .ok_or_else(|| incompatible("The Modler app returned an unexpected contact-graph row."))?;
    let components = array_field(response, "components")
        .ok_or_else(|| incompatible("The Modler app returned an unexpected contact-graph row."))?;
    let isolated_ids = array_field(response, "isolatedPartIds")
        .ok_or_else(|| incompatible("The Modler app returned an unexpected contact-graph row."))?;
    let hidden_ids = array_field(response, "hiddenPartIds")
        .ok_or_else(|| incompatible("The Modler app returned an unexpected contact-graph row."))?;
    let next_cursor = response.get("nextCursor").cloned().unwrap_or(Value::Null);
    let pairs_page_truncated = !next_cursor.is_null();
    let components_truncated = bool_field(response, "componentsTruncated");
    let isolated_truncated = bool_field(response, "isolatedPartIdsTruncated");
    let hidden_truncated = bool_field(response, "hiddenPartIdsTruncated");
    let search = response.get("search").cloned().unwrap_or(Value::Null);
    let search_truncated = search
        .get("truncated")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let search_reason = search
        .get("incompleteReason")
        .cloned()
        .unwrap_or(Value::Null);

    let mut touching_ids: Vec<String> = Vec::new();
    let mut relevant_pairs: Vec<Value> = Vec::new();
    let mut pair_row_incomplete = false;
    let touched = |id: &str, touching_ids: &mut Vec<String>| {
        if !touching_ids.iter().any(|existing| existing == id) {
            touching_ids.push(id.to_owned());
        }
    };
    for row in &pairs {
        let projected = project_pair_row(row).ok_or_else(|| {
            incompatible("The Modler app returned an unexpected contact-graph pair row.")
        })?;
        let pair_ids: Vec<&str> = row["partIds"]
            .as_array()
            .expect("validated pair ids")
            .iter()
            .filter_map(Value::as_str)
            .collect();
        let is_contact = row.get("relation").and_then(Value::as_str) == Some("contact");
        let row_complete = row.get("complete").and_then(Value::as_bool).unwrap_or(true);
        if !row_complete && (is_group || pair_ids.contains(&target)) {
            pair_row_incomplete = true;
        }
        if is_group {
            if is_contact && row_complete {
                for id in &pair_ids {
                    touched(id, &mut touching_ids);
                }
            }
            relevant_pairs.push(projected);
        } else if pair_ids.contains(&target) {
            if is_contact {
                if let Some(other) = pair_ids.iter().find(|id| **id != target) {
                    touched(other, &mut touching_ids);
                }
            }
            let other = pair_ids
                .iter()
                .find(|id| **id != target)
                .map(|id| Value::String((*id).to_owned()))
                .unwrap_or(Value::Null);
            let mut projected = projected;
            if let Some(object) = projected.as_object_mut() {
                object.insert("otherPartId".to_owned(), other);
            }
            relevant_pairs.push(projected);
        }
    }

    let mut projected_components: Vec<Value> = Vec::new();
    for row in &components {
        let component_object = row.as_object().ok_or_else(|| {
            incompatible("The Modler app returned an unexpected contact-graph component row.")
        })?;
        let part_ids = component_object
            .get("partIds")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let contains_target = part_ids
            .iter()
            .filter_map(Value::as_str)
            .any(|id| id == target)
            || component_object.get("componentId").and_then(Value::as_str) == Some(target);
        if !is_group && !contains_target {
            continue;
        }
        let mut projected = Map::new();
        for field in [
            "componentId",
            "partIds",
            "partCount",
            "contactPairCount",
            "anchored",
            "partIdsTruncated",
        ] {
            if let Some(value) = component_object.get(field) {
                projected.insert(field.to_owned(), value.clone());
            }
        }
        projected_components.push(Value::Object(projected));
    }

    let listed_isolated = isolated_ids
        .iter()
        .filter_map(Value::as_str)
        .any(|id| id == target);
    let is_isolated = if is_group {
        Value::Null
    } else if !touching_ids.is_empty() {
        Value::Bool(false)
    } else if search_truncated || (isolated_truncated && !listed_isolated) {
        Value::Null
    } else if listed_isolated {
        Value::Bool(true)
    } else {
        Value::Bool(false)
    };

    let any_incomplete = search_truncated
        || pairs_page_truncated
        || pair_row_incomplete
        || components_truncated
        || isolated_truncated
        || hidden_truncated;
    let touching_ids_complete = !search_truncated && !pairs_page_truncated && !pair_row_incomplete;
    let measurements = response.get("measurements").cloned().unwrap_or(Value::Null);
    let isolated_part_count = measurements
        .get("isolatedPartCount")
        .cloned()
        .unwrap_or(Value::Null);
    let search_projection = json!({
        "pairChecksPerformed": search.get("pairChecksPerformed").cloned().unwrap_or(Value::Null),
        "triangleChecksPerformed": search.get("triangleChecksPerformed").cloned().unwrap_or(Value::Null),
        "pairCheckBudget": search.get("pairCheckBudget").cloned().unwrap_or(Value::Null),
        "triangleCheckBudget": search.get("triangleCheckBudget").cloned().unwrap_or(Value::Null),
        "truncated": search_truncated,
        "incompleteReason": search_reason,
    });
    Ok(json!({
        "source": "contact-graph",
        "coordinateFrame": "world-space meters",
        "scope": if is_group {
            json!({ "groupId": target, "includeDescendants": true })
        } else {
            json!({ "partId": target, "sceneWide": true })
        },
        "tolerance": response.get("tolerance").cloned().unwrap_or(json!(0)),
        "nearGap": response.get("nearGap").cloned().unwrap_or(json!(0.05)),
        "isolationTarget": if is_group { "group-members" } else { "part" },
        "isIsolated": is_isolated,
        "touchingIds": touching_ids,
        "touchingIdsComplete": touching_ids_complete,
        "pairs": relevant_pairs,
        "components": projected_components,
        "totalComponentCount": response.get("totalComponentCount").cloned().unwrap_or(Value::Null),
        "componentsTruncated": components_truncated,
        "isolatedPartIds": isolated_ids,
        "isolatedPartIdsTruncated": isolated_truncated,
        "isolatedPartCount": isolated_part_count,
        "hiddenPartIds": hidden_ids,
        "hiddenPartIdsTruncated": hidden_truncated,
        "measurements": measurements,
        "search": search_projection,
        "nextCursor": next_cursor,
        "incomplete": {
            "any": any_incomplete,
            "searchTruncated": search_truncated,
            "searchIncompleteReason": search.get("incompleteReason").cloned().unwrap_or(Value::Null),
            "pairsPageTruncated": pairs_page_truncated,
            "pairsRowIncomplete": pair_row_incomplete,
            "componentsTruncated": components_truncated,
            "isolatedPartIdsTruncated": isolated_truncated,
            "hiddenPartIdsTruncated": hidden_truncated,
            "touchingIdsComplete": touching_ids_complete,
        },
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::Arc;

    fn fixtures_dir() -> std::path::PathBuf {
        std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("fixtures")
    }

    async fn call_object(fixture: &str, arguments: Value) -> crate::CallToolResult {
        let transport = Arc::new(
            crate::FixtureTransport::from_fixtures_dir(fixtures_dir(), fixture)
                .expect("inspect_object fixture transport loads"),
        );
        let server = SceneServer::with_profile(transport, CatalogProfile::Compact);
        inspect_object_value(&server, arguments.as_object().unwrap().clone()).await
    }

    fn structured(result: &crate::CallToolResult) -> &Value {
        result
            .structured_content
            .as_ref()
            .expect("structured content")
    }

    fn text_of(result: &crate::CallToolResult) -> String {
        match &result.content[0] {
            rmcp::model::ContentBlock::Text(text) => text.text.clone(),
            other => panic!("expected text content, got {other:?}"),
        }
    }

    fn assert_no_mesh_keys(value: &Value) {
        match value {
            Value::Object(map) => {
                for forbidden in ["vertices", "edges", "faceLoops", "faces", "mesh"] {
                    assert!(
                        !map.contains_key(forbidden),
                        "inspect_object output must not carry mesh key {forbidden}"
                    );
                }
                for child in map.values() {
                    assert_no_mesh_keys(child);
                }
            }
            Value::Array(items) => {
                for item in items {
                    assert_no_mesh_keys(item);
                }
            }
            _ => {}
        }
    }

    #[tokio::test]
    async fn post_reports_scaled_height_top_bottom_and_cap_contact() {
        let result = call_object(
            "transport-inspect-object-post.json",
            json!({ "nodeId": "part-post" }),
        )
        .await;
        assert_eq!(result.is_error, Some(false));
        let value = structured(&result);
        assert_eq!(value["kind"], "object");
        assert_eq!(value["revision"], 7);
        let object = &value["object"];
        assert_eq!(object["id"], "part-post");
        assert_eq!(object["nodeKind"], "part");
        assert_eq!(object["parentGroupId"], "group-root");
        assert_eq!(object["boundsState"], "measured");
        assert_eq!(object["bounds"]["source"], "mesh-bounds");
        assert_eq!(object["bounds"]["scope"], "part-mesh");
        assert_eq!(object["bounds"]["top"].as_f64().unwrap(), 2.0);
        assert_eq!(object["bounds"]["bottom"].as_f64().unwrap(), 0.0);
        assert_eq!(object["bounds"]["height"].as_f64().unwrap(), 2.0);
        assert_eq!(object["bounds"]["worldSize"]["y"].as_f64().unwrap(), 2.0);
        assert_eq!(object["bounds"]["worldCenter"]["y"].as_f64().unwrap(), 1.0);
        assert_eq!(value["coordinateFrames"]["up"], "+Y");
        assert!(value["coordinateFrames"]["local"].is_string());
        assert!(value["coordinateFrames"]["world"].is_string());
        let contact = &value["contact"];
        assert_eq!(contact["touchingIds"], json!(["part-cap"]));
        assert_eq!(contact["isIsolated"], false);
        assert_eq!(contact["incomplete"]["any"], false);
        assert_eq!(contact["pairs"][0]["otherPartId"], "part-cap");
        assert_eq!(contact["pairs"][0]["gap"].as_f64().unwrap(), 0.0);
        assert_eq!(contact["pairs"][0]["relation"], "contact");
        assert_no_mesh_keys(value);
        assert_eq!(text_of(&result), crate::compact_json(value));
    }

    #[tokio::test]
    async fn rotated_part_preserves_local_and_world_orientation_and_extents() {
        let result = call_object(
            "transport-inspect-object-rotated.json",
            json!({ "nodeId": "part-rotated" }),
        )
        .await;
        assert_eq!(result.is_error, Some(false));
        let value = structured(&result);
        let object = &value["object"];
        assert_eq!(
            object["local"]["rotation"]["y"].as_f64().unwrap(),
            0.7071067811865476
        );
        assert_eq!(
            object["world"]["trs"]["rotation"]["y"].as_f64().unwrap(),
            0.7071067811865476
        );
        assert_eq!(object["world"]["basis"]["z"]["x"].as_f64().unwrap(), -1.0);
        assert_eq!(object["world"]["basis"]["z"]["y"].as_f64().unwrap(), 0.0);
        assert_eq!(object["bounds"]["worldSize"]["x"].as_f64().unwrap(), 0.5);
        assert_eq!(object["bounds"]["worldSize"]["y"].as_f64().unwrap(), 2.0);
        assert_eq!(object["bounds"]["worldSize"]["z"].as_f64().unwrap(), 1.0);
        assert_eq!(object["bounds"]["extents"]["x"].as_f64().unwrap(), 0.5);
        assert_eq!(object["bounds"]["extents"]["y"].as_f64().unwrap(), 2.0);
        assert_eq!(object["bounds"]["extents"]["z"].as_f64().unwrap(), 1.0);
        assert_eq!(object["bounds"]["top"].as_f64().unwrap(), 2.5);
        assert_eq!(object["bounds"]["bottom"].as_f64().unwrap(), 0.5);
        assert_eq!(value["contact"]["isIsolated"], true);
        assert_no_mesh_keys(value);
    }

    #[tokio::test]
    async fn nested_group_measures_descendant_bounds_and_scoped_contacts() {
        let result = call_object(
            "transport-inspect-object-group.json",
            json!({ "nodeId": "group-mid" }),
        )
        .await;
        assert_eq!(result.is_error, Some(false));
        let value = structured(&result);
        let object = &value["object"];
        assert_eq!(object["nodeKind"], "group");
        assert_eq!(object["parentGroupId"], "group-root");
        assert_eq!(object["boundsScope"], "group-descendants");
        assert_eq!(object["boundsState"], "measured");
        assert_eq!(object["bounds"]["scope"], "group-descendants");
        assert_eq!(object["bounds"]["worldSize"]["y"].as_f64().unwrap(), 2.0);
        assert_eq!(object["bounds"]["top"].as_f64().unwrap(), 2.0);
        assert_eq!(object["bounds"]["bottom"].as_f64().unwrap(), 0.0);
        assert_eq!(object["bounds"]["vertexCount"], json!(16));
        let contact = &value["contact"];
        assert_eq!(
            contact["scope"],
            json!({"groupId":"group-mid","includeDescendants":true})
        );
        assert_eq!(contact["touchingIds"], json!(["part-post", "part-cap"]));
        assert_eq!(contact["isolationTarget"], "group-members");
        assert_eq!(contact["isIsolated"], Value::Null);
        assert_no_mesh_keys(value);
    }

    #[tokio::test]
    async fn empty_group_reports_null_bounds_state_and_empty_contacts() {
        let result = call_object(
            "transport-inspect-object-empty-group.json",
            json!({ "nodeId": "group-empty" }),
        )
        .await;
        assert_eq!(result.is_error, Some(false));
        let value = structured(&result);
        let object = &value["object"];
        assert_eq!(object["nodeKind"], "group");
        assert_eq!(object["bounds"], Value::Null);
        assert_eq!(object["boundsState"], "empty-group");
        assert!(object["boundsNote"]
            .as_str()
            .unwrap()
            .contains("no descendant mesh vertices"));
        let contact = &value["contact"];
        assert_eq!(contact["touchingIds"], json!([]));
        assert_eq!(contact["pairs"], json!([]));
        assert_eq!(contact["components"], json!([]));
        assert_eq!(contact["isolatedPartIds"], json!([]));
        assert_eq!(contact["incomplete"]["any"], false);
        assert_eq!(contact["measurements"]["scopedPartCount"], json!(0));
        assert_no_mesh_keys(value);
    }

    #[tokio::test]
    async fn truncated_contact_graph_surfaces_caps_and_incomplete_rows() {
        let result = call_object(
            "transport-inspect-object-truncated.json",
            json!({ "nodeId": "part-post" }),
        )
        .await;
        assert_eq!(result.is_error, Some(false));
        let value = structured(&result);
        let contact = &value["contact"];
        assert_eq!(contact["incomplete"]["any"], true);
        assert_eq!(contact["incomplete"]["searchTruncated"], true);
        assert_eq!(
            contact["incomplete"]["searchIncompleteReason"],
            "pair-budget"
        );
        assert_eq!(contact["incomplete"]["pairsPageTruncated"], true);
        assert_eq!(contact["incomplete"]["pairsRowIncomplete"], true);
        assert_eq!(contact["incomplete"]["componentsTruncated"], true);
        assert_eq!(contact["incomplete"]["isolatedPartIdsTruncated"], true);
        assert_eq!(contact["incomplete"]["touchingIdsComplete"], false);
        assert_eq!(contact["componentsTruncated"], true);
        assert_eq!(contact["totalComponentCount"], json!(70));
        assert_eq!(contact["isolatedPartIdsTruncated"], true);
        assert_eq!(contact["search"]["truncated"], true);
        assert_eq!(contact["search"]["incompleteReason"], "pair-budget");
        assert_eq!(contact["nextCursor"], json!({"revision":7,"offset":64}));
        assert_eq!(contact["pairs"].as_array().unwrap().len(), 2);
        assert_eq!(contact["pairs"][1]["relation"], "near-gap");
        assert_eq!(contact["pairs"][1]["gap"], json!(0.03));
        assert_eq!(contact["pairs"][0]["complete"], false);
        assert_no_mesh_keys(value);
    }

    #[tokio::test]
    async fn isolated_part_reports_isolation_evidence() {
        let result = call_object(
            "transport-inspect-object-isolated.json",
            json!({ "nodeId": "part-isolated" }),
        )
        .await;
        assert_eq!(result.is_error, Some(false));
        let value = structured(&result);
        let contact = &value["contact"];
        assert_eq!(contact["touchingIds"], json!([]));
        assert_eq!(contact["isIsolated"], true);
        assert_eq!(contact["isolatedPartIds"], json!(["part-isolated"]));
        assert_eq!(contact["isolatedPartCount"], json!(2));
        assert_eq!(contact["incomplete"]["any"], false);
        assert_eq!(contact["source"], "contact-graph");
        assert_no_mesh_keys(value);
    }

    #[tokio::test]
    async fn changed_revision_between_queries_returns_stale_revision_without_mixing() {
        let result = call_object(
            "transport-inspect-object-stale.json",
            json!({ "nodeId": "part-post" }),
        )
        .await;
        assert_eq!(result.is_error, Some(true));
        let value = structured(&result);
        assert_eq!(value["code"], "stale-revision");
        let message = value["message"].as_str().unwrap();
        assert!(message.contains("pinned revision 7"));
        assert!(message.contains("revision 8"));
        assert!(value.get("object").is_none());
        assert!(value.get("contact").is_none());
    }

    #[tokio::test]
    async fn base_revision_mismatch_fails_before_mixing_rows() {
        let result = call_object(
            "transport-inspect-object-post.json",
            json!({ "nodeId": "part-post", "baseRevision": 6 }),
        )
        .await;
        assert_eq!(result.is_error, Some(true));
        assert_eq!(structured(&result)["code"], "stale-revision");
    }

    #[tokio::test]
    async fn selection_projects_only_selected_ids_revision_and_counts() {
        let result = call_object(
            "transport-inspect-object-selection.json",
            json!({ "selection": true, "baseRevision": 7 }),
        )
        .await;
        assert_eq!(result.is_error, Some(false));
        let value = structured(&result);
        assert_eq!(value["kind"], "selection");
        assert_eq!(value["revision"], 7);
        assert_eq!(
            value["selection"],
            json!({
                "partIds": ["part-sign"],
                "groupIds": ["group-storefront"],
                "faceIds": ["part-sign-face-front"]
            })
        );
        assert_eq!(
            value["counts"],
            json!({"partCount":1,"groupCount":1,"faceCount":1})
        );
        let text = text_of(&result);
        for forbidden in ["baseColor", "textureId", "paintable", "parts", "groups"] {
            assert!(
                !text.contains(&format!("\"{forbidden}\"")),
                "selection lookup must not transfer full row field {forbidden}"
            );
        }
        assert_no_mesh_keys(value);
    }

    #[tokio::test]
    async fn selection_with_stale_base_revision_fails() {
        let result = call_object(
            "transport-inspect-object-selection.json",
            json!({ "selection": true, "baseRevision": 8 }),
        )
        .await;
        assert_eq!(result.is_error, Some(true));
        let value = structured(&result);
        assert_eq!(value["code"], "stale-revision");
        assert!(value.get("selection").is_none());
    }

    #[tokio::test]
    async fn fixture_script_detects_unexpected_inspect_query() {
        let result = call_object(
            "transport-inspect-object-query-mismatch.json",
            json!({ "nodeId": "part-post" }),
        )
        .await;
        assert_eq!(result.is_error, Some(true));
        let value = structured(&result);
        assert_eq!(value["code"], "incompatible");
    }

    #[tokio::test]
    async fn invalid_arguments_are_rejected_without_transport() {
        let transport = Arc::new(
            crate::FixtureTransport::from_fixtures_dir(
                fixtures_dir(),
                "transport-inspect-object-post.json",
            )
            .unwrap(),
        );
        let server = SceneServer::with_profile(transport, CatalogProfile::Compact);
        for bad in [
            json!({}),
            json!({ "nodeId": "" }),
            json!({ "nodeId": "part-post", "selection": true }),
            json!({ "selection": false }),
            json!({ "nodeId": "part-post", "extra": 1 }),
            json!({ "nodeId": "part-post", "baseRevision": -1 }),
            json!({ "nodeId": 4 }),
        ] {
            let result = inspect_object_value(&server, bad.as_object().unwrap().clone()).await;
            assert_eq!(result.is_error, Some(true), "rejects {bad}");
            assert_eq!(structured(&result)["code"], "invalid-arguments", "{bad}");
        }
    }

    #[tokio::test]
    async fn full_profile_does_not_accept_compact_only_tool() {
        let transport = Arc::new(
            crate::FixtureTransport::from_fixtures_dir(
                fixtures_dir(),
                "transport-inspect-object-post.json",
            )
            .unwrap(),
        );
        let server = SceneServer::with_profile(transport, CatalogProfile::Full);
        let result = inspect_object_value(
            &server,
            json!({"nodeId":"part-post"}).as_object().unwrap().clone(),
        )
        .await;
        assert_eq!(result.is_error, Some(true));
        assert_eq!(structured(&result)["code"], "invalid-arguments");
    }
}
