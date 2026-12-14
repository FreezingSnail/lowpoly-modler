# Editable asset evidence

The [document model](../../../../src/editor/document.ts#L70), [material operations](../../../../src/editor/materialOps.ts), [material tests](../../../../src/scripting/materialAppearance.test.ts) and [GLB exporter](../../../../src/export/exportGlb.ts) support emissive color, unlit, map tint and alpha. Metallic and roughness currently use fixed export values. Plan M01 teaches existing behavior before adding new properties. Bloom and the display background are native presentation, separate from glTF surface factors.

[Atlas allocation](../../../../src/paint/allocateUv.ts) fits face-local UVs to 32-pixel square slots. Changing the page size alone leaves the slot resolution unchanged. [Paint sheet operations](../../../../src/paint/sheetOps.ts) are the alternative for isolated long strips. Keep external texture ownership checks for lowpoly-modler-d1c.

[Component insertion](../../../../src/editor/componentInsert.ts) and [copying](../../../../src/editor/copyPart.ts) provide remapping precedents. Materialized static copies let existing geometry, inspection, paint and export paths work. The cost is proportional to the expanded scene. Benchmark it without claiming a rendering optimization.

```mermaid
flowchart LR
  Source --> Remap --> Copies
  Overrides --> Copies
  Copies --> Document
  Paint --> Document
  Document --> Archive
  Document --> GLB
```
