# A12 — Native Rust normal baking over cancellable desktop IPC

Owner bead: `lowpoly-modler-a8h.12`. Decision support only: the production
web and desktop default remains the optimized TypeScript normal bake kernel
and the A11 opt-in Wasm comparison is unchanged. The native command is behind
the non-default Cargo feature `normal-bake-native` and an opt-in desktop
comparison build.

## Implementation

- `src-tauri/crates/modler-normal-bake/src/lib.rs` — added the bounded
  versioned job envelope around the A11 `LPBN`/`LPBR` frames:
  - request `LPBJ` v1: magic, version, operation (1 bake, 2 cancel), flags,
    nonzero `job_id`, `payload_len`, payload; cancel has an empty payload.
  - response `LPRJ` v1: magic, version, operation, status (0 completed with
    `LPBR` payload, 1 cancelled, 2 rejected UTF-8 message), echoed `job_id`,
    `kernel_nanos`, `payload_len`, payload.
  - Outer header length, `MAX_JOB_FRAME_BYTES = 64 MiB`, overflow conversion,
    truncated/trailing bytes, unknown version/operation/flags/status, zero job
    ids and cancelled/rejected payload rules are checked before allocating
    payload buffers; the inner A11 decode keeps its length/overflow/stride/
    count/version/trailing validation. New `tests/job_frame.rs` covers each
    rejection plus round-trip.
- `src-tauri/src/normal_bake.rs` — off-event-loop Tauri executor:
  - `NativeBakeJobs` registry keyed by `(window label, job_id)` with a
    monotonic lease token. Duplicate active ids in one window reject; the same
    id in another window is independent. `normal_bake_cancel` only reaches the
    calling window's job; cross-window cancels leave the owner running.
  - `normal_bake_job` reads only the raw request body (A9 convention; JSON
    body rejected), decodes/validates, registers the lease, runs
    `bake_with_cancel` on `spawn_blocking` with an `AtomicBool` polled between
    receiver rows, and returns one raw `LPRJ` response. `kernel_nanos` records
    the Rust bake duration.
  - Every terminal path removes the entry. Cancel and window destruction mark
    the flag and remove entries; a late completion whose lease token no longer
    matches returns a rejected stale response. Dropping an unfinished lease
    also cancels/removes. `WindowEvent::Destroyed` and app exit call
    `window_destroyed`/`shutdown`. No job buffers or results persist after
    settlement.
  - Feature gating: `normal-bake-native = ["dep:modler-normal-bake"]`, off in
    `default`; the module, managed state, window hook and both commands in
    `generate_handler!` are `#[cfg(feature = "normal-bake-native")]`.
- `src/paint/normalBakePacked.ts` — matching TS `packNormalBakeJobRequest`,
  `packNormalBakeJobCancel`, `unpackNormalBakeJobResponse` (strict magic,
  version, operation, status, bounds, length and trailing checks).
- `src/desktop/normalBakeNative.ts` — `NativeNormalBakeClient` sending raw
  `Uint8Array` job frames via Tauri `invoke`; pre-worker budget preflight,
  timeout, cancellation, teardown, generation capture/check, monotonic pending
  tokens, stale/mismatched reply rejection, diagnostics (`packMs`, `ipcMs`,
  `kernelNanos`/`bakeMs`, `unpackMs`, transport bytes), cleanup on every path.
  `runNormalBakeNative` is the default-client entry point.
- `src/paint/normalBakeKernel.ts` — added `'native'` executor + `'stale'`
  error code and optional native diagnostics fields; default kernel and
  A11 paths unchanged.
- `scripts/desktop-test-build.mjs`, `vite.config.ts`, `package.json` — opt-in
  only: `LOWPOLY_NORMAL_BAKE_NATIVE=1` enables the Cargo feature and the
  desktop comparison Vite entry. Ordinary builds keep no feature, no entry
  chunk and no Wasm assets.
- `test/desktop/dom/normal-bake-native-compare.{html,ts}` — desktop comparison
  mode (runs inside the packaged WKWebView): TypeScript worker, A11 Wasm
  worker and native raw IPC on the same packed real multi-page / ridge-512 /
  ridge-1024 jobs, exact digest parity, phase timings, and cancel/timeout/
  teardown/generation lifecycle checks.
