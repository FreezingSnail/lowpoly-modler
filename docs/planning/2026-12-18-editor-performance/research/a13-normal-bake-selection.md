# A13 — Host-selected normal bake executor

Owner bead: `lowpoly-modler-a8h.13`. Decision and promotion record.

## Decision per host

- **Web / Pages:** ship the portable Rust bake crate via a local Wasm worker
  (`executor: 'wasm'`). `NormalBakeHostRunner` selects it for ordinary
  `bake_surface_normals` / Bake panel jobs. The worker keeps its tested
  optimized TypeScript fallback when local assets are missing or fail to
  initialize; diagnostics record `fallback`.
- **Desktop / packaged Tauri:** ship the native Rust bake command over raw
  Tauri IPC (`executor: 'native'`). `normal-bake-native` is now in the Cargo
  default features. `NormalBakeHostRunner` selects native first; if the
  command or IPC bridge is unavailable it falls back to the optimized
  TypeScript worker for the still-owned request and remembers the backend is
  unavailable so later jobs do not retry it. Cancellation, timeout, stale
  results and invalid input never retry through the fallback.
- **Fallback everywhere:** optimized TypeScript kernel (A4). No production
  comparison switch or extra UI.

## Packaging / toolchain wiring

- `src/editor/normalBakeHostRunner.ts` + `src/editor/normalBakeJobs.ts` —
  host detector (`isTauri`), web default `wasm`, desktop default `native`
  with unavailable-backend fallback, diagnostics seam and tested cancel/timeout
  behavior.
- `src/desktop/normalBakeNative.ts` — unavailable-command classification and
  synchronous `invoke` throw safety; native command default; typed frame and
  pending-job cleanup unchanged.
- `src-tauri/Cargo.toml` — `default = ["normal-bake-native"]`; `tauri.conf.json`
  desktop dev/build frontend target sets `LOWPOLY_NORMAL_BAKE_TARGET=desktop`.
- `vite.config.ts` — web/default dev/build generates pinned Wasm assets in
  `src-tauri/target/normal-bake-wasm-assets/` before Vite and exposes them as
  `publicDir` (including the nested Pages base); desktop target and Vitest skip
  this toolchain and emit no Wasm assets. Test-only comparison entry remains
  gated by `VITE_NORMAL_BAKE_NATIVE=1`; production builds omit it.
- `scripts/build-pages.mjs` — always generates the pinned Wasm assets before
  the nested-base Pages Vite build.
- `.github/workflows/pages.yml` — Pages CI runs `actions/setup-node@v4` (Node
  22) and the pinned toolchain step before `npm ci` and `npm run build:pages`:
  `rustup toolchain install 1.97.1 --profile minimal`, `rustup default
  1.97.1`, `rustup target add wasm32-unknown-unknown`, `cargo install
  wasm-bindgen-cli --version 0.2.130 --locked`. These match the exact
  `scripts/build-normal-bake-wasm.mjs` assertions (`rustc 1.97.1`, `cargo
  1.97.1`, `wasm-bindgen 0.2.130`, `js-sys 0.3.107`, `Cargo.lock`) and emit
  local web assets for Pages. Desktop target builds skip Wasm assets and the
  wasm-bindgen CLI; no new npm dependencies and no mandatory unused tools.
  The workflow itself was inspected/asserted against the pinned versions but
  GitHub Actions was not executed locally; `npm run build:pages` passed
  locally with the same pinned versions.
- `scripts/desktop-test-build.mjs` — desktop target by default, native feature
  default; `LOWPOLY_NORMAL_BAKE_NATIVE=0` builds the fallback demo binary.
- Pinned toolchain unchanged and verified by exact assertions: rustc 1.97.1
  (`8bab26f4f 2026-07-14`), cargo 1.97.1 (`c980f4866 2026-06-30`),
  wasm32-unknown-unknown, wasm-bindgen 0.2.130, js-sys 0.3.107, Cargo.lock.
- No new npm dependencies; no mandatory unused tool. Desktop builds do not
  need Wasm assets; Pages/web builds do not need Cargo's native feature.

## Measurements (Apple M3 Pro, macOS arm64, Node v26.0.0)

Runtime asset cost on web: Wasm 131,152 B + JS glue 6,938 B = 138,090 B
(manifest 1,148 B and generated `.d.ts` files are not runtime loads).

### Web — headless Chrome 159, fresh worker per job, 1 cold + 5 warm

From `evidence/lowpoly-modler-a8h.13/web-comparison/comparison.json`:

