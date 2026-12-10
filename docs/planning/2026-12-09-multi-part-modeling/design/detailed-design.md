# Multi-part modeling detailed design

## Overview

In Object mode, Shift-select parts in the viewport or Parts list and move, rotate, or resize them with one gizmo. Group saves an assembly with individually editable children. Weld fuses selected overlapping solid parts into one editable exterior, removes interior faces, and reduces redundant exterior faces while retaining the appearance of the surfaces that survive. The camper's Saddle and Seat back serve as the acceptance case. [Requirements and decisions](../idea-honing.md)

## Detailed requirements

| Action | Result |
| --- | --- |
| Select | Plain click replaces a part selection. Shift-click toggles a part in either Object-mode surface. Parts list Cmd and Ctrl toggles keep their current behavior. Highlight all selected parts in the viewport and show one gizmo. |
| Move, Rotate, Resize | The entire temporary selection follows the drag, with the current Snap settings. Rotation and resize share the center of the combined geometry bounds. Each completed drag is one undo step, and cancellation restores the pose at drag start. |
| Group | Create and select a persistent group for two or more sibling parts without changing their placement. Its children remain individually editable. Show Group beside the part-selection count when several parts are selected. |
| Weld | Fuse two or more eligible sibling parts into one connected, closed exterior. Remove surface areas inside the union, reconstruct editable polygon faces, and merge redundant exterior seams where a valid polygon can represent the surface. |
| Appearance | Paint on disappearing areas may disappear. Keep the visible color and texture detail on surviving areas, including when the geometry can merge across an existing color boundary. |
| Result and persistence | Keep Weld's chosen destination identity, select it on success, and report before and after polygon counts. Shape, Paint, save and reopen, and GLB export work with the result. Undo and redo restore the geometry, hierarchy, and paint together. |

The first Weld supports editable closed, consistently wound solids under a common parent. Objects with direct animation keys, locked or hidden parts, open surfaces, and unsupported or disconnected unions get a clear reason. Mixed-parent selections remain eligible for temporary transforms when the results fit the document's transform model. [Current Group and Join contracts](../../../../src/editor/partEdits.ts#L193) · [Join editability](../../../../src/editor/joinPartsAction.ts#L50)

## Architecture overview

```mermaid
flowchart LR
  Pick["Object viewport and Parts list"] --> Selection["App part selection"]
  Selection --> Gizmo["Shared viewport gizmo"]
  Selection --> Actions["Parts selection actions"]
  Gizmo --> Transform["Preview all local transforms from the baseline"]
  Actions --> Group["Group siblings"]
  Actions --> Weld["Plan union and rebuild exterior"]
  Weld --> Paint["Map or bake surviving paint"]
  Transform --> Session["EditorSession"]
  Group --> Session
  Paint --> Session
  Session --> Document["ProjectDocument"]
  Document --> Editors["Viewport, Shape and Paint"]
  Document --> Files["Project archive and GLB"]
```

## Components and interfaces

### Object selection and gesture

