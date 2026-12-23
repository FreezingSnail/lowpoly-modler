# Beginner-first Modler

**Goal.** A first-time user can assemble an appealing model in 15 minutes, keep a favorite part and use it in another scene. This is a proposed success measure awaiting observation.

**Start with A1** in epic `lowpoly-modler-ydco`. The first demo pairs a roomier workspace with adding two editable copies of a stool, crate or wheel. The earliest core release includes a 12-prop pilot, hand poses, searchable Add and persistent My Props. This keeps personal reuse ahead of full catalog production.

| Wave | User outcome | Steps |
| --- | --- | --- |
| 1 | Reclaim the workspace | A1, A2, A3 |
| 2 | Prove the visual library | B1, B2, B3 |
| 3 | Make personal reuse dependable | C1, C2, C3, C4 |
| 4 | Make placement feel natural | D1, D2, D3 |
| 5 | Help people finish a model | E1, E2, E3, E4 |
| 6 | Extend proven workflows | F1, F2 |

## Reading order

For the next UI review, start with the [desktop usability proposal](design/desktop-usability.md). It follows one hand from Add through editing and animation, records the Shift-drag decision and distinguishes feedback from experiments. The original rollout remains paused.

1. [Implementation plan](implementation/plan.md) maps all 19 Beads, dependencies, release cuts, tests and demos.
2. [Detailed design](design/detailed-design.md) covers navigation, placement, storage, data isolation and error handling.
3. [Catalog brief](implementation/catalog.md) defines 12, 24 and 40 item milestones and hand sourcing.
4. [Validation guide](research/validation.md) separates layout measurements, human trials and expert regressions.
5. [Source review](research/editor.md), [original goal](rough-idea.md) and [planning decisions](idea-honing.md) explain the evidence and assumptions.

## Decisions to revisit

Confirm the Medusa source before shipping those hands. The Manta model is a separate reference. Measure the current viewport before changing defaults. Validate IndexedDB across packaged desktop restarts. Use observed beginner performance to decide when to scale the catalog. Treat configurable objects and collection packs as post-launch work.

The plan adds no runtime code, shipped assets or test results. Implementation status lives in Beads.
