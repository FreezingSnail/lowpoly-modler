# Editor, storage and automation findings

- [App](../../../../src/App.tsx#L6604) provides numeric direction, color, intensity, ambient, glow, addition and removal of points, point range and brightness. The add path always uses (2,2,2). Position editing and direct manipulation are missing. [Lighting helpers](../../../../src/ui/lightingControls.ts) preserve IDs. [Session](../../../../src/editor/session.ts#L195) previews from the original baseline, compares on commit and supports cancel. [Viewport](../../../../src/viewport/Viewport.tsx#L883) already owns TransformControls and input routing. Avoid a second controller listening during modeling.
- [Presentation](../../../../src/editor/document.ts#L892) already stores eight world-space points, key and ambient. [Patch](../../../../src/editor/document.ts#L1241) explicitly clones, compares and elides fields. [Manifest](../../../../src/storage/projectManifest.ts#L1710) uses the lowest eligible format (current maximum 22). Test new-only records, explicit version allowlists, downgrades and older loads. [New session](../../../../src/editor/session.ts#L370) and [templates](../../../../src/editor/projectTemplates.ts) are separate entry points. [GLB](../../../../src/export/lightingLimitations.ts) reports native-only effects.
- [Declarations](../../../../src/scripting/editBatchDeclarations.ts#L3835), [validator](../../../../src/scripting/editDsl.ts#L7863) and [execution](../../../../src/scripting/liveEditorApi.ts#L12184) already expose set-presentation. Points replace the entire list. A small read query is necessary to preserve siblings. The [generator](../../../../scripts/generate-edit-batch-schema.mjs) splices the edit schema into the catalog. Other tool inputs and the [Rust query reference](../../../../src-tauri/crates/modler-mcp/src/lib.rs#L1500) require deliberate updates.
- The prior [Meridian dispatch](../../2026-12-12-meridian-modeling/implementation/dispatch.md) uses labeled, single-owner leaves. Follow its evidence and regeneration discipline. The separate cap freeze (lowpoly-modler-5qb) is independent. Use a synthetic scene and, if present, a disposable copy of example/resolute-808/Resolute-808.lowpoly.

```mermaid
flowchart LR
  Gestures --> Session
  MCP --> Validation --> Session
  Session --> Presentation
  Presentation --> Archive
  Presentation --> Scene[DocumentScene]
  Presentation --> Readback
  Session --> Undo
```
