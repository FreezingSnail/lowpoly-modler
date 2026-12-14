# Large-scene viewer design

## Overview

The editor viewport should let someone frame a large scene, zoom farther out for context, and return to editing a selected detail. The first acceptance target is a 10,000-unit-wide scene reproduced in the current camera research. A separate performance baseline will show which viewport paths need work as part count increases. This design covers the editor in desktop and browser builds.

## Detailed requirements

| Area | Expected behavior |
| --- | --- |
| Wheel navigation | Perspective, Front, Side, and Top keep the current zoom direction and orbit target. After framing or applying a desktop camera pose, the next outward wheel step grows the current distance or orthographic half-height. Large scenes have at least twice the fitted scale available. |
| Frame Scene | A visible toolbar action fits all currently rendered part geometry, including locked parts. It works with an active selection and preserves that selection and the current projection and orientation. Session-hidden parts, guides, grids, handles, and overlays are excluded. The action is disabled when there is no visible geometry to fit. |
| Targeted framing | Frame Selection retains its part and group targeting, and imported parts still frame through the import flow. Frames use the displayed pose, including parent transforms. An ordinary wheel or pan gesture never edits the project or creates undo history. |
| Projection | Explicit fits keep all eight corners of the target bounds within the view and between the clip planes at wide and portrait aspect ratios. Resizing recomputes the projection at the current camera pose and does not trigger an automatic reframe. Frame Scene or Frame Selection can refit at the new aspect. |
| Small details | Preserve the 40-unit thin-ground precision regression. A user can frame a small part in a large scene, zoom into it, and pick or edit it in the usual way. Switching to a named view and back restores the saved perspective pose. |
| Desktop camera actions | Large `frameNodes` and `restoreView` position/target pairs reach the live viewport without the 200-unit clamp. Existing perspective pose and scripting arguments remain compatible. |
| Performance | Camera-only gestures do constant-size bounds work. A repeatable small-to-large workload measures rendering, input, and scene updates, then guides the first targeted optimization. |

## Architecture overview

```mermaid
flowchart LR
    Document[Document, displayed pose, visibility] --> Scene[DocumentScene]
    Scene --> Cache[Visible world bounds cache]
    Actions[Frame Scene, selection, import] --> Viewport[Viewport handlers]
    Cache --> Viewport
    Cache --> Rig[ViewportCamera]
    Viewport --> Rig
    Gestures[Wheel, pan, orbit, resize] --> Rig
    Desktop[Desktop camera pose] --> Rig
    Rig --> Projection[Camera pose, projection, clip planes]
    Projection --> Render[Rendering, overlays, picking]
```

## Components and interfaces

### Rendered bounds

Give `DocumentScene` a read interface for the union of visible part bounds and a single displayed part's world bounds. Derive world bounds from the geometry's local bounding box and the same matrix used to draw it. Reuse the existing part-ID lookup and selection union. Refresh or invalidate entries when geometry changes, part matrices change, or visible membership changes. Removed and hidden parts count as membership changes. A same-size texture update or rename alone leaves bounds valid, and pose overrides follow the same invalidation path as ordinary transforms. A replacement project rebuilds the cache from its first scene sync.

