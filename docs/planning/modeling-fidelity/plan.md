# Modeling fidelity

This review records the initial proposal. The agreed first release includes all five workflows, including cuts and bevels. See the [detailed plan and implementation sequence](pdd/summary.md).

The first release should let a user turn a rectangular awning into a precise trapezoid and make a wheel or pipe with a rounder outline, smooth sides, and crisp rims. Build on the existing editable mesh and pixel paint workflow. Then add tools that put new geometry into an existing part, where primitive presets and corner moves run out of room.

## Current behavior

| Goal | What the editor does today | Limitation |
| --- | --- | --- |
| Narrow one end of a rectangle | **Shape → Edit Points** moves selected corners together along a part-local axis. **Shrink Face** and **Grow Face** scale the entire chosen face uniformly about its center. | A symmetric trapezoid is possible by moving the two corners of one edge separately in opposite directions. There is no single action that keeps the edge centered and sets its length. [Corner edits](../../../src/editor/editCorners.ts#L72), [face controls](../../../src/viewport/shapeSelection.ts#L34), [awning checkpoint](../../../evidence/ey5.26.5/summary.md) |
| Make a wheel, tube, or sphere look round | Cylinder, Tube, and Sphere use eight segments around their circumference. Sphere has three intermediate latitude rings. The Chamfered Box generates a fixed bevel at creation. | Side count limits the outline from every viewing angle. The presets offer no resolution setting and the chamfer cannot be tailored to an edge on an existing part. [Primitive definitions](../../../src/editor/primitives.ts#L40), [sphere construction](../../../src/editor/primitives.ts#L479) |
| Smooth the lighting across a curved surface | The mesh builder assigns each emitted triangle corner the same normal as its parent face. The viewport shader reads those normals and GLB uses the same geometry builder. | Increasing the number of sides alone still leaves individual faces with uniform lighting. Smooth normals can remove those lighting breaks, while the outline still follows the polygon mesh. [Geometry generation](../../../src/viewport/meshGeometry.ts#L119), [viewport shader](../../../src/viewport/ditheredLighting.ts#L190), [GLB export](../../../src/export/exportGlb.ts#L110) |
| Add a bend, groove, or rounded edge to a specific area | Pull Face extends a cap and adds side faces. Inset Face adds a border around a convex planar face. Join Faces merges suitable coplanar faces. | These operations leave no general way to place a cut through an existing surface or round a selected edge. [Pull](../../../src/editor/pullFace.ts#L146), [inset](../../../src/editor/insetFace.ts#L205), [join](../../../src/editor/joinFaces.ts#L131) |

The existing document already stores shared vertex IDs, ordered face loops, and one UV per mapped face corner. Keep that representation. Edge selection and smoothing can derive adjacency from the loop boundaries and vertex IDs. A topology edit must explicitly update the affected loops and UVs. [Document mesh](../../../src/editor/document.ts#L54)

## Initial release proposal

### 1. Set an edge length in Edit Points

When two selected points are endpoints of a real mesh edge, show an **Edge Length** field. Applying a positive part-local length moves both endpoints along the original edge direction, equally about its midpoint. Shared faces follow the existing vertices. Reuse the Shape selection, lock checks, and edit history. A single commit should preserve all face IDs, vertex IDs, corner UVs, and texture pixels. Reject nonfinite dimensions, collapsed edges, and edits that would collapse or fold an affected face. Show why the field is unavailable when the selection is unsuitable.

**Demo and acceptance.** Paint a flat rectangular awning panel, select the two points on its front edge, and change its width from 2 units to 1. Verify that its back edge stays 2 units wide, both front points move 0.5 units, and the front edge stays parallel and centered. Repeat on a rotated part to verify local-space behavior. Verify picking, paint, one-step undo and redo, and save and reopen. Include a box face case to exercise shared vertices. A broader axis-scale tool can follow if users need to move more than two points at once.

### 2. Add resolution choices for round primitives

Offer 8, 16, and 32 radial segments when adding a Cylinder, Tube, or Sphere. Use 3, 7, and 15 intermediate latitude rings for the corresponding sphere options. Keep the current mesh at the default 8-segment setting and generate each option through the existing primitive creation path. Apply the setting at creation, so changing a dropdown cannot discard edits or paint on an existing mesh. Keep caps, bores, and individual faces editable. Measure triangle counts and pick/drag responsiveness at the highest preset in a small multi-part scene before raising the cap.

**Demo and acceptance.** Compare the 8- and 32-segment versions of a wheel in an end-on view. The geometric deviation from a circle at the midpoint of an edge drops from about 7.6% to 0.5% of the radius. Verify deterministic geometry, outward winding, a clear tube bore, and successful paint, save and reopen, and GLB export at both resolutions. Exercise sphere poles and rims at all three settings.

### 3. Add opt-in smooth shading with hard edges

Offer **Smooth Shading** and **Flat Shading** for selected faces. Store smooth intent as an optional face property, with missing values interpreted as flat. Define a bounded initial smoothing rule before implementation. A starting rule is to blend per-corner normals across a shared edge only when both adjacent faces opt in, the edge has exactly two consistently oriented incident faces, and the angle between their face normals is at most 60°. Build each normal from the adjacent smooth face fan at that vertex. Keep UVs and paint seams independent of normal interpolation. Feed the derived normals to the viewport and GLB, and use geometric normals for Shape actions that depend on a face plane. Set the curved surfaces of newly added cylinders, tubes, and spheres smooth if the user opts in during creation. Keep cylinder caps and tube rims flat.

The archive currently clones face fields explicitly. Add validation and round-trip support for smoothing intent, and verify that existing archives load flat. Carry intent through copy and mirror. Split faces should inherit the parent setting. For operations that create or replace surfaces, specify how to preserve source intent and which new surfaces start flat. Cover Pull, Inset, Join, Simplify, and Weld before turning the feature on. [Manifest handling](../../../src/storage/projectManifest.ts#L660)

**Demo and acceptance.** Switch a painted 32-sided tube between flat and smooth. Its outline, face picking, UV layout, and texels should stay identical. The outer and inner walls should light continuously while the end rims stay sharp. Verify a smooth curved surface with a paint seam, a 90° box edge, and disconnected faces touching at a point. Save and reopen and compare the derived corner normals, inspect the serialized GLB normals, and compare the viewport with the turntable. Include an old project to catch a change in its default appearance.

## Initial proposal for refining existing meshes

### 4. Add a cut across a quad

Start with a straight cut between two opposite edges of a convex planar quad on a closed mesh. Preview its position, then replace the target with two editable faces. Insert each new edge point into the adjacent face loop as well, so the mesh still shares whole edges. Interpolate per-corner UVs separately on each incident face, including across a seam. Interpolation at edge points alone can change the paint inside a quad if its original two triangles use different UV gradients. For the first release, accept solid or affine-mapped patches and reject a cut if the affected faces cannot preserve their mapping. Preserve one predictable face ID, assign the second face a new ID, and commit the cut as one undoable edit. [Triangulation](../../../src/editor/faceGeometry.ts#L39)

**Demo and acceptance.** Cut a painted box side, pick both new faces, and pull one to begin a stepped panel. Before pulling, verify that the box silhouette and sampled paint are identical, both neighbors share the inserted vertices, and the resulting mesh has no T-junctions. Include separate UV islands across shared edges. Verify that invalid topology or unsupported paint leaves the document unchanged. Support for cuts on two-sided planes can follow after defining how the two-sided setting survives a split. Today it is inferred from there being exactly one face. [Two-sided rule](../../../src/viewport/meshGeometry.ts#L294)

### 5. Add a bevel for selected edges

Reuse the edge selection and topology checks to bevel one convex edge between two clean, planar faces. Preview width and a bounded segment count, then create a chamfer or a rounded strip. Limit or reject widths that collapse a neighboring face. Retained faces should keep their original paint projection where they still cover the old surface. Give the bevel strip paintable UVs using the existing allocator, following the workflows for newly created surfaces. Reject unsupported painted cases with an explanation before editing. Begin with a single edge on a box. Expand to connected edge chains and corner junctions after the single-edge operation works.

**Demo and acceptance.** Round an edge on a painted box by comparing a single-segment chamfer with a three-segment bevel. Verify that the outline changes in the expected region, the retained paint stays aligned, the strip can be painted, and the preview matches the saved and exported geometry. Test width limits, adjoining face geometry, closed connectivity, and undo and redo.

## Implementation shape

```mermaid
flowchart LR
    UI[Shape tools and Add menu] --> Edit[Validated editor edits]
    Edit --> Session[EditorSession and undo history]
    Session --> Mesh[Document mesh and paint]
    Mesh --> Archive[Project archive]
    Mesh --> Derived[Triangles, corner normals, and face lookup]
    Derived --> View[Viewport and paint picking]
    Derived --> Export[GLB export]
    Derived --> Preview[Turntable and scene capture]
```

Ship edge length and primitive resolution independently. Smooth shading needs its archive and render behavior in the same increment. Cuts and bevels can reuse the edge selection, and bevel can reuse the cut's adjacency and topology validation. Keep glTF import of source normals, arbitrary subdivision surfaces, and freeform sculpting outside the proposed release. Use the existing editor and export tests for the base contract. Add focused coverage for each new geometry or normal rule and a browser workflow for the awning, painted wheel, and stepped panel.

The review checked the implementation and the saved browser checkpoint images for corner editing and the tapered cylinder. The focused baseline run passed 91 tests across 9 files. The proposed workflows still need implementation and live validation. [Tapered cylinder](../../../evidence/ey5.26.5/03-cylinder-angled-tapered.png), [awning](../../../evidence/ey5.26.5/16-awning-corners-lowered.png)
