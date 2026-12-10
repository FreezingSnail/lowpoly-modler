# Selection, transforms, and grouping

## Current behavior

- Shift, Cmd, and Ctrl toggle part rows in the Parts list. The app retains the ordered list and derives the primary part from its last entry. Object-mode viewport clicks replace the selection. The viewport passes a Shift modifier through the separate Shape face-picking path. [Parts row selection](../../../../src/App.tsx#L1185) · [Primary part](../../../../src/App.tsx#L748) · [Viewport click dispatch](../../../../src/viewport/Viewport.tsx#L1873) · [App viewport selection](../../../../src/App.tsx#L3612)
- The app passes the full part selection to the viewport. Frame Selection already consumes it. The viewport outline and object transform gizmo consume only the primary part or a selected group. Each gizmo preview sends one node ID and writes that node's local transform, so a selection of two loose parts moves only the last one selected. Selecting Move, Rotate, or Resize from Shape enters Object mode and keeps the part rows selected. [Viewport props](../../../../src/App.tsx#L4405) · [Frame Selection](../../../../src/viewport/frameSelection.ts#L21) · [Selection outline](../../../../src/viewport/Viewport.tsx#L582) · [Gizmo target](../../../../src/viewport/Viewport.tsx#L690) · [Transform preview](../../../../src/App.tsx#L1239) · [Tool transition](../../../../src/App.tsx#L2349)
- Group is in Tools below the Parts list. The UI accepts two or more parts with a common parent and selects the new group after creation. The document edit creates an identity transform with a pivot at the center of the selection bounds measured in the shared parent's space. The matching position and pivot preserve the children's placement. In Object mode the gizmo already supports Move, Rotate, and Resize on the selected group, and its children follow. A locked descendant blocks group transforms. Hidden descendants follow their group. [Group availability](../../../../src/App.tsx#L867) · [Group action](../../../../src/App.tsx#L3138) · [Group document edit](../../../../src/editor/partEdits.ts#L193) · [Group transform eligibility](../../../../src/editor/editability.ts#L87) · [Gizmo modes](../../../../src/viewport/Viewport.tsx#L782)

```mermaid
flowchart LR
  Rows["Shift-click in Parts"] --> IDs["Ordered part IDs"]
  IDs --> Frame["Frame all selected parts"]
  IDs --> Primary["Last selected part"]
  Primary --> Gizmo["Object gizmo"]
  IDs --> Group["Group sibling parts"]
  Group --> Gizmo
  Gizmo --> Preview["Preview one part or group transform"]
  Preview --> Undo["Commit one undo step on release"]
```

## Design inputs

A temporary selection transform can use the existing gizmo and gesture transaction. `EditorSession` evaluates each preview from the original document and can commit or cancel the whole gesture. A shared pivot at the selection bounds center would match newly created groups. The last-selected part's pivot offers an alternative when the user needs a deliberate anchor. Existing Frame Selection and group bounds code provide ways to obtain bounds. [Gesture transaction](../../../../src/editor/session.ts#L123) · [Bounds helpers](../../../../src/editor/groupNodes.ts#L169) · [Viewport bounds](../../../../src/viewport/frameSelection.ts#L36)

A temporary group-like gizmo would apply the same world-space delta to every selected part and convert each result through its own parent transform. Translation can preserve each child rotation and scale. Rotating under a nonuniformly scaled parent, or resizing differently oriented parts about the same axes, can yield shear. The current single-node gizmo conversion decomposes a matrix directly. Reparenting already checks whether a matrix survives decomposition and recomposition, which provides a precedent for detecting an unrepresentable result before updating any selected part. Selection feedback also needs to show the same set the gizmo will move. [Current conversion](../../../../src/viewport/partTransform.ts#L42) · [Reparent validation](../../../../src/editor/rigEdits.ts#L345)

Focused Vitest runs passed 85 existing tests across eight suites covering frame selection, part and group transforms, rig edits, gesture history, grouping, joins, and simplification. The primary-only drag finding comes from the viewport and app handlers. The live project was inspected read-only.
