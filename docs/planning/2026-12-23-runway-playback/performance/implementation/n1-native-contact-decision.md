# N1 native contact reassessment — decision: STAY-TYPESCRIPT

Bead `lowpoly-modler-ncvw.8` (spike, measurement/decision only). Prior decision:
[m2-contact-rust-decision.md](../../implementation/m2-contact-rust-decision.md).
This run re-measures the same three fixtures against the W1 warm worker pool
(schema 3, commit `6216f21`) instead of W1-less fresh workers, decomposes warm
end-to-end time, and re-checks the promotion bar: **≥20% end-to-end gain on
both larger workloads, correct oracle parity, no material caller/control
regression**. No production integration was made (zero `src/` changes).

## Tooling

Rust is available on this host, so this is a *measured* rejection, not a
tooling-unavailable report: `rustc 1.97.1`, targets installed include
`wasm32-unknown-unknown`. `npm run perf:contact` ran twice, exit 0 both times
(compile per run: native 272–711 ms, Wasm 157–383 ms). No toolchains downloaded.

## Method

- `npm run perf:contact` ×2 (5 warm runs each, persistent TS/native/Wasm
  workers, packed world-triangle input, TS oracle parity per candidate).
- New probe `scripts/benchmark/n1-contact-probe.mjs` (7 warm runs): the real
  W1 path — `EditorSession` + `createLiveEditorApi.inspectDetailsAsync`
  (base synchronous inspection + warm pool) — on the three contact fixtures,
  plus direct `reviewMotion` diagnostics (`exactPairMs`), `packAutomatic`
  time, and the m2 packed-kernel packing cost/bytes. Parity of the W1 result
  against the direct oracle is asserted per fixture.
- Runway fixture (W1 schema 3, `npm run perf`, same session): warm
  roundTrip median 37.6 ms (p95 45.7), caller 7.86 ms, `review.pack`
  0.09 ms, `review.kernel` 25.5 ms, `review.post` 2.24 ms; cold roundTrip
  224 ms (n=1).

## Warm decomposition (probe medians, ms)

| Fixture | W1 warm roundTrip (e2e) | Caller sync (base insp. + packAuto + post enqueue) | Worker kernel (direct) | of which exact pairs | Kernel non-exact | Return + findings residual* | Packed-kernel input | packKernel cost (caller, m2 arch.) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| small-control | 0.361 | 0.127 | 0.116 | 0.073 (20% of e2e; 63% of kernel) | 0.043 | 0.118 | 3,584 B | 0.061 |
| articulated-shells | 27.933 | 2.214 | 23.257 | 21.921 (**78% of e2e**; 94% of kernel) | 1.336 | 2.462 | 4,039,816 B | 13.5–15.5 |
| near-coplanar-panels | 2.880 | 0.311 | 1.549 | 1.476 (**51% of e2e**; 95% of kernel) | 0.073 | 1.020 | 166,408 B | 0.63–0.67 |

\* residual = roundTrip − caller − direct kernel (queue wake-up, structured-clone
return, `withMotionFindings` post-processing); not directly instrumented.
Medians come from separate loops, so residual-of-medians is variance-sensitive
(panels can go slightly negative on rerun) — treat as remainder, not a span.
Standalone base-inspection medians: control 0.159 ms, shells 2.601 ms,
panels 0.137 ms (structurally, caller sync runs to the first await and so
includes base inspection + `packAutomatic` (≤0.009 ms) + sync `postMessage`;
note standalone shells median can exceed the caller median because the two
come from different sample sets — printed medians are not additive parts).
Cold W1 roundTrip (n=1, tsx worker startup dominates): control 149 ms,
shells 200 ms, panels 153 ms. Worker startup in `perf:contact`: TS/tsx
142–184 ms, native process ~2 ms, Wasm worker 37–45 ms.

## Candidate (prior Rust kernel) speed, fresh runs

