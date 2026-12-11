# Architecture improvements

Turn the architecture review into a design and a series of independently verifiable changes. Keep the plain project document as the source of truth, `EditorSession` as the owner of document transactions and undo, and the Three.js scene derived from that document.

## Scope proposed by the review

1. Make desktop project saves atomic and track which committed snapshot was saved. Use that information to protect unsaved work during project replacement. [Native files](../../../src-tauri/src/files.rs) · [Project UI](../../../src/App.tsx)
2. Share edit operations and editability policy where the UI and automation act on the same document. Start with delete, transform, and paint. A locked part currently behaves differently depending on the entry point. [Editability](../../../src/editor/editability.ts) · [Live editor API](../../../src/scripting/liveEditorApi.ts)
3. Give project replacement one owner for advancing project identity, clearing project-owned state, and invalidating work against the old project. Open and New are the first flows to migrate. Coordinate with the external texture-link work in `lowpoly-modler-61z`. [Project UI](../../../src/App.tsx) · [Desktop scene client](../../../src/scripting/desktopSceneClient.ts)
4. Reuse scene objects for transform-only changes and measure the effect on representative projects. Move shared transform math to a module that rendering, rigging, welding, and export can all import. [Scene objects](../../../src/viewport/sceneObjects.ts) · [Mesh geometry](../../../src/viewport/meshGeometry.ts)
5. Use one definition for the shared parts of the TypeScript edit contract and MCP tool discovery schema. Preserve runtime checks that depend on the open project. [Edit DSL](../../../src/scripting/editDsl.ts) · [MCP schema](../../../src-tauri/crates/modler-mcp/schema/scene-tools.schema.json)

Planning is tracked in `lowpoly-modler-j2q`.
