# Runway performance suite

Start with `npm run perf:test` at the repository root. It runs correctness checks and the CPU benchmark, including a worker round trip. The tests assert work counts and results, so a busy machine can still run them. Use an idle machine for timing comparisons.

## Compare two builds

```sh
npm run perf -- --out /tmp/runway-before.json
# Run again after the change, on the same machine and Node version.
npm run perf -- --baseline /tmp/runway-before.json --out /tmp/runway-after.json
```

Use fresh filenames. To stream a single JSON document, use `npm run --silent perf -- --json`. The report contains the checkout HEAD when available, environment, workload counts, ordered samples and nearest-rank median and p95 in milliseconds. HEAD does not capture uncommitted changes.

**Report schema 2** (T1) adds a `textureKeys` section (held-variant sequence plus `documentSyncCount`/`poseSyncCount` for the keyed case and a no-key control) and `textureKeys.keyedResolvePose` / `textureKeys.noKeyResolvePose` metrics. Schema-1 baselines no longer compare: rerun a fresh schema-2 control baseline on the same machine instead of reusing an older file.

Comparison requires matching schema, platform, architecture, CPU model, Node version, workload, metrics and sample counts. An increase in median time exceeding **both 25% and 0.2 ms** exits with status 1 and names the regressions. This initial noise allowance is a local comparison policy. Repeat a flagged run to check for machine contention. Inspect the p95 deltas and raw samples separately, especially for the seven cold worker jobs.

| Measurement | What it covers |
| --- | --- |
| CPU tick | 305 parts, 19,840 faces, 27 groups, 40 model tracks, 2,326 model keys and one camera key. Advance at 48 ticks per second of simulated time over a 24 fps loop. After 24 warm-up ticks, measure 192 ticks in each display mode. Check playhead movement, stable rows and loop closure identity, and edge counts. |
| Texture keys (T1) | One held 4×4 page over 80 fractional ticks (0.5 steps): repeated same-variant key at frame 10, real switch at 20, null reset at 30. Structural syncs are charged per resolved-view identity change, pose syncs per tick; the no-key control always resolves to the original document. Timed as `textureKeys.keyedResolvePose` / `textureKeys.noKeyResolvePose`; counters are in the report's `textureKeys` section. |
| Paint | Run 6,734 shapes in 27 commands on a 512 × 512 sheet. Time preflight and apply separately. Check the resulting bytes and undo. Count rasterizer pixel slices separately from editor copies. |
| Review | Select two groups with 24 parts and sample 97 frames. Compare the complete and packed geometry results. The Node adapter runs the editor's async inspection and production review worker in a fresh thread per request. |
| Contact experiment | `npm run perf:contact` runs the separate [Rust and Wasm comparison](../../../docs/planning/2026-12-23-runway-playback/implementation/m2-contact-rust-decision.md). This needs Rust and the wasm32-unknown-unknown target. |

The tick excludes React reconciliation, layout, scheduling, WebGL and GPU time. Never convert it to editor FPS. The review kernel and pack measurements are isolated operations. Caller time includes the synchronous base inspection, worker creation, packing and posting. Round-trip time includes caller time, Node and TypeScript module startup, worker computation, response and merge. These numbers overlap.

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

Set `MODLER_PERF_DIAGNOSTICS=1` to append `?runwayDiagnostics=1` to the launched page and collect the bounded per-viewport trace (advance → publish → commit → draw spans, coalesced/unrelated counts, per-mode build identity, long-task observations where supported). The run fails if the recorder is not actually enabled in-page. To bound overhead, run twice on the same host — once without the env var (baseline report), once with it — and pass the baseline via `MODLER_PERF_BASELINE_REPORT=<off-run.json>` on the instrumented run; the report then includes a two-run overhead bound plus a real disabled-snapshot mark count from the same session. With the env var unset, behavior and report shape are unchanged.

For historical context see the [runway architecture review](../../../docs/planning/2026-12-23-runway-playback/architecture.md). The original probe used 24 explicit part IDs and omitted the camera key. Its kernel timings and the new group-based measurements use different inputs.
