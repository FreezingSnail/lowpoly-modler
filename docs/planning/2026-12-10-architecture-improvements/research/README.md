# Research findings

The review used repository code, local project documentation, and the existing test suite.

| Area | Finding | Suggested order |
| --- | --- | --- |
| Project saves | The desktop writer can be changed without touching the archive format. Snapshot identity gives saved state the semantics Undo and Redo need. | Ship atomic overwrite first. Add saved state and unsaved-work UX with project lifecycle. |
| Project lifecycle | Session subscribers see the replacement before the separate generation advances. Different operations also need their own revision, dialog, or selection checks. | Move Open and New to one validated replacement boundary before expanding it. |
| Edit rules | UI and automation share core document operations. They apply different lock rules today. | Use delete to prove policy and rollback, then cover transform and paint. |
| Viewport | Animation already changes matrices without rebuilding meshes. Ordinary transforms have a test expecting geometry disposal. | Change the smallest render path independently and measure it with an imported fixture. |
| Automation contract | Discovery and runtime validation share fixtures and describe 19 command kinds. Runtime validation also owns error details beyond the schema. | Prove a small generation slice before migrating the rest of the batch schema. |

## Source notes

- [Project saves and replacement](project-save-and-replacement.md)
- [Shared edit rules](shared-edit-rules.md)
- [Viewport updates](viewport-updates.md)
- [Automation contract](automation-contract.md)

## Baseline verification

Eleven focused Vitest suites passed with 225 tests. Coverage included session history, locking, rig edits, project generation, desktop I/O adapters, archives, the live API, scene client, MCP schema, scene objects, and the texture coordinator. The research did not run packaged native file tests or collect frame timings.

## Decisions for the next phase

- Decide which entry points should honor a part lock and how that differs from hiding.
- Decide which project exits need unsaved-work protection and what counts as saved in the browser.
- Coordinate the lifecycle boundary with `lowpoly-modler-61z`. Native overwrite protection and viewport optimization can proceed independently of that integration.
