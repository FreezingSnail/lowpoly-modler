# Geometry editing and paint

## Existing paths

Shape keeps face and corner selections in the app and passes viewport hits back to it. Corner edits replace selected positions and carry all face records through. Inset and Pull already demonstrate snapshot edits that return affected IDs and maintain an editable end face. `EditorSession` applies discrete edits as one history entry and can stage continuous gestures against a committed baseline. The shared part editability helpers can supply the same reason for disabled controls and a recheck at commit. [App selection](../../../../../src/App.tsx#L1283), [corner edits](../../../../../src/editor/editCorners.ts#L72), [Inset geometry](../../../../../src/editor/insetFace.ts#L205), [Pull geometry](../../../../../src/editor/pullFace.ts#L146), [session](../../../../../src/editor/session.ts#L102), [editability](../../../../../src/editor/editability.ts#L44)

The document validator checks IDs, face references, and the parallel lengths of UVs and vertex loops. Feature-specific checks must establish whether a face is planar and simple, edges have the required incidence, and neighboring faces wind consistently. Weld includes stronger, operation-specific operand validation. Review it for reusable predicates, but its clean closed-solid requirements would reject the two-sided panels needed here. [Document validation](../../../../../src/editor/document.ts#L466), [Weld validation](../../../../../src/editor/weldOperands.ts#L627), [Weld triangulation](../../../../../src/editor/weldOperands.ts#L688)

## Cut and bevel consequences

- A cut through two opposite quad edges creates two new points on the boundary. On a closed part each adjacent face needs the same new vertex ID inserted into its loop, with its own UV at that point. The renderer and Weld derive triangles from face loops, so triangulation must use the resulting shorter boundary spans. When a collinear vertex is dropped during triangulation, reinsert it by subdividing the triangle along the affected boundary edge. Test the actual triangle boundary as well as the face loops. [Triangulation](../../../../../src/editor/faceGeometry.ts#L41), [render triangles](../../../../../src/viewport/meshGeometry.ts#L170), [Weld triangles](../../../../../src/editor/weldOperands.ts#L698)
- Convex faces currently use a fan so that the original UV interpolation stays consistent. A new diagonal through a mapped quad can change paint inside the polygon even if the edge UVs match. When both UV components are affine in the face plane, every triangulation of the same patch evaluates the same map. The allocator's planar mapping already has this property. Inset and Weld provide existing examples of handling more complicated mappings, which can inform a later expansion. [Convex fan](../../../../../src/editor/faceGeometry.ts#L48), [planar UV projection](../../../../../src/paint/allocateUv.ts#L404), [Inset paint](../../../../../src/editor/insetFacePaint.ts#L147), [Weld mapping](../../../../../src/paint/weldSurfaceMapping.ts#L21)
- Cut children can use the original image and slot with newly cropped UV polygons. The atlas counts slots as occupied, and face paint coverage is derived from the UV polygon. Keep the source image bytes and preserve existing atlas ownership. The children can share texels along the cut at the resolution of the texture. Test that fill, packing, copy, and subsequent Pull still work when two faces reference one slot. [Atlas occupancy](../../../../../src/paint/allocateUv.ts#L506), [face paint coverage](../../../../../src/paint/fillFace.ts#L114), [packing](../../../../../src/paint/packTextureSheet.ts#L387), [copy slot handling](../../../../../src/editor/copyPart.ts#L539)
- For a bevel, trim each original face using its existing UV map and allocate separate regions for the new strip faces. The allocator can append an atlas page, and its source image records remain immutable. Pull's wrapper can apply geometry even if allocation fails. The bevel action needs an all-or-nothing wrapper because a paintable strip is part of its contract. [Allocation](../../../../../src/paint/allocateUv.ts#L548), [Pull paint fallback](../../../../../src/editor/pullFaceUv.ts#L41)

```mermaid
flowchart LR
    Pick[Selected face or edge] --> Check[Check geometry and source UV maps]
    Check --> Preview[Local cut or bevel preview]
    Preview --> Apply[Apply against the same committed revision]
    Apply --> Mesh[Build candidate loops and corner UVs]
    Mesh --> Paint[Keep retained mapping and allocate new strip UVs]
    Paint --> Validate[Validate candidate]
    Validate --> History[Publish one undo entry]
```
