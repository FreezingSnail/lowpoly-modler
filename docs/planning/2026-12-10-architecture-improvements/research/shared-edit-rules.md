# Shared edit rules

## Current behavior

```mermaid
flowchart LR
    UI[UI and viewport gestures] --> UIState[Selection and view state checks]
    UIState --> Helpers[Document edit functions]
    MCP[MCP and browser bridge] --> Validate[Validate batch and revision]
    Validate --> Planner[Plan mutations and affected IDs]
    Planner --> Helpers
    Helpers --> Session[EditorSession transactions and undo]
    Art[External texture frames] --> Paint[Validate pinned target and pixels]
    Paint --> Session
```

- The UI checks the current lock before deleting, while the live API resolves the part and calls the same `deleteNode` helper without view state. The view-state rules already distinguish hidden parts, locked parts, and groups with locked descendants. Hiding a part can exclude it from picking while still allowing it to move with its group. [UI delete](../../../../src/App.tsx#L3854) · [Automation delete](../../../../src/scripting/liveEditorApi.ts#L1312) · [Editability](../../../../src/editor/editability.ts)
- Some differences are expected product behavior. The UI places new parts automatically and attempts UV allocation. The automation command takes an explicit position and creates a part before a separate paintability command. Sharing core edit rules can preserve those defaults. [UI Add](../../../../src/App.tsx#L1082) · [Automation Add](../../../../src/scripting/liveEditorApi.ts#L694) · [DSL documentation](../../../edit-dsl.md)
- The batch planner applies commands to a working document and commits the final result once. Rejection leaves history and committed contents intact. A live gesture publishes previews against a baseline and commits or cancels once. Bringing view policy or shared action helpers into both paths should preserve this distinction. [Batch planning](../../../../src/scripting/liveEditorApi.ts#L2119) · [Batch execution](../../../../src/scripting/liveEditorApi.ts#L2360) · [Gesture transactions](../../../../src/editor/session.ts#L123)
- Texture pages can be shared by several parts. The external texture link checks the pinned layout and pixel baseline. Its pending work already includes applying the relevant editability policy across the parts mapped to the page. A common policy should have explicit tests for that case. [Texture coordinator](../../../../src/paint/asepriteCoordinator.ts) · [Texture link](../../../../src/paint/asepriteLink.ts)

## Design implications

Start with delete as the smallest action that can exercise UI and DSL parity end to end. Use the same domain policy for delete and let each caller map the result to its own UI or wire response. Then migrate transforms and paint. Decide whether a lock protects any command that modifies the part, including parent transforms, or only the named entry points. If a lock blocks an automation command in a batch, verify the entire batch rolls back and the response identifies the rejected command. Test locking separately from hiding so the planned rule follows intended product semantics.

The shared operations can use plain document inputs and return results that both callers understand. Keep transport pairing, selection, and user feedback in each adapter. Keep authorization and revision checks at the existing boundaries. [Live API options](../../../../src/scripting/liveEditorApi.ts#L107) · [Editor transaction contract](../../../../src/editor/session.ts#L36)
