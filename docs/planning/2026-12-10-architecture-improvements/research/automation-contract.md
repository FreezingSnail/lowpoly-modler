# Automation contract

## Current behavior

```mermaid
flowchart LR
    Catalog[Embedded MCP discovery schema] --> Host[MCP host]
    Host --> Sidecar[Native MCP helper]
    Sidecar --> IPC[Scene IPC and project grant]
    IPC --> Runtime[TypeScript request validation and edit planning]
    Bridge[Legacy browser bridge] --> Runtime
    Fixtures[Checked-in fixtures and parity tests] --> Catalog
    Fixtures --> Runtime
```

- The Rust sidecar embeds the checked-in JSON catalog. The renderer validates the unchanged batch in TypeScript and then checks the current revision and scene. The installed app does not need Node for either tool discovery or command execution. [Catalog embedding](../../../../src-tauri/crates/modler-mcp/src/lib.rs#L36) · [Runtime validation](../../../../src/scripting/editDsl.ts#L2444) · [Live execution](../../../../src/scripting/liveEditorApi.ts#L2360) · [Packaged workflow](../../../desktop-mcp.md)
- The catalog and TypeScript represent 19 command kinds. Existing tests assert fields and limits from the catalog and cover successful and rejected runtime requests with the fixture corpus. They provide a compatibility baseline for changing how discovery metadata is produced. [Catalog](../../../../src-tauri/crates/modler-mcp/schema/scene-tools.schema.json) · [Parity tests](../../../../src/scripting/sceneToolsSchema.test.ts#L252) · [Batch fixtures](../../../../src-tauri/crates/modler-mcp/fixtures/edit-batches.json)
- The command validator distinguishes references to existing stored IDs from new IDs. It also emits stable issue codes, paths, and command indexes. Scene-dependent rules and numerical checks can exceed what the discovery metadata needs to express. The CLI also has its own small envelope-shaping boundary. [DSL contract](../../../edit-dsl.md) · [Runtime command validation](../../../../src/scripting/editDsl.ts#L2337) · [CLI shaping](../../../../scripts/bridge/cli.mjs#L233)

## Design implications

Generate only the shared batch discovery structure first, while the sidecar continues embedding a checked-in artifact. Use a deterministic generation command and an up-to-date check. A development-time generator fits the current packaging model with no runtime loader or Node dependency for the installed app. Keep existing structured diagnostics and batch semantics as compatibility tests.

Compare a representative command family before committing to the full generation approach. The key comparison is whether common declarations cover field names, required fields, variants, and limits without burying the existing runtime validation. Start with the batch envelope and a small group of commands. Use the fixture corpus and tool catalog snapshots to verify compatibility before applying the pattern to all 19.
