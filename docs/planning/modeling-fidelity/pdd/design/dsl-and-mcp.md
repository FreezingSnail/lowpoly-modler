# Modeling DSL and MCP updates

Expose the delivered modeling fidelity and multi-part operations through the existing revision-pinned editing workflow. An agent should be able to inspect a painted part, discover the exact edge or face to edit, submit one batch, and inspect, render, or export the committed result. Keep DSL version 1 and use the current MCP tools. [Modeling fidelity design](detailed-design.md), [Multi-part modeling design](../../../2026-12-09-multi-part-modeling/design/detailed-design.md), [Current DSL reference](../../../../edit-dsl.md)

## What already works

- `add-part` already accepts 8, 16 or 32 segments and opt-in smooth shading for Cylinder, Tube, and Sphere. Keep these contracts and exercise them in the new end-to-end fixture. [Add-part contract](../../../../edit-dsl.md#add-part)
- `inspect_scene` identifies parts and faces, and its existing detail queries cover paint and intersections. The face summary omits vertex loops and edge endpoint IDs. Add topology discovery before expecting scripts to edit exact edges. [Live API](../../../../../src/scripting/liveEditorApi.ts), [Current inspection contract](../../../../desktop-mcp.md#full-and-detail-reads)
- The editor already has the geometry and paint operations for Edge Length, Smooth and Flat Shading, Cut Face, Bevel Edge, shared transforms, Group, and Weld. Reuse those operations from the DSL candidate planner. Preview overlays, drag state, and selection remain editor interactions. Existing `render_scene` and `export_scene` provide visual and GLB checks.

## Topology inspection

Add a detail selector for one exact part ID and one row kind. Resolve it against the committed document and return the same revision as the rows.

```json
{ "query": { "kind": "part-topology", "partId": "part-awning", "element": "edges" } }
```

| Element | Returned data |
| --- | --- |
| `vertices` | Stable vertex ID and part-local position in mesh order. |
| `edges` | Canonical pair of endpoint IDs, incident face IDs, and current part-local length in adjacency order. |
| `faces` | Stable face ID, ordered vertex IDs, authored smooth and two-sided flags, and effective sidedness in mesh order. Use the existing face-paint query for mapping details. |

Use the existing cursor and maximum of 64 rows per page. Callers reuse the part ID and element with the cursor. Reject stale cursors and unknown part IDs using the existing inspection errors and keep the response-size limit. Derive edges from the editor's shared mesh adjacency. Adjacency describes the current topology. Each edit still checks its own geometric eligibility. [Mesh adjacency](../../../../../src/editor/meshAdjacency.ts)

## Discrete modeling commands

| Command | Fields | Edit contract |
| --- | --- | --- |
| `set-edge-length` | `partId`, `vertexIds` pair, positive `length` | Move both endpoints symmetrically about the saved midpoint in part-local units. Use the existing neighborhood and orientation checks. Keep the face loops and UVs. |
| `set-face-shading` | `partId`, `smoothShading` boolean, optional nonempty `faceIds` | Omission of `faceIds` selects all faces on that part. An explicit list must contain known unique face IDs on that part. Set or clear the existing authored smooth flag and keep sidedness and paint. |
| `cut-face` | `partId`, `faceId`, `direction` 0 or 1, `fraction` from 0.05 through 0.95 | Cut the requested convex quad using the editor's opposite-edge ordering and conforming neighbor edits. The child containing the first corner keeps the original face ID. Keep affine paint and effective sidedness rules. |
| `bevel-edge` | `partId`, `vertexIds` pair, positive local `width`, `segments` 1, 2 or 3 | Bevel one eligible convex edge. Preserve the retained patches and allocate paint for the new strip in the candidate. Discard the whole edit if the width, topology, paint map, or allocation fails. |
| `transform-parts` | Unique `partIds` list, at least one of `translation`, `rotation`, `scale` | Apply one world-space delta about the same combined world-bounds center as the shared viewport gizmo. Rotation is XYZW and scale contains positive multipliers. With center `c` and translation `t`, the delta is `T(c + t) × R × S × T(-c)`. Use the translation-only path when applicable to preserve each part's rotation and signed scale. A singular or shear-producing result for any member rejects the whole edit. |
| `group-parts` | Unique sibling `partIds` list, new `groupId`, `name` | Use the existing sibling-group operation. Keep the new local group matrix as identity with a pivot at the group's center so all children keep their world placement. Report the new group and the old parent when its child links change. |

Exact stored IDs identify existing parts, faces, and vertices. Use the existing stable ID grammar for a caller-supplied group ID. Part lists for shared transform and grouping contain at least two members. Use the existing visibility and lock rules for the corresponding editor action. Preserve the edit semantics for part pivots and animation tracks. Use the same group, edge, shading, cut, and bevel geometry functions as the editor. [Edge edits](../../../../../src/editor/editCorners.ts), [Shading](../../../../../src/editor/faceShading.ts), [Cut](../../../../../src/editor/cutFace.ts), [Bevel](../../../../../src/editor/bevelEdge.ts), [Grouping](../../../../../src/editor/partEdits.ts), [Shared transforms](../../../../../src/viewport/partTransform.ts)

Run commands in order on the same candidate snapshot. Keep the existing one-revision, one-Undo commit and no-op behavior. An allowed later command can refer to an existing ID preserved by a prior edit. Use the geometry operation's result metadata to report newly allocated IDs, and do not guess generated identifiers from their string spelling. Report changed parts, retained and newly allocated faces, changed texture records, and affected groups where present. Add optional `affected.vertexIds` for edited or newly allocated vertices, in first-effective-command order. A new topology read at the committed revision is the authority for which IDs still exist. The result keeps its current shape for legacy commands.

Validate strict request fields and assign indexed issue paths to the rejected target or parameter. Reuse existing missing-ID, lock, transform, and allocation codes where their meaning fits. Add geometry-specific failures for a missing edge, an ineligible cut or bevel, and unsupported paint mapping. Return those decisions from shared edit functions or adapters so callers can use codes without parsing UI status text. A late failure publishes neither earlier geometry nor paint.

## Worker-backed Weld Parts

```json
{ "type": "weld-parts", "partIds": ["part-seat-base", "part-seat-back"], "destinationId": "part-seat-base" }
```

Preserve the explicit destination's ID, local transform, pivot and parent, and consume the other sibling inputs. Apply the existing solid and paint eligibility rules. Reject locked or hidden inputs, directly keyed parts, unsupported solids or disconnected exteriors, and paint allocation failures. Ancestor-group motion remains available to the welded part. The existing Weld reconstructs the exterior as flat and single-sided. Document that behavior in the command description and keep existing paint transfer and bake rules. [Weld action and result handling](../../../../../src/editor/weldPartsAction.ts)

Extract the geometry and paint preparation from the editor's Weld action so it returns a cancellable candidate against an immutable input. The interactive action and DSL can then use the same worker and shared commit helpers. Add an asynchronous execution path for batches containing Weld. It prepares commands in order against the candidate, including later commands that reference the destination ID, and publishes exactly once. Keep the current synchronous live API for existing commands. Desktop MCP can await the asynchronous path through the existing `apply_edits` transport. The first Weld increment targets desktop MCP. Its synchronous direct and browser CLI adapters should return an actionable command error if they have no cancellable execution path.

Bind preparation to the desktop request's grant, project generation, committed revision, and deadline. Abort on revocation, project replacement, or expiry, and bound the worker to the request's remaining time. Immediately before the synchronous commit, recheck the request binding, revision, editor transaction state, and applicable lock and visibility state. Late worker results cannot publish. A group or project edit during preparation makes the candidate stale. If a response is lost after a successful commit, use the existing unknown-outcome recovery through full inspection. [Desktop request binding](../../../../../src/scripting/desktopSceneClient.ts), [MCP timeout recovery](../../../../desktop-mcp.md)

On success, report the destination and consumed part IDs, affected source parents, affected faces, and texture ownership or pixel changes using the existing affected-ID collections. Failed or cancelled work keeps all source meshes and paint. An inspect and GLB export after the commit see the same consolidated model as the editor.

## Implementation sequence and acceptance

Beads epic `lowpoly-modler-mgu` tracks delivery. Topology inspection enables the edge and face editing demo. Shared transforms and Weld can start independently.

| Increment | Demonstrate |
| --- | --- |
| Topology inspection | Discover the ordered quad corners, edge pair, and shading flags on a painted part through paged MCP queries. Check stale cursors, unknown IDs, old response shapes, and parity with the editor adjacency. |
| Edge and face edits | Resize the painted awning, cut a two-sided sign, bevel a painted box, and change shading on an existing face set. Use the returned IDs to locate new faces. Cover lock checks, malformed inputs, allocation rollback, one Undo, save/reopen, and GLB appearance. |
| Shared transforms and grouping | Move, rotate, and resize explicit part IDs, including two parts under different parents. Reject shear without a partial move. Group sibling parts while preserving world placement. Verify existing clips and pivot hierarchy. When shared-rig export is available, check that editing mesh attachments preserves its registered paths. |
| Worker-backed Weld | Weld the painted camper seat through MCP and verify the existing 12-to-10 exterior face fixture, closed mesh, preserved exterior paint, one Undo, and GLB export. Exercise a mixed batch, stale revision, worker failure or timeout, revoked grant, loss of response, and project replacement during the job. |

Add strict command declarations and regenerate the MCP apply schema. Extend the inspection schema and descriptions in [the published tool catalog](../../../../../src-tauri/crates/modler-mcp/schema/scene-tools.schema.json). Keep validation in the editor and forward the batch and query unchanged through MCP. Document exact inputs, outputs, and error codes in the public DSL and MCP references. Run the focused runtime, schema parity, and desktop forwarding tests for each increment. Verify any new shared helper through the existing interactive workflow too.
