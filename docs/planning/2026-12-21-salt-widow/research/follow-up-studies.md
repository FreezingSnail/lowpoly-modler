# Geometry, surface and presentation decisions

Run `node study-probes.mjs` here. The synthetic probes measure data and ray intersections. They make no claim about user scene pixels or playback speed. The existing sceneObjects, exportGlb, normalBakeAction, simplifyModel, weldPartsAction and ditheredLighting suites passed 257 tests together.

## Sail visibility and wind (xqjk)

The gv46 archive has eight yard faces and three cloth triangles using vertices 12–15. None has a reverse pair. In src/editor/document.ts a face is implicitly two-sided only for a one-face mesh. In viewport/meshGeometry.ts and sceneObjects.ts an explicit bound material takes precedence. export/exportGlb.ts uses the effective value for DoubleSide. The GIF capture in export/turntableRenderer.ts uses the document scene.

| Sheet configuration | CPU front / rear hits | Native and GIF expectation | GLB expectation |
| --- | --- | --- | --- |
| Two triangles, absent flag | yes / no | front | front |
| Explicit true | yes / yes | both | both |
| Explicit false | yes / no | front even over a face flag | front |
| Single face, absent flag | legacy rule | both | both |
| Reversed duplicate with false | opposite windings | both | both |

First three rows use Three ray tests with the expected side chosen explicitly. Remaining rows are code predictions. Native, external GLB viewer and GIF pixel checks remain a host gap. For gv46 compare the archived topology at opposite cameras with identical exposure and no occluder. Check winding and alpha independently before attributing the disappearance. Prefer a dedicated two-sided cloth material. Reversed geometry doubles three triangles to six and risks coincident surfaces when flags change. Reserve it for distinct reverse artwork.

Rigid node flutter suffices for whole panels. For moving interior folds evaluate a rest-space offset along the rest normal with amplitude multiplied by squared distance from the pinned yard, periodic phase and a shared seed. Keep duplicated seam samples identical except across deliberate tears. Reject inverted triangles and recalculate normals after deformation. Verify zero pinned displacement, preserved tear boundaries, random seek equality and matching first/last positions and normals. Require native and GIF sample agreement and an explicit sampled morph or unsupported warning for GLB before adoption.

## Light attachment and camera (3cbg)

Project presentation stores world positions. viewport/ditheredLighting.ts slices to MAX_POINT_LIGHTS (8) and updates uniform slots. turntableRenderer.ts sets the lighting frame per capture camera. Material emission makes a surface bright without adding a point slot. Keep that separate from incident illumination. Respect export/lightingLimitations.ts for delivery.

Propose optional parent node plus local offset alongside saved world fallback. Resolve after hierarchy evaluation at the requested frame for both viewport and GIF, before updating light uniforms. For a hull translating from x=0 to 4 and back with no rotation, local (1,2,0) yields x=1,5,1 at frames 0,60,120. Apply full world matrix when rotated. Never accumulate deltas. If parent disappears use saved world position with a warning. Old records and unrelated clips retain project values. Reject cycles in parent hierarchy and a ninth slot before commit.

Store sparse intensity keys by clip and light id. A second existing slot flashes at frames 47/48/51 with multipliers 0/3/0, linear between and zero at both loop boundaries. Clamp to supported intensity range. Ignore orphan overrides with diagnostics. Check seek, pause, undo and reopen against direct evaluation. No extra light allocation per key.

Display effective preview camera id, source (shot, animated camera or editor fallback), frame and reason for fallback. For comfort inspect shortest quaternion angle 2 acos(clamp(abs(dot),0,1)) per elapsed second and successive speed differences per second, excluding cuts and reporting loop seams separately. Compare with a slower path at the same field of view. Neither those numbers nor a histogram proves comfort. Compare sky clipping, lantern falloff, sail silhouette and occupied dither levels at fixed exposure independently.

## Editable oak (lu33)

Prefer a reusable mapped tile oriented along each plank. Try generate-height-from-paint on an isolated lit page first, then draw-height-shape for repairs. Respect the 1,048,576 texel command cap. Keep normalBakeAction for projected relief requiring actual geometry and its shared page isolation rules. A generated 256×64 scalar tile uses 16,384 bytes before encoding or 65,536 RGBA bytes. Sharing across 866 faces adds no source triangles. Unique scalar tiles would cost 14,188,544 bytes. The temporary source used 17,320 triangles (20 per face) plus projection and cleanup. These are different storage units, not elapsed-time comparisons.

The probe samples 866 plank placements with wrap edges skipped. Absolute differences total 326 along U and 19,920 across V. Swap UV axes to detect rotated grain. Seed 7 SHA-256 is 85273d9a880f28905ef8c5dbaed1ab6f49ba546fec58b8969ab9c9504d517ba1. Editing a detached copy leaves the original hash intact. This is a synthetic isolation test. In the editor hash protected color and relief pages before and after, verify undo restores bindings, UVs and hashes, then redo. Reuse yd8v.7/.10/.11/.12 for typed recipe, receipt and regeneration. Compare the pinned output hash before replacement. Manual paint breaks ownership of changed output, so retain it and offer a separate regenerated page or explicit rebase. Reject stale generations atomically. No new generator service is justified.

## Geometry (l67t)

| Operation | Existing route or gap | Effect |
| --- | --- | --- |
| Combine disconnected shells | Group preserves nodes. A single editable mesh requires remapping into one local space | Same triangles and vertices |
| Coincident vertex weld | simplifyModel handles compatible coplanar seams only. General preview missing | Fewer indices referring to distinct vertices, same triangle count |
| Closed union | weld-parts worker | Changes topology and removes interior volume boundaries |
| Simplification | simplifyModel and Join Faces | Removes eligible planar seams with paint checks |
| Instancing | Shared render data where compatible | Potential storage or draw savings, no geometric simplification |

Start with a read-only compatible edge preview within one editable part. Use 1e-6 part-local units as initial tolerance matching simplifyModel. Search neighboring spatial cells and verify Euclidean distance against the chosen stable representative. Reject transitive drift, collapsed faces, point-only contacts, non-manifold fans, unrelated open boundaries, opposite cloth layers, divergent UV, normal or material seams. Only allow a split boundary pair with opposite edge traversal and compatible incident faces. Preserve disconnected plinth shells and animated siblings. Skip hidden or locked parts explicitly.

The probe's 60 adjacent split quads have 240 vertex records and 122 distinct positions, an upper bound of 118 removable records with 120 triangles unchanged. Do not infer FPS gains. Show before/after counts, rejected reasons and affected ids. Require pinned revision, stable survivor ids and selection remapping. Validate the entire resulting mesh before one undoable replacement. On failure restore selection and history unchanged. Test undo/redo, tears, thin gaps and a three-face fan before enabling mutation.
