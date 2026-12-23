# G1 decision: draw submission, GPU cost and batching on mixed scenes

Bead `lowpoly-modler-ncvw.7` (spike). **Decision: KEEP current batching. No prototype.**
The measured bottleneck does not warrant a change: mixed-scene CPU submission is
~1.2 ms of a 33 ms (headless 30 Hz) frame, pose application is fixture-independent,
and cadence is identical on the repeat-heavy control and the mixed fixture in every
display mode. GPU durations were **not** measured for app frames (support probe only,
below) and no GPU-saturation claim is made.

## Fixtures

| | Control (`fixture.mjs`) | Mixed (`mixed.mjs`, seed `0x9e3779b9`) |
| --- | --- | --- |
| Parts / faces / groups | 305 / 19,840 / 27 | 305 / 19,840 / 27 |
| Canonical triangles | 33,120 | 35,500 (+7.2%; face-matched, quads fan) |
| Textured faces | 0 | 15,026 (8 seeded 16×16 pages) |
| Transparent parts | 0 | 33 (10 pyramid α140 + 23 sphere8 α128) |
| Mirrored (det<0) parts | 0 | 8 box |
| Named materials | 0 | 2 (`g1-mat-a/b`, one unlit) |
| Instance-eligible | 305 (105 @16-seg + 200 @8-seg) | 49 (40 sphere8 + 9 box, seeded) |
| Ineligible fallbacks | 0 | 256 (textured, multi-material, transparent, mirrored, singleton colours) |

Mix by category: textured sphere16 ×117, sphere8-eligible ×40, sphere8-distinct ×53,
sphere8-transparent ×23, cylinder32-distinct ×20, cylinder16-multi-material ×15
(2 materials/part), box-eligible ×9, box-mirrored ×8, wedge-textured ×10,
pyramid-transparent ×10. Same clip shape as control (40 tracks / 2,326 keys /
1 camera key), non-uniform seeded scales and rotations on every part.

## Host × fixture evidence

Host (live): production web bundle, headless Chrome via WebdriverIO, `MODLER_PERF_DIAGNOSTICS=1`,
3 × 2 s windows per mode after warmup (suite protocol). Headless RAF caps cadence at 30 Hz
on this host for both fixtures, so cadence cannot discriminate here; CPU spans can.
Host (Node): macOS darwin/arm64, Apple M3 Pro, Node v26.0.0, `g1-probe.mjs` (15 repeats).

### Live web (last completed frame's `renderer.info` + F1 spans)

| Fixture | Mode | Cadence | Pause | Draw calls | Triangles | `drawSubmit` med/p95 (CPU, not GPU) | `publishToCommit` med |
| --- | --- | --- | --- | --- | --- | --- | --- |
| control | Solid | 30.0 Hz | 18.3 ms | 3 | 33,120 | 0.20 / 0.30 ms | 0.30 ms |
| control | Solid+Wireframe | 30.0 Hz | 18.5 ms | 308 | 251,520 | 0.60 / 0.80 ms | 0.20 ms |
| control | Wireframe | 30.0 Hz | 18.4 ms | 308 | 251,520 | 0.60 / 0.70 ms | 0.30 ms |
| mixed | Solid | 30.01 Hz | 18.3 ms | 514 | 35,500 | 1.20 / 1.40 ms | 0.30 ms |
| mixed | Solid+Wireframe | 30.0 Hz | 18.4 ms | 819 | 261,040 | 1.60 / 1.90 ms | 0.30 ms |
| mixed | Wireframe | 30.0 Hz | 18.8 ms | 819 | 261,040 | 1.00 / 1.20 ms | 0.20 ms |

`drawSubmit` is the F1 synchronous submission window (drawStart→drawReturn), **not** GPU time.

### Node `DocumentScene` (CPU only)

| Fixture | Sync med/p95 | Pose-apply med/p95 | Submissions | Batches (slots) | Fallback reasons |
| --- | --- | --- | --- | --- | --- |
| control | 2.04 / 3.00 ms | 0.076 / 0.088 ms | 2 | 2 (200, 105) | — |
| mixed | 0.69 / 1.73 ms | 0.071 / 0.091 ms | 513 | 2 (40, 9) | `unsupported-material` ×15 (multi-material cylinders) |

(grouping fallback reasons apply to multi-material meshes only; instance ineligibility
for the other 241 mixed parts is by texture/transparency/transform/singleton-colour and
is asserted part-by-part in `runway.test.mjs`.)

