# Meridian orchestrator dispatch

Run epic `lowpoly-modler-xmg` as Slugineer. Use GPT Luna tier workers for single leaves where available. Keep architecture, ownership, integration and Beads closure with the orchestrator. [Plan](plan.md) and [design](../design/detailed-design.md) define acceptance. This is a schedule, not a live queue.

## First dispatch

1. Read AGENTS.md and run bd prime. Check active work and read each candidate before claiming it. Preserve existing changes. Respect the current Git authority.
2. Start D01 (`lowpoly-modler-xmg.1.1`) on the offline catalog and B01 (`lowpoly-modler-xmg.9.1`) on the public run recorder. D01 owns sidecar registration, schema, generator and their tests. B01 owns new benchmark assets and recorder tests only. Existing docs, examples and Meridian assets are read-only inputs for B01.
3. Reserve a slot for a read-only reviewer. When D01 lands locally, prioritize R01, D02 and N01. Serialize edits to common catalog and schema files. R14 can run alongside D02 once R01 passes if ownership is disjoint.
4. Aim for B02 as the first integrated result. Its exact prerequisites are D06, N03, R03 and B01. Do not wait for lighting or instances.

## Preferred queues

Each row is an ordered preference. Never advance a blocked task. Pull other ready work forward on free files. The [plan](plan.md) links each code to a full ID and its acceptance example.

| Outcome | Suggested order |
|---|---|
| First public build | D01 B01 R01 D02 R14 N01 D03 D04 D05 D06 N02 N03 R02 R03 B02 |
| Diagnostics and spatial placement | D07 D08 D09 N04 N05 N06 N07 N08 N09 N10 N11 N12 N13 N14 N15 N16 R04 |
| Review a painted formation | V01 V09 V02 V03 V04 M01 P01 P02 P03 I01 I02 B03 |
| Complete painting and dry runs | P04 P05 P06 P07 P08 P09 V05 V06 V07 V08 |
| Presentation and materials | R09 R10 R11 R12 R13 M02 M03 M12 M04 M05 M06 M07 M08 M09 M10 M11 |
| Reusable formations and procedural shapes | I03 I04 I11 I05 I06 I10 I07 I08 I09 G01 G02 G03 G04 G05 G06 G07 G08 |
| Saved views and the final benchmark | R06 R15 R07 R05 R16 R08 B04 |

R05 also needs `lowpoly-modler-4yi.3`. Recheck this external issue before viewport integration. R06, R15 and R07 can proceed independently of it. Prefer starting the saved camera branch early when its paths are free.

## Scheduling loop

```sh
bd prime
bd list --status=in_progress --label=luna --json
bd ready --parent lowpoly-modler-xmg --label=luna --type=task --limit=0 --json
bd show lowpoly-modler-xmg.1.1
bd show lowpoly-modler-xmg.9.1
```

Filter to this epic. Before every assignment verify the actual blockers, active ownership and local baseline, then use `bd update <id> --claim`. Only the coordinator claims and closes. An existing claim by the same identity can be idempotent, so check for a live worker before reassigning. Keep a single writer per file including generated output, shared tests and manifests. Serialize the edit DSL, liveEditorApi, schema generator and generated schemas when touched together. Treat render, viewport, document and archive changes as overlapping until the intended paths are disjoint. The coordinator runs shared regeneration and integration checks.

## Worker prompt

> Implement only <ID> as Slugineer Jr. Read bd show <ID>, plan section <code>, design section <letter> and the shared integration rules. Your owned paths are <files>. Existing changes and dependency outputs are <baseline>. Other workers share this checkout. Preserve their edits and report any extra path you need before editing it. Start with <failing example>. Implement <behavior> and demonstrate <acceptance>. Run <exact checks>. Return paths, changed interfaces, test results, demo evidence and unresolved blockers. Do not spawn workers, close issues, commit, push or sync.

## Integration and recovery

Inspect the scoped change. Run the ticket checks and relevant shared gates on the combined tree. For DSL changes run `npm run mcp:schema:generate` then `npm run mcp:schema:check`. For application changes run `npm run typecheck` and focused Vitest. For Rust changes run `cargo test --manifest-path src-tauri/crates/modler-mcp/Cargo.toml` and relevant IPC tests. At B02, B03 and B04 run `npm test`, `npm run build`, parity and the applicable desktop demonstrations. Supply the baseline, delta, design, acceptance and results to slugineer-reviewer. On drift send only the finding and owned paths to slugineer-repairer, rerun affected checks and obtain fresh review. Preserve partial work on interruption. Record blockers in the issue and continue independent work. Split unexpectedly broad work into linked child tasks with their own evidence before resuming the parent. Maintain the existing final gate through that parent.

After approval append evidence with `bd update <id> --append-notes "..."` and close via `bd close <id> --reason "..."`. Requery readiness immediately. Close each feature after its child demonstrations pass. Close the epic after B04 and all feature acceptance. Do not infer permission to commit, push or sync. Report verified issues, checks, changed files, active blockers and next ready IDs at handoff.