- `test/desktop/specs/normal-bake-native.e2e.mjs`,
  `test/desktop/dom/normal-bake-native-packaged-flow.mjs` — packaged WDIO flow
  and reproducible two-stage report writer. No production panel/default
  switch added pending A13.

## Parity and lifecycle tests

- `cargo test -p modler-normal-bake`: 8 golden + 5 job-frame tests passed
  (ridge, gutter, overlap, source usage, multi-page, malformed/budget, large
  triangle, cancellation between rows; frame magic/version/operation/flags/
  job-id/lengths/overflow/stride/count/trailing/status).
- `cargo test -p lowpoly-modler --lib --features normal-bake-native normal_bake`:
  3 passed (per-window ownership/cancel/cleanup, teardown isolation/stale
  late result, cancelled status/stale replacement).
- `cargo test -p lowpoly-modler --lib`: default-feature compile/test passed;
  the experimental module is not compiled/registered.
- Vitest focused: `normalBakeNative.test.ts`, `normalBakeJobs.test.ts`,
  `normalBakeAction.test.ts`, `normalBakePacked.test.ts`,
  `normalBakeWorkerComparison.test.ts`, `normalBakeRigidRest.test.ts`,
  `normalBakeSharedRemoval.test.ts`, `normalBakePanelModel.test.ts` — 8 files,
  113 tests passed. New registry tests cover native timeout, cancel, late
  replies, teardown, scene and host generation invalidation, and committed
  pixel parity with TypeScript.
- `npx tsc --noEmit` passed.
- Packaged comparison (`evidence/lowpoly-modler-a8h.12/desktop-comparison.json`,
  rerun once as `desktop-comparison-run1.json`): 29 harness checks passed,
  `protocol: "tauri:"`, real Manta Frigate multi-page fixture staged (2 pages,
  6 source parts, 1,076,059 request bytes). Exact SHA-256 result digests
  matched TypeScript, Wasm and native on all three workloads. Lifecycle:
  cancel `cancelled` (pending 0 after late wait), timeout `timeout` (pending 0
  after late wait), teardown cancels both pending jobs and refuses new starts,
  generation change rejects stale (pending 0).
- Existing A11/A4 packaged checks still pass with the opt-in native build:
  `desktop:test:normal-bake:packaged` and
  `desktop:test:normal-bake-wasm:packaged`.
- Ordinary build check: `env -u LOWPOLY_NORMAL_BAKE_WASM -u
  LOWPOLY_NORMAL_BAKE_NATIVE -u VITE_NORMAL_BAKE_NATIVE npx vite build` exit 0,
  no `normal-bake-native-compare` HTML/chunk and no `normal-bake-wasm` assets.

## Measured comparison (packaged WKWebView, Apple M3 Pro, macOS, Node v26.0.0)

From `evidence/lowpoly-modler-a8h.12/desktop-comparison.json` (second run;
5 warm repetitions after 1 cold; fresh worker per TS/Wasm job, fresh native
client per job; medians ms):

| Workload | TS cold / warm median | Wasm cold / warm median | Native cold / warm median | Native kernel / pack / IPC median | Native transport in / out | Wasm linear memory max | Digest parity |
| --- | --- | --- | --- | --- | --- | --- | --- |
| real multi-page (2 pages, 1,076,059 B req) | 1144 / 1164 | 574 / 591 | 454 / 430 | 426.9 / 1 / 429 ms | 1,076,091 / 2,253,416 B | 18.28 MB | exact |
| ridge 512 | 694 / 696 | 430 / 441 | 298 / 296 | 294.5 / 0 / 296 ms | 646 / 1,048,794 B | 11.86 MB | exact |
| ridge 1024 | 2565 / 12798* | 6850 / 1690* | 1063 / 1084 | 1039.1 / 0 / 1080 ms | 646 / 4,194,522 B | 43.97 MB | exact |

\* TS/Wasm 1024 warm runs were noisy in both runs (run 1 TS warm
`[2548, 2562, 21057, 21469, 21471]`, Wasm warm
`[7803, 4318, 1715, 1660, 1623]`; run 2 TS `[2561, 6907, 13837, 12798, 13712]`,
Wasm `[2997, 1671, 1636, 1690, 1711]`). The 5-warm medians are reported as
measured; the native executor was stable in both runs (`~1.0–1.16 s`) and
ordering was the same on every rerun. The A11 Chrome numbers for the same
fixtures are in `a11-normal-bake-wasm.md`.

