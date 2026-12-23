# R1 — Rig topology reuse decision (lowpoly-modler-ncvw.6)

**Decision: DROP the production topology cache — keep `buildRigDisplay` as-is.**
No production code changed. The test-only prototype in the harness proves parity
and bounds the avoidable cost; it is not shipped. A production migration would
need a separate bead (see Recommendation).

## Commands (reproducible)

```bash
node --import tsx scripts/benchmark/runway/rig-probe.mjs          # human table, N=60
node --import tsx scripts/benchmark/runway/rig-probe.mjs --json   # machine report
RIG_PROBE_N=30 node --import tsx scripts/benchmark/runway/rig-probe.mjs --json
npx vitest run src/viewport/rigDisplayModel.test.ts src/viewport/rigOverlay.test.ts \
  src/viewport/rigPicking.test.ts src/viewport/rigViewportInteraction.test.ts \
  src/ui/rigSyncIntegration.test.ts scripts/benchmark/runway/runway.test.mjs
npm run perf:test && npm run typecheck
```

Method: interleaved rounds (one call per mode per round, frames cycling 0–96),
N=60, 10-round warmup, `performance.now()` per call, median/p95 from
`scripts/benchmark/runway/metrics.mjs:distribution`. Identical frames across
modes: pose overrides precomputed once per frame via
`sampleClipPose(resolveClipTracks(doc, clip), frame)` (the same sampling
`buildRigDisplayForClip` performs; the runway fixture has no missing targets).
Runway fixture (`scripts/benchmark/runway/fixture.mjs`): 27 groups, 305 parts,
1 clip, **no Shared Rig** — but all 27 non-socket groups are pivot joints and
17 parts are animation targets, so it yields a real 44-joint rig (1 root,
26 terminals, 7 branches, 16 segments, 27 coincident-at-rest joints, 27
diagnostics). Character fixture (`createRigDisplayBranchingCharacterDocument`):
9 groups, 8 parts, 2 clips, Shared Rig present — 10 joints, 8 segments,
1 coincident (`character-hand-left`), 1 loose part.

Modes: **Bones OFF** = `resolveRigViewportGate` + the `syncRigOverlayNow`
early-return path (no build); **Full** = `buildRigDisplay(doc, {poseOverrides})`;
**Pinned terminal** = full build (as in Viewport today) + masks with
`visibleJointIds=[first terminal]` + `RigOverlay.sync` under that allowlist.
The 4lpb terminal-joint behavior is therefore exercised at the mask/overlay
layer, and root-spoke filtering is untouched (prototype reuses the same walks).

## Results (N=60, median / p95 ms)

| mode | runway fixture | character fixture |
|---|---|---|
| controlEmpty (timer pair) | 0.0001 / 0.0003 | 0.0001 / 0.0001 |
| bonesOffGate (gate only) | 0.0002 / 0.0026 | 0.0002 / 0.0003 |
| fullBuild (`buildRigDisplay`) | 0.1454 / 0.1736 | 0.0378 / 0.0453 |
| prototypeBuild (cached plan, dynamic pose) | 0.0741 / 0.1003 | 0.0173 / 0.0218 |
| **avoidable by plan (full − prototype)** | **0.0713** | **0.0205** |
| masksOnly (`resolveRigViewportMasks`, after build) | 0.7137 / 0.7615 | 0.0139 / 0.0208 |
| pinnedTerminalMasksOnly | 0.7061 / 0.7440 | 0.0132 / 0.0223 |
| overlay sync, full | 0.4267 / 0.8369 | 0.0967 / 0.1181 |
| overlay sync, pinned terminal | 0.0449 / (see JSON) | 0.0087 / 0.0125 |

Noise floor: control p95 0.0003 ms, gate p95 0.0026 ms (runway). The full build
and the prototype saving are both far above noise and repeatable across runs
(three N=60/N=30 runs: full build 0.145–0.156 ms, prototype 0.074–0.099 ms).
So the cost is real — but the *plan-addressable* saving is what a cache buys.

### Counts per mode (per sync/frame)

| | Bones OFF | Full | Pinned terminal |
|---|---|---|---|
| `buildRigDisplay` calls | **0** | 1 | 1 (build is not yet scoped) |
| overlay updates (`RigOverlay.sync`) | 0 | 1 | 1 |
| hit targets built | 0 | 83 runway / 18 character | 1 / 1 |
| visible joints in overlay | 0 | 44 / 10 | 1 / 1 |
| modeled topology traversals/build | 0 | 591 runway / 105 character | same build |

Modeled traversals (analytic replication of the builder's walks, static per
document — labeled modeled, not instrumented inside the function): runway =
ancestor-closure 101 + nearest-ancestor 101 + geometry-ownership 288 +
parent-world-matrix 101 = 591 parent-link steps/build. The prototype plan
caches the first three (490 of 591); parent-world composition stays dynamic
per frame (pose-dependent), which is why the saving is ~49% of build, not ~100%.

### Hidden-gate proof

