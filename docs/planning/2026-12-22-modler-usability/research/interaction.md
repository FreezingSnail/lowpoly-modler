# Interaction review and integration risks

This source review follows the [desktop feedback](../../2026-12-22-beginner-workspace/design/desktop-usability.md). Screenshots supplied by the user establish the visible symptoms. Source paths establish opportunities for a change. A host reproduction is still required for the two reported failures.

## Input ownership

```mermaid
flowchart TD
  W["Window capture during placement"] -->|Pass through| T{"Press target"}
  W -->|Plain primary hit| P["Position and commit a prop"]
  T --> H["DOM shape handles"]
  T --> C["Canvas transform controls"]
  C --> V["Viewport press handler"]
  V --> E["Early pivot, helper, light or socket selection"]
  V --> G["Camera resolver with paint and rig hit facts"]
  G --> M["Move or click decision at threshold"]
```

* [Placement](../../../../src/ui/usePropPlacement.tsx) listens in window capture and can commit immediately on primary down. Its existing exceptions cover non-primary buttons and Alt. A late check in the [camera resolver](../../../../src/viewport/cameraGesture.ts) cannot protect this path.
* [Viewport](../../../../src/viewport/Viewport.tsx) installs two transform controllers, DOM handles and early picks. Search for `beginHandleDrag`, `pickSocketAt`, `onPointerDown` and `DRAG_THRESHOLD_PX`. Intercept camera intent before either placement or these owners, preserving the existing [gesture token](../../../../src/editor/viewportGesture.ts) model for edits.
* A completed placement is different from a live draft. The user reported losing normal drag after insertion. Determine whether down reaches the canvas and whether movement changes the rig, matrix and rendered view. Compare selected grip, whole group, body and empty space. Record only transient owner, pointer, mode, capture, revision and before/after pose facts. No claim about the root cause yet.
* [Camera controls](../../../../src/viewport/cameraControls.ts) already support an explicit pivot and target fallback. Reuse that operation. Follow the existing custom pivot behavior over multiple camera gestures.

## Editing and layout

| Evidence | Implication |
| --- | --- |
| [App](../../../../src/App.tsx) contains separate immediate Add and Place paths. The Scene invitation depends on an empty list. The toolbar checks both workspace and editor mode. The workspace guard considers the Add menu a dialog. | Pin the Scene entry, preserve a global entry when collapsed and stage a cross-workspace choice before closing and transitioning. A missing entry does not establish a failed insertion. |
| The Shape dock is conditional on editor mode. Individual controls also depend on selection. Inset retains the new center, Cut retains a face and Bevel selects its strip and clears point editing. [Inspector panes](../../../../src/InspectorSplit.css) scroll separately. | Distinguish unmount, mode change, disappearing controls, focus loss and vertical displacement in the same test. A scroll fix alone cannot preserve a removed control. |
| [RigTree](../../../../src/ui/RigTree.tsx) and its [styles](../../../../src/ui/RigTree.css) have separate scrolling for diagnostics and rows inside Properties. The [rig display model](../../../../src/viewport/rigDisplayModel.ts) marks shared pivots as informational. | Keep IDs in details, pair foreground and background tokens and move the scrolling boundary. Existing approximate source ratios are in the prior review. Verify composited colors. |
| [Animation permissions](../../../../src/ui/animationEditPolicy.ts) distinguish navigation, Rig, Pose, staged work and camera actions. [Timeline](../../../../src/ui/animationTimelineController.ts) maintains shared drafts. | Keep one controller and the existing policy when moving controls. Selecting a tree view must never imply entering Rig. |
| [Socket guide sprites](../../../../src/viewport/sceneObjects.ts) and [rig labels](../../../../src/viewport/rigOverlay.ts) are independent. Picking uses [rig hit testing](../../../../src/viewport/rigPicking.ts) and separate socket proxies. | Suppress prop text on both paths. Hidden controls must not consume presses. Keep names available in accessible lists and non-prop preferences intact. |
| The [catalog](../../../../src/editor/propCatalogAssets.ts) supplies individual illustrations. App drops thumbnail metadata. [PropBrowser](../../../../src/ui/PropBrowser.tsx) expects an image source. [My Props](../../../../src/ui/MyProps.tsx) requests previews on refresh and [storage](../../../../src/storage/propLibrary.ts) returns SVG markup. | First thread the existing data through as a fallback, then use actual model-derived views. Defer decode to visible demand. Decode only validated project data and never inject stored markup into the DOM. |

## Extend existing features before adding controls

* [Command search](../../../../src/ui/CommandSearch.tsx), [workspace names](../../../../src/ui/WorkspaceBar.tsx), [status hints](../../../../src/ui/WorkspaceStatusHints.tsx) and [operation feedback](../../../../src/ui/operationStatus.ts) give X1 and X5 shared actions and feedback. The earlier navigation and light overlap fix `lowpoly-modler-9jhy` stays closed. Exercise it as regression coverage.
* [Display state](../../../../src/ui/viewportDisplay.ts), [layout bounds](../../../../src/ui/workspaceLayout.ts), [selection framing](../../../../src/viewport/frameSelection.ts) and [Snap](../../../../src/viewport/snapSettings.ts) already expose the underlying operations for X2–X4. Preserve mask ownership and local settings.
* [Part and group copy](../../../../src/editor/copyPart.ts), [alignment](../../../../src/viewport/alignParts.ts), [socket placement](../../../../src/viewport/propPlacementSockets.ts) and [rig edits](../../../../src/editor/rigEdits.ts) support X6–X10. A solved fit changes a transform. Following a parent requires an explicit hierarchy edit.
* [Solid Palette](../../../../src/ui/SolidPalettePanel.tsx) has a separate integration ticket `lowpoly-modler-oxt0`. X11 owns scope communication. [Render controls](../../../../src/ui/WorkspaceRenderBar.tsx), [session history](../../../../src/editor/session.ts) and [unsaved recovery](../../../../src/editor/unsavedRecovery.ts) already exist. X12 and X13 should expose the real state.
* [Pose library](../../../../src/editor/poseLibrary.ts) uses compatible Shared Rig bindings. [Loop closure](../../../../src/editor/animationEdits.ts) currently addresses the clip end and [two-bone solving](../../../../src/editor/twoBoneSolver.ts) already has a target computation. X14–X18 build on these capabilities. Ordinary prop bones do not imply a declared Shared Rig.
