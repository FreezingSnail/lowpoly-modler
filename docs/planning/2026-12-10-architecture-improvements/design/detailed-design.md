# Architecture improvements

## Overview

The editor will keep the plain `ProjectDocument` as its editable data model and `EditorSession` as the owner of committed snapshots, previews, revisions, and undo history. This design adds a project lifecycle boundary around that session, brings shared edit policy closer to the document operations, and improves how the viewport and MCP catalog derive their state. Each change can be verified through an existing editor or automation entry point.

## Detailed requirements

1. Preserve existing project bytes if a desktop overwrite fails before the replacement step. Keep the `.lowpoly` reader and writer compatible with archive versions 1–3.
2. Track the last saved document separately from the current revision. Saving during an active edit follows the existing finish-edit feedback. A save that completes after a newer edit applies to its captured snapshot.
3. Use one replacement boundary for Open and New. A successful replacement advances project generation and document revision, resets history and project-scoped view state, and invalidates earlier project work. Cancellation or validation failure preserves the current project and grant.
4. Run comparable edit operations through shared editor rules. Rejected automation batches keep the current revision and undo history. A successful gesture or batch still creates at most one undo entry.
5. Update scene matrices in place for ordinary node and parent transforms. Preserve visual output, picking, selection helpers, and resource disposal on real geometry or material changes.
6. Generate shared MCP batch discovery metadata from the declarations used by the TypeScript validator. Keep published shapes, limits, diagnostics, and packaging behavior compatible, with the addition of a structured lock rejection if the proposed lock policy is accepted.

### Product choices proposed for review

- For dirty Open and New, offer Save, Discard, and Cancel. An unsuccessful or cancelled Save keeps the existing project open. A browser save counts when the download starts, and the feedback says so. Window close, browser navigation, and autosave are outside this increment.
- A part lock protects existing parts from delete, rest-transform, geometry, and paint operations through the local editor, desktop MCP, browser automation, and the texture link. Visibility controls picking and presentation. An explicitly addressed hidden part can still be edited if unlocked. A hidden part continues to follow its parent. Duplicating locked geometry into new IDs can read the source. Undo and Redo keep restoring history normally.
- Keep one pending project save per window. Keep import as an ordinary undoable edit. An attempt to open a project leaves pending import work intact until a replacement is accepted.

## Architecture overview

```mermaid
flowchart TB
    UI[React editor] --> Lifecycle[Project lifecycle]
    UI --> Rules[Shared edit policy and operations]
    Browser[Browser bridge] --> API[Live editor API]
    MCP[Desktop MCP and ACP] --> API
    API --> Rules
    Texture[External texture coordinator] --> Rules
    Rules --> Session[EditorSession]
    Lifecycle --> Session
    Lifecycle --> FileIO[Archive and file adapters]
    Lifecycle --> Integrations[Project generation and cancellation]
    Session --> Scene[Derived Three.js scene]
    Session --> Export[GLB and image export]
    Contract[Edit declarations] --> API
    Contract --> Catalog[Generated MCP batch schema]
```

## Components and interfaces

### Project save adapter

Keep archive encoding in TypeScript and native dialog/path ownership in Rust. After the user picks a destination, create a uniquely named sibling temporary file with exclusive creation. Write the complete archive and finish the staged write before replacing the target. Clean up the staging file on failure. Never implement replacement as removing the destination before publishing the new file. The success result follows replacement. Exercise the implementation against the supported desktop host. Full power-loss durability is a separate guarantee.

Use the existing file adapters for browser and desktop outcomes. Carry success, cancellation, and failure distinctly into the lifecycle. Give the browser adapter a download-started outcome. Keep GLB and sprite exports on their existing user flows. [Desktop files](../../../../src-tauri/src/files.rs) · [Browser file adapter](../../../../src/ui/projectFile.ts) · [Desktop file adapter](../../../../src/desktop/projectIo.ts)

### Project lifecycle

Give a React-independent controller ownership of the open-project generation, save baseline, pending operations, and replacement decisions. Adapt toolbar events and integration callbacks at the App boundary. Reuse existing document validators and operation guards. Keep gesture mechanics, selection presentation, and error text in their existing owners.

Open prepares and validates a candidate before asking to discard the current work. New prepares a fresh document through the existing factory. A confirmation is scoped to the current generation and committed snapshot, so a new change while confirmation or Save is pending requires a fresh decision if it remains unsaved. At replacement, cancel active previews and project-owned work, make the new generation visible before any subscriber observes the new document, reset project-scoped view state, and deliver the new identity through the desktop scene and paint adapters. Retain narrower same-project checks for revision-pinned work, individual requests, and dialog instances.

