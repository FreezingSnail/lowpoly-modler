# Meridian viewport performance design

## Overview

Reduce CPU and graphics work when orbiting, editing and playing a large colony. Preserve every editable part, face, UV, texture ID, clip and hierarchy. All optimizations live in runtime caches and render preparation. The benchmark and its [baseline](../research/viewport.md) are available alongside the design.

## Detailed requirements

1. Reduce 34,814 viewport groups to at most 1,827 contiguous material runs on the colony while retaining 65,940 triangles. Confirm actual WebGL draw submissions separately.
2. Instance eligible repeated meshes. Demonstrate fewer colony submissions after coalescing, with identical lighting and exact per-copy selection.
3. Share identical GPU texture payloads across 118 authored IDs. Support independent editing and overrides with bounded invalidation.
4. Reuse animated ancestor matrices each frame. Keep all 1,285 moving ring parts synchronized with bounds, picking and overlays.
5. Retain the editor’s dirty rendering, save/load, undo/redo, native project format, scene APIs and export behavior. Avoid automatic geometry simplification or changes to the model.

## Architecture overview

```mermaid
flowchart TB
  Doc[Immutable project records] --> Scene[DocumentScene]
  Scene --> Part[Part objects and triangle mapping]
  Scene --> Texture[Shared texture storage]
  Scene --> Pose[Per-update parent matrices]
  Texture --> Part
  Part --> Runs[Contiguous material runs]
  Runs --> Batch{Eligible repeated geometry}
  Batch -->|yes| Pool[Instance batches]
  Batch -->|no| Mesh[Ordinary meshes]
  Pose --> Pool
  Pose --> Mesh
  Pose --> Bounds[Bounds and picking]
  Pool --> View[WebGL viewport]
  Mesh --> View
```

## Components and interfaces

### Material runs

In `createPartObject`, use the resolved material index to merge immediately adjacent, nonempty spans within one part. Measure starts and counts in non-indexed vertices. Preserve material order, transparent sorting behavior, labels, triangulation, UVs, geometric normals and `derived.faceSpans`. Flush at discontinuities or material changes. Keep render-specific grouping local to the viewport.

### Instance batches

Start with repeated opaque, single-material solid parts. Compare geometry layout and data, effective material state, sidedness and shader features. Use a hash to shortlist matches and compare contents. Keep document IDs and per-part geometry lookup for edit tools. Batch membership is independent of whether the author linked the groups. Handle per-instance posed transforms, correct normal transforms and rest-space grain in the active shader. Keep unsupported cases on ordinary meshes, including unsafe transform or shader combinations.

```mermaid
sequenceDiagram
  participant Tool as Viewport tool
  participant Scene as DocumentScene
  participant Batch as Instance batch
  participant Mesh as Derived part geometry
  Tool->>Batch: Raycast at posed frame
  Batch->>Scene: Batch slot and triangle index
  Scene->>Mesh: Resolve current part ID and triangle
  Mesh-->>Tool: Original face ID, UV and hit point
```

Use one hit-resolution path for selection, paint, eyedropper and occlusion. Recompute affected batch bounds and slot mappings on transforms, hide/reveal, link refresh, detach, material changes, removal and history traversal. Preserve selection outlines and transform handles. Update the affected slots on pose-only frames.

### Texture sharing

Keep `TextureCache.get(id)` and preview precedence. Index entries by dimensions, format, sampling state and pixel fingerprint. Verify equality byte-for-byte. Maintain per-ID bindings and reference-counted storage. Hash changed records only. Detach a shared binding before writing pixels, update unique same-size bindings in place and dispose storage on final release. Keep pending changed IDs until a successful sync. Treat preview textures as externally owned.

### Animated transforms

Reuse the existing group lookup. Memoize group world matrices for the current pose update, compose overrides and pivots with the shared scene math and pass matrices to affected parts. Preserve the existing unchanged-chain skip and rest-space uniforms. Retain current malformed-chain handling and exact bounds behavior. Synchronize normal meshes and instance transforms through the same part identity.

## Data models

```mermaid
classDiagram
  PartObject --> DrawRun
  PartObject --> TextureBinding
  TextureBinding --> SharedTexture
  InstanceBatch --> PartObject
  InstanceBatch --> PoseFrame
  class DrawRun {
    startVertex
    vertexCount
    materialIndex
  }
  class InstanceBatch {
    slotToPartId
    partIdToSlot
    worldBounds
  }
  class SharedTexture {
    contentKey
    texture
    references
  }
  class PoseFrame {
    groupWorldById
  }
```

These are conceptual runtime records. Use existing representations where sufficient. Document records remain the authority for all editable state.

## Error handling

- On uncertain compatibility or unsupported shader features, draw the original mesh exactly once. Reject collisions through full comparison.
- Build replacement bindings before releasing old storage. Failed syncs retain pending changes for retry. Clean up owned buffers and textures once when the last consumer leaves or the scene closes.
- Rebuild membership after structural changes. Resolve a stale slot against current membership before selection. Follow existing missing-parent and cycle termination semantics.

## Testing strategy

Start with failing work-count and parity tests in the existing viewport and scene suites. Compare the optimized path with ordinary part objects and cold sync results. Use deterministic counts in CI. Run the [matched viewport workload](../research/viewport.md) before and after each increment, and report regressions in editing, orbit and playback separately. Include the saved overview and detail views, five quarter-turn keyframes and intermediate samples. Validate picking near seams and after edits. Run typecheck, relevant Vitest suites and the build before handoff.

## Appendices

### Technology choices

Use Three.js geometry groups, compatible instanced draws, existing texture cache and scene math. Keep profiling instrumentation in tests or the diagnostic harness.

### Research findings

The [review](../research/viewport.md) found the largest deterministic reduction in adjacent draw groups. Texture sharing and animated ancestor reuse address distinct costs.

### Alternative approaches

Whole-scene mesh merging complicates independent edits and face mapping. Sorting nonadjacent faces can change draw ordering. A persistent pose cache requires cross-edit invalidation. A frame-local cache bounds those risks.
