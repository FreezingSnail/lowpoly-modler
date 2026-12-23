# Wave 9 offline playback research

Research Bead `lowpoly-modler-n14l`, source `3526792`, Apple M3 Pro, Darwin arm64, Node 26.0.0. The fixtures are synthetic. No live editor, GPU, React commit, browser layout or presentation measurements were made. Prototype changes lived only in a disposable copy.

## Playback

Run `npm run perf -- --out /tmp/run-a.json` then repeat with `--baseline /tmp/run-a.json --out /tmp/run-b.json` using fresh paths. The 192-tick median CPU times in ms were as follows.

| Mode | Run A | Run B | Run B p95 |
|---|---:|---:|---:|
| Solid | 0.389 | 0.331 | 0.405 |
| Solid with wireframe | 1.039 | 0.437 | 0.500 |
| Wireframe | 0.526 | 0.440 | 0.525 |

Run A solid-with-wireframe p95 was 7.842 ms. A single run is too noisy for a tail-latency gate. The existing median comparison flags increases over both 25% and 0.2 ms. That absolute floor would miss a 40% increase from a 0.4 ms median. Use repeated same-machine comparisons and deterministic work counts in CI.

In a separate split of run.mjs's solid loop (192 warm ticks, 960 measured), DocumentScene.applyPose took 0.311 ms median versus 0.0025 ms for visibleBounds. In run B the advance stage was small and keyed and unkeyed texture pose resolution in run A were 0.045 and 0.046 ms respectively. There is no case here for moving bounds, texture resolution or playback sampling into Rust.

### Mixed fixture gap

`node --import tsx scripts/benchmark/runway/g1-probe.mjs` measures repeated sync separately but applies the same frame 24.5 every time. Its pose metric exercises the unchanged-chain path. The main CPU suite advances the control fixture. Extend coverage to advancing mixed geometry before changing batching or invalidation.

Reproduction for each of runwayFixture and mixedFixture from g1-probe.mjs: sync a fresh DocumentScene once, resolve the first clip's tracks once and alternate held, moving, held, moving series. Each series samples 192 warm ticks then 960 measured ticks. Use sampleClipPose outside the timer at 24.5 or (tick % 192) / 2. Time applyPose alone. Summarize with metrics.mjs distribution.

| Fixture | Held medians (ms) | Moving medians (ms) | Moving p95 (ms) |
|---|---|---|---|
| Control | 0.046 / 0.047 | 0.332 / 0.328 | 0.379 / 0.359 |
| Mixed | 0.044 / 0.043 | 0.402 / 0.409 | 0.520 / 0.536 |

The CPU profile (`node --cpu-prof --cpu-prof-interval=250 --import tsx scripts/benchmark/runway/run.mjs`) included poseChainUnchanged, numberArraysEqual and refreshPartObject. applyPose allocates lookup maps, changed-ID sets and pose snapshots, and updates world matrices on changes. GC samples span the entire suite. They cannot establish playback allocation cost. Defer cache changes pending stage-specific allocation evidence. Keep the [G1 decision](implementation/g1-draw-gpu-decision.md).

## Automatic motion review

This is an explicit inspection operation, separate from normal playback. liveEditorApi.inspectDetailsAsync computes base motion results synchronously before runMotionReview posts a packed document to a pooled worker. Repeating api.inspectDetails with reviewQuery and autoPairs false after six warmups took 6.46 ms median and 9.25 ms p95 over 30 calls. Run B recorded 2.27 ms post, 8.33 ms warm caller and 39.62 ms warm round trip. These are overlapping or separately measured spans. Do not add them. Preserve the existing pool.

### Local triangulation experiment

automaticMotionReview creates new geometry nodes each frame. surfaceDistance.surfaceTrianglesFor caches world triangles on the node, but repeats local vertex lookup, normals and triangulation across frames. In an isolated copy, wrap the original triangle builder to cache identity-matrix triangles by mesh in a WeakMap. For each new node, clone and transform each cached vertex by its world matrix, retaining the node cache. The prototype assumed immutable meshes. Production must scope reuse to one review and preserve original local coordinates directly.

For the paired test import both versions, use run.mjs's spec and alternate call order for six warmup and 40 measured pairs. Pack a fresh structuredClone of the fixture outside each timer. Deep-compare every output with the original unpacked review (97 samples). Median fell from 33.05 to 21.16 ms and p95 from 38.47 to 27.50 ms. Fresh inputs differ from the repeated packed benchmark.

Then run the unmodified benchmark driver in separate processes with the candidate, original, original and candidate implementations in that order. Each process uses one cold and seven warm worker jobs. The driver checks result parity.

| Median ms | Original runs | Candidate runs |
|---|---|---|
| Kernel | 27.94 / 27.49 | 19.64 / 19.47 |
| Warm caller | 8.59 / 8.13 | 8.74 / 8.77 |
| Warm round trip | 39.74 / 40.47 | 33.37 / 33.07 |

The worker round trip improved about 17%. Caller time did not improve. Validate larger fixtures and memory before shipping. Keep the [N1 TypeScript decision](implementation/n1-native-contact-decision.md). No new native benchmark was run. Reconsider native code only against the improved algorithm and the existing two-workload promotion gate.

## Implementation (3xrf)

Held/advancing coverage shipped as `scripts/benchmark/runway/pose-series.mjs` (`runPoseSeries`): fresh scene per series, tracks pre-resolved once, poses sampled outside timers, `applyPose`/`visibleBounds` split, structural sync timed separately, matrix-snapshot changed-tick counts, full-sync parity at checkpoints on a separate oracle scene, and geometry/material identity assertions. Wired into both `g1-probe.mjs` (`poseSeries`, env-tunable sizing, legacy held `poseApply` retained) and the main CPU suite. Main-suite migration: report schema 3 → 4 (`*.poseAndBounds` retired for `*.poseApply`/`*.visibleBounds`; `poseSeries` counts section compared by `compareReports`). Regression policy: median >25% relative and >0.05 ms (was >0.2 ms floor, which missed sub-ms relative drift); p95-only and sub-floor relative drift are warnings, not exit gates. Deterministic counts are asserted in tests; no absolute CI timing gates added.

## Implementation order

Start with mixed playback coverage (`3xrf`) and the isolated review kernel (`u6hn`). Keep the paint-label fix (`7mjw`) independent. Measure the caller experiment (`qe2v`) against the resulting stable kernel. Serialize timing runs and shared benchmark edits. Beads contain ownership scope and acceptance criteria. Desktop acceptance remains deferred under `nimc`.
