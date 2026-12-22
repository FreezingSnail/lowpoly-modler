# Workflow integration and failure modes

The [headless session](../../../../scripts/headless/session.mjs) can exercise native validation without a GPU. MCP clients may have tool access and no local socket access. Keep the local publisher separate from the helper. Use one explicitly configured staging root visible to both. A browser-only or remote client can continue using existing modeling tools.

```mermaid
sequenceDiagram
  participant P as Publisher
  participant H as MCP helper
  participant E as Live editor
  P->>P: Validate and publish immutable bytes
  H->>H: Resolve receipt and authorize commands
  H->>E: Pinned preflight or apply
  E->>E: Revalidate geometry and ownership
  E-->>H: Bounded result or unknown outcome
```

- [Host policy](../../../../src-tauri/crates/modler-mcp/src/specialist.rs) applies to expanded commands. A role allowed only to read must never acquire a write through a compressed tool. Begin with standalone authoring and deny unsupported roles.
- [Scene grants](../../../../src-tauri/src/scene/mod.rs), [socket dispatch](../../../../src-tauri/src/scene/server.rs), [helper recovery](../../../../src-tauri/crates/modler-mcp/src/socket.rs) and the [renderer client](../../../../src/scripting/desktopSceneClient.ts) all need to agree on whether a call can mutate. Simulate late replies and project swaps. Keep the helper timeout investigation lowpoly-modler-g1lg separate.
- [Component remapping](../../../../src/editor/componentInsert.ts) allocates fresh IDs on collisions. Regeneration needs stable logical keys and explicit ownership. Use the [annular recipe tests](../../../../src/scripting/annularRecipe.test.ts) and lowpoly-modler-vub.4 for precedent. Detect changes by comparing the last generated state, the live state and the desired state. Preserve unrelated changes and report conflicts.
- [Context replay](../../../../scripts/benchmark/context-replay.mjs) can inform cost instrumentation. Compare real first builds and revisions with equivalent inspections and previews. Record unavailable host metrics as unknown.
