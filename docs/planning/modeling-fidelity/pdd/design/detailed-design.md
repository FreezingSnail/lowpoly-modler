# Modeling fidelity design

## Overview

Add five editor workflows in one release. A user can resize one edge to form a trapezoid, choose more segments for a round primitive, smooth a set of faces, cut a local face, and bevel an existing edge. Parts, faces, and UVs remain directly editable. A low-sided, flat-shaded primitive remains the default for new projects.

## Requirements

| Workflow | First release | Acceptance example |
| --- | --- | --- |
| Edge Length | Resize the edge between two selected points about its midpoint. | Narrow the front of a painted rectangular awning from 2 units to 1 while the 2-unit back edge stays parallel. |
| Round primitives | Choose 8, 16, or 32 segments when adding a cylinder, tube, or sphere. | A 32-sided tube has a finer silhouette and an open bore. Its faces can still be selected and painted. |
| Smooth Shading | Smooth selected faces while preserving hard creases, caps, and rims. | A 32-sided tube has smooth inner and outer walls with crisp rims, in the editor and the exported model. |
| Cut Face | Split a planar convex quad on a closed mesh or a planar two-sided panel. | A cut sign remains visible and paintable from either side. A cut box side can be pulled on one half. |
| Bevel Edge | Bevel a single convex edge between suitable planar faces of a closed mesh, with 1, 2, or 3 segments. | A painted box retains its artwork and gains a rounded, paintable strip. |

Use keyboard-accessible fields and the existing trackpad selection ergonomics. Save and reopen every workflow, honor part locks, and make each committed action one undo entry. Loop cuts, connected-edge bevels, non-affine UV remapping, imported normal preservation, arbitrary subdivision, and sculpting sit outside this release. [Requirements and planning decisions](../idea-honing.md)

## Architecture