`App` owns the ordered part IDs and shares a part-toggle path across the Parts list and Object viewport. Pass the viewport modifier through the click callback. Keep group-row selection and Shape face selection on their existing paths. Shape, Paint, and Animate retain their mode-specific input. Object-mode selection effects depend on the full ID list, including when an earlier selection changes and the primary stays the same. Reuse the viewport selection bounds helper and show the existing visual highlight on each selected part. [Selection state](../../../../src/App.tsx#L1185) · [Viewport selection](../../../../src/viewport/Viewport.tsx#L582) · [Bounds helper](../../../../src/viewport/frameSelection.ts#L36)

For a temporary selection, freeze the baseline document, selected IDs, world bounds center, per-part parent matrix and world matrix, and initial gizmo matrix when a drag begins. Place the gizmo at that center with world-aligned axes and unit scale. The gizmo produces a single snapped delta, `D = Hcurrent × inverse(Hstart)`. For each part, compute `desiredLocal = inverse(parentWorld) × D × partWorldStart`. Restore the pivot offset before decomposing and verify that the new local transform recomposes to the desired matrix. Translation should update the parent-space position directly and preserve each part's original rotation and signed scale. A rejected candidate never moves a subset of the selection. [World and pivot composition](../../../../src/viewport/meshGeometry.ts#L112) · [Existing conversion](../../../../src/viewport/partTransform.ts#L42) · [Matrix validation precedent](../../../../src/editor/rigEdits.ts#L345)

The transform planner yields a map of all selected IDs to local pose values, or a reason the entire delta failed. `App` applies the map in one `EditorSession.preview` built from the original snapshot. Keep the shared pivot fixed relative to the gizmo for the gesture. If a delta would require shear or a singular scale, restore the baseline preview and show why. A later valid delta in the same drag may preview normally. Release commits only a valid result. Escape, pointer cancellation, or a change to the gesture's selection or tool cancels it. Snap, single-part and group transforms, and normal Animate pose staging use the existing behavior. [Gesture transaction](../../../../src/editor/session.ts#L123) · [Gizmo integration](../../../../src/viewport/Viewport.tsx#L782)

### Parts actions

Surface Group and Weld next to the selection count, above the scrolling Parts list, when there are multiple part rows selected. Select Move, Rotate, or Resize from the toolbar to enter Object mode with those part rows intact. Show a reason beside an unavailable Weld or Group and keep its label visible. Use the existing sibling grouping action and reveal the newly selected group. Reuse the Join Parts destination pattern for Weld, defaulting to the last-selected part. **Join Parts** remains the command for putting original meshes in one part, and **Join Faces** remains the command for explicitly selected coplanar faces. [Group action](../../../../src/App.tsx#L3138) · [Join Parts controls](../../../../src/App.tsx#L4878)

### Solid union and polygon reconstruction

1. Validate the selection and destination against the current document and visibility state. Convert selected meshes into a common destination-local frame with a scaled geometric tolerance derived from the combined bounds. Triangulate with the same corner and UV rules as rendering. Preserve shared vertex topology, repair coincident vertex splits only when the edge-incidence and winding checks still describe a closed solid, and account for reflected transforms. Reject zero-area faces, singular transforms, self-intersections, open or non-manifold edges, and ambiguous inputs that cannot be validated. [Mesh triangulation](../../../../src/viewport/meshGeometry.ts#L205)
2. Run a boolean union and retain the originating part and source triangle for each surviving fragment. In the proposed Manifold adapter, give each input part a unique run ID and each input triangle a source face ID that indexes the adapter's triangle table. Use `Mesh64` if confirmed in the pinned package, or hold the design at the geometry dependency gate if preserving the model's precision and provenance cannot be verified. Validate that the output represents a single connected exterior with positive volume, outward winding, and two opposed incidences per edge. Surface-only edge or point contact can fail cleanly. [Manifold mesh input](https://manifoldcad.org/docs/jsapi/classes/manifold.Manifold.html) · [Mesh provenance](https://manifoldcad.org/docs/jsapi/classes/manifold.Mesh.html) · [Double-precision mesh options](https://manifoldcad.org/docs/jsapi/interfaces/manifold.Mesh64Options.html)
3. Reconstruct polygon boundaries from output triangles with shared same-facing coplanar edges. Track the constituent fragments as paint sources. Reuse the outline validation and seam simplification rules where applicable. If a planar region contains holes or cannot be written as a single simple polygon, keep enough polygons to preserve its shape. Keep vertex splits shared where adjacent polygon boundaries need them. The output count refers to editable polygons. The exporter can still triangulate them. [Outline planning](../../../../src/editor/joinFaces.ts#L132) · [Seam analysis](../../../../src/editor/simplifyModel.ts#L322)

### Appearance transfer

- A surviving solid region of one color can remain a solid face. A polygon where the referenced image and affine mapping agree across fragments can reuse that mapping. For a fragment of an original non-affine polygon, direct mapping is allowed when the output still follows the source triangle interpolation. Use source-triangle UV interpolation and the same upper-left UV and clamp/nearest sampling convention as the viewport. [Face data](../../../../src/editor/document.ts#L54) · [Affine mapping helper](../../../../src/editor/joinFacesPreservingPaint.ts#L101) · [Render triangulation](../../../../src/viewport/meshGeometry.ts#L242)
- Reproject regions with mixed colors or incompatible UVs onto an atlas island for each resulting polygon. At each output texel center, find the surviving source fragment that covers the projected point, evaluate the source UV barycentrically, and sample its color or texture. A coincident exterior with competing appearance uses the destination's surface first, then stable input order. Fill gutters from the nearest covered texel and use the source texel density along each projected axis when choosing island resolution. A bake preserves visible colors and detail at that target resolution. Exact colors at every old texel boundary are only guaranteed for direct mappings. [Existing packed sheet layout and gutters](../../../../src/paint/packTextureSheet.ts#L772) · [Editable sheet representation](../../../../src/paint/packTextureSheet.ts#L916)
- Keep the bake within the selected result and reuse existing editable sheet records with upper-left UVs. Leave unrelated texture pixels and face mappings intact. When deleting source parts, reassign ownership of textures that still have references, including references on unselected parts. Prune unused textures affected by the operation so long as they have no surviving references. If the needed islands cannot fit within supported texture sizes at the chosen density, report it before committing. [Texture ownership](../../../../src/editor/document.ts#L136) · [Existing owner reassignment](../../../../src/paint/packTextureSheet.ts#L879)

### Weld orchestration

Prepare storage-independent geometry and paint from an immutable snapshot on demand. Keep the boolean adapter separate from React and persistence, and load it only when Weld is invoked. Use a local worker for the union and paint preparation so a large operation can leave the editor responsive. Terminate or disregard a job when it is cancelled. Capture session revision, project generation, selection, destination, and editability when starting. One final synchronous `EditorSession.apply` replaces the destination mesh, removes the consumed part records, and installs the required texture changes only when the operation still matches the active document and no gesture is running. After commit, select and reveal the destination and clear stale shape picks. Release worker and WASM resources on every terminal path. [Session revision and commit](../../../../src/editor/session.ts#L59) · [Project generation](../../../../src/desktop/projectGeneration.ts) · [Destination reveal precedent](../../../../src/App.tsx#L3164)

```mermaid
sequenceDiagram
  actor User
  participant Parts as Parts panel
  participant Session as EditorSession
  participant Worker as Local Weld worker
  User->>Parts: Weld selection into destination
  Parts->>Session: Read committed snapshot and revision
  Parts->>Worker: Send selected solids and required paint data
  Worker->>Worker: Union, reconstruct polygons, and map appearance
  Worker-->>Parts: Proposed edit or failure reason
  Parts->>Session: Verify context and commit one edit
  Session-->>User: Show the fused part and face counts
```

## Data models

| Data | Lifetime and fields |
| --- | --- |
| Temporary selection | Session UI state with ordered part IDs and one primary ID. A gesture adds baseline matrices, bounds center and gesture identity. |
| Weld request | Captured revision and generation, ordered source IDs, destination ID, selection editability, immutable input meshes and referenced textures. |
| Exterior fragment | Triangle positions, shared geometric vertex identities, source part and triangle IDs, and source UV or solid-color mapping. Used only in the worker. |
| Weld result | Validated destination `Mesh`, texture additions and ownership updates, consumed IDs and before/after polygon counts, or a typed failure. |

The saved result stays in existing `PartRecord`, `Face`, `MeshVertex`, and `TextureRecord` structures. Keep the destination part's ID, name, pivot, local transform and parent. Reuse stable face or vertex IDs only when one unambiguous output owns them. Allocate globally unique IDs for splits and new corners, and discard temporary boolean provenance after paint is resolved. Archive format changes are unnecessary for this design. [Document schema](../../../../src/editor/document.ts#L54) · [Archive validation](../../../../src/storage/projectManifest.ts#L246)

## Error handling

| Condition | Editor response |
| --- | --- |
| Hidden or locked selection, missing member, incompatible active tool | Name the blocker. Leave the selection and document available for correction. |
| Shear or singular group-to-local conversion | Show which part cannot represent the shared delta. Cancel the whole gesture if release occurs there. |
| Weld input is open, non-manifold, disconnected after union, or unsupported | Identify the failing input or result and give a concrete reason. Keep all source parts and paints. |
| Weld worker error, cancellation, paint overflow, or stale editor state | Discard the prepared result. Preserve the active document, revision, and undo history. Allow a fresh attempt from the current selection. |

Report actual before and after face counts. For a more complex exterior, intersections can introduce faces even after all valid seams have been simplified. The acceptance fixture must reduce the count.

## Testing strategy

- **Transforms.** Shift-select two parts through both normal entry points. In the viewport, drag Move, then rotate around selection center, then resize. Check that the midpoint follows the shared gizmo, both positions and extents change as expected, and each gesture uses one Undo. Test snap, selection changes that preserve the primary, cancellation, independent parent transforms, and rejected shear with an unchanged revision. Check single-part, saved-group, and Animate paths alongside the new flow.
- **Grouping.** Group the seat parts from the visible selection actions, confirm world placement is preserved, then move and rotate the new group. Verify child editing, Undo, and save and reopen.
- **Geometry.** Use a permanent fixture with the camper seat dimensions. The expected solid for the two axis-aligned boxes has an eight-edge cross-section and two end caps. Check that the edit reduces 12 source polygons to 10 exterior polygons, keeps the same silhouette, produces one connected closed mesh, and has a volume of approximately `0.086544 m³`. Add adjacent coplanar triangles, touching edge/point, disjoint solids, open or non-manifold inputs, nested transforms, and mirrored inputs to the adapter checks. [Fixture dimensions](../research/joining-and-simplification.md#camper-example)
- **Paint and persistence.** Mark both surviving areas and interior areas on the seat fixture. Sample unlit colors across surviving textured and solid areas, including both sides of a merged paint seam. Assert that interior marks are gone from the exterior and neighboring atlas content keeps its pixels. Perform a follow-up Paint edit, one Weld Undo and Redo, save and reopen, and GLB export. Verify sample points away from output texel boundaries with exact checks where mapping is reused and one output texel of boundary tolerance where baked.
- **Integration.** Drive the real buttons and viewport in the browser and desktop webview using the repository's existing test entry points. Check replacement of the project during Weld and an allocation failure without partial state. Run `npm test` and `npm run build`, and validate that the packaged desktop build can load the worker and WASM asset offline. [Desktop verification workflows](../../../../test/desktop/README.md)

## Appendices

### Technology choices

Use the existing Three.js gizmo, document matrices and session transaction for multi-selection. Manifold is the preferred candidate for solid union because its API exposes closed-solid boolean operations plus source triangle attribution. Before making it a dependency, confirm package licensing, precision, provenance at both ordinary and coincident cuts, published package support, and offline Vite and Tauri loading under the app's content security policy. The result of this validation is required to settle the adapter choice. [Manifold WASM API](https://manifoldcad.org/docs/jsapi/classes/manifold.Manifold.html) · [Desktop CSP](../../../../src-tauri/tauri.conf.json#L26)

### Research findings

The Parts list and Frame Selection already know the full selection. The gizmo currently resolves one node. Grouping already preserves placement. Joining parts retains all source faces, and the existing simplifier only merges eligible seams within a part. The camper components overlap along two axes, so the seat acceptance case requires a solid union. [Selection research](../research/selection-and-transforms.md) · [Weld research](../research/joining-and-simplification.md)

### Alternative approaches

A persistent group already supports assembly transforms but would add hierarchy to every temporary edit. Applying the same world-space delta directly gives the intended selection gesture without creating project records. A vertex stitch can consolidate matching seams and can be reused during polygon reconstruction, but it cannot resolve the camper's intersection. A voxel remesh can create a new solid at a chosen grid resolution, with loss of sharp contours and straightforward surface attribution. A closed-solid boolean plus planar reconstruction preserves the low-poly exterior and keeps enough source information to transfer paint.
