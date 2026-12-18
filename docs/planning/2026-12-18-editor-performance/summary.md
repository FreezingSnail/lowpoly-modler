# Editor performance planning

Epic **lowpoly-modler-a8h** contains 16 open implementation Beads. The one-pass SlugDD record is `lowpoly-modler-59z`, following the three Terra investigations in `lowpoly-modler-tgr`. The [scope](idea-honing.md) prioritizes responsiveness and keeps Rust adoption conditional on comparison with optimized TypeScript.

## Where to start

| First four Beads | Why |
| --- | --- |
| `lowpoly-modler-a8h.1` Cache recovery archives | Preparation took 718 ms on Garden and 1,037 ms on Colony. The selection-only experiment took about 6 ms. |
| `lowpoly-modler-a8h.2` Invalidate Shape overlays | One synthetic corner-visibility pass took 40 ms on Garden. Skip repeat work at rest. |
| `lowpoly-modler-a8h.3` Regroup opaque geometry | Optimized Garden has 12,394 root groups. A count of distinct materials suggests 1,492 in the optimistic case. Verify real submissions and preserve picking. |
| `lowpoly-modler-a8h.4` Cache normal bake buckets | The synthetic 512-square comparison fell from 2,433 to 687 ms with identical result data. Establish the improved baseline before porting. |

Run `bd ready --parent lowpoly-modler-a8h` for available work. The remaining increments cover archive workers and recovery safety, transforms, moving-view picking, native file transport, weld processing, GIF export, intersection queries and incremental archive inputs. The Rust sequence compares Wasm in A11 and native desktop in A12, then selects a supported default per host in A13. Retaining optimized TypeScript is a valid outcome.

## Artifacts

- [Brief](rough-idea.md) and [decisions](idea-honing.md)
- [Persistence and IPC](research/persistence.md), [rendering and interaction](research/viewport.md), [computation and packaging](research/compute.md)
- [Reproducible CPU probe](research/cpu-probe.mjs) and [recorded results](research/baseline.txt)
- [Detailed design](design/detailed-design.md) and [implementation checklist with tests and demos](implementation/plan.md)

The CPU probe runs from the repository root with Node 26. The browser server was blocked by sandbox permissions. Hardware frame intervals, desktop IPC gains and Rust speedups remain open measurements. The 20% promotion threshold is a proposed decision rule. This planning pass made no product changes.

## Planning verification

All 16 child titles, priorities, objectives, test requirements, acceptance criteria, demos and blocking edges matched the plan. Ten children were ready when filed. Beads lint and cycle checks passed, as did 72 local link checks, 252 baseline tests across ten suites, TypeScript checking and a Vite production build in a temporary output directory. Vite reported Manifold module externalization, mixed Tauri imports and large chunks. The tests exercise existing behavior. Each implementation Bead defines new evidence to collect.
