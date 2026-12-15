# Authoring and MCP boundaries

Architecture review • 15 December 2026 • Beads `lowpoly-modler-7t3`

## Current architecture

```mermaid
flowchart TD
  A[Editor action] --> P[Document operation]
  B[MCP client] --> C[Bounded local IPC]
  C --> D[Revision and schema checks]
  D --> E[Batch planner]
  E --> P
  P --> F[EditorSession]
  F --> G[Read-only inspection]
  F --> H[Rendered preview]
  F --> I[Archive snapshot]
```

[The desktop bridge](../../../../docs/desktop-mcp.md#L39) requires a known revision for edits. [Existing paint-sheet declarations](../../../../src/scripting/editDsl.ts#L2478), [sheet operations](../../../../src/paint/sheetOps.ts#L187) and [live planning](../../../../src/scripting/liveEditorApi.ts#L22470) show where to share document operations across UI and scripting. The [command declarations](../../../../src/scripting/editBatchDeclarations.ts#L30) cap batches at 64 commands and transactions at four chunks. [Schema generation and verification](../../../../package.json#L27) must stay aligned with the helper if commands change.

## Payloads and recovery

[Native IPC](../../../../src-tauri/crates/modler-scene-ipc/src/lib.rs#L24) caps requests at 512 KiB, generic responses at 16 MiB and inspection responses at 128 KiB. Even an uncompressed 512² RGBA image is 1 MiB before text encoding. PNG size depends on content. A command count limit does not bound image bytes, and grouping multiple chunks in a single envelope does not solve the transport limit.

For automation, consider an operation that generates from a named page or a small region in the editor. Independently decide whether raw PNG upload is needed. If it is, compare bounded transfers using an existing asset route with staged uploads. Specify validation, cancellation, ownership, expiry, final revision check and atomic publication before selecting a route. Avoid arbitrary server file paths. A texture ID plus dimensions, source type, strength, assignment state and affected part count is usually sufficient for inspection.

[Preflight](../../../../src/scripting/editPreflight.ts#L134) counts document pages and RGBA bytes. [GLB budget](../../../../src/export/exportGlb.ts#L445) counts referenced export data. An authored height source, generated runtime normals and embedded GLB images have different costs. Keep these quantities distinguishable. No map means no extra allocation.

## Decisions for later requirements review

- **Authoring** — manual PNG loading, relief from paint, independent height painting and procedural patterns offer different workflows. For painted labels, an independent height layer can leave the lettering flat.
- **Sharing** — [solid faces](../../../../src/editor/document.ts#L535) have no UVs. Determine whether making them paintable is a separate action. For shared pages, disclose affected parts and honor locks before publishing edits.
- **Preview** — use a constrained test patch with movable lighting and inspect both a close view and a distant view. Decide whether relief should stay visible with stepped lighting disabled. Keep a way to compare against flat paint.
- **Automation** — distinguish inspecting an existing layer, adjusting strength, creating it from existing data, importing pixels and removing it. Define expected behavior after a stale revision or project replacement. Test that oversized requests leave the current project and session usable.
- **Acceptance** — quantify unchanged triangles, map memory, edit latency and undo behavior. Review normal direction under changing light in both Modler and Godot. Keep the existing example models untouched.