| Workload | TS cold / warm median | Wasm cold / warm median | Warm lower | Transfer in / out (median) | Wasm linear memory high-water | Digest parity |
| --- | --- | --- | --- | --- | --- | --- |
| real multi-page (2 pages, 6 source parts) | 1344.5 / 1302.4 ms | 749.8 / 711.6 ms | 45.4% | 1,076,059 / 2,253,376 B | 18,284,544 B | exact `64c5cebc…` |
| ridge 1024 (small source, 1024² page) | 2954.0 / 3625.0 ms | 1924.1 / 2081.1 ms | 42.6% | 614 / 4,194,482 B | 43,974,656 B | exact `dcd501ec…` |
| ridge 512 | 758.9 / 739.3 ms | 460.1 / 452.7 ms | 38.8% | 614 / 1,048,754 B | 11,862,016 B | exact `58a24480…` |
| ridge 256 (small control) | 219.7 / 288.6 ms | 897.9 / 127.4 ms | 55.9% (warm; cold Wasm 897.9 ms vs 219.7 ms) | 614 / 262,322 B | 3,801,088 B | exact `1575f667…` |

All three substantial workloads beat the 20% warm bar in this run (38.8–45.4%
lower); the two large-job promotion basis is real multi-page (45.4%) and
ridge-512 (38.8%), with ridge-1024 (42.6%) corroborating. The small ridge-256
control also favored Wasm on this warm repeat (Wasm warm median 127.4 vs 288.6
ms, 161.2 ms / 55.9% lower; cold Wasm was slower, 897.9 vs 219.7 ms) while the
earlier A11 web comparison measured ridge-256 67.0% faster for Wasm, so its
sign is noise-sensitive with a fresh worker per job. It is not part of the
two-large-job promotion basis; the optimized TypeScript worker fallback remains
shipped and tested when Wasm assets are unavailable or fail to initialize, and
no UI stall was observed.

Parity also checked for source-usage stud, equivalent overlap, gutter-2,
overlap conflict (`conflict`), malformed projection distance (`invalid-input`)
and 25-page budget (`budget-exceeded`). Cancel resolved typed `cancelled` in
~16.1–17.0 ms for both executors. Cold dev startup 536.187 ms with one
navigation and zero page exceptions/remote requests. Chrome process-tree peak
aggregate RSS 1,344,077,824 B (~1.34 GB, 927 samples; shared pages counted per
process), separate from end main-realm JS heap 46,529,691 B and per-workload
Wasm linear memory above.

### Desktop — packaged WKWebView (`tauri://localhost`), fresh worker/client per job

From `evidence/lowpoly-modler-a8h.13/desktop-measure-rerun2/desktop-comparison.json`
(latest run 3), `desktop-measure-rerun/desktop-comparison.json` (run 2) and
`desktop-measure/desktop-comparison.json` (run 1); all three pass 34 checks
with fixture staged and lifecycle cancel/timeout/teardown/generation passing:

| Workload | TS cold / warm median (run 3) | Wasm cold / warm median (run 3) | Native cold / warm median (run 3) | Native warm lower vs TS (runs 1 / 2 / 3) | Native transfer in / out | Native phase (run 3) |
| --- | --- | --- | --- | --- | --- | --- |
| real multi-page | 1144 / 1149 ms | 570 / 571 ms | 451 / 444 ms | 61.8% / 62.4% / 61.4% | 1,076,091 / 2,253,416 B | pack 0 / ipc 442 / kernel 440.68 ms |
| ridge 512 | 706 / 698 ms | 440 / 432 ms | 264 / 264 ms | 62.8% / 62.9% / 62.2% | 646 / 1,048,794 B | pack 0 / ipc 263 / kernel 261.86 ms |
| ridge 256 (small control) | 1076 / 1050 ms | 548 / 545 ms | 283 / 385 ms | 65.1% / 71.2% / 63.3% | 646 / 262,362 B | pack 0 / ipc 385 / kernel 314.68 ms |
| ridge 1024 | 2579 / 14364 ms | 7154 / 7073 ms | 4814 / 4815 ms | host-stall-affected* | 646 / 4,194,522 B | pack 0 / ipc 4811 / kernel 4802.67 ms |

*Packaged 1024 runs hit host stalls (process clock jumps/background load):
run 1 native warm `[1651, 4276, 3973, 4124, 3631]`, run 2 TS/Wasm/native all
slower (`wasm` 6253 ms median), run 3 TS warm jumped to `[2566, 3217, 14500,
14586, 14364]` and Wasm/native were both inflated (~7.1 s / ~4.8 s). Exact
digest parity held across all three executors and all three runs
(`64c5cebc…`, `58a24480…`, `dcd501ec…`, `1575f667…`). A12's earlier stable
packaged run measured native ~1.06–1.08 s on 1024 (91.5% lower than TS
median, 35.9% lower than Wasm). Promotion does not rely on 1024: both real
multi-page and ridge-512 meet the >=20% bar in all three A13 runs.

A 1024 latency anomaly is reported as measured rather than attributed; the
two promotion large jobs are stable in every run while the small control also
favors native.

