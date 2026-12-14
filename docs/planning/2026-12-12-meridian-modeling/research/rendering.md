# Camera, spatial and preview evidence

The three-quarter preset represents camera yaw +45 and tilt −20. Explicit angles currently use a render heading, which is negated in the returned camera metadata. [Scene rendering](../../../../src/scripting/sceneRender.ts#L879) always uses [turntable rasterization](../../../../src/export/turntableRenderer.ts) with dithering on, including when the reported fit is perspective. This explains the need for an explicit transition with image tests. The current hero PNG has transparent corners. The custom viewer used a different perspective camera and post effects.

[Transform math](../../../../src/scene/sceneMath.ts) already composes the node pivot and sampled parent chain. [The live API](../../../../src/scripting/liveEditorApi.ts) owns inspection and working edits. Reuse its selection-independent operations for dry runs. [Large-scene work](../../2026-12-12-large-scene-viewer/design/detailed-design.md) owns adaptive framing, navigation and desktop restore. Only the shared viewport handoff R05 waits directly for lowpoly-modler-4yi.3. Static contact sheets do not change timed GIF export in lowpoly-modler-42a.

```mermaid
flowchart LR
  Pose --> World --> Bounds
  Bounds --> Camera
  Camera --> Raster
  Camera --> Layout
  Raster --> Review
  Layout --> Review
```
