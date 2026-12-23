# Surface edits and overlapping initiatives

## Canvas case

At revision 157 the Canvas group contained 5,141 faces. The edit used 48 color mappings on 4,360 faces. The 781 other faces included rope and wood. A global recolor would destroy panel variation. The observed transform used 46 cool colors with new RGB derived from original red r as [round(1.32r+19), +6, +15] relative to the first output channel, plus two warm exceptions. This argues for exact simultaneous palette remapping as the first primitive. Relative adjustments can compile locally into a bounded table. Avoid rewriting colors created earlier in the same edit.

[Surface analysis tests](../../../../src/scripting/surfaceAnalysis.test.ts), [color consolidation](../../../../src/scripting/colorConsolidation.test.ts) and [bulk paint](../../../../src/scripting/bulkRecolor.test.ts) establish reusable selection and eligibility behavior. Current recolor-faces can fill mapped pixels. The new operation must explicitly exclude unsupported appearances. The existing 4,096-face command ceiling is smaller than this selection. Group the work into disjoint part scopes and use one transaction. Inspect [selector and paint planning](../../../../src/scripting/liveEditorApi.ts) for count-before-write and lock rules.

```mermaid
flowchart LR
  A[Scoped color counts] --> B[Original to new palette]
  B --> C[Disjoint scoped commands]
  C --> D[Atomic undo]
  C --> E[Changed and excluded counts]
```

## Reuse map

- [Procedural authoring design](../../2026-12-21-procedural-authoring/design/detailed-design.md) and [plan](../../2026-12-21-procedural-authoring/implementation/plan.md) already own typed generation, local validation, receipts, safe commit, regeneration and comparative examples. Reuse lowpoly-modler-yd8v.7/.10/.11/.12. Check actual live integration gates before declaring deployment complete.
- [Character workflow](../../2026-12-20-character-animation.md) supplies generic pose, marker and component semantics. Keep gameplay events outside the editor. [Context efficiency](../../2026-12-18-mcp-context-efficiency/implementation/plan.md) already covers host-side measurement. Count wire and model-visible sizes separately.
- [Material appearance](../../../../src/scripting/materialAppearance.test.ts) and [GLB](../../../../src/export/exportGlb.ts) support double-sided flags. Reproduce the recorded mesh in lowpoly-modler-gv46 with omitted, true and false flags before pursuing a new cloth renderer.
- [Dither shader](../../../../src/viewport/ditheredLighting.ts) and [camera keys](../../../../src/editor/animationTypes.ts) distinguish project lighting from keyed camera transforms. [GIF source selection](../../../../src/ui/gifDialogModel.ts) distinguishes frozen viewport and animated camera. Treat visibility and comfort as separate user outcomes.
- [Native normal bake](../../../planning/2026-12-15-native-normal-bake.md) and [MCP operations](../../../desktop-mcp.md) cover projected normal maps and merge operations. A material recipe, vertex weld and closed-solid union have different preservation contracts.
