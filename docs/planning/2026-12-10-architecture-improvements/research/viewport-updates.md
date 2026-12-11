# Viewport updates

## Current behavior

```mermaid
flowchart LR
    Drag[Drag preview] --> Document[Updated document snapshot]
    Document --> Sync[DocumentScene.sync]
    Sync --> Check[Compare part reference and world matrix]
    Check -->|Transform changed| Rebuild[Build mesh and dispose old resources]
    Playback[Animation scrub or playback] --> Pose[DocumentScene.applyPose]
    Pose --> Matrix[Update existing world matrix]
```

- A transform changes the part record, the matrix of that part, or the matrices of its descendants. `DocumentScene.sync` treats any of those differences as a reason to build a new mesh. The pose path already updates the matrix on the existing mesh. A scene test explicitly expects the ordinary transform to dispose geometry today. [Scene sync](../../../../src/viewport/sceneObjects.ts#L327) · [Pose updates](../../../../src/viewport/sceneObjects.ts#L385) · [Current test](../../../../src/viewport/sceneObjects.test.ts#L185)
- Part creation depends on mesh data, texture bindings, and material rules such as double-sided rendering for single-face parts. Picking uses the derived face information. Texture pixel edits of the same size already update a texture object in place. Added, resized, or removed texture objects currently trigger broader rebuilds. [Scene and material creation](../../../../src/viewport/sceneObjects.ts#L206) · [Texture cache](../../../../src/viewport/sceneObjects.ts#L64) · [Face derivation](../../../../src/viewport/meshGeometry.ts#L213)
- Pivot and parent-space matrix utilities live next to render geometry or viewport controls, although rig editing, welding, export framing, and intersections also call them. This is an ownership issue with a straightforward extraction boundary. Matrix behavior and face triangulation are shared today and should continue to agree. [Matrix composition](../../../../src/viewport/meshGeometry.ts#L113) · [Rig edits](../../../../src/editor/rigEdits.ts#L29) · [Weld operands](../../../../src/editor/weldOperands.ts#L32) · [Framing](../../../../src/export/turntableFraming.ts) · [Intersections](../../../../src/scripting/sceneIntersections.ts)

## Design implications

Use stable geometry and material identity for transform-only changes, including ancestor movement and cancellation. Account for non-rendering information on the part object, such as its name and current part reference, so an in-place update does not leave stale labels or picking state. Keep rebuilds for render-input changes and verify disposal. Extract shared matrix logic without changing pivot, world-space, or animation math.

Measure how many geometry builds and disposals occur during a repeated drag on a representative imported model and track frame time on the same host before and after. The repository includes an imported camper fixture and multi-transform UI probes. Record representative results before deciding whether to optimize document validation, matrix lookup, or texture undo memory. This research verified the code path and its test expectations. It did not run viewport profiling. [Camper fixture test](../../../../src/import/fixtures.test.ts) · [Multi-transform probe](../../../../test/desktop/dom/multi-transform-flow.mjs) · [Session preview validation](../../../../src/editor/session.ts#L139)
