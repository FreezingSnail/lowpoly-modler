# Procedural authoring handoff

Epic `lowpoly-modler-yd8v` contains 12 open implementation tasks at filing, tagged `gpt-luna` and `procedural-authoring`. Use Beads for current status.

The proposed workflow compiles local TypeScript into bounded native commands. A short receipt identifies staged compressed bytes, the editor validates the entire transaction, and one apply creates one undo entry. A later run uses stable keys and compares generator baselines with current edits. Conflicts leave the scene untouched.

| Artifact | Purpose |
| --- | --- |
| [Rough idea](rough-idea.md) | Goal and origin |
| [Scope decisions](idea-honing.md) | User direction and deferrals |
| [Native feasibility](research/native-commands.md) | Measured payloads and the face-limit failure |
| [Live workflow](research/live-workflow.md) | Existing boundaries and integration risks |
| [Design](design/detailed-design.md) | Interfaces, budgets, failure handling and regeneration |
| [Implementation plan](implementation/plan.md) | Dependencies, test requirements and demos |

Start with `bd show lowpoly-modler-yd8v.1`. A1 unlocks local checking and artifact publication. A6 brings the two branches together. A7 exposes live creation. A8–A10 deliver regeneration and conflict protection. A11–A12 deliver the benchmark runner, second-iteration recipes and rollout evidence.

Confirm the proposed generated-only budgets on real hardware, measure time and tokens, and validate both configured hosts. The parameter UI and persistent generator library remain outside this epic. No implementation has been dispatched.
