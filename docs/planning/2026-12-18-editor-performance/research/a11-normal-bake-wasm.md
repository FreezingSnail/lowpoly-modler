# A11 — Portable Rust normal baker in an offline Wasm worker

Owner bead: `lowpoly-modler-a8h.11`. Decision support only: the production
web and desktop default remains the optimized TypeScript normal bake kernel.
The Rust/Wasm executor is opt-in (`executor: 'wasm'`) for comparison builds;
no full-scene serialization is involved.

## Implementation

- `src-tauri/crates/modler-normal-bake/` — Tauri-free pure bake crate
  mirroring the TypeScript kernel (A4 spatial bucket reuse, receiver-facing
  ray cast, tangent frame, overlap rules, gutter BFS, source-usage counters,
  budget preflight), plus the versioned little-endian packed frame codec
  (`LPBN`/`LPBR` v1, checked lengths/strides, trailing-byte rejection).
- `src-tauri/crates/modler-normal-bake-wasm/` — narrow `wasm-bindgen`
  adapter exporting `bake_packed(request) -> response`, `frame_version` and
  `wasm_memory_bytes`.
- `src/paint/normalBakePacked.ts` — matching TypeScript packer/unpacker.
- `src/paint/normalBakeWasm.ts` — local loader/executor. Assets are served
  from the Vite base root only in an opt-in build (`LOWPOLY_NORMAL_BAKE_WASM=1`),
  including the nested GitHub Pages base and packaged `frontendDist`, with no
  remote imports.
- `src/paint/normalBakeKernel.worker.ts` — opt-in `executor: 'wasm'` path.
  Missing/failed local assets fall back to the TypeScript kernel from the
  worker's still-owned request; default requests never import the loader.
  Optional diagnostics report executor, fallback reason and phase timings.
- `src/paint/normalBakeKernel.ts` — optional `executor` request/option,
  diagnostics observer; default result shape unchanged.
- `scripts/build-normal-bake-wasm.mjs` — pinned local asset build. Emits
  `modler_normal_bake_wasm.js`/`_bg.wasm` plus `manifest.json` into the
  ignored staging tree `src-tauri/target/normal-bake-wasm-assets/normal-bake-wasm/`.
  Vite exposes that staging root as `publicDir` ONLY when
  `LOWPOLY_NORMAL_BAKE_WASM=1`; ordinary builds set `publicDir: false`, so a
  previous opt-in run's staging files are never emitted by the ordinary build.
- `vite.config.ts`, `scripts/build-pages.mjs`, `package.json` — opt-in
  pre-Vite asset hook, nested Pages base support, comparison/delivery/packaged
  scripts.

### Toolchain pinning

`scripts/build-normal-bake-wasm.mjs` now fails fast on exact, non-substring
matches before building:

- `rustc --version` exactly `rustc 1.97.1 (8bab26f4f 2026-07-14)`
- `cargo --version` exactly `cargo 1.97.1 (c980f4866 2026-06-30)`
- `wasm-bindgen --version` exactly `wasm-bindgen 0.2.130`
- installed target list contains the exact line `wasm32-unknown-unknown`
- `src-tauri/Cargo.lock` pins `wasm-bindgen` exactly `0.2.130` and `js-sys`
  exactly `0.3.107`; `cargo build --locked` uses that lockfile

The manifest records both exact pinned version fields (`pinned.rustc`,
`pinned.cargo`, `pinned.rustTarget`, `pinned.wasmBindgen`, `pinned.jsSys`,
`pinned.lockfile`) and full observed `toolchain` version strings. No
repository `rust-toolchain.toml` override was added because only the installed
`stable-aarch64-apple-darwin` alias is present; adding a named-version
override would trigger an unplanned toolchain download/network step. The
checked script assertions enforce the exact inputs instead and fail fast if a
host drifts.

Build:
`npm run normal:bake:wasm:build` or set `LOWPOLY_NORMAL_BAKE_WASM=1` before
Vite/dev/build-pages.

## Parity

Exact result/error parity was measured through both executors (same A4
packed jobs, real worker, headless Chrome) and in the packaged Tauri webview:

- Rust golden vectors (`cargo test -p modler-normal-bake`): ridge, gutter,
  overlap (equivalent/incompatible/mirrored), source-usage stud, synthetic
  multi-page, malformed, budget, packed-frame bounds/round-trip, large
  triangle/degenerate, cancellation between rows — 8 golden tests passed.
- TypeScript ↔ Wasm parity (`npx vitest run src/paint/normalBakePacked.test.ts`)
  plus worker comparison (`normalBakeWorkerComparison.test.ts`): 4 files / 60
  tests passed, including ridge, gutter, supersample 4, equivalent/incompatible/
  mirrored overlap, source-usage stud, all malformed fixtures, budget limits,
  real Manta Frigate multi-page request (`arcing-hull` dorsal/ventral pages),
  real request error parity (`projectionDistance=0`), default TS worker path,
  unavailable-asset fallback, loader rejection and cancellation.
- Browser comparison (`evidence/lowpoly-modler-a8h.11/comparison.json`):
  full result digests (SHA-256 over counters, usage arrays, stats and pixels)
  matched for ridge 256/512/1024 and real multi-page; direct-worker success
  parity for source-usage, equivalent overlap and gutter 2; error parity for
  overlap conflict, malformed projection distance and 25-page budget
  (`conflict`, `invalid-input`, `budget-exceeded`).
- Rust golden FNV digests: ridge `7bfa9316f3e5581c`, gutter
  `0a4dc37eb7339428`, equivalent overlap `ef3a2b6a90c69d65`, incompatible
  `4e10d078f68b0a1d`, mirrored `2f82c60cf4e59dd2`, stud
  `1da5c9f6fecc63f9`, multi-page `6fbcb1418d9d534a`.

## Measured comparison (Apple M3 Pro, Node v26.0.0, headless Chrome 159)

Cold = first worker-backed run per executor/workload; warm = next 5 runs;
fresh worker per job (production contract). From
`evidence/lowpoly-modler-a8h.11/comparison.json` (rerun 2026-12-19):

| Workload | TS cold / warm median | Wasm cold / warm median | Wasm warm lower | Copy in / out (median) | Wasm linear memory | Digest parity |
| --- | --- | --- | --- | --- | --- | --- |
| ridge 256 | 220.6 / 386.6 ms | 437.6 / 127.4 ms | 67.0% | 614 B / 262,322 B | 3.80 MB | exact |
| ridge 512 | 764.5 / 744.7 ms | 444.6 / 451.4 ms | 39.4% | 614 B / 1,048,754 B | 11.86 MB | exact |
| ridge 1024 | 2804.0 / 2875.5 ms | 1741.3 / 1981.8 ms | 31.1% | 614 B / 4,194,482 B | 43.97 MB | exact |
| real multi-page | 1133.3 / 1120.7 ms | 668.2 / 661.3 ms | 41.0% | 1,076,059 B / 2,253,376 B | 18.28 MB | exact |

- Assets: Wasm 131,152 B + JS glue 6,938 B (total 138,090 B); manifest
  pins toolchain, Cargo.lock hash and source hashes.
- Phase timings (warm diagnostics): real multi-page Wasm init ~1.9 ms, pack
  ~1.2 ms, bake ~635 ms, unpack ~1.6 ms; ridge 1024 bake ~1696 ms.
- Cold dev startup with `LOWPOLY_NORMAL_BAKE_WASM=1` and a fresh Vite cache:
  298.5 ms; single navigation, zero page exceptions, zero remote requests.
- Cancellation: TypeScript and Wasm both resolved typed `cancelled` in
  ~16–17 ms (cancel latency ~0.1–0.2 ms) with the worker terminated.
- Unavailable module: Node worker with `executor: 'wasm'` fell back to the
  TypeScript kernel with identical result and recorded fallback reason;
  loader rejection also verified in-page and in Vitest.

### Peak working memory (separate from end heap and Wasm linear memory)

The comparison runner samples real OS working-set memory of the spawned Chrome
process tree with macOS `ps -axo pid=,ppid=,rss=` (asynchronous, ~50 ms
interval): each sample sums RSS (KiB converted to bytes) for the browser root
plus all descendant renderer/dedicated-worker/GPU/utility processes. Aggregate
RSS counts shared pages per process, so it is a same-host peak working-set
proxy, not a precise unique-PSS figure. From
`comparison.json.memory.peakWorkingSet`:

- 866 samples; peak aggregate Chrome process-tree RSS **1,357,463,552 B
  (~1.36 GB)** at 14 processes (peak single-process RSS 242,843,648 B).
- Warm phase peaks (TS / Wasm): ridge 256 1,020,657,664 B / 1,238,335,488 B;
  ridge 512 1,257,275,392 B / 1,270,366,208 B; ridge 1024 1,332,117,504 B /
  1,107,329,024 B; real multi-page 938,721,280 B / 953,106,432 B.
- Reported **separately**: terminal main-realm `performance.memory`
  `usedJSHeapSize` at harness end was 46,471,558 B (not peak); per-workload
  Wasm linear memory high-water was 3.80/11.86/43.97/18.28 MB as in the table.

The browser process-tree baseline dominates total RSS; interpret differences
as real OS working-set observations, not isolated algorithm allocation.

### Delivery build gating and packaged offline load

- `node test/desktop/dom/normal-bake-delivery-flow.mjs` passed with
  `ordinaryExcludesWasmAssets=true`: it builds the nested-base opt-in app
  first (staging assets exist), then builds the ordinary app with the opt-in
  unset and asserts no `normal-bake-wasm` entries in its dist. Nested-base
  requests included all three local assets; emitted Wasm sha matched the
  manifest; pins matched exactly; CSP header present, zero CSP violations, no
  remote requests. This loopback static-server check is explicitly NOT the
  packaged asset protocol/offline bundle load.
- Explicit repo dist inspection: ordinary `npx vite build` produced no
  `dist/normal-bake-wasm` (`OFF_NORMAL_BAKE_PRESENT=no`); nested opt-in
  `LOWPOLY_NORMAL_BAKE_WASM=1 npx vite build --base=/lowpoly-modler/app/
  --outDir dist/app --emptyOutDir` produced 5 files under
  `dist/app/normal-bake-wasm`; `LOWPOLY_NORMAL_BAKE_WASM=1 npm run build:pages`
  succeeded and emitted the nested-base assets.
- **Real packaged Tauri offline load passed**:
  `LOWPOLY_NORMAL_BAKE_WASM=1 npm run desktop:test:build` rebuilt the test-only
  packaged app with embedded opt-in assets, then
  `npm run desktop:test:normal-bake-wasm:packaged` ran
  `test/desktop/specs/normal-bake-wasm.e2e.mjs` inside the packaged WKWebView.
  Evidence `evidence/lowpoly-modler-a8h.11/packaged-wasm.json`: protocol/origin
  `tauri://localhost`, manifest fetch status 200, JS 6,938 B and Wasm 131,152 B
  served from packaged assets matching manifest sizes, TypeScript/Wasm result
  parity true, `executor: 'wasm'` with no fallback, sourceTriangles 4. Flow
  `test/desktop/dom/normal-bake-packaged-flow.mjs` records stage commands and
  exact output in `evidence/lowpoly-modler-a8h.11/packaged-load.json`.

## Per-workload recommendation

The proposed 20% warm end-to-end median bar is met on every timed workload
(31–67% lower in this rerun, same direction as the earlier run), so Rust/Wasm
is the measured candidate for promotion on ridge 256/512/1024 and the real
multi-page workload, subject to A12/A13 and packaging review. Caveats: the
first Wasm job adds local module init (~few ms) after a cold network/module
load; tiny one-shot jobs have a larger relative cold cost (ridge-256 cold was
437.6 ms vs 220.6 ms here, while warm median was 127.4 vs 386.6 ms with visible
TS warm variance), and the Wasm asset adds ~138 KB to the app bundle and
linear memory peaks at ~44 MB for ridge 1024 (non-shrinking per worker; the
worker is terminated after each job). Retain optimized TypeScript as the
default outside comparison builds; small-job cold workloads may keep
TypeScript if warm frequency is low.

## Checks not run / honest limits

- Packaged test build/spec were run successfully in this session (unrelated
  concurrent typecheck errors that briefly blocked `npm run build` cleared
  before the packaged flow ran; `npx tsc --noEmit` completed with exit 0).
- Peak working memory uses aggregate process-tree RSS sampling (~50 ms), not
  per-thread heap profiling or unique-PSS; end main-realm JS heap and Wasm
  linear memory are reported separately as above.
