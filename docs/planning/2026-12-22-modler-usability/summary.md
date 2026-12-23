# Modler usability implementation plan

**Start with the second prop.** Add the left support hand, orbit immediately without deselecting it, add the handle from the same Scene location, then undo only the handle. This small demonstration tests the two failures that interrupt assembly before a user gets to modeling.

The [delivery index](implementation/plan.md#delivery-checklist) contains **27 core increments and 18 optional trials**. Each row identifies a live Bead, prerequisites and a detailed step with a test and a demo. Ten feedback records retain their original IDs. The two broad rigging requests now organize child issues. Thirty-nine new records bring the delivery graph to 49 records including four epics. Tracking lives in the local Beads database.

| Epic | Outcome | Entry |
| --- | --- | --- |
| `lowpoly-modler-1q80` | Placement, orbit, Shape continuity, library, selection and Animate | [A1](implementation/plan.md#a1) and [A4](implementation/plan.md#a4) first. [A2](implementation/plan.md#a2) independently reserves Shift + drag. |
| `lowpoly-modler-hlgz` | A useful bone setup for each of the 40 existing props, reuse and detailed hand variants | [R1](implementation/plan.md#r1) starts with a hand, wheel, hinge and crate. |
| `lowpoly-modler-ury9` | Auto Bone for user-built models | [B1](implementation/plan.md#b1) uses the same rigid hierarchy planner. Fit, adjust, assign and test a chain. |
| `lowpoly-modler-c6e1` | Optional usability comparisons | [X1](implementation/plan.md#x1) starts with names and feedback. Trials never block the core delivery. |

## Design in brief

Keep camera and tool gestures mutually exclusive. Preserve tool focus when selection changes. Make props recognizable in the library and keep the model free of labels. Give Animate one active list and truly usable controls. Use native pivot groups so copies are independent and editable. Test temporary bends against a draft and publish the unbent rig in a single undoable edit.

## Reading guide

[Luna implementer roadmap](implementation/dispatch.md) gives opening assignments, shared file ownership, review demos and handoff instructions.

* [Brief](rough-idea.md) and [recorded decisions](idea-honing.md) capture user direction and planning assumptions.
* [Interaction research](research/interaction.md) explains the relevant code paths. [Rig inventory](research/rigs.md) assigns all 40 props to disjoint delivery groups.
* [Detailed design](design/detailed-design.md) specifies input ownership, component boundaries, candidate documents, error handling and fitting rules.
* [Implementation plan](implementation/plan.md) gives the sequence, dependencies, implementation guidance and integrated demos. [Verification guide](research/verification.md) defines the host and human evidence.
* The [previous desktop review](../2026-12-22-beginner-workspace/design/desktop-usability.md) and [individual bone behaviors](../2026-12-22-beginner-workspace/design/prop-bones.md) remain the visual and asset references.

## Implementation handoff

The user confirmed the intended source and approved inclusion of the hands from `railgun test.lowpoly`. The approved assembly is named Manta in that file. Its two variants bring the library to 42 assets. See [the extraction record](research/rigs.md#approved-detailed-hands). Earlier source questions in the design record predate that confirmation.

[Auto Bone instructions](../../../manual/pages/animation/animate-mode-timeline.html) cover rigid chains, temporary bends and continuous meshes. The [navigation guide](../../../manual/pages/getting-started/navigation-selection.html) covers repeat placement and Shift orbit.

For desktop acceptance run `node test/desktop/dom/viewport-camera-flow.mjs --prop-orbit` on a host with localhost and Chrome available. This mode uses a temporary profile and reports camera deltas and scene revisions without captures. The implementation environment denied localhost binds. Host layout and interaction checks are tracked under `lowpoly-modler-l5f1` and novice observations under `lowpoly-modler-wie7`.

Use the live queue when starting an implementation session.

```sh
bd show lowpoly-modler-1q80
bd ready --label usability-core --limit 0
bd show lowpoly-modler-7g93 lowpoly-modler-ck2k
bd list --label usability-trial --limit 0
```

This planning pass made no runtime or scene changes. No implementation tickets were closed. Future verification results belong with the corresponding issue.
