# Modler game asset delivery

**Recommended first product milestone:** a creator builds two variants, swaps a component on an animated host and uses a single verified animation library in Godot. Ship this for rigid models while qualifying deformation independently. Then extend the same workflow to continuous meshes and mixed rigid and weighted attachments.

This is a proposal and an implementation backlog. No shipping editor, archive, exporter or engine integration changed during planning.

## Read the plan

| Document | Use it to answer |
| --- | --- |
| [Implementation plan](implementation/plan.md) | What can start now, what depends on it, and what does each increment demonstrate? |
| [Detailed design](design/detailed-design.md) | How do controls, sockets, bind space, weights, transactions and export profiles fit together? |
| [Verification matrix](implementation/acceptance.md) | What tests and trials establish that the result works in the editor and the game? |
| [Research and reproductions](research/findings.md) | Which capabilities already exist, what failed, and what did the engine experiment establish? |

## Scope at a glance

| Milestone | User-visible result | Evidence required |
| --- | --- | --- |
| A · Reliable rigid assets | Reuse controls, change geometry and verify one library on two models. | Correct export limits, actual headless playback, explicit mismatches and a reproducible package. |
| B · Deformation | Bend a continuous mesh, author weights and export it with a rigid attachment. | Sampled positions agree in Modler, glTF and Godot. Save, reopen and undo preserve weights. |
| C · Interchangeability | Equip different weighted and rigid modules on two live actors. | Swap during playback, release the donor and reject incompatible gear without corrupting either actor. |
| D · Production delivery | Review motion and clearance across combinations, automate authoring and deliver optimized families. | Reproducible matrix, measured costs, source preservation and a clean-engine replay. |

## First work

Implementation epic **lowpoly-modler-g833**. Four items have no implementation prerequisite. The first two already existed from the review.

| Priority within the first wave | Bead | Outcome |
| --- | --- | --- |
| [R1](implementation/plan.md#r1) | `lowpoly-modler-xmzk` | A valid three-mesh rig can pass a 100-mesh limit. A real overage still fails. |
| [R2](implementation/plan.md#r2) | `lowpoly-modler-v2vm` | Automate the successful two-car engine test and the deliberately broken door binding. |
| [R3](implementation/plan.md#r3) | `lowpoly-modler-g833.1` | Compare a family across independently authored source documents before export. |
| [S0](implementation/plan.md#s0) | `lowpoly-modler-g833.6` | Verify the skeletal library representation using actual serialized files before committing to an engine adapter. |

The highest-risk discovery is that a **valid GLB can animate the wrong kind of target**. The minimal nodes-only clip produced an ordinary node path in Godot and left the test elbow still. Preserving a skin declaration allowed Godot to recognize the bone and move it through 90°. The [experiment](research/findings.md#planning-experiment-on-a-new-skin) is encouraging, but a pipeline that strips unused objects can change that result.

## Product decisions to revisit with evidence

* **Primary engine.** Verify against the current Godot fixture version first. Keep standard GLBs and portable manifests. Qualify other importers independently.
* **Asset scope.** Start with one explicit family per native project, one connected skeleton and four active influences per source vertex. Include characters, vehicles, flexible creatures and mechanical components in acceptance.
* **Playback.** Preserve authored duration. Sample at the game's display rate. Animation clips and markers are asset data. The engine controls transitions, effects, game rules and camera.
* **Editing.** Keep the native source editable and reversible. Make optimization an export projection. Defer general foreign skeleton import, automatic retargeting, cloth and physics simulation.
* **Release gates.** Revisit scale restrictions, target hardware, influence limits, batch sizes and additional engines after the arm, vehicle and swap demonstrations. Do not set a universal budget from one example asset.

Beads owns progress. The [delivery index](implementation/plan.md#delivery-index) maps 26 steps to 24 new child issues and the two existing findings. This planning pass is `lowpoly-modler-z6wr`.
