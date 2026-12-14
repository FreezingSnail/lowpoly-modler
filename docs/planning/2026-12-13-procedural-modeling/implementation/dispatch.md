# Orchestrator entry point

Start with epic `lowpoly-modler-d3m`. Read the [design](../design/detailed-design.md) and [implementation index](plan.md). The current architecture extends DSL v1 and native TypeScript builders. No new runtime dependency, source evaluator, new MCP tools or temporary reference syntax. R01–R09 are closed as superseded. Ignore them in dispatch and acceptance counts.

```sh
bd prime
bd show lowpoly-modler-d3m
bd list --status=in_progress --label procedural-modeling --limit 0
bd ready --type task --label procedural-modeling --limit 0
bd dep cycles
```

## Opening assignments

At revision time G01 had closed and G02 was claimed. Keep G02 with its current owner. Check the live queue before assigning anyone. The independent starting task is D02, `lowpoly-modler-d3m.2.11`. It owns profileMath and the sampler demo only. Inspect its current status and claim atomically if ready.

```sh
bd show lowpoly-modler-d3m.2.11
bd update lowpoly-modler-d3m.2.11 --claim
```

- Continue G02 → G03 → G04 → G05 → D01. D02 can proceed during this chain. G04 is P2 but gates the rest of the native editing path.
- Once D01 and D02 land, favor D03 → D05, S01 → S02 → S03, S04, M01 → S05 and M02 → S06 for the S07 hull demo. Check all blockers before dispatch. S03 needs both S02 and D05.
- D04, D06–D08 and D05 converge on D09 for the gallery. M03–M08 run by their own dependencies. Keep the Phase 3 feature open until every modifier is accepted. Check each phase's combined demo before closing its parent.
- Treat the existing working tree as shared. Reserve one integration writer for editDsl.ts, editBatchDeclarations.ts, liveEditorApi.ts, primitive exports and the generated schema pair. Parallelize pure geometry and focused test files behind that reservation. Reserve MCP examples, Rust reference and manual catalog changes separately.
- Give each Luna implementer its single bead, owned paths, design section, first failing case, prerequisite IDs, focused gates and demo. Preserve other contributors' changes. Record evidence with `bd update <id> --append-notes "…"`. Close accepted work only and refresh the ready queue. This plan authorizes no git operations or remote sync.

## Verification

Use focused tests from the leaf, including each new file under src as .test.ts. For declaration edits run `npm run mcp:schema:generate` and check the output retains manually maintained tools. Use the following integration gates as applicable.

```sh
npm run typecheck
npm test
npm run build
npm run mcp:schema:check
cargo test --manifest-path src-tauri/crates/modler-mcp/Cargo.toml
```

Use a disposable blank project for desktop demos. Fetch the named example, inspect the revision, preview it, apply with the returned digest and inspect part-topology. Verify a changed command fails with the old digest. Check editability, UVs, one undo, redo, archive and GLB. Record the build, input and output counts, wire bytes, cold and five warm observations and any visible stalls. Keep timings descriptive. Exercise worst cases under a process watchdog. Compare equal-sampling control data from [geometry research](../research/geometry.md) separately from the more detailed S07 fixture.
