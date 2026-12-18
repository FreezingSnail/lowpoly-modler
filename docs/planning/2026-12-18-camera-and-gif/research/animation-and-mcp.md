# Animation, review and roles

Terra motion and MCP investigation with backlog reconciliation.

```mermaid
flowchart LR
  Clip --> NodeTracks --> Pose
  CameraRecords --> NamedRender
  Pose --> NamedRender --> Sheet
  NamedRender --> Visibility
  Host --> RoleFilter --> CompactTools --> Bridge
  Bridge --> NamedRender
```

- [Animation types](../../../../src/editor/animationTypes.ts), [sampling](../../../../src/editor/animationPose.ts), [editing](../../../../src/editor/animationEdits.ts) and [validation and cloning](../../../../src/editor/animationClipValidation.ts) target node IDs on a 24 fps integer timeline. Camera IDs live in another collection. Thread optional camera lanes through clip cloning, length changes, key operations, load and history. Keep model-only export isolated. Use [timeline rows](../../../../src/ui/animationTimelineRows.ts) with typed row identity so equal strings cannot select the wrong track.
- [Scene render](../../../../src/scripting/sceneRender.ts) supports explicit and named cameras and bounded sheets. The current maximum is nine views with a 1024-pixel composite side. [Visibility tests](../../../../src/scripting/reviewVisibility.test.ts) already cover measured evidence. Reuse fixed-camera baselines for matched views. A moving camera requires its own frame-by-frame matrices and provenance. A static baseline cannot substantiate a changed shot.
- [Edit DSL](../../../../src/scripting/editDsl.ts), [live API](../../../../src/scripting/liveEditorApi.ts), [helper catalog](../../../../src-tauri/crates/modler-mcp/src/lib.rs), [compact render](../../../../src-tauri/crates/modler-mcp/src/compact_render_preview.rs) and [compact review](../../../../src-tauri/crates/modler-mcp/src/compact_review_model.rs) span multiple surfaces. Update strict schemas and examples together. Keep legacy named renders static by default.
- [Helper role matrix](../../../../src-tauri/crates/modler-mcp/src/specialist.rs), [desktop ACP](../../../../src-tauri/src/acp/specialist.rs), [client](../../../../src/scripting/desktopAcpClient.ts) and [role workflow](../../../specialist-workflow.md) distinguish trusted configuration, guidance, tool catalog and actual enforcement. Extend only by opt-in. Enforce per-command allowlists even inside mixed batches. Preserve the independent reviewer.
- [Prior plan](../../2026-12-17-native-modeling-workflow/design/detailed-design.md) and open lowpoly-modler-4m0.16 own static subject margins, contrast and sampled ID masks. Extend that evidence to moving shots without duplicating it. The new specialist integrates with lowpoly-modler-4m0.6 for setup discovery. Neither existing issue blocks basic camera/GIF authoring. Closed lowpoly-modler-xmg.3 and lowpoly-modler-2uz.1 already delivered saved cameras and visibility primitives.

## Baseline

A focused Vitest run passed 268 tests across cameraControls, namedCameraPicker, renderProjection, gifPlan, gifRenderer, gifEncoder, gifDialog, animationPose, projectManifest and reviewVisibility. This covers existing behavior only. Desktop motion and encoded media comparisons are planned acceptance work.
