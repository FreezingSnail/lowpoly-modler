# Luna implementer roadmap

[Delivery index and full IDs](plan.md#delivery-checklist) · [Design contracts](../design/detailed-design.md) · [Test commands and host evidence](../research/verification.md) · [Rig inventory](../research/rigs.md)

**First review target** — Place a left support hand, orbit with a plain grid drag while it remains selected, add a handle from Scene and undo just the handle. Dispatch [A1](plan.md#a1) and [A4](plan.md#a4) together for this review. With a third implementer, start [R1](plan.md#r1) immediately. Its shared hierarchy planner unlocks both the catalog rigs and Auto Bone.

## Start a session

Use Beads for ownership and status. Each linked step below opens the exact implementation brief, full issue ID, tests and demo. Check the live issue for retained acceptance criteria. Assign one ready leaf per Luna implementer. Respect existing assignments even when an item appears in the ready queue.

```sh
bd prime
bd show lowpoly-modler-1q80
bd list --status=in_progress --label usability-core --limit 0
bd ready --label usability-core --limit 0
git status --short
```

### Opening briefs

| Owner | First Bead | Owned surface and first proof |
| --- | --- | --- |
| Camera | [A1](plan.md#a1) · `lowpoly-modler-7g93` | Start in viewport-camera-flow.mjs. Trace target, capture, draft and delta before editing placement or Viewport. Compare direct Add, Place and Cancel on a box and a hand. |
| Scene | [A4](plan.md#a4) · `lowpoly-modler-ck2k` | Own Scene, toolbar wiring and toolbar-layout-flow.mjs. Reproduce the missing entry with a populated, filtered tree. Verify keyboard access and a second insertion. |
| Rig foundation | [R1](plan.md#r1) · `lowpoly-modler-hlgz.1` | Own the editor hierarchy planner, insertion and catalog fixtures. Prove rest transforms and independent copies on hand, wheel, hinge and crate. Publish the tested planner interface for [B1](plan.md#b1) and the catalog owners. |
| Shape | [A3](plan.md#a3) · `lowpoly-modler-frgx` | Own Edit shape panel lifetime and focus. Follow the first face and point edit across selection changes. Repeat three times without reopening or losing scroll. |
| Animate | [A6](plan.md#a6) · `lowpoly-modler-a3a3` | Own rig row styles and scroll containers. Check text contrast, keyboard focus and access to the final row at the smallest supported layout. |

With fewer implementers, fill the first rows in order as capacity opens. [A2](plan.md#a2) (`lowpoly-modler-u4me`) and [A7](plan.md#a7) (`lowpoly-modler-iygl`) are also independent starts. Use the camera owner for overlapping viewport edits. [L1](plan.md#l1) (`lowpoly-modler-490b`) was assigned to FreezingSnail at planning time. Coordinate preview work with its live owner.

## Review sequence

Each row describes a user demonstration. Start independent work as soon as its [actual prerequisites](plan.md#delivery-checklist) clear. Review order creates no additional Beads dependencies.

| Review | Work to combine | Pass when |
| --- | --- | --- |
| 1 · Assemble twice | [A1](plan.md#a1) + [A4](plan.md#a4) | The opening demo passes without Shift. Cancel a placement and repeat. A subsequent Move produces exactly one undoable edit. |
| 2 · Edit without interruption | [A2](plan.md#a2) + [A3](plan.md#a3) + [A7](plan.md#a7) + [L4](plan.md#l4) | Shift and primary drag orbit the current pivot over handles in every mode. No stray edit, key or paint dab occurs. Switch from prop to fingertip and back. Socket names stay off the model and attachments still work. |
| 3 · Choose and reuse props | [L1](plan.md#l1) → [L2](plan.md#l2), [A4](plan.md#a4) → [A5](plan.md#a5) and [L3](plan.md#l3) | Distinguish hand poses visually, reopen a filtered catalog, add another copy and refresh an edited personal preview. Cancel from another workspace without losing its draft. |
| 4 · First animation | [A6](plan.md#a6) → [M1](plan.md#m1), [R1](plan.md#r1) + [A7](plan.md#a7) → [R2](plan.md#r2) | Find a hand control, set two keys and play from the focused Inspector. Verify the selected control, clip and frame agree. |
| 5 · Entire catalog | [R1](plan.md#r1) → [R3](plan.md#r3), [R4](plan.md#r4), [R5](plan.md#r5), [R6](plan.md#r6), [R7](plan.md#r7) and [R8](plan.md#r8) | Prove all 40 IDs, personal reuse, independent copies and branch reset with tracks preserved. Verify configured wheels separately. |
| 6 · Rig a custom model | [R1](plan.md#r1) → [B1](plan.md#b1), then [B2](plan.md#b2)–[B6](plan.md#b6) as detailed below | Fit a curved segmented tail, correct the fin assignment, test a bend and apply the unbent hierarchy in one undoable edit. Repeat on a continuous mesh with the stated limitations. |

### Splitting rig work after [R1](plan.md#r1)

Give each catalog owner only their [named IDs](../research/rigs.md#scope-and-reuse) and corresponding motion fixtures. [R3](plan.md#r3) owns eight hand and character assets, [R4](plan.md#r4) eleven mechanical and transport assets, [R5](plan.md#r5) twelve radio and storefront assets, [R6](plan.md#r6) five furniture and environment assets. With the four pilots this totals 40. Have one writer integrate the shared registry and verify exact ID coverage. [R7](plan.md#r7) owns library capture and reinsertion, [R8](plan.md#r8) owns branch reset, and [R2](plan.md#r2) owns discovery and posing after [A7](plan.md#a7).

**Separate asset decision.** Hold [R9](plan.md#r9) (`lowpoly-modler-vakp`) until [R3](plan.md#r3), [L1](plan.md#l1) and verified Medusa source, scale, group identity and reuse permission are available. Keep the original hands selectable. The Manta study does not establish provenance. Record the outstanding variant separately when reporting the 40-ID milestone.

### Auto Bone handoffs

[B1](plan.md#b1) consumes the [R1](plan.md#r1) planner. Prove a straight segmented chain, unchanged world transforms, refusal on unsafe existing rigs and one undo. Share the draft and assignment interfaces before splitting work.

* [B2](plan.md#b2) needs [B1](plan.md#b1) and [A2](plan.md#a2). Own pin dragging and camera arbitration. [B3](plan.md#b3) follows [B2](plan.md#b2) and owns curved fitting and span boundaries.
* [B4](plan.md#b4) needs [B1](plan.md#b1). Own assignment review and correction. [B5](plan.md#b5) joins [B2](plan.md#b2) and [B4](plan.md#b4) for temporary bend testing. Verify Cancel leaves document, history and keys untouched.
* [B6](plan.md#b6) needs [B1](plan.md#b1). Offer a whole rigid control or bones-only layout for continuous meshes. Explain that the mesh will not bend smoothly.

### Optional usability trials

Use `bd ready --label usability-trial --limit 0` for the separate comparison epic. Start with [X1](plan.md#x1)–[X4](plan.md#x4) for names, framing, screen space and precision. Group [X5](plan.md#x5)–[X10](plan.md#x10) around editing and assembly, [X11](plan.md#x11)–[X13](plan.md#x13) around paint, output and recovery, and [X14](plan.md#x14)–[X18](plan.md#x18) around posing and motion. Respect the index blockers, including the external paint issue for [X11](plan.md#x11). Compare the same fixture and device, record time, wrong targets and accidental edits, then recommend retain, revise or drop per trial. Core delivery can proceed independently.

## Integration and evidence

Reserve one writer at a time per shared file, especially App.tsx, App.css, InspectorSplit, Viewport.tsx, usePropPlacement, the catalog registry and shared desktop flows. Inspect existing local edits before assigning paths. Keep other owners' changes intact. Split focused modules and fixtures first, then integrate shared wiring with its designated owner. Recheck ordinary drag after integrating Shift orbit, and socket placement after integrating rig picking.

Use this brief for each authorized implementation assignment.

> Implement only [full Bead ID] from [step link]. Own [paths]. Coordinate [shared files] with [owner]. Confirm [prerequisites] and claim the available issue. Reproduce [first failure] or add a failing contract. Deliver the named demo, focused regression tests and relevant help. Report changed paths, observed results, untested hosts and any blockers in Beads.

Example for the camera owner once implementation is authorized and the issue is available.

```sh
bd show lowpoly-modler-7g93
bd update lowpoly-modler-7g93 --claim
npm test -- src/viewport/cameraGesture.test.ts src/viewport/propPlacement.test.ts
```

Record actual results with `bd update <id> --append-notes "…"`. If a defect cannot be reproduced, include the host, inputs and trace and leave the outcome unresolved. Run the [focused checks](../research/verification.md#focused-commands-for-future-implementation) again after shared edits. Before release run `npm run typecheck`, `npm test` and `npm run build`. Distinguish automated checks from desktop observations. Use text evidence unless captures, rendering or exports are explicitly requested. Refresh the live queue after acceptance. This handoff grants no commit, push or remote sync authority.
