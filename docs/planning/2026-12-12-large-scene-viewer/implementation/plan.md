# Large-scene viewer implementation plan

- [ ] 1. Fix large-scene zoom, framing math, and clipping in the live viewport (`lowpoly-modler-4yi.1`)
- [ ] 2. Expose Frame Scene and verify selection and import framing (`lowpoly-modler-4yi.2`)
- [ ] 3. Apply and restore large desktop camera poses (`lowpoly-modler-4yi.3`)
- [ ] 4. Profile dense scenes and ship the first measured improvement (`lowpoly-modler-4yi.4`)

The checklist describes implementation order. Track work assignment and delivery in Bead `lowpoly-modler-4yi`. The [detailed design](../design/detailed-design.md) defines camera behavior, bounds ownership, and compatibility.

## 1. Fix large-scene zoom, framing math, and clipping in the live viewport

**Objective**  
Make normal wheel input and the existing framing path usable beyond the old limit in both projections.

**Implementation**  
Begin with a failing test that fits the 10,000-unit scene and asserts that the first outward wheel step increases the active scale. Add the visible world bounds cache to `DocumentScene` and publish the cached union during scene and pose updates. Use it in `ViewportCamera` for adaptive limits and depth, and make the existing fit aspect-aware. Keep the wheel hook and live dirty-frame render as the application entry points. [Camera rig](../../../../src/viewport/cameraControls.ts) · [Rendered scene](../../../../src/viewport/sceneObjects.ts) · [Wheel handler](../../../../src/viewport/Viewport.tsx#L2660)

**Tests**  
Assert padded viewport fit and clip containment for the wide fixture in perspective, Front, Side, and Top at 1280 × 800 and 320 × 800. Verify that outward wheel motion is monotonic up to the ceiling, reaches at least 2× the large fitted scale, and reverses on inward scroll. Exercise a translated fixture, a wide shallow layout, long depth along the view axis, and a small part near the camera in a large scene. Cover empty and degenerate bounds, non-finite input, extreme wheel deltas, pose edits, group transforms, hide/show, and deletion. Keep the 40-unit thin-ground regression and verify that repeated wheel, pan, and orbit do zero per-part bounds scans. [Camera tests](../../../../src/viewport/cameraControls.test.ts) · [Existing scene regression](../../../../src/viewport/viewportCameraScene.test.ts#L164)

**Integration and demo**  
This is the first independently usable increment. Load the wide fixture, select its spanning group, and use the existing Frame Selection control. Scroll farther out, switch to Top, and fit and scroll again. All parts remain visible when zooming out for context. Frame a small part and verify it is pickable.

## 2. Expose Frame Scene and verify selection and import framing

**Objective**  
Provide an explicit overview of the visible scene while keeping the active selection intact.

**Implementation**  
Build on step 1's bounds and rig APIs. Add `frameScene()` to the viewport handle and a toolbar button beside Frame Selection, using current bounds availability for its disabled state. Consolidate the part-bounds calculation used by Frame Selection and import framing. Keep those callers' existing target and fallback rules. [Viewport frame handlers](../../../../src/viewport/Viewport.tsx#L2847) · [Import hook](../../../../src/App.tsx#L1032) · [Camera toolbar](../../../../src/App.tsx#L6199)

**Tests**  
Drive the real toolbar with an existing selection. Verify that Frame Scene fits the visible posed scene, includes locked parts, ignores hidden parts, and preserves selection, view, document revision, and undo depth. Verify that an all-hidden scene disables the action, that group and multi-selection frame only their intended visible geometry, and that import frames the imported parts. Repeat in a narrow viewport after a resize. Exercise shape picking and paint sampling on a small framed part after using the overview.

**Integration and demo**  
Select and frame a small part within the 10,000-unit scene, click Frame Scene, then click Frame Selection to return to the detail. Hide a distant part and frame again to show that the view fits the visible parts.

## 3. Apply and restore large desktop camera poses

**Objective**  
Make desktop camera actions agree with the pose actually applied in the viewport when the requested distance exceeds 200 units.

**Implementation**  
Route the host camera setter through step 1's scale and depth policy. Validate position and target before changing the rig. Preserve the existing `frameNodes` request options and perspective pose semantics. Use a live host integration test to detect discrepancies between the API result and the actual rig state. Preserve the image-render framing behavior exercised by its existing tests. [Live desktop actions](../../../../src/scripting/liveEditorApi.ts#L12567) · [App host wiring](../../../../src/App.tsx#L810) · [Existing API tests](../../../../src/scripting/renderFraming.test.ts#L316)

**Tests**  
Use a real viewport and desktop host to set a perspective pose above 200 units, call `frameNodes` for the wide scene, and verify the actual camera position and target within numeric tolerance. Check clipping, a subsequent wheel event, and restoration of the original large pose. Cover invalid poses and the read-only camera path with assertions on document revision and history.

**Integration and demo**  
With the wide fixture from step 1 loaded, use desktop automation to frame the complete scene. Orbit briefly, call `restoreView`, and observe the original view return at its original distance.

## 4. Profile dense scenes and ship the first measured improvement

**Objective**  
Improve an observed large-scene interaction cost and establish a repeatable way to check regressions.

**Implementation**  
Generate deterministic 100, 1,000, and 5,000-part compact fixtures, plus a grouped variant. Use the existing browser or desktop harness to open each scene and repeat the same orbit, pan, zoom, hover, picking, transform, and idle Shape actions. Warm each case, run it at least three times on one documented host, and record the frame, input, renderer, and operation measurements specified in the design. Identify the dominant repeatable bottleneck and choose one bounded improvement. If idle overlay work dominates, refresh overlays when camera, selection, shape state, document, or pose changes. If document sync dominates, suppress selection-only scene sync or reuse the parent-group lookup across one scene update. If picking dominates, filter candidates while preserving hit order and identity. [Performance investigation](../research/scene-scale-and-performance.md) · [Desktop harness](../../../../test/desktop/README.md)

**Tests**  
Write a regression test for the selected bottleneck and verify the affected interactions alongside the timing comparison. For overlay refresh, cover idle work and invalidation by orbit, edit, pose and resize. For transform sync, cover hierarchy, preview cancellation, Undo and visibility. For picking, cover nearest hit, hidden parts, face identity, occlusion and paint. Compare matched runs and look for an improvement beyond observed run-to-run variation, supported by lower operation counts. Keep the small-scene workload and the camera tests as regression controls. Record the host and baseline when setting the timing target.

**Integration and demo**  
Use the completed navigation and framing flows on the highest profiling tier that reproduces the bottleneck. Repeat the measured interaction before and after the change, and show that selection and editing still work.

## Verification across increments

Run the focused camera, viewport scene, selection, and scripting framing tests as each path changes. Run `npm run typecheck`, `npm test`, and `npm run build` once the corresponding increments are integrated. Run the real editor browser probe and packaged desktop camera round trip before closing the implementation Bead.
