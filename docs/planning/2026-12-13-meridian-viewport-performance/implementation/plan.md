# Implementation plan

## Delivery checklist

Beads records status and dependencies under `lowpoly-modler-l5j`. Each row identifies one reviewable increment.

| Step | Bead | Priority | Demonstration |
| --- | --- | --- | --- |
| 1 | lowpoly-modler-l5j.1 | P1 | Same faces and geometry with fewer viewport submissions |
| 2 | lowpoly-modler-l5j.2 | P2 | Pick, edit and animate repeated meshes in a batch |
| 3 | lowpoly-modler-l5j.3 | P2 | Paint a shared texture independently |
| 4 | lowpoly-modler-l5j.4 | P3 | Reuse moving ancestors across a full ring revolution |

Step 2 depends on step 1 for the draw-range contract and baseline. Steps 3 and 4 can proceed independently. Coordinate changes to `sceneObjects.ts` and rerun combined playback, picking and paint checks after integration. Use the [benchmark protocol](../research/viewport.md) for every increment.

## 1. Coalesce adjacent material runs

Begin with a failing solid box test. Replace the one-group-per-face assertion with complete vertex coverage, original triangle order and face/UV parity. Exercise A/A/B and A/B/A, gaps, transparency and mixed textures. Implement contiguous groups in `createPartObject`. Verify the 1,827-group ceiling on the 65,940-triangle colony before enabling instancing. Demonstrate overview orbit and ring playback with actual WebGL calls and frame intervals recorded.

## 2. Instance compatible repeats

Start with 100 identical boxes and require a single instanced submission for their 1,200 triangles. Integrate batch planning, slot-to-part lookup, pose uploads and shader support with the ordinary mesh fallback. Test editing and removing one member, link overrides, hide/reveal, lock state, mirrored transforms, grain and picking after slot changes. Demonstrate a district edit and undo while retaining the reduced draw count against step 1.

## 3. Share texture storage

Reproduce duplicate allocations and exercise divergent edits before adding shared backing. Test content collisions, preview overrides, resize, undo, disposal and failed-sync retry. Keep invalidation local and preserve the existing unique-page edit fast path. Demonstrate the 118 colony records using 13 compatible backing textures on load, then paint one copy and inspect its neighbors.

## 4. Reuse animated parent matrices

Instrument the existing dense-scene tests to expose redundant parent compositions. Add frame-local reuse and compare transformed bounds, picks and outline positions with a cold rebuild. Exercise sparse and fully moving fixtures, nested overrides and malformed chains. Demonstrate the entire ring loop and report warm pose timings and composition counts. Check both batch and ordinary meshes when step 2 lands.

## Completion evidence

For each Bead, attach the relevant Vitest results, measured work counts and demo comparison. Run typecheck and the build. The epic review compares the integrated result with the original workload, including small-scene editing and the saved colony overview.
