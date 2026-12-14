# Camera and framing

```mermaid
flowchart LR
    Wheel[Wheel input] --> Rig[ViewportCamera]
    Toolbar[Frame Selection] --> Live[Bounds of rendered parts]
    Import[Import framing] --> Live
    Live --> Rig
    Automation[Desktop frameNodes] --> Committed[Posed document bounds and computed camera pose]
    Committed --> Rig
    Rig --> Camera[Active projection and clip planes]
    Camera --> View[Viewport render and picking]
```

- Wheel zoom caps perspective distance and orthographic half-height at 200 world units. The desktop camera setter clamps incoming perspective distance to the same 200-unit maximum. Interactive framing bypasses both caps, so the next wheel event can pull the camera sharply inward even when the user scrolls out. [Camera constants and setter](../../../../src/viewport/cameraControls.ts#L39) · [Wheel zoom](../../../../src/viewport/cameraControls.ts#L204) · [Interactive framing](../../../../src/viewport/cameraControls.ts#L277)
- Perspective clipping is a separate limit. The far plane is capped at 8,000 units, while the orthographic planes stay fixed at 0.01 and 1,000. Orthographic framing uses the same camera setback as perspective, so even a wide, shallow scene can end up entirely beyond the orthographic far plane. Narrow viewports introduce a separate problem because interactive framing uses the vertical field or half-height without fitting the horizontal field. [Camera initialization](../../../../src/viewport/cameraControls.ts#L82) · [Fit and projection updates](../../../../src/viewport/cameraControls.ts#L277)
- The toolbar exposes Frame Selection and disables it without a selected part or group. Its internal handler already falls back to the rendered scene when there are no usable part bounds and no selected group. Import uses that handler or a target-specific variant. A dedicated Frame Scene action would let someone recover an overview while preserving their selection. Bounds based on rendered parts naturally respect session visibility and current poses. [Toolbar](../../../../src/App.tsx#L6199) · [Import framing](../../../../src/App.tsx#L1032) · [Framing handlers](../../../../src/viewport/Viewport.tsx#L2847) · [Hidden parts](../../../../src/viewport/sceneObjects.ts#L662)
- Desktop `frameNodes` calculates a pose, sends position and target to the editor, then reports the requested pose as applied. The editor can silently clamp that distance to 200. The framing math is also shared with image rendering, so a viewport fix should verify the live host path and preserve the image renderer's framing contract. `restoreView` reapplies a position and target through the perspective setter, which is also subject to the cap. [Desktop frame and restore](../../../../src/scripting/liveEditorApi.ts#L12567) · [Shared calculation](../../../../src/scripting/sceneRender.ts#L176)

## Reproduction

A local Node probe instantiated the real camera rig at 1280 × 800 and framed bounds from `(-5000, -50, -5000)` to `(5000, 50, 5000)`. Numbers are rounded to the nearest world unit.

| Operation | Result |
| --- | --- |
| Perspective wheel zoom out | Stops at a distance of 200 |
| Frame bounds in perspective | Distance 23,098 with far plane 8,000 |
| One outward wheel event after framing | Distance drops to 200 |
| Frame the same bounds in Top view | Half-height 8,839 and setback 23,098 with far plane 1,000 |
| One outward wheel event in Top view | Half-height drops to 200 |
| Frame a 20-unit-wide box in a 320 × 800 Top view | A side point projects to x = 1.41, beyond the visible range of −1 to 1 |

The existing camera, viewport scene, framing selection, and scripting framing suites passed all 41 tests. Coverage already includes the 40-unit thin ground and depth-precision regression. The larger reproduction and portrait viewport expose gaps suitable for new regression tests. [Camera tests](../../../../src/viewport/cameraControls.test.ts#L160) · [Thin-ground test](../../../../src/viewport/viewportCameraScene.test.ts#L164) · [Scripting framing tests](../../../../src/scripting/renderFraming.test.ts#L316)

## Design implications

Fit the active projection in both axes and put all framed geometry inside its depth interval. A shared range policy should keep wheel steps continuous after framing and after a host camera apply. Use finite, bounded camera values and retain enough depth precision to work on nearby small details. World size and distance from the origin deserve separate fixtures because changing the camera range alone does not increase world-coordinate precision.