The app can keep editing if a desktop scene notification fails. The prior authorization remains invalid locally, and the scene client surfaces its existing error state. Coordinate external texture invalidation with `lowpoly-modler-61z`. A late worker, texture update, or file result cannot commit or publish status into a different project. [Current replacement flow](../../../../src/App.tsx#L3075) · [Session replacement](../../../../src/editor/session.ts#L239) · [Desktop scene adapter](../../../../src/scripting/desktopSceneClient.ts#L447) · [Weld guard](../../../../src/editor/weldPartsAction.ts#L397)

### Shared edit policy

Use common document operations with explicit target and view-state inputs. Expose a typed rejection for an edit blocked by a lock. The UI translates it into feedback, and the DSL adapter maps it to an indexed issue under the existing `invalid-batch` result. Use the current part and group edit helpers for the underlying mutation. The first integration is delete. Apply the same pattern to rest transforms, geometry and pivot changes, and paint.

For a group transform, check protected descendants. For a shared-page write, distinguish a face operation with a known writable region from a whole-page replacement that can affect any mapped part. The latter checks all parts referenced by the pinned page. For automation, capture view state once for the synchronous batch and resolve each target against the working document. Keep transport grants and revision checks in their existing adapters. Animation authoring keeps its existing behavior for this increment. [Editability helpers](../../../../src/editor/editability.ts) · [UI Delete](../../../../src/App.tsx#L3854) · [Automation Delete](../../../../src/scripting/liveEditorApi.ts#L1312) · [Batch planner](../../../../src/scripting/liveEditorApi.ts#L2119) · [Texture link](../../../../src/paint/asepriteLink.ts)

### Viewport scene updates

Reuse the existing matrix update from pose playback for ordinary transform sync. Compare render inputs independently of the part object reference. Keep the current render object when mesh data and texture bindings are still valid, refresh its current part metadata and matrix, and preserve world-space picking and selection. Rebuild and release resources when mesh, face material, or texture bindings change. Keep the first increment focused on transform-only updates and preserve the existing texture invalidation behavior.

Move matrix composition and decomposition that have editor and viewport callers into shared scene math. Move them without changing pivot conventions, parent traversal, shear handling, or the shared face triangulation used by exporter and viewport. Use the existing imported camper and multi-transform scenarios to measure object churn and frame timings. [Scene sync](../../../../src/viewport/sceneObjects.ts#L327) · [Pose updates](../../../../src/viewport/sceneObjects.ts#L385) · [Matrix composition](../../../../src/viewport/meshGeometry.ts#L113) · [Transform conversion](../../../../src/viewport/partTransform.ts#L57)

### Edit contract and MCP catalog

Use TypeScript declarations for the shared batch structure and command field metadata. Have runtime shape validation consume those declarations where that preserves its established error codes, path ordering, and bounds. Keep specialized numerical and document-dependent validation explicit. Use a deterministic development-time generator for the corresponding checked-in MCP schema. The Rust sidecar continues to embed the generated catalog at compile time.

Start with the batch envelope and a small command family to prove how common required fields, enums, limits, and command variants are expressed. Ship the check with the generator so drift fails verification. Preserve existing tool discovery docs and fixtures during the migration. Behavior descriptions that need prose can stay authored alongside the relevant declarations or in the catalog template. [Runtime contracts](../../../../src/scripting/editDsl.ts) · [Embedded catalog](../../../../src-tauri/crates/modler-mcp/src/lib.rs#L36) · [Parity fixtures](../../../../src/scripting/sceneToolsSchema.test.ts)

## Data models

| State | Owner | Meaning |
| --- | --- | --- |
| Document and render preview | `EditorSession` | Current render view and the committed snapshot used by saves and automation |
| Revision | `EditorSession` | Monotonic token for committed edits, Undo, Redo, and replacement |
| Project generation | Lifecycle | Identity of the open project instance, advanced only on successful replacement |
| Saved baseline | Lifecycle | Committed document object last loaded or saved for the current generation, or the initial clean document for a new session |
| Pending save | Lifecycle | One operation with generation and captured committed snapshot |
| Pending Open and replacement decision | Lifecycle | Candidate, request identity, and the current generation and snapshot when consent is requested |
| Visibility and locks | Editor view state | Per-part session state read by the edit policy and reset on successful replacement |
| Render object | Scene adapter | Stable part ID, current part metadata, derived mesh/materials, and applied world transform |

Dirty state compares the current committed snapshot with the saved baseline. Undo returning to that snapshot is clean. Independently redoing the same content through a fresh edit can stay dirty. Preview updates leave the saved baseline intact. The archive format and project document schema need no changes.

```mermaid
sequenceDiagram
    participant User
    participant Lifecycle
    participant Session
    participant Files
    User->>Lifecycle: Save
    Lifecycle->>Session: Read committed snapshot
    Lifecycle->>Files: Write captured archive
    opt Another edit commits while save is pending
        User->>Session: Commit an edit
    end
    Files-->>Lifecycle: Save outcome
    Lifecycle->>Lifecycle: Update baseline only for successful current-generation save
    Lifecycle-->>User: Report save outcome and current dirty state
```

## Error handling

| Condition | Expected behavior |
| --- | --- |
| Native staging or replacement fails | Report save failure, preserve the previous destination when the replacement did not take place, and keep the saved baseline. |
| Save picker cancels | Keep the current baseline and any unsaved changes. Cancel a dependent replacement request. |
| Open fails validation or the user cancels | Keep the existing document, history, selection, and grant. Release the candidate request. |
| A new edit arrives while a dirty replacement decision is pending | Reevaluate the current snapshot and require fresh confirmation if it is still dirty. |
| A stale integration result arrives | Ignore stale mutations and feedback. Keep any new project or dialog state intact. |
| An automation batch targets a protected part | Return a command-specific issue within `invalid-batch` and keep the entire batch unapplied. |
| Generated catalog is stale | Fail the generation check with the command that refreshes the checked-in artifact. |

## Testing strategy

- **Persistence.** Prove creation, overwrite, and a failure after staging begins while an old archive exists. Assert exact old bytes on failure, exact new archive bytes on success, and removal of the temporary file. Keep version 1–3 and exact pixel round trips.
- **Lifecycle.** Cover clean and dirty Save, Undo and Redo, cancellation, edit-during-save, invalid Open, stale save completion, stale gesture release, and old-generation integration callbacks. Verify subscribers observe the new generation with the replacement document and packaged desktop smoke reaches the native file boundary.
- **Edit policy.** Compare UI and batch behavior for locked and hidden parts, nested group transforms, and page-wide paint. Verify a rejected later batch command rolls back an earlier valid command. Check the user-facing response and one-step Undo for successful operations.
- **Viewport.** Verify unchanged geometry and material identity when moving a part or ancestor, including cancel and Undo. Verify world matrices, picking, rename metadata, and disposal after actual geometry changes. Record before/after rebuild counts and interactive frame timing on the same imported project and host. Also record the texture buffer bytes retained by undo history after a fixed series of paint strokes on a representative project. Use that baseline to decide whether paint history needs a separate optimization.
- **MCP.** Test deterministic generation and direct fixture validation. Preserve result codes and paths, and verify the Rust helper advertises the embedded catalog and forwarding behavior.

The research baseline passed 225 tests across eleven focused suites. Packaged verification and viewport profiling belong to implementation. [Research baseline](../research/README.md) · [Desktop test harness](../../../../test/desktop/README.md)

## Appendices

### Technology choices

Use the current TypeScript and Tauri file boundaries, plain session snapshots, React subscriptions, Three.js scene objects, and a checked-in JSON catalog. Choose the smallest generation implementation that can demonstrate parity on representative commands. Add tooling only if the first slice needs it.

### Research findings

- [Project save and replacement](../research/project-save-and-replacement.md)
- [Shared edit rules](../research/shared-edit-rules.md)
- [Viewport updates](../research/viewport-updates.md)
- [Automation contract](../research/automation-contract.md)

### Alternative approaches

| Choice considered | Trade-off |
| --- | --- |
| Use revision equality for saved state | Simple comparison, but Undo advances the revision even when restoring the last saved snapshot. |
| Use a document content hash for saved state | Recognizes fresh edits with equivalent contents. Requires hashing geometry and pixel data or adding incremental hashes. |
| Keep replacement entirely in React effects | Small upfront change. Integrations still need to coordinate publication order and stale identity across effects. |
| Validate all batches through generated JSON Schema | Unifies validation metadata. Preserving existing issue ordering, codes, and semantic checks would require a broader migration. |
