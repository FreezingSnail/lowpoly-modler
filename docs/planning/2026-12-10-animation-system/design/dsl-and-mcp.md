# Animation DSL and MCP updates

Scripts should be able to build the same bone-free pivot hierarchy as an artist, author named clips against its controls, and export a model GLB and a reusable animation library. The editor's timeline and Auto Key are authoring controls. Scripts already express their intent with explicit clip and key commands. Extend DSL version 1 and keep the existing four MCP tools. [Main animation design](detailed-design.md), [Current DSL](../../../edit-dsl.md), [Current MCP tools](../../../desktop-mcp.md)

## Edit DSL

Keep `create-clip`, `update-clip`, `delete-clip`, `set-key`, `move-key`, and `delete-key`. A script still keys a part or group by its stored node ID using absolute parent-local position, XYZW rotation, and optional local scale at a whole frame. The existing 24 fps time base, optional-scale fallback, and collision behavior apply equally to registered control groups. A script can key several controls in one batch and undo the batch in one step.

| Command | Fields | Behavior |
| --- | --- | --- |
| `set-group-pivot` | `groupId`, `pivot` | Move an existing group's local pivot with the same rest-placement compensation as the editor. An identical pivot is a no-op. Resolve the target as a group, honor the existing group lock policy, and reject a keyed control or an unrepresentable result. The existing `set-pivot` command continues to take `partId`. |
| `capture-shared-rig` | `rootGroupId`, `exportNamespace`, optional `replace` boolean | Capture an existing top-level group and its current nested groups using the same naming and rest-layout rules as Create Shared Rig in the editor. Repeat with the same root and namespace on a compatible declaration is a no-op. To replace a declaration, set `replace: true` and supply a different namespace. If the old declaration is stale, capture a revised layout under a different namespace. |
| `clear-shared-rig` | No fields beyond `type` | Remove the declaration. Pivot groups, meshes, and clips stay in the editable project. Clearing an absent declaration is a no-op. |
| `close-loop` | `clipId` | For a clip with loop enabled, copy the resolved frame-zero pose to the end frame of each open track through the existing loop-closing operation. Leave already closed tracks intact. A closed or empty looping clip is a no-op. A batch can enable looping first through `update-clip`. |

Keep validation and application in the TypeScript editor. Validate the exact command records first, then run commands in order against the working document. A batch can create a group, set its pivot, capture it as a control, and key it without an intervening inspect. As with existing edits, a stale revision, busy editor, or failed later command leaves the project, revision, and Undo history intact. Record `groupIds` for a pivot edit, `clipIds` for changes to a loop seam, and optional `affected.sharedRigChanged: true` when a committed batch changes or removes the declaration. Omit the flag when the declaration is identical before and after. Changing a live control can make a declaration stale without changing its stored definition. The next inspection reports that status.

Use the existing indexed issue format. Return the existing `unknown-group`, `keyed-target`, lock, and pivot errors for group pivot edits as appropriate. Add `invalid-rig-root` for a group that is not top-level, `invalid-rig-namespace` for invalid naming or replacement with the existing namespace, `shared-rig-exists` when replacement needs explicit intent, and `clip-not-looping` on `clipId` for a one-shot clip. Reuse `unknown-clip` for missing clip IDs. Keep `replace` an explicit boolean. Keep group IDs exact and validate the namespace with the same helper used by the editor.

## Committed inspection

Add a detail request using `inspect_scene`. Keep the full `inspect_scene({})` response and its connection-grant behavior.

```json
{ "query": { "kind": "shared-rig" } }
```

The response has `{ kind, revision, rig, items, nextCursor }`. If the project has no rig, `rig` is `null`, with an empty list and null cursor. Otherwise `rig` contains `rootGroupId`, `exportNamespace`, `controlCount`, and a status of `compatible` or `changed`. Return controls in captured tree order. Each row provides the stored `groupId`, `parentGroupId`, and `bindingName`, the canonical GLB carrier path, the recorded rest transform and pivot, and diagnostics for a missing control, changed parent, or changed rest fields. Derive those paths and diagnostics from the same helpers as export. Paths describe the exported hierarchy. Godot resolves them relative to its mixer root.

Support the existing revision-and-offset cursor format and page bound of 64 controls. A cursor from another revision returns `stale-revision`. Validate selectors before reading project data. Capture the committed document and revision together as for the existing clip and key detail reads.

Add the optional `includeLibraryEligibility` boolean to the `clips` query. When true, each clip row carries `libraryEligibility` with either `{ eligible: true }` or `{ eligible: false, reason, nodeId? }`. Compute it with the same helper as the library picker and exporter. Use the reason codes `empty-clip`, `shared-rig-required`, `shared-rig-changed`, and `unregistered-target` in that precedence. Include the first incompatible node ID for an unregistered target. Preserve the existing clip row shape when the flag is absent or false. Page using the same selector options that produced the cursor. The `keys` query and animated `render_scene` continue to expose committed poses using the current contracts.

