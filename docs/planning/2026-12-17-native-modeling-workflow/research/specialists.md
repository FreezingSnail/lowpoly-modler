# Workflow and evidence

The session exposed 13 base tools. Role assignments, permission to write and review requests were conversational. [Catalog profiles](../../../desktop-mcp.md#catalog-profiles-full-and-compact) already offer compact helpers. [Specialist configuration](../../../specialist-workflow.md) distinguishes guided prompts from explicit role permissions. [The orchestrator](../../../../src-tauri/crates/modler-mcp/src/orchestrator.rs) and [ACP host](../../../../src-tauri/src/acp/specialist.rs) have different capabilities. Do not claim an external client or ACP can orchestrate isolated workers just because it sees the specialist tools.

```mermaid
flowchart LR
  Setup --> Capabilities
  Capabilities --> Guided
  Capabilities --> Isolated[Supported isolated host]
  Guided --> Evidence
  Isolated --> Evidence
  Evidence --> Review --> Handoff
```

The [compact reviewer](../../../../src-tauri/crates/modler-mcp/src/compact_review_model.rs) already supports fixed-view comparisons, target visibility and bounded text. Extend these measurements. The [existing benchmark](../../../specialist-benchmark.md) uses ordinary compact, staged single context, and isolated specialists. Keep its identifiers and original fixtures intact. The separate open lowpoly-modler-dtw.19 concerns five-prompt full/compact model comparisons. It cannot substitute for a matched Hadal Garden refinement. Closed precedents include lowpoly-modler-ej2, lowpoly-modler-2uz.1, lowpoly-modler-2uz.6 and lowpoly-modler-1p3.14.
