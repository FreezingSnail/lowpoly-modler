# Runway performance suite

Start with `npm run perf:test` at the repository root. It runs correctness checks and the CPU benchmark, including a worker round trip. The tests assert work counts and results, so a busy machine can still run them. Use an idle machine for timing comparisons.

## Compare two builds

```sh
npm run perf -- --out /tmp/runway-before.json
# Run again after the change, on the same machine and Node version.
npm run perf -- --baseline /tmp/runway-before.json --out /tmp/runway-after.json
```

Use fresh filenames. To stream a single JSON document, use `npm run --silent perf -- --json`. The report contains the checkout HEAD when available, environment, workload counts, ordered samples and nearest-rank median and p95 in milliseconds. HEAD does not capture uncommitted changes.

**Report schema 4** (3xrf) splits the CPU-tick pose span into `*.poseApply` and `*.visibleBounds` (retiring `*.poseAndBounds`) and adds held/advancing pose-series metrics for the control and mixed fixtures (`<fixture>.poseSeries.<mode>.applyPose` / `.visibleBounds` / `.structuralSync`) plus a `poseSeries` section carrying the deterministic counts (see the pose-series row below). Schema-3 baselines no longer compare: regenerate a compatible schema-4 baseline on the same machine (`npm run perf -- --out /tmp/runway-before.json`) and compare against it; do not reuse older files. (Schema 3/W1 split review timings into `review.cold.*`/`review.warm.*` and added the `review` counters; schema 2 added the `textureKeys` section.)

Comparison requires matching schema, platform, architecture, CPU model, Node version, workload, poseSeries sequence and deterministic counts, metrics and sample counts. A median increase exceeding **both 25% relative and 0.05 ms absolute** exits with status 1 and names the regressions; the 0.05 ms floor (down from 0.2 ms) keeps sub-ms medians honest (0.4 → 0.56 ms now flags). P95-only drift (>25% and >0.05 ms) and sub-floor relative moves are reported as **warnings**, never the exit gate. This is a local comparison policy, not a CI timing gate: repeat a flagged or warned run on the same machine to check for contention before acting. Inspect the p95 deltas and raw samples separately, especially for the single cold worker job (`review.cold.*`, n=1, so its median/p95 are one sample).

| Measurement | What it covers |
| --- | --- |
| CPU tick | 305 parts, 19,840 faces, 27 groups, 40 model tracks, 2,326 model keys and one camera key. Advance at 48 ticks per second of simulated time over a 24 fps loop. After 24 warm-up ticks, measure 192 ticks in each display mode. Check playhead movement, stable rows and loop closure identity, and edge counts. |
| Pose series (3xrf) | Held (frame 24.5 every tick — unchanged-chain path) vs advancing (`(tick % 192) / 2`) series for control and mixed, 192 warm + 960 measured ticks each. Tracks pre-resolved once; poses sampled outside timers. `applyPose` and `visibleBounds` timed separately; structural sync timed separately as repeat full syncs at the final pose. Deterministic counts in `poseSeries`: changed/unchanged ticks and changed part-tick observations from matrix snapshots (held: 0 changed; advancing: every measured tick changed), full-sync parity mismatches and max matrix/bounds deltas at checkpoints (separate oracle scene, its syncs counted as `paritySyncs`, never charged to the subject), geometry/material/object identity stability, and subject structural syncs (initial + repeats — no unnecessary structural sync during pose ticks). Runner: `pose-series.mjs` (`runPoseSeries`). |
| Texture keys (T1) | One held 4×4 page over 80 fractional ticks (0.5 steps): repeated same-variant key at frame 10, real switch at 20, null reset at 30. Structural syncs are charged per resolved-view identity change, pose syncs per tick; the no-key control always resolves to the original document. Timed as `textureKeys.keyedResolvePose` / `textureKeys.noKeyResolvePose`; counters are in the report's `textureKeys` section. |
| Paint | Run 6,734 shapes in 27 commands on a 512 × 512 sheet. Time preflight and apply separately. Check the resulting bytes and undo. Count rasterizer pixel slices separately from editor copies. |
| Review | Select two groups with 24 parts and sample 97 frames. Compare the complete and packed geometry results. The Node adapter runs the editor's async inspection and production review worker through the W1 idle pool: one cold construction, then warm reuses of the single retained worker (counts in the report's `review` section; the worker is disposed in `finally` so the process exits cleanly). Assert exact parity with the synchronous reference on every job. |
| Contact experiment | `npm run perf:contact` runs the separate [Rust and Wasm comparison](../../../docs/planning/2026-12-23-runway-playback/implementation/m2-contact-rust-decision.md). This needs Rust and the wasm32-unknown-unknown target. |