## Revision-pinned export

Keep `export_scene` and its existing `{ "baseRevision": 17 }` request. Add optional mode selection:

```json
{ "baseRevision": 17, "mode": "model-only" }
```

```json
{ "baseRevision": 17, "mode": "animation-library", "clipIds": ["clip-drive", "clip-open-door"] }
```

| Mode | Contract |
| --- | --- |
| omitted or `model-with-animations` | The bundled rest model and all nonempty committed clips. |
| `model-only` | The rest model and its shared binding paths when declared. |
| `animation-library` | The declared pivot hierarchy and the requested clips. Require a nonempty array of distinct exact clip IDs. Include no meshes or images. |

Accept `clipIds` only in library mode. Do not infer missing selections, silently omit clips, or reorder names based on request order. Validate the request shape first, check the pinned revision, then resolve the clip IDs and rig against that committed snapshot. Use the first invalid ID or ineligible clip in request order for actionable errors. Return `invalid-arguments` for request shape problems, `unknown-clip` for an unstored ID, `incompatible-clip` for an empty or partly unregistered clip, and `shared-rig-required` or `shared-rig-changed` for layout failures. Use the same typed eligibility and layout checks as the editor export picker.

Preserve the model export's existing visible geometry check. A library containing a valid rig and clips is allowed without visible geometry. Return one bounded GLB blob resource with the existing metadata and media type. Use the same filename derivation as the editor for each mode and keep the 8 MiB embedded blob limit. The MCP tool remains read-only and accepts no filename, path, or destination. The result reports the revision that was exported even if a later edit occurs while encoding. Model export still reports `empty-scene` if it has no visible geometry.

## Implementation surfaces

- Add the four command declarations and field rules in [`editBatchDeclarations.ts`](../../../../src/scripting/editBatchDeclarations.ts) and [`editDsl.ts`](../../../../src/scripting/editDsl.ts). Extend planning and affected reporting in [`liveEditorApi.ts`](../../../../src/scripting/liveEditorApi.ts) and reuse the editor's rig edits and loop closure. Regenerate the published apply schema with `npm run mcp:schema:generate` and check parity with `npm run mcp:schema:check`.
- Extend the inspection query validator and the dispatcher in the same runtime. Update the checked-in [MCP scene tool schema](../../../../src-tauri/crates/modler-mcp/schema/scene-tools.schema.json) for inspection and export options. Update published tool descriptions so a client discovering the tools sees the new operations and exact version and field rules.
- Parse and route the export modes through [`sceneExport.ts`](../../../../src/scripting/sceneExport.ts) to the shared GLB exporter. The [Rust MCP sidecar](../../../../src-tauri/crates/modler-mcp/src/lib.rs) and desktop renderer bridge keep forwarding canonical requests. Keep the current grant, transport limits, stale-revision and unknown-outcome handling. A legacy client calling the original shapes receives the same response structure. An older server rejects new shapes through its existing unknown-command or invalid-arguments behavior.
- Update the public [DSL reference](../../../edit-dsl.md) and [MCP guide](../../../desktop-mcp.md) alongside implementation. Include one runnable workflow with full inspection, one mixed edit batch, detail reads, and the two separate GLB export calls. The existing CLI that submits DSL batches can use the new commands through its existing interface.

## Testing and acceptance

- **Batch semantics.** Create a nested group, set its pivot while preserving resting world placement, capture the rig, create or update a clip, key a group, and close the loop in one batch. Assert one revision and one Undo. Cover malformed commands, existing shape compatibility, locked and keyed group pivots, invalid replacement, stale revisions, no-ops, and a late rejection rolling back the whole candidate.
- **Inspection and schemas.** Verify absent, valid, and changed rigs, stable paths after mesh and display-label edits, bounded paging, stale cursors, and clip eligibility agreement with the exporter. Test schema generation and the Rust MCP tool descriptors. Verify the sidecar and desktop bridge forward the request unchanged and return the same structured result or error as direct runtime calls.
- **End to end.** In the approved desktop MCP session, author a named clip with the DSL, inspect its rig and keys, render a committed frame, and export all three GLB forms. Validate the base request and result still work. Verify a geometry-free library succeeds, the two model variants expose the same intended pivot paths, and the library plays on both in Godot. Use the existing hinge and car acceptance work to compare the editor and MCP export paths. Exercise the 8 MiB guard and verify export does not change revision or Undo history.