Packaged app working set sampled via `ps` every ~50 ms (app process tree,
aggregate RSS, not unique PSS): run 3 had 3,069 samples, min 121,536,512 B,
peak **348,766,208 B (~348.8 MB)**; run 1 peak 345,423,872 B (1,467 samples),
run 2 peak 345,735,168 B (2,179 samples). Wasm linear memory was not used by
native. Native raw transport avoids JSON byte-array expansion (see transfer
sizes above).

## Responsiveness / no new UI stalls

- **Web:** the promoted Wasm bake stays inside the existing single-use bake
  worker; the main thread does no raster work and receives transferable result
  buffers as before. Cold dev startup was 536.187 ms with one main-frame
  navigation and zero page exceptions; the ordinary Bake demo recorded one
  navigation (no dev reload) and zero page exceptions.
- **Desktop:** the native bake runs in Rust `spawn_blocking` off the Tauri event
  loop and returns one bounded raw frame. Across the four packaged comparison
  workloads, native main-thread `packMs`/`unpackMs` medians were 0 ms (Wasm
  comparison pack/unpack medians 0–2 ms); the ordinary packaged action
  diagnostics reported `ipcMs: 5`, `totalMs: 6`, arriving by the second
  `status` poll with no page exceptions or comparison switch.

## Ordinary action and fallback demos

- **Web default:** `evidence/lowpoly-modler-a8h.13/web-demo/measurements.json`
  — ordinary `bake_jobs` start/status/commit via shared API/registry, no
  executor switch; Vite dev served 2 `/normal-bake-wasm/...` assets, 1 main
  frame navigation (no dev reload), 0 page exceptions; before/after captures
  exact.
- **Web fallback:** `evidence/lowpoly-modler-a8h.13/web-fallback/measurements.json`
  — same ordinary action with `/normal-bake-wasm/*` served 404 (optional
  backend unavailable): job still passed through TypeScript worker fallback,
  with identical capture SHA-256 and one main frame navigation.
- **Packaged desktop default:** `evidence/lowpoly-modler-a8h.13/packaged-production.json`
  — default packaged test build (`wasmAssets: []`, `nativeCompareEntries: []`),
  ordinary registry start/status/commit through `tauri://`; diagnostics
  `executor: 'native'`, 2304 hit texels / 1792 misses / 267 texture bytes,
  commit revision 1, kernel ~4.45 ms, IPC 5 ms (total 6 ms), transport 640 B in / 16,654 B out.
- **Packaged desktop fallback:** `evidence/lowpoly-modler-a8h.13/packaged-fallback.json`
  — binary built with native command omitted (`--no-default-features`);
  diagnostics `executor: 'typescript'`, fallback
  `Native backend unavailable: Command normal_bake_job not found`; exact same
  hit/miss/texture bytes and committed normal PNG size (267 B). Flow record
  `packaged-production-flow.json` passes both stages.
- **Pages / offline:** `evidence/lowpoly-modler-a8h.13/delivery.json` —
  nested base `/lowpoly-modler/app/` loaded local
  `normal-bake-wasm/{modler_normal_bake_wasm.js,_bg.wasm,manifest.json}` under
  real CSP, zero remote requests/CSP violations, exact TS/Wasm parity; desktop
  target build emitted no Wasm assets and no comparison entry. `npm run
  build:pages` also completed (`dist/app`, manual 52 pages) and emitted
  `dist/app/normal-bake-wasm` matching the pinned manifest.

## Rollback steps

1. **Web rollback to optimized TypeScript:** in `normalBakeHostRunner.ts`
   route web jobs to `#startWorker(..., 'typescript')` (remove default
   `'wasm'`); remove the unconditional Wasm asset build/publicDir from
   `vite.config.ts` and `scripts/build-pages.mjs` (and restore `publicDir:
   false`), remove the pinned Rust/Wasm install step from
   `.github/workflows/pages.yml`, remove `scripts/build-normal-bake-wasm.mjs`
   and its package script/staging assets; keep the TypeScript worker and
   remove any deployed `normal-bake-wasm/` asset directory.
2. **Desktop rollback to optimized TypeScript:** remove `normal-bake-native`
   from `[features] default` in `src-tauri/Cargo.toml` and route desktop jobs
   to `#startWorker(..., 'typescript')` in `normalBakeHostRunner.ts` (or remove
   the native branch); optionally keep the Rust crate/feature gated off as in
   A12 until removed. Rebuild the packaged app so the native command is no
   longer registered. Revert `LOWPOLY_NORMAL_BAKE_TARGET=desktop` in
   `tauri.conf.json` only if web Wasm assets are also rolled back (desktop does
   not need them either way).
3. **Full rollback:** revert A13 commit(s); this returns to A11/A12 opt-in
   comparison gating and the A4 TypeScript default. No persisted project,
   document format, MCP schema or user data changes require migration.
