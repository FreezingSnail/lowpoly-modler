# Joining, welding, and simplification

## Current behavior

- **Join Parts** is in Object mode. It combines visible unlocked siblings into a chosen destination and preserves their world placement and paint mappings. Its eligibility check rejects parts with direct animation keys. It copies the source geometry into destination-local coordinates, retains every source face, and assigns unique IDs as needed. The resulting mesh can contain overlapping or disconnected shells. [Join eligibility](../../../../src/editor/joinPartsAction.ts#L50) · [Mesh combination](../../../../src/editor/joinParts.ts#L196) · [Painted archive and GLB checks](../../../../src/editor/joinPartsRoundTrip.test.ts#L168)
- **Join Faces** acts on selected faces within one part. The manual operation checks that the faces are coplanar and produce a single valid outline. **Simplify Model** uses a per-part seam pass that can recognize two coplanar, same-facing faces with a matching full edge even when their endpoint IDs differ. It welds candidate seam endpoints and merges only where geometry and appearance allow. Equal solid colors, compatible affine UV mappings, and uniform paint have existing merge paths. Overlaps, hard edges, invalid outlines, and incompatible paint can keep faces separate. [Manual join validation](../../../../src/editor/joinFaces.ts#L132) · [Seam candidates](../../../../src/editor/simplifyModel.ts#L322) · [Paint strategies](../../../../src/editor/simplifyModel.ts#L98) · [Seam welding and merge](../../../../src/editor/simplifyModel.ts#L501)
- The geometry helper already takes a part scope, while the toolbar's **Simplify Model** command runs across all editable parts and packs their textures into one sheet. A future selection-only seam action could reuse the geometry pass and make texture packing an independent product decision. [Scoped geometry helper](../../../../src/editor/simplifyModel.ts#L630) · [Toolbar action](../../../../src/editor/simplifyModelAction.ts#L106) · [Simplify Model design](../../../simplify-model.md)

```mermaid
flowchart LR
  Parts["Selected sibling parts"] --> Join["Join Parts"]
  Join --> Mesh["One mesh holding the original faces"]
  Mesh --> Seam["Find full-edge, coplanar seams"]
  Seam --> Paint["Check outline and paint compatibility"]
  Paint --> Merge["Weld eligible seam endpoints and merge faces"]
  Existing["Other editable meshes"] --> Seam
```

## Camper example

Read-only live inspection confirmed that **Saddle** and **Seat back** are both root-level parts. Their local bounds are `[-0.5, 0.5]` on each axis and their rotations are identity. Applying the reported positions and scales gives these world bounds in model units.

| Part | X | Y | Z |
| --- | --- | --- | --- |
| Saddle | −0.36 to 0.36 | 0.93 to 1.07 | 0.39 to 0.91 |
| Seat back | −0.36 to 0.36 | 0.975 to 1.525 | 0.37 to 0.47 |

The bounds overlap by 0.095 vertically and 0.08 front to back. For this box pair, stitching coincident endpoints and removing full-edge coplanar seams leaves the overlap. Fusing the seat into one exterior would require resolving where faces intersect, discarding interior surfaces, and deciding how the resulting faces inherit paint. The live document was left untouched.

## Clarification needed

Weld can mean stitching matching boundaries between surfaces, or it can mean taking the solid union of intersecting pieces. Stitching builds on the existing full-edge seam pass and can retain paint mappings in compatible cases. Solid union would need an explicit contract for open or non-manifold meshes and for colors and UVs on split surfaces. The camper pair supplies a concrete example for deciding which result the first release should support.