The tick excludes React reconciliation, layout, scheduling, WebGL and GPU time. Never convert it to editor FPS. The review kernel and pack measurements are isolated operations. Caller time includes the synchronous base inspection, (cold only) worker creation, packing and posting. Round-trip time includes caller time, (cold only) Node and TypeScript module startup, worker computation, response and merge. These numbers overlap. Cold is a single sample (n=1), so its median and p95 are that sample; compare warm medians across runs.

## Measure the main editor

Use a WebGL-capable host that permits local listeners. Each command launches its own test instance and loads the synthetic archive from memory. The web run uses WebdriverIO with Chrome and a compatible driver. The packaged run uses the repository's WDIO desktop build.

```sh
npm run build
MODLER_PERF_OUT=/tmp/runway-web.json npm run perf:web

npm run desktop:test:build
MODLER_PERF_OUT=/tmp/runway-desktop.json npm run perf:desktop
```

The driver opens Animate, checks the 2,327 key buttons, recalls the fixture camera and starts playback separately in Solid, Solid + Wireframe and Wireframe Only. It reads three two-second windows per mode after warm-up. A paused, stale, repeated or undersampled window fails the run. The minimum observed duration is 90% of the requested interval because samples fall between frame boundaries.

Compare the same host, camera, viewport dimensions and pixel ratio. Each result includes the underlying sample counts and intervals, draw calls and triangles, median completed Hz across windows, whether it reached 24 Hz, and pause click to observed UI update. This is a CPU completion measure. It cannot establish GPU presentation cadence. Three additional automatic review jobs record caller and total time in the actual editor. Screenshots, exports and the current editing session are outside this workflow.

### Playback diagnostics (opt-in)

Set `MODLER_PERF_DIAGNOSTICS=1` to append `?runwayDiagnostics=1` to the launched page and collect the bounded per-viewport trace (advance → publish → commit → draw spans, coalesced/unrelated counts, per-mode build identity, long-task observations where supported). The run fails if the recorder is not actually enabled in-page. To bound overhead, run twice on the same host — once without the env var (baseline report), once with it — and pass the baseline via `MODLER_PERF_BASELINE_REPORT=<off-run.json>` on the instrumented run; the report then includes a two-run overhead bound plus a real disabled-snapshot mark count from the same session. With the env var unset, playback collection behavior is unchanged (no recorder trace is collected), but the live web/desktop report shape is additive regardless of this env var: the per-mode `g1` block and the one-time `gpuTimerProbe` are always added (see G1 below), so regenerate baselines when forwarding such reports.

### G1 mixed fixture (ncvw.7)

`MODLER_PERF_FIXTURE=mixed` loads the equal-scale mixed counterpart instead of the repeat-heavy control (same 305 parts / 19,840 faces / 27 groups / clip shape; deterministic seed in `mixed.mjs`): UV-mapped texture pages, named multi-material faces, transparency, distinct singleton colours and mirrored transforms, with a seeded eligible subset. `node --import tsx scripts/benchmark/runway/g1-probe.mjs` measures real `DocumentScene` sync/pose cost, submissions, instance slots and fallback reasons in Node (CPU only), plus the 3xrf held/advancing `poseSeries` for both fixtures (sizing via `G1_POSE_WARM_TICKS`/`G1_POSE_MEASURED_TICKS`/`G1_STRUCTURAL_REPEATS`/`G1_POSE_CHECKPOINT_EVERY`; defaults 192/960/15/192). Its legacy held-only `poseApply` field is retained for output compatibility. Live web reports add a per-mode `g1` block (last completed frame's `renderer.info` plus the batching snapshot) and a one-time async `EXT_disjoint_timer_query_webgl2` support probe (`gpuTimerProbe`); fixture GPU durations are not attributed without a production hook around the draw, so they stay unavailable rather than inferred. The CPU report schema is 4 (3xrf); the web report shape gains fields (regenerate baselines when forwarding web JSON). See the [G1 decision doc](../../../docs/planning/2026-12-23-runway-playback/performance/implementation/g1-draw-gpu-decision.md).

For historical context see the [runway architecture review](../../../docs/planning/2026-12-23-runway-playback/architecture.md). The original probe used 24 explicit part IDs and omitted the camera key. Its kernel timings and the new group-based measurements use different inputs.