Native vs TypeScript warm lower in run 2: real multi-page 63.1%, ridge-512
57.5%, ridge-1024 91.5% (median); native vs Wasm: 27.2%, 32.9%, 35.9%.
Native request packing is ~0–1 ms (same TS packer) and raw IPC adds ~1–30 ms
over the Rust kernel; response unpack is ~0–1 ms. The native Rust process
avoids worker startup, Wasm linear memory high-water and the TS worker's warm
variance in this host sample.

### Working memory

Spec runner sampled the packaged `lowpoly-modler` app process with macOS
`ps -axo pid=,ppid=,rss=,command=` every ~50 ms (exact packaged binary path
match; only that process tree's RSS; aggregate shared pages count per process,
not unique PSS; WebKit helper processes launched outside the app's descendant
tree are not included):

- 1,916 samples; peak app-process RSS **295,223,296 B (~295 MB)**; min
  120,274,944 B; peak process count 1.
- Per-workload peak RSS (cold / warm peak, bytes):
  real multi-page TS 120,995,840 / 121,094,144; Wasm 120,700,928 /
  122,224,640; native 139,526,144 / 151,027,712.
  ridge-512 all three 153,141,248 / 153,141,248.
  ridge-1024 TS 152,420,352 / 152,420,352; Wasm 141,819,904 / 145,702,912;
  native 179,159,040 / 191,774,720.
- `performance.memory` is not exposed in the packaged WKWebView (`null`);
  Wasm linear memory high-water is reported separately above. Native
  transport is raw binary frames sized 1,076,091 B in / 2,253,416 B out for
  the real multi-page job (no JSON number-array expansion, matching A9).

## Gating / normal build defaults

- `[features] default = []`; `normal-bake-native` alone adds
  `modler-normal-bake` and compiles the module/state/window/commands.
- Ordinary `npm run build` / `npm run build:pages` / `desktop:test:build`
  without `LOWPOLY_NORMAL_BAKE_NATIVE=1` do not enable the feature and emit no
  comparison entry or native bundle; A11 Wasm opt-in behavior is unchanged.
- `LOWPOLY_NORMAL_BAKE_NATIVE=1` (test build) adds the feature and
  `VITE_NORMAL_BAKE_NATIVE=1` comparison entry; combine with
  `LOWPOLY_NORMAL_BAKE_WASM=1` for the same-job TS/Wasm/native comparison.

## Reproduce / demo

```bash
# Rust parsing + registry tests
(cd src-tauri && cargo test -p modler-normal-bake)
(cd src-tauri && cargo test -p lowpoly-modler --lib --features normal-bake-native normal_bake)

# Focused TS tests + typecheck
npx vitest run src/desktop/normalBakeNative.test.ts src/editor/normalBakeJobs.test.ts \
  src/editor/normalBakeAction.test.ts src/paint/normalBakePacked.test.ts \
  src/paint/normalBakeWorkerComparison.test.ts
npx tsc --noEmit

# Packaged comparison + lifecycle demo (builds test-only app, runs WDIO spec)
node test/desktop/dom/normal-bake-native-packaged-flow.mjs
# or after an opt-in build:
npm run desktop:test:normal-bake-native:packaged

# Existing packaged defaults unchanged
npm run desktop:test:normal-bake:packaged
npm run desktop:test:normal-bake-wasm:packaged
```

Manual desktop comparison UI: in an opt-in test build open
`/test/desktop/dom/normal-bake-native-compare.html` (or navigate from the
packaged app), pick real multi-page or ridge, use "Bake native" / "Bake
TypeScript reference" to compare digests, or "Cancel native mid-job".

## Recommendation / limits

Native Rust is a valid promotion candidate under A13: exact parity on all
sampled jobs, lower warm end-to-end time than both TypeScript and A11 Wasm,
stable repeated timings, and no persistent job/cross-window state in tests.
Caveats for A13: the comparison UI and command are opt-in test-build only;
the memory evidence is per-process RSS sampled at ~50 ms, not unique PSS or
per-allocation Rust peak; TS/Wasm 1024 warm runs were noisy on this host and
should be rerun on more hosts; small-job cold overhead, WKWebView IPC
packaging and the additional native feature/code path must be included in the
per-host decision. Production remains optimized TypeScript (A4) and the A11
Wasm comparison remains opt-in until A13 selects a backend.
