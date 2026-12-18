# Authoring and performance

[Preview rules](../../../desktop-mcp.md#previewing-an-uncommitted-batch-previewbatch) and [live planning](../../../../src/scripting/liveEditorApi.ts) allow disposable synchronous changes. The session could preflight a delete plus add, but preview required moving the original out of sight. [Weld preview](../../../../src/scripting/weldPreview.test.ts) already measures impact through a worker. A picture needs the actual disposable result, plus safe stale and cancellation handling.

```mermaid
flowchart LR
  Request --> Planner --> Copy[Disposable document]
  Copy --> View[Fixed camera]
  Copy --> Receipt
  Receipt --> Verify[Revalidate before commit]
  Verify --> History[One undo step]
```

[Parametric loft generation](../../../../src/editor/procedural/parametricLoft.ts) and [persisted recipe records](../../../../src/editor/document.ts) solve different problems. Extend [ownership and signature checks](../../../../src/editor/procedural/annularRecipe.ts) and [radial assembly precedent](../../../../src/editor/procedural/radialAssemblyRecipe.ts) for a longitudinal hull with paired surfaces.

At r110 the model-only [export budget](../../../live-editor-api.md#export-budget) counted 41,951 triangles and 4,056 primitives. At r118 those counts were 39,808 and 1,533 after combined changes including color consolidation. At r120 they were 39,808 and 1,520. These are separate from live submission counts. [Viewport](../../../../src/viewport/Viewport.tsx) already reads renderer.info in a debug hook. Publish a bounded receipt at render completion through the editor host and reuse the existing [viewport performance flow](../../../../test/desktop/dom/viewport-performance-flow.mjs).
