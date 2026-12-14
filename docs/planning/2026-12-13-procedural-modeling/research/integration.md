# Existing edit and preview integration

[The declarations](../../../../src/scripting/editBatchDeclarations.ts) drive the versioned batch schema. [The generator](../../../../scripts/generate-edit-batch-schema.mjs) replaces apply_edits.inputSchema only and checks example fixtures. Preserve hand-written branches such as render_scene.previewBatch and update their descriptions separately. Review [the Rust reference](../../../../src-tauri/crates/modler-mcp/src/lib.rs) for exhaustive matches and schema assumptions.

The [live API](../../../../src/scripting/liveEditorApi.ts) uses a working document and planBatch or planBatchAsync, accountGeneratedExpansion, and a digest over generation, base revision and ordered commands. The synchronous preview allowlist is narrower than full apply. Enable only reviewed copy-on-write operations and verify no mutation of live data after candidate rendering. Check the [existing topology query](../../../../src/scripting/editDsl.ts) for vertices, edges and face loops. No additional inspection tool is necessary.

The [IPC envelopes](../../../../src-tauri/crates/modler-scene-ipc/src/lib.rs) bound requests at 512 KiB and responses at 16 MiB. The [server](../../../../src-tauri/src/scene/server.rs) and [helper](../../../../src-tauri/crates/modler-mcp/src/socket.rs) have a default ten-second call window. Respect the remaining deadline. The batch limits alone do not bound interpolation, adjacency or projection costs. Preflight those separately. Use focused .test.ts files under [Vitest discovery](../../../../vite.config.ts) and real desktop interaction for the final examples.

```mermaid
sequenceDiagram
  participant C as Client
  participant A as Existing MCP tools
  participant P as Planner
  C->>A: render_scene with named creation and modifier
  A->>P: resolve IDs on temporary document
  P-->>C: preview and digest
  C->>A: apply_edits with matching batch
  A->>P: check current state and commit once
  P-->>C: IDs and new revision
```