| Fixture | TS worker packed job | Native Rust packed job | Native pack | Native kernel+return (job − pack − post) | Wasm worker packed job | TS exact stage |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| small-control | 0.25–0.34 | 0.13–0.18 | 0.06–0.07 | 0.05–0.08 | 0.12–0.15 | 0.07 |
| articulated-shells | 29.95–32.16 | 26.77–26.79 | 13.48–13.70 | 13.02–13.26 | 47.40–48.49 | 21.9 |
| near-coplanar-panels | 2.14–2.29 | 2.81–2.88 | 0.63–0.67 | 2.15–2.17 | 4.90–5.28 | 1.48 |

All candidates passed TS-oracle parity on every run (hit/near/partial per
candidate pair and frame); the m2 miss reproduces: native is only ~10–17%
ahead of the TS *worker* job on shells (packing eats the kernel win), slower
on panels in both Rust paths, and Wasm is slower on both large fixtures.

## Promotion-bar assessment (best-case bound for a worker-local prototype)

A worker-local design (immutable local geometry uploaded once, compact
per-frame transforms, charged to first/invalidating runs) removes the
per-frame `packKernel` cost from warm repeats but **does not change the
per-check kernel speed**. Granting it that removal for free, and retaining
the TS caller sync and return residual it must still pay:

- **Shells:** 2.214 (caller) + 13.1 (measured native kernel) + 2.462 (return)
  ≈ **17.8 ms vs 27.9 ms W1 = ~36% gain.** Passes alone.
- **Panels:** 0.311 + 2.16 + 1.020 ≈ **3.49 ms vs 2.88 ms = 21% slower.**
  Even granting a zero return residual: 2.47 ms = only 14% gain. To hit
  −20% the native kernel would need ≤0.97 ms — 34% *faster* than the TS exact
  stage (1.476 ms) that dominates its 147,456 tolerance-distance checks;
  the measured candidate kernel is **46% slower** there (2.15–2.17 ms),
  stable across both runs. Wasm kernel ≈4.3–4.6 ms is worse.
- **Control:** exact stage is only 20% of e2e; best case ≈0.31 ms vs
  0.361 ms — no 20% headroom, and absolute times are sub-millisecond.

The zero-exact ceiling (panels floor 1.40 ms, shells 6.0 ms) shows the exact
*share* alone does not rule native out; the measured candidate kernel speed
on panels does. Per the plan gate (≥20% on **both** larger workloads), the
worker-local prototype was therefore **not built** — building it would reuse
the same m2 kernel whose panels exact stage is already measured slower than
TypeScript, with packing already granted free in the bound above.

## Oracle parity

`scripts/benchmark/contact-review.test.mjs` asserts reversed pair order is
rejected by the deep-equality oracle and now also that a zero-budget result
is `partial` *and* rejected as unequal to the complete result (previously
only the flag was checked in the test; the .mjs benchmark already asserted
inequality). Tolerances, distance/intersection semantics and stable ordering
are those of the TS oracle the candidates were checked against per pair/frame.

## Decision

**STAY-TYPESCRIPT.** Keep the W1 warm TypeScript worker; do not add Rust/Wasm
dispatch or a worker-local native prototype. A future native attempt would
need a *different panels algorithm* (the m2 SAT+distance kernel is measured
slower than TS on tolerance-distance checks) plus its own bead; it cannot be
justified by relocating the existing kernel. Shells alone would pass the bar
under free packing, but the promotion criterion requires both large fixtures.

## Commands and outcomes

- `node --import tsx scripts/benchmark/contact-review.mjs` ×2 — exit 0,
  parity/cancellation/stale-reply/mutation checks passed.
- `node --import tsx scripts/benchmark/n1-contact-probe.mjs` — exit 0,
  1 construction per fixture, 7 warm reuses, parity asserted.
- `npm run perf` (runway schema 3) — exit 0, clean exit after teardown.
- `npm run perf:test` — 13 files, 240 tests passed.
- `npm run typecheck` — not run: zero `src/` changes (benchmark/docs only).

## Limitations

- Node/tsx timings; browser worker startup and structured-clone costs differ
  (rankings on panels/shells have wide margins, control does not matter).
- Native kernel time is derived (job − pack − post); the Rust binary does not
  self-report its internal exact stage, and its return-decode is included.
- Return/findings residual is a remainder, not a direct span.
- One host (Apple Silicon), one run session; medians over 5–7 warm runs.
- Parity evidence is fixture-scoped (as in m2), not general Rust parity.
