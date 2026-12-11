# Modeling fidelity implementation plan

The following checklist confirms coverage by implementation issues. Beads tracks delivery status and dependencies under `lowpoly-modler-b0w`. All five increments are part of the first release. The [detailed design](../design/detailed-design.md) defines geometry, UI, archive, and error contracts.

- [x] Edge Length is tracked in `lowpoly-modler-b0w.2`.
- [x] Round primitive resolution is tracked in `lowpoly-modler-b0w.3`.
- [x] Smooth Shading and authored face settings are tracked in `lowpoly-modler-b0w.4`.
- [x] Cut Face is tracked in `lowpoly-modler-b0w.5`.
- [x] Bevel Edge is tracked in `lowpoly-modler-b0w.6`.

## 1. Resize a selected edge

**Objective.** Make a trapezoid with one symmetric edit in Shape mode.

**Build.** Add adjacency derived from existing face loops and a position-only edge length edit beside `translateVertices`. Connect the field to Edit Points and the current session's lock and history checks. Preserve existing point movement, face scale, and selection behaviors.

**Test first.** Assert endpoint positions, fixed midpoint, unchanged opposite edge and paint, and rejection of a non-edge, collapsed face, or flipped local triangle. Add a UI check for a rotated and scaled part, disabled Apply on locked geometry, unchanged revision on a no-op, and one history step on apply.

**Demo.** Paint a rectangular awning, enter a length of 1 for its 2-unit front edge, inspect the centered trapezoid, undo, and reopen the edited project.

## 2. Offer more segments for round primitives

**Objective.** Make round outlines visibly finer through the normal Add workflow.

**Build.** Extend the canonical primitive builder with the supported presets. Add the option for the three round primitives and expose it in the existing `add-part` declaration, validation, and execution. Regenerate the MCP schema using the repository's tooling and update the command docs. Keep this increment independently usable while Edge Length proceeds.

**Test first.** Assert default topology and IDs, valid shell winding, open tube bore, sphere poles, and exact triangle counts. Submit valid and invalid `add-part` requests through the existing contract tests. Compare default and high-resolution paint allocation, render, and GLB paths.

**Demo.** Add an eight-sided wheel and a 32-sided wheel. Inspect the difference end-on, select and paint one high-resolution face, and export the mesh.

## 3. Smooth faces and persist face intent

**Objective.** Make curved surfaces light continuously while keeping caps, sharp edges, and pixel paint crisp.

**Build.** Reuse the adjacency from step 1. Wire face and round-primitive shading controls into the selection and creation flows from step 2. Compute corner normals in the common geometry path, distinguish lighting normals from geometric dither normals, and update export and the render key. Add selective version 4 archive support, including the face flags needed by the panel cut in step 4. Verify existing edit and paint operations preserve newly authored settings according to the design.

**Test first.** Assert normal continuity across a smooth fan and paint seam, separate normals at the tube rim and a 90° edge, and stable face hits and UVs. Test updated material grouping, archive versions 1–4, both static and animated GLB normals, copied or mirrored meshes, and the shading toggle's invalidation of the cached part.

**Demo.** Toggle a painted 32-sided tube from flat to smooth, orbit both sides of the tube, then show the open bore, hard rims, saved project, and exported normals.

## 4. Cut an existing surface

**Objective.** Add a precise line of geometry to a closed quad surface or a flat two-sided panel.

**Build.** Use the adjacency and authored settings established earlier. Start with solid fixtures, then accept affine-mapped source faces and adjacent loops, using the original texture bindings. Add a deterministic repair for triangulation of affected collinear boundary points. Add UI preview and commit. Verify the two-sided face flag is set on descendants of an implicit two-sided panel.

**Test first.** Cover original and new face IDs, conforming boundary triangles, seam-specific UVs, imported affine maps, invalid affine maps, undo and redo, and rejection without mutation. Make the sign a rendering and raycast fixture with shared texture and mixed sidedness. Test fill, pack, duplicate, and Pull on a cut mesh.

**Demo.** Preview and cut a painted sign, orbit behind it, and paint one child. In a closed box, cut a side and pull one half into a step. Verify save and reopen and the two-sided GLB material.

## 5. Bevel an existing edge

**Objective.** Turn a sharp edge into a paintable chamfer or rounded strip.

**Build.** Reuse Edge Length selection and the geometry, UV validation, and preview patterns used for Cut Face. Add the single-edge profile and end-face trimming, use the existing allocator for the new strip, and apply all effects in one edit. Ensure invalid widths and allocation failure leave the committed state intact.

**Test first.** Assert a closed, consistently wound result for one to three segments, inside the original convex wedge. Cover the two end faces, different legal widths, invalid end topology, affine paint sampling, strip allocation including a new atlas page, and undo and redo. Run the full modeling workflow and collect the browser, performance, archive, and export evidence specified in the design.

**Demo.** Apply a one-segment bevel and a three-segment bevel to duplicate painted boxes. Paint the strips, undo one bevel, reopen the project, and compare outlines and retained paint in GLB.