Publish the visible union to the rig after scene or pose synchronization when the bounds change. An explicit frame action reads the current scene or target union. Wheel, orbit, and pan consume the cached union and project at most eight corners. Selection changes alone need no additional bounds traversal. [Scene sync and pose updates](../../../../src/viewport/sceneObjects.ts#L667) · [Selection bounds](../../../../src/viewport/frameSelection.ts#L36)

### Camera scale and fit

Keep perspective distance and orthographic half-height as separate scale values. In perspective, preserve the existing padded bounding-sphere fit and use the tighter of the horizontal and vertical half-angles. Derive the horizontal half-angle from aspect and the vertical FOV. In orthographic, use the padded sphere radius divided by the smaller of 1 and aspect. Derive camera setback separately from the view-axis bounds so increasing half-height leaves the orthographic camera position stable for the same orientation and target. This conservative fit covers all corners and keeps the existing small-scene framing margin.

Replace the fixed maximum with a stable range derived from scene span, aspect, and the most recent explicit fit or host-applied pose. Use the legacy maximum as a baseline for ordinary or empty scenes and reserve at least 2× fit scale for a large overview. The active scale is a lower bound on the maximum when scene or viewport changes would shrink the range. Derive that allowance when the context changes, since using the current scale to expand the range on every wheel event would remove the bound. Preserve the perspective minimum of 0.2 and orthographic minimum half-height of 0.05. Clamp the requested scale in log space before exponentiation so large finite wheel deltas saturate without overflow.

### Clip planes and interaction

Compute depth along the active camera's forward axis. For perspective, aim for the existing distance-scaled near plane, pull it forward toward the eye when needed to retain the nearest in-front geometry, and use the existing positive near floor when bounds straddle the eye. Extend the far plane to the farthest in-front depth plus a scale-aware margin. For orthographic, place the camera in front of the displayed bounds when needed and tighten near and far around their depth range with positive margin. Preserve a safe ordered range when there are no valid bounds. Include the explicit frame target as a bounds fallback when a rig call has no scene union yet.

Camera controls alter camera state only. The world grid remains fixed at the origin during the first release. Verify that clipping changes appear consistently in shape overlays, part and face picking, paint, and eyedropper. If hits beyond the clip planes become reachable through an existing raycast, filter those hits using camera-space depth while preserving ordering among valid hits. [Camera rig](../../../../src/viewport/cameraControls.ts#L204) · [Grid setup](../../../../src/viewport/Viewport.tsx#L634) · [Picking](../../../../src/viewport/Viewport.tsx#L1468)

### Viewport and desktop integration

Add `frameScene()` to the viewport handle and expose **Frame Scene** beside **Frame Selection**. Track whether the current scene has framable geometry from sync output. Preserve the existing import and selection entry points, sharing their bounds lookup. The new toolbar action is explicit and does not run after a visibility update or resize. Keep the public camera snapshot as position, target, and aspect. The live setter should validate and accept a finite perspective pose at scale and use current viewport bounds for clipping. Validate the real host path as well as the API fake. Structured image rendering and export use their own cameras. [Viewport frame handlers](../../../../src/viewport/Viewport.tsx#L2847) · [Import flow](../../../../src/App.tsx#L1032) · [Desktop view actions](../../../../src/scripting/liveEditorApi.ts#L12567)

## Data models

| State | Owner | Lifetime |
| --- | --- | --- |
| Part local and world bounds, and visible union | `DocumentScene` | Runtime cache tied to derived geometry and displayed matrices |
| Scene bounds snapshot and explicit fit scale | `ViewportCamera` | View state refreshed from the active scene and fit or pose commands |
| Camera mode and pose | `ViewportCamera` | Current projection, orientation, target, distance and orthographic half-height, with the existing saved perspective pose for named views |
| Performance fixture and captured counters | Test runner | Deterministic fixture plus measurements for a documented host and run |

Project files, exports, and undo records require no schema changes.

## Error handling

- An empty, all-hidden, or geometry-free scene disables Frame Scene. The rig maintains a finite default view. Blank or invalid bounds entries are skipped before union, so one unusable part cannot poison framing for the rest of the scene.
- Reject zero-length, non-finite, or otherwise unusable camera poses before applying them. Surface host apply failures through the existing scripting result. Invalid wheel deltas leave the view intact.
- Recompute range and clipping on resize, pose changes, visibility changes, and scene replacement. These updates do not change the selected parts or drag ownership. Preserve the current camera position through a smaller scene bound unless the user frames again.

## Testing strategy

- Add camera tests for repeated inward and outward gestures around the old limit, outward motion after a large fit, and clips containing the target's projected corners. Cover every named view, a landscape viewport, a 320 × 800 portrait viewport, zero-size bounds, and invalid inputs. Measure depth from the camera basis and check normalized screen coordinates.
- Add viewport integration fixtures for the 10,000-unit spread, a translated copy, and a small selectable part within a large scene. Exercise Frame Scene while selected, grouped and multi-selection framing, hidden geometry, import framing, ordinary transform and undo, pose-driven bounds, resize and refit, and active perspective restoration after named views. Retain the existing ground depth and fixed-world tests.
- Use a real-app browser or desktop probe to drive toolbar interaction, wheel and picking. Use the packaged desktop test path for an actual `frameNodes` and `restoreView` round trip above the old cap. [Existing scene tests](../../../../src/viewport/viewportCameraScene.test.ts#L87) · [Desktop test harness](../../../../test/desktop/README.md)
- Measure deterministic 100, 1,000, and 5,000-part compact scenes as proposed profiling tiers, with a representative grouped variant. Record part, triangle, group and draw-call counts, hardware, viewport size, DPR, p95 frame and input times, time to first usable frame, and scene scan or raycast counts. Keep fixture, host and inputs identical for comparisons. Require zero extra per-part traversals for camera-only gestures. Set a timing target after the baseline on a known host and verify the chosen optimization against it. [Measurement proposal](../research/scene-scale-and-performance.md)

## Appendices

### Technology choices

Use the existing Three.js cameras, `Box3`, viewport event flow, Vitest, and the browser or packaged desktop harness. Use view-space projected bounds for clip depth. Retain the current rendering configuration while measuring whether rendering, scene synchronization, or picking dominates dense scenes.

### Research findings

The current camera reproduces a 200-unit zoom cap, a jump back to that cap after fitting large bounds, clipping in both projections, and portrait cropping. The existing 41 targeted tests pass, including the 40-unit precision regression. Performance candidates include repeated full-list raycasts, Shape overlay refresh, and per-part group lookups. [Camera and framing](../research/camera-and-framing.md) · [Scene scale and performance](../research/scene-scale-and-performance.md)

### Alternative approaches

A larger constant would address one cutoff but leave framing and clipping out of sync. Unlimited dolly would make extreme input and numerical stability harder to control. Adapting the world grid could help navigation, but it deserves a separate design that preserves the fixed-grid regression. Culling, spatial indexing, or batching should follow measurement of the bottleneck. A floating origin would address extreme-coordinate precision and requires broader changes to editing and rendering coordinates. The translated acceptance fixture can reveal when that capability becomes relevant.