Keep `ProjectDocument` and `EditorSession` as the authority for geometry and revision history. Derive an adjacency index per mesh snapshot from face loops. A canonical edge is a pair of vertex IDs, with a list of oriented occurrences carrying the face ID and corner indices. Add lightweight probes for eligible edge selections, a closed connected component, and a two-sided planar panel. Reuse the face geometry and editability helpers. Cache adjacency by immutable mesh reference while keeping geometry-dependent validation tied to the current snapshot. [Document](../../../../../src/editor/document.ts#L54), [session](../../../../../src/editor/session.ts#L61), [geometry review](../research/geometry-and-paint.md)

```mermaid
flowchart LR
    Add[Add primitive controls] --> Builder[Canonical primitive builder]
    Shape[Shape selection and controls] --> Probe[Adjacency and edit preflight]
    Probe --> Edits[Edge length, shading, cut, and bevel edits]
    Builder --> Session[EditorSession]
    Edits --> Session
    Session --> Doc[ProjectDocument]
    Doc --> Archive[Project archive codec]
    Doc --> Derived[Derived triangles, normals, and material keys]
    Derived --> Scene[Viewport and turntable scene]
    Derived --> Hit[Face selection and paint UVs]
    Derived --> GLB[Static and animated GLB]
```

### Interaction and commit

Edge Length and Bevel Edge use the existing Edit Points selection. Highlight the actual edge when exactly two selected points form one. Bevel eligibility can be checked from the same selection. Cut Face and the shading actions use Faces mode. Show Cut Face for one selected face. It opens an inline preview with two directions, a numeric position, Apply, and Cancel. Begin at 50%. Each direction connects one pair of opposite edge points, using the same fraction measured from corresponding ends. Use 5–95% in the control, with geometry tolerances as the final bound. Bevel opens width and segment controls with an overlay and the same Apply and Cancel flow. Keep existing face and corner controls reachable in the Shape dock.

Preview from an immutable committed snapshot. Draw only the candidate cut line or bevel edge and section rails, without allocating texture slots or replacing the editable mesh. Capture the revision and target when opening the preview. Escape, mode or part changes, a competing edit, lock changes, undo, or project replacement cancel it. On Apply, recheck editability, revision, IDs, eligibility, and numeric inputs. Publish geometry, UVs, and any new paint records as one `EditorSession.apply` edit. Numeric edge sizing uses the same commit checks with a discrete Apply or Enter action. A no-op returns the original snapshot. [Shape selection](../../../../../src/App.tsx#L1283), [discrete edits](../../../../../src/editor/session.ts#L102)

```mermaid
sequenceDiagram
    participant U as User
    participant S as Shape UI
    participant G as Editor geometry
    participant H as EditorSession
    U->>S: Select target and enter parameters
    S->>G: Plan against the committed mesh and revision
    G-->>S: Preview guides or a reason to reject
    U->>S: Apply
    S->>H: Submit one document edit
    H->>G: Recheck target and build candidate document
    G-->>H: Valid candidate or edit error
    H-->>S: Publish one history step on success
```

## Editor contracts

### Edge Length

The edit takes a part ID, two distinct adjacent vertex IDs, and a finite positive length in part-local units. Order the two IDs canonically for stable targeting. Given midpoint `m` and unit edge direction `d`, set the endpoints to `m − d × length / 2` and `m + d × length / 2`. Reuse the existing position-only replacement behavior. Leave vertex IDs, face loops, UVs, paint bytes, part transforms, and all unselected positions intact. Display the current length when the field opens. Preserve the point selection after success. [Corner edits](../../../../../src/editor/editCorners.ts#L72)

Validate the changed neighborhood before publishing. Reject a missing edge, collapsed edge, nonfinite input, collapsed neighboring polygon, self-crossing local loop, or flipped triangle relative to the pre-edit face orientation. Use a length tolerance relative to the edited patch extent and a corresponding area tolerance. An edited neighbor can become nonplanar if its projected loop remains simple and its derived triangles remain consistently oriented. This supports reshaping a shared edge on a box. The validation covers the affected faces. Cut and bevel require planar input faces.

### Round primitives

Accept an optional `segments` of 8, 16, or 32 for Cylinder, Tube, and Sphere. Omission means 8. Apply the same value around the tube's outer and inner walls and the sphere's longitude. A sphere has `segments / 2 − 1` intermediate rings, preserving the original 3 rings at 8 segments. Keep existing pole, cap, winding, ID, position, and default appearance conventions. The generator takes the resolution only at creation and the archive stores the resulting mesh.

Offer segment choices only for these three primitives. Keep the existing viewport placement and automatic UV allocation behavior. If allocation is unavailable, use the existing UI fallback and report it. The live `add-part` command gains the same optional field using the schema registry, parser, and builder. Validate the primitive and resolution pairing before allocation. Keep existing requests and the DSL version working. No new topology or shading command is needed for the first release. [Primitive builder](../../../../../src/editor/primitives.ts#L680), [UI Add](../../../../../src/App.tsx#L1120), [command declaration](../../../../../src/scripting/editBatchDeclarations.ts#L249)

### Smooth Shading

Use explicit Smooth Shading and Flat Shading actions for the current face selection. When one part is selected in Faces mode and the face selection is empty, offer the same actions for the entire part and label that scope. The angular gate keeps sharp edges when users smooth the entire part. For newly created round primitives, offer a Smooth Shading option at creation, default off. When opted in, tag cylinder walls, tube outer and inner walls, and the sphere surface. Cylinder caps and tube rims remain flat.

Compute a geometric normal and face-corner weight from the local polygon. Connect two corner records at a shared vertex only across an actual mesh edge with exactly two oppositely oriented incident faces, both tagged smooth, and a face-normal angle of at most 60°. Treat each connected fan around a vertex separately. Normalize the angle-weighted sum once per fan. For a degenerate fan, use its geometric normals. A collinear inserted corner has a straight interior angle. Preserve a separate geometric normal for solid dithering and Shape plane operations. Keep the emitted triangle order, positions, UVs, hit records, and painted texture sampling the same. The shared derivation supplies smooth normals to the viewport and GLB. Drop native material flat-shading on the export mesh so its lighting can use the supplied normals. A flat face is expressed by repeating its geometric normal per emitted corner. The viewport supplies its extra geometric normal attribute separately from what GLB serializes. [Render and export review](../research/rendering-and-archive.md)

### Cut Face

Accept a part ID, face ID, one of the two opposite-edge pairs, and a fraction in the supported control range. The target must have a unique, strictly convex planar four-corner loop. Its connected component must be either closed and consistently wound, or a coplanar, consistently wound two-sided patch with manifold boundaries. Refuse complex or degenerate affected neighboring loops if they cannot be split cleanly. Keep unrelated components out of the preflight.

1. Interpolate the two new vertex positions on the chosen edges. Allocate document-wide unique IDs deterministically from the source face and revision snapshot. Reuse each new vertex in every incident loop on that edge.
2. Split the source loop at the two insertions. Keep the source ID on the child containing its original first corner and allocate an ID for the other. Insert the new IDs into adjacent loops in existing order. Preserve every affected face's winding and retained properties. Apply explicit two-sided intent to both children when splitting an implicitly two-sided panel.
3. Preserve the source texture ID, slot, color, and UV projection on every retained patch. For each mapped loop, fit a two-dimensional affine map on three well-conditioned corners and check it against every corner in texel units. Reject singular maps or deviations greater than `1e-4` texel. Evaluate each inserted corner using the incident face's own map. Keep the two children on the original binding and crop their UV polygons. Their interiors use disjoint UV coverage and the cut can share boundary texels at pixel resolution. Bound the comparison of before and after paint using both continuous UVs and pixel samples away from exact texel boundaries.
4. Verify each emitted boundary span exists in the render triangles. Keep the original fast path for loops without inserted collinear points. When triangulation drops a collinear point, subdivide the triangle along the affected boundary span into a fan from its opposite corner, using the original corner indices. Validate no degenerate triangles and matching boundary chains before commit. Select the retained face after success and highlight the new cut briefly.

For a solid face, the child receives the same solid color and remains independently selectable. Existing Make Paintable can allocate paint for both children. Paint a mapped cut fixture using face fill and strokes, then verify that areas outside the edited child's coverage are unchanged. [UV and cutting research](../research/geometry-and-paint.md)

### Bevel Edge

Accept a part ID, the selected vertex ID pair, a positive local setback width, and 1, 2, or 3 segments. Begin with the closed, consistently wound component case. The edge must have exactly two convex planar incident faces and a convex dihedral. Each of its ends must be a simple three-face junction with a distinct convex planar end face whose plane intersects the bevel profile transversely. Require the trim to fit strictly inside the adjacent face boundaries. Reject near-flat and concave creases, ambiguous end faces, and local intersections or degeneracy. Preview from a conservative valid suggested width. Keep Apply disabled when a requested width is invalid, with guidance to reduce it.

1. In a section perpendicular to the edge, locate points a setback width from the edge on both incident face rays. For a one-segment bevel, connect the points directly. For two or three segments, sample the interior arc tangent to those rays at the setback points, using the intersection of the perpendiculars as the circle center. The cross-section stays inside the original corner wedge.
2. Run each sampled point along the edge direction to intersect the two original end planes. Replace the edge in the side loops with the outer rails and replace each original endpoint in its end face with the ordered arc vertices. Connect successive rails by strip quads and wind them outward. Verify positive area, consistent winding, closed edge incidence and vertex fans, and that retained loops stay simple and inside their original faces. Remove the now-unused endpoint vertices. Preserve IDs for trimmed faces and allocate IDs for the strip.
3. Sample the old face map for all corners of the retained side and end patches using the same planarity and affine paint checks as Cut Face. Create strip faces with the first incident face's base color in document order, then allocate their own paint regions. Flat is the default for one segment. Multi-segment strips opt into smooth shading between the strip faces. The original faces retain their shading and UV intent. Publish only after allocation and document validation succeed.
4. Select the new strip faces after commit. Undo restores the original mesh, paint, and archive semantics. Clear obsolete point selections and leave face selection anchored to valid IDs after undo and redo.

## Data and compatibility

Add optional `smoothShading?: true` and `twoSided?: true` to the face record. Omission means flat shading and the existing part-level one-face sidedness behavior. Infer effective sidedness as `face.twoSided === true || mesh.faces.length === 1`. Carry sidedness into material keys, including materials using the same texture, so a cut panel and a solid part joined together retain their side behavior. Include both tags in `partRenderKey`. A shading edit changes that key without causing unrelated parts to rebuild. [Render and archive research](../research/rendering-and-archive.md)

Read archive versions 1–4. Write version 4 if any face has an authored tag and keep the existing version selection otherwise. A version 4 file carries the same clip and texture fields as version 3, plus the optional tags. Validate the new fields in both the document and manifest. Read versions 1–3 without tags and keep their current sidedness and flat normals. Older readers reject version 4 explicitly. Cover a version 4 file that has both tags, keyed animation scale, and imported textures. Update the reader contract with the new fields and version rule. [Archive validation](../../../../../src/storage/projectManifest.ts#L527), [reader contract](../../../../../docs/project-archive.md)

| Existing edit | Handling of face intent |
| --- | --- |
| Copy, Mirror, Join Parts, painting, and atlas packing | Preserve explicit flags of retained or copied faces, including branches that rebuild the face record. |
| Pull and Inset | Keep the flags on the retained cap or center. New sides and borders start flat and single-sided. |
| Join Faces, Simplify, Auto-Join on Pull | Preserve flags when all merged source faces agree. Reject a mixed merge in Join Faces and skip it in the automatic paths. |
| Weld | The rebuilt exterior starts flat and single-sided. Make this explicit in the Weld result when tagged source faces were present. A two-sided open panel remains ineligible as a solid operand. |

## Failure behavior

| Condition | Response |
| --- | --- |
| Part was hidden, locked, removed, or changed since preview | Cancel the preview and ask the user to reselect the target if it is still editable. |
| Invalid selection or topology | Disable Apply or show the specific reason, such as “Select two points on one edge” or “Bevel needs a convex edge on a closed mesh.” |
| Numeric setting would collapse or invert geometry | Mark the input invalid and keep focus. Let the user enter a smaller or different value. |
| Source paint uses a mapping the operation cannot preserve | Explain which face blocks the edit and keep its mapping and texture intact. |
| Unexpected failure while building mesh or allocating new paint regions | Discard the candidate and report the failure. Keep the committed document, revision, and undo history intact. |

## Verification

- Geometry unit tests cover minimal and invalid meshes, asymmetric trapezoids, transformed parts, clockwise and counterclockwise construction, repeated IDs, disconnected vertex fans, and scale-sensitive tolerance. For cut and bevel, assert actual render triangle boundary spans, manifold closure where required, signed orientation, and that unrelated topology is identical.
- Paint tests cover affine atlas UVs, seam neighbors with independent UVs, a cropped imported affine mapping, non-affine and singular rejection, pixel samples along the retained interiors, child fill, copy and pack after a cut, allocator overflow, and rollback on allocation failure. Undo and redo restore topology and paint atomically.
- Rendering and archive tests cover per-corner normals on smooth fans, flat or sharp transitions, geometry and UV buffer stability under a shading toggle, shader dither inputs, mixed sidedness in one part/material source, source version 1–3 fixtures, version 4 round trips, and GLB normal and `doubleSided` data. Check both static and animated export paths.
- Browser checkpoint at 1280×800 uses a painted awning, smooth 32-sided tube, two-sided cut sign, cut-and-pulled box face, and one- and three-segment bevel. Use pointer and keyboard controls, verify locked and cancelled edits, reopen the project, and inspect GLB and turntable output.
- Performance fixture uses four of each round primitive. At maximum resolution it has 5,360 triangles before scene helpers. Report the browser, device, atlas page count, material groups, and frame timing during orbit and selection, with a default-resolution run for comparison. Measure preview update timing with the same scene and investigate synchronous work beyond a frame before release.

## Technology choices and alternatives

- An adjacency index over ordered loops gives the needed connectivity with one geometry representation and no persisted edge IDs. A half-edge data migration would add work across import, export and paint. Revisit it if later edge loops and arbitrary topology edits require persistent edge identity.
- Corner normals preserve existing paint and topology. Denser primitives separately improve the silhouette. Local bevel creates actual curved geometry where the outline needs to change.
- A dedicated two-sided face flag preserves a panel's appearance through split and Join Parts. Inferring sidedness for all open meshes could change existing imports and exposing a part toggle would apply to every face when parts are joined.
- Affine UVs cover planar editor-painted faces and compatible imported faces while preserving texels directly. The existing bake pipelines are references for later support of non-affine input. [Geometry and paint research](../research/geometry-and-paint.md), [rendering and archive research](../research/rendering-and-archive.md)
