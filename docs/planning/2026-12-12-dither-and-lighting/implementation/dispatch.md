# GPT Luna dispatch guide

Use the [implementation index](plan.md) and [design](../design/detailed-design.md). The renderer and performance epics share source files. A ready task has satisfied functional prerequisites. It does not reserve a file. Use the existing Beads tracker for claims, progress, review evidence and closure.

## Start here

```sh
bd prime
bd list --status=in_progress --label=luna --limit=0
bd ready --parent lowpoly-modler-krs --type=task --label=luna --limit=0
bd ready --parent lowpoly-modler-5sr --type=task --label=luna --limit=0
bd show lowpoly-modler-krs.1.1
```

Check existing claims first. At review D01 (comparison fixture), P01 (editor controls) and P02 (persistence) were underway. Start L01 once the original shader baseline is recorded or coordinate a frozen baseline with D01. F01–F09 closed during planning. Retain their tests and use the F rows below for regression review if lighting changes touch the same files.

## Suggested queues

| Focus | Preference, always subject to blockers |
|---|---|
| First visual proof | D01, L01, P02, D02, D03 |
| Artist tools | P01, P03, L02, L03, L04, L05, P04, L06 |
| Output and rollout | D04, P05, M01, M02, M03 |
| CPU and appearance | F01, F02, F03, F04, F09, F05 |
| Inspector work | F06, F07, F08 |

Use one writer at a time for each shared file including tests and generated outputs. In particular:

- Serialize sceneObjects.ts edits across L01 where needed, P03, D02–D04, L05, F01–F04 and F09. Keep F01 and F04 separate even when both are ready. Reserve ditheredLighting.ts separately for L01, D02–D03 and L05.
- Coordinate App.tsx, LightingPanel, Viewport.tsx and App.css across P, L and F05. Keep the active point proxy and camera lock changes separate. P03's uniform preview must remain independent of F05's effect split.
- Serialize liveEditorApi.ts edits across F06, F08, M01 and M02. One writer owns catalog generation and Rust reference changes. M01 precedes M02 so the generator must retain M01's inspect schema. Do not run a build using unreviewed generated artifacts.
- Each worker receives one task, the baseline of any existing edits and an explicit file list. Keep the performance gates on separate, quiet runs. Avoid running destructive examples against an artist's live project.

## Worker brief

> Implement only <ID> for GPT Luna. Read bd show <ID>, plan <step> and its design contract. Owned paths are <paths>. Other workers share the checkout. Preserve their changes. Start with <failing example>, integrate with <prerequisites> and demonstrate <acceptance>. Stay within the leaf and report any shared file or contract conflict. Return changed files, tests, evidence, limitations and new blockers. Do not claim additional work, commit, push or sync.

The coordinator verifies that a claim is free, then runs `bd update <id> --claim`. Record evidence with `bd update <id> --append-notes "..."` and close only accepted work. Check the ready queue again. Do not close a feature until all of its children and the combined demo pass. Split oversized changes into linked tasks with explicit acceptance and carry their dependencies to the original gate.

## Gates

- Each task runs the focused tests in its notes plus `npm run typecheck`. Node Vitest covers pure logic and server renderable components. Verify actual layout, pointer routing and GLSL in the desktop DOM harness or isolated desktop environment. Run `node test/desktop/dom/lighting-comparison.mjs` once D01 provides it. Use real fixture images and state readback. Record missing capabilities explicitly.
- For MCP changes, inspect the schema diff after `npm run mcp:schema:generate`, then run `npm run mcp:schema:check`, the focused schema/API tests and `cargo test --manifest-path src-tauri/crates/modler-mcp/Cargo.toml`. Never overwrite manual catalog branches.
- On integration run `npm test`, `npm run typecheck`, `npm run build` and the appropriate desktop and schema gates. Verify D04 parity, P05 default comparison, L04 gesture cleanup and M03 public workflow. Preserve legacy projects and GLB material semantics.
- Every F leaf records workload, input, environment, raw before and after measurements, work counts, cold-reference correctness, limitations and any negative results using the [measurement protocol](../research/performance.md). Review combined scene invalidation with painted, shared-material, animated and hidden parts before closing lowpoly-modler-5sr.
- Review against the design and the saved ticket. Where a fix changes shared behavior, rerun the affected consumer checks. Preserve evidence under the task ID or attach it to the issue. No git or remote synchronization authority is implied.