- Source order in `syncRigOverlayNow` (`src/viewport/Viewport.tsx`), checked by
  the harness against the live file: `if (!gate.visible)` return precedes
  `buildRigDisplay(document, …)`, which precedes `rigOverlay.sync(model, …)`;
  generation-change `disposeRigOverlay()` also precedes the build. All true.
- Counter proof: simulated sync path over 60 frames with Bones off →
  `gateCalls=60, hiddenReturns=60, builds=0, overlaySyncs=0`; Bones on →
  `builds=1, overlaySyncs=1` per call. The gate already skips all rig work.

### Prototype parity

Test-only immutable plan in `rig-probe.mjs` (`buildPlan`/`buildFromPlan`):
caches groups/nodes maps, ambiguous-id + Shared-Rig-compat + missing-target +
closure/nearest/geometry diagnostics (invariant, same order and dedupe keys),
ordered joint ids, parent/child links, geometry ownership. Dynamic per frame:
world matrices, coincident-link tests/diagnostics, segments, joint assembly.
Deep-equal (JSON, incl. diagnostics and segment order) vs uncached
`buildRigDisplay`: **61/61 frames per fixture, 0 mismatches**, including a
coincident-separating pose (all joints offset +0.25 x; zero-length links gain
segments dynamically and still match). Root-spoke filtering and terminal-joint
behavior are preserved by construction (same ordered ids and parent links).

## Decision rationale

Materiality anchor (from the plan): a 16.67 ms frame interval. Criterion used
here: a production cache is warranted only if the *avoidable* median is
(a) above the measured noise floor **and** (b) ≥1% of the frame interval
(0.167 ms), with full parity.

- (a) passes: 0.071 ms ≫ noise p95 0.0026 ms. Parity passes (above).
- (b) fails: avoidable = 0.071 ms = **0.43%** of 16.67 ms on the runway
  fixture; 0.020 ms (0.12%) on the character fixture. Even deleting the entire
  build (0.145 ms) would stay under 1%.
- The dominant visible-rig costs lie *outside* the builder and are untouched
  by a topology plan: `resolveRigViewportMasks` ≈0.71 ms (runway; per group
  joint it rescans descendant parts via `groupHasLockedPart`/
  `collectGroupPartIds` even with an empty lock set) and full `RigOverlay.sync`
  ≈0.43 ms. Pinning to a terminal joint already cuts overlay sync ~10×
  (0.43 → 0.045 ms) with no builder change.

**Decision: keep-builder, DROP cache.** Keep `buildRigDisplay` as the source
of truth; keep experiments out of editor execution (harness only).

## Recommendation (separate bead, not shipped here)

1. Only revisit a topology plan if joint counts grow ~2.5× (≈110+ joints at
   the measured ≈1.6 µs/joint avoidable rate crosses 0.167 ms) or profiling on
   a real rigged scene shows the build is a repeatable frame contributor.
2. Higher-value follow-up if visible-rig cost matters: memoize the
   locked-descendant scan in `resolveRigViewportMasks` (0.71 ms median on the
   runway fixture dwarfs the 0.15 ms build). That is a different change with
   its own parity requirements — file separately if pursued.

## Coverage of required cases (existing tests + harness)

- Zero-length links separating under motion: `rigDisplayModel.test.ts`
  coincident-joint cases (rest + posed) and harness separating-pose parity.
- Reparent: `rigDisplayModel.test.ts` "reparent and undo stability".
- Scope/isolation/hidden/locked: `rigOverlay.test.ts`, `rigPicking.test.ts`,
  `rigViewportInteraction.test.ts`, `rigSyncIntegration.test.ts`.
- Project reset: generation-checked disposal precedes build in
  `syncRigOverlayNow` (harness source proof); overlay/mask tests cover reset paths.
- Hidden→visible: gate matrix in `rigViewportInteraction.test.ts` plus harness
  counter proof (0 builds hidden, 1 build visible).

## Verification run

- `npx vitest run rigDisplayModel/rigOverlay/rigPicking/rigViewportInteraction/rigSyncIntegration/runway.test.mjs` — 6 files, 98 tests passed (includes new R1 probe assertions in `runway.test.mjs`).
- `npm run perf:test` — 13 files, 239 tests passed.
- `npm run typecheck` — clean.

## Limitations

- CPU harness in Node (tsx), not the browser/event loop; `RigOverlay.sync`
  numbers exclude GPU upload/draw (headless THREE objects, labels off).
- Runway fixture groups sit at one pivot, so 27/44 joints are coincident at
  rest and only 16 segments exist; a real rig with more separated segments
  trends toward the character fixture's profile but with more joints.
  Overlay-sync cost scales with visible segments/joints, so the 0.43 ms full
  sync is a lower bound for a fully-separated 44-joint rig.
- F1 recorder rig span exists (`viewportFrameReceipt.ts`) but no live
  `perf:web` run was made for this spike (no browser/render per constraints);
  the CPU harness is the primary evidence, as instructed.
- Traversal counts are modeled analytically, not instrumented inside
  `buildRigDisplay` (no production instrumentation added for a measurement spike).
- Absolute ms values are this machine's; ratios (avoidable/full-build,
  build/16.67 ms) are the decision-carrying numbers.
