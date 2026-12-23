# Acceptance and verification guide

These checks belong inside their delivery steps. They are proposed verification work for a future implementation session. No application, participant, browser or GPU results were obtained during planning.

## Test-driven delivery

Reproduce a defect before changing behavior. For new interactions build a failing example at the narrowest useful boundary, connect the real UI to the same policy and cover a negative path before demonstrating the complete operation. Snapshot temporary state separately from committed data. Use isolated fixtures and existing host instrumentation. Record geometry and event facts as text. The project requires explicit authorization for captures, renders and exports. Existing probes that write screenshots need an observation-only path for routine checks.

| Lane | Existing starting points | Observable evidence |
| --- | --- | --- |
| A1, A2 | [Gesture suite](../../../../src/viewport/cameraGesture.test.ts), [camera flow](../../../../test/desktop/dom/viewport-camera-flow.mjs) and [placement](../../../../src/viewport/propPlacement.test.ts) | Starting hit, owner and mode, camera delta, pointer release, next successful gesture and unchanged scene state. |
| A3–A5, A7, L | [Toolbar](../../../../test/desktop/dom/toolbar-layout-flow.mjs), [build layout](../../../../test/desktop/dom/build-workspace-layout.mjs), [browser](../../../../src/ui/PropBrowser.test.ts), [placement sockets](../../../../src/viewport/propPlacementSockets.test.ts) | Focus rectangle, scroll owner, effective selection, last row access, new root, catalog load count and no hidden hits. |
| A6, M1 | [Rig tree](../../../../src/ui/rigTreeModel.test.ts), [edit policy](../../../../src/ui/animationEditPolicy.test.ts), [dock](../../../../src/ui/animationDock.test.ts) and [workspace rig](../../../../test/desktop/dom/workspace-rig-flow.mjs) | Effective colors, keyboard focus, number of visible rows, target/clip/frame agreement, no lost drafts or extra keys. |
| R | [Catalog](../../../../src/editor/propCatalog.test.ts), [insertion](../../../../src/editor/propInsert.test.ts), [capture](../../../../src/editor/propFragment.test.ts), [rig picking](../../../../src/viewport/rigPicking.test.ts), [overlay](../../../../src/viewport/rigOverlay.test.ts) and [library](../../../../src/storage/propLibrary.test.ts) | All 40 unique IDs, world-space rest, animated descendants, independent copies, archive round trip, visibility and socket fit. |
| B | [Rig edits](../../../../src/editor/rigEdits.test.ts), [session](../../../../src/editor/session.test.ts), [selection](../../../../src/ui/selectionSync.test.ts) plus new pure fit and draft-controller cases | Pin positions, span order, ownership coverage, deterministic refusal, preview isolation and a single committed hierarchy. |
| X | Prioritize the nearest lane and the named owner in the delivery step. Use [workspace state](../../../../src/ui/workspaceState.test.ts) for transitions and [animation edits](../../../../src/editor/animationEdits.test.ts) for key changes. | Compare with baseline using the same input device and fixture. Keep a retain, revise or drop decision per proposed interaction. |

### Focused commands for future implementation

Run from the repository root. Choose the relevant lane, repeat it after integration and include new files. Use the full suite, type check and production build before release. Record host limitations and existing failures separately.

```sh
npm test -- src/viewport/cameraGesture.test.ts src/viewport/propPlacement.test.ts src/ui/PropBrowser.test.ts
npm test -- src/ui/animationEditPolicy.test.ts src/ui/animationDock.test.ts src/ui/rigTreeModel.test.ts
npm test -- src/editor/propCatalog.test.ts src/editor/propInsert.test.ts src/editor/propFragment.test.ts src/editor/rigEdits.test.ts src/editor/session.test.ts
npm run typecheck
npm test
npm run build
```

## Acceptance fixtures

1. **Empty to populated.** Open Add through Scene. Choose a hand. Without deselecting, drag empty space in Orbit. Add a handle through Scene, a second hand through the global entry, cancel a subsequent placement and undo the last accepted copy. Keep the original hand and handle. Inspect every workspace, a filtered list, a collapsed panel and the Agent tab.
2. **Gesture conflicts.** Exercise Shift below and at threshold with empty space, part, gizmo, point, active socket, rig joint, pivot picker and camera helper. Try brush, fill, eyedropper, placement, Auto Key and Fly. Drag once outside the stage. Include lost capture, late release, blur, deliberate modal interruption and re-entry. Require zero edits, pointer leaks or selection changes during navigation.
3. **Repeated actions.** Use valid geometry for Inset, Shrink, Cut and Bevel. Try two point drags and one numeric edge edit. Record active row and control after each. Expect zero forced reopenings and no unexpected scroll to the top. Reject stale face references. Confirm one undo per accepted edit and none on cancellation.
4. **Animation.** Start without a clip. Locate Little tip, create a clip, set resting and changed keys, scrub, play, enter Render and return. Repeat with a hidden or locked target, staged pose and a coincident-pivot note. Test with mouse, trackpad and keyboard at 1024×700, 1280×800 and 1440×900 at 100% and 125% zoom. Target at least 4.5 to 1 regular text contrast and 3 to 1 essential control outlines. Require reachable actions without manual resizing.
5. **Catalog and reuse.** Use the [control inventory](rigs.md). Rebuild each entry deterministically. Add and Place two copies with identical display names and different IDs. Test a representative motion and one counterexample that must stay fixed. Undo, redo and round-trip native bytes in memory. Test personal capture and reuse on a clean profile. Track configurable wheel variants separately. Verify no eager project payload decodes or retained preview resources after twenty open/close cycles.
6. **Custom chain.** Four tail sections plus one fin, an unsplit cylinder, a fork, a mirrored hierarchy, a rotated nonuniform parent and an unrelated animated branch. Compare world coordinates at rest to the baseline. Reject unsupported shear, cycles and duplicate claims atomically. Verify the second joint rotates the fin only when assigned downstream. Changing the fit invalidates the bend preview. Apply, undo and redo each change the revision once. A late event from a replaced project has no effect.

## Human and host evidence

Reuse [the study protocol](../../2026-12-22-beginner-workspace/research/validation.md). The existing host evidence issue `lowpoly-modler-l5f1` covers layout and persistence. `lowpoly-modler-wie7` covers first-time observation. Keep them separate from implementation completion. The closed `lowpoly-modler-9jhy` supplies regression context for section jumps and light widget overlap. Retain the Build stage area goals of 50% at 1024×700 and 60% at the two larger sizes, with default panels visible.

Record fixture, host, window, zoom, device, actual steps, assistance, time to first object, missed controls, unintended edits and recovery. Report raw completion counts, including assisted trials. The earlier goal of four unassisted completions out of five and median first object under one minute remains unverified. Use authorized participants only. Do not infer usability from a green unit suite.