## GPU timer support verdict

**Supported on this host, app-frame durations unavailable.** The disposable runner probes
`EXT_disjoint_timer_query_webgl2` on the app's own WebGL2 context: extension present,
async query around a 1×1 clear completed with `QUERY_RESULT_AVAILABLE`, disjoint flag
false, probe elapsed 0.31 ms (control session) / 0.61 ms (mixed session) — that is
probe-work time, **not** a fixture duration. Polling is RAF-based; no `finish()`/blocking
readback is used anywhere. Attributing GPU time to app frames would need begin/end queries
inside `flushFrame` (a production hook); that is out of scope for this spike, so fixture
GPU durations are recorded as unavailable. Do not infer saturation from the call counts above.

## Dominant cost

1. **CPU submission scales with submission count, but stays small.** 2 → 513 submissions
   raised `drawSubmit` 0.20 → 1.20 ms (Solid). Even the worst cell (mixed Solid+Wireframe,
   819 calls, p95 1.90 ms) is ~6% of the 33 ms headless frame and ~11% of a 16.67 ms
   60 Hz frame. No cadence difference was measured in any mode.
2. **Wireframe overlay, not scene batching, dominates call count in wireframe modes.**
   Both fixtures add ~305 edge calls (one per part); triangle volume rises ~7.6×.
   This is the existing edge pass, identical for instanced and ordinary parts.
3. **Pose/path costs are fixture-independent** (pose-apply ≈0.07 ms both; publish→commit
   ≈0.2–0.3 ms both). Structural sync differs in Node but is not the playback path and
   showed no live penalty.

## Decision

**KEEP current material grouping + `LiveInstanceBatch`. No prototype change.**
Evidence threshold for prototyping (a repeatable, material submission cost at equal
triangles) is not met: the mixed penalty is real but an order of magnitude below frame
budget, and cadence is unchanged. A batching tweak aimed at textured/transparent parts
would also risk transparent ordering, material state, rest/posed matrices, culling and
part mapping for ≤1 ms at this scale.

Recommended narrow follow-ups for the orchestrator to file (not filed here):

1. **Wireframe edge submissions (305 calls/frame, both fixtures):** if a real 60 Hz host
   shows wireframe-mode cadence loss, investigate instancing/batching the edge overlay.
   Evidence trigger: wireframe `drawSubmit` or cadence regression on non-headless host.
2. **Optional production-gated GPU timer** around `flushFrame` (async disjoint queries,
   discarded on disjoint/missing) if a future host shows cadence loss unexplained by CPU
   spans. Support is confirmed on this host; attribution needs the hook.

## Commands

```sh
npm test -- scripts/benchmark/runway/runway.test.mjs   # 9 passed (incl. G1 mixed counts)
npm test -- src/viewport/denseSceneProfile.test.ts src/viewport/sceneObjects.test.ts \
  src/viewport/modelDisplay.test.ts src/viewport/viewportFrameReceipt.test.ts  # 164 passed
npm run perf:test        # 240 passed
npm run typecheck        # clean
npm run build            # clean
node --import tsx scripts/benchmark/runway/g1-probe.mjs
npm run build && MODLER_PERF_DIAGNOSTICS=1 MODLER_PERF_OUT=/tmp/g1-web-control.json npm run perf:web
MODLER_PERF_FIXTURE=mixed MODLER_PERF_DIAGNOSTICS=1 MODLER_PERF_OUT=/tmp/g1-web-mixed.json npm run perf:web
```

Schema: CPU report stays **schema 3** (unchanged). The web report shape gained `g1`
per-mode counters and `gpuTimerProbe`; regenerate web baselines when forwarding web JSON —
do not compare old web JSON against new shapes field-for-field.

## Limitations

- Headless Chrome caps cadence at 30 Hz; a 60 Hz non-headless host could expose costs
  hidden under the 33 ms frame. CPU spans are the discriminating evidence here.
- Single host (Apple M3 Pro, headless Chrome). Desktop/webview host unchecked.
- GPU app-frame durations unavailable (probe-work sample only); no saturation claim made.
- `renderer.info` is the last completed frame at capture time, not a window aggregate.
- Mixed fixture is face-matched, not triangle-matched (+7.2% triangles); conclusions are
  unaffected at these magnitudes but recorded for honesty.
- Live user model untouched; no renders/exports; no App/F2/O1 rewiring; no commit/push.
