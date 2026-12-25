# Release evidence index — editor and engine handoff (I4)

Bead `lowpoly-modler-5pss.7.5` (epic `lowpoly-modler-5pss.7`) · 24 December 2026 ·
Design: [integration.md](integration.md) (I4 gate + failure handling). Companion:
[delivery-support-matrix.md](delivery-support-matrix.md) (D8 engine matrix and
delivery guide), [evidence/7.5.md](evidence/7.5.md) (this bead's record),
[dependencies.md](dependencies.md) (54-task roadmap and 99 direct blockers),
[README.md](README.md) (release sequence).

**Purpose.** One index that links every supported cinematic claim to a tested
host, a synthetic fixture, an evidence file and an exact bead ID, while keeping
unavailable probes, editor-only qualifications and engine handoff strictly
separate. Editor qualification (I0–I3) remains usable without any engine host.

## Honesty rule and claim vocabulary

A claim is only as strong as its weakest condition. The following labels are
used verbatim in the gate and ledger tables:

| Label | Meaning | What it does **not** claim |
| --- | --- | --- |
| `TESTED headless` | Executed Node/vitest/TypeScript or Rust tests on deterministic synthetic fixtures, with CPU references or headless `DocumentScene` where rendering is approximated. Evidence file records exact commands and test counts. | Live viewport playback, WebGL/GPU pixels, 60 Hz frame time, desktop presentation or engine import. |
| `TESTED Godot (headless SceneTree)` | Actual Godot `4.7.2.stable.official.ed1daf0bf` host imported, replayed and reimported the D2/D3/D4 synthetic package and returned measured object readbacks (`evidence/6.5.md`). | GPU pixels, shader/bloom/dither/fog output, `K_intensity` photometric calibration, area lights, skinned cinematic rigs, Unity/Unreal parity. |
| `library-only` | Claim verified by calling the TypeScript library directly; no advertised wire/MCP query or host consumer is claimed. | Wire registration or host integration (see `4.6.1` below). |
| `pure planner` | Deterministic plan/sidecar/parse-back parity on in-memory synthetic documents (`exact`/`baked`/`sidecar`/`omitted`/`error` D1 vocabulary). | File validity proof by a version-stamped validator run or engine playback. |
| `contract-only` | Probe contract tests and host-detection commands pass; no licensed engine host ran. | Any import, reimport, pose/timing/framing measurement or PASS verdict. |
| `conditional` | Qualified result with named limitations or explicit compensation steps carried into downstream gates. | Unconditional release or cross-host parity. |
| `UNAVAILABLE` | No host, GPU context, license or wire registration exists; the item is pending with a named bead and detection command. | Passing. `UNAVAILABLE` is never promoted by a unit test, CPU reference or sidecar. |
| `combined evidence record` | I4 consolidates the landed ledger and matrix; it is a record of what passed and what did not, **not** a pass stamp for pending items. | That `7.7`, GPU frame budget, `1.3.1`, `3.23`, `3.26`, `3.29`, `3.30`, `4.6.1`, Unity/Unreal or `4.11` passed. |

`planned-target-not-measured` is reserved for I0 storyboard occupancy targets:
they are calibration goals, not pixel measurements.

## Gate table I0–I4

| Gate | Bead | Verdict | Tested host + fixture | Evidence | Carried conditions / limitations |
| --- | --- | --- | --- | --- | --- |
| **I0** | `lowpoly-modler-5pss.7.1` | `TESTED headless` (fixture + legacy baseline) | Node v26.0.0, vitest 4.1.12; pure generator `createCinematicFixtureDocument('dressed' \| 'plain')`, seed `0x20261224`; 816 @24 / 2040 @60 half-open samples + independent terminal frame | `evidence/7.1.md` | Budgets `status:'budget-only-unverified-in-i0'`, `measured:null`; 16.7 ms @720p is `target-not-claim`; no GPU/backend/quality pin, no pixel occupancy or occlusion proof; 6 `unsupported-*` records. |
| **I1** | `lowpoly-modler-5pss.7.2` | `conditional` — `TESTED headless` (CPU-reference + headless `DocumentScene`); GPU/host pixel parity `UNAVAILABLE` | Node v26.0.0, vitest 4.1.12; cloned I0 dressed fixture + R04 pod-parented spot `lamp-survey-spot-i1`, landed per-relay rest-off materials `mat-relay-amber-01..09` (`7.6`) | `evidence/7.2.md`, `evidence/7.6.md` | 16/16 gate tests; panel relief 6.17× and R08 occlusion are CPU references, not host pixels; F1 rest emission fixed by `7.6`, F2 `readPropertyValue` fixed by `1.15`; host-rendered beam/shadow/panel parity blocked on `7.7` and `1.3.1`. |
| **I2** | `lowpoly-modler-5pss.7.3` | `conditional` — `TESTED headless` (before/after retime + A6 library path); desktop presentation `UNAVAILABLE` | Node v26.0.0, vitest 4.1.12; cloned I0 dressed fixture + 7 M05 cuts + 3 A4 camera rigs, +4 s `insert-gap` at 15 s @24/@60 | `evidence/7.3.md` | 16/16 gate tests; +96 @24 / +240 @60 frames; M11 F1 requires explicit `modify-camera-rig` compensation (v45 collections not M04 time owners, `1.20`); F2 near-plane 3.30 produces honest `depth-unavailable` and `fail` verdict; `4.6.1` wire registration open; A6 consumed as `library-only`; no RAF/60 Hz or GPU frame budget. |
| **I3** | `lowpoly-modler-5pss.7.4` | `conditional` — `TESTED headless` (combined dressed sequence, same-host seek parity, cold-start repair, CPU costs); cross-host quality `UNAVAILABLE` | Node v26.0.0, vitest 4.1.12; clean I0 dressed clone + R11 `retro-industrial`, G8 `surveyCorridor` ('repaired'/'suspect'), A4/A5 recipes, 9 transactions / 73 commands / cue digest `574383fe908c033a` | `evidence/7.4.md`, `evidence/3.12.md` | 12/12 gate tests; `renderCalls: 0`, `filesCreated: 0`; C-R12-3 named-host GPU/native capture parity `UNAVAILABLE` (`7.7`, headless pins 239/240/360/816 only); CPU p95 max 13.294 ms is `target-not-claim`; F-I3-1 resolved by `3.31`; F-I3-2 (`3.30`), F-I3-3 (`4.6.1`), F-I3-4 (`5.12`), F-I3-5 (`4.13`), `1.3.1`, `3.23`, `3.26`, `3.29` carried. |
| **I4** | `lowpoly-modler-5pss.7.5` | **`combined evidence record`** — Godot `TESTED Godot (headless SceneTree)`; Unity/Unreal `UNAVAILABLE`; GPU/editor gaps `UNAVAILABLE` | Godot `4.7.2.stable.official.ed1daf0bf` + `godot-cinematic-adapter@1` / `contract v1` on synthetic `project-d5-cinematic`; Unity/Unreal none; I0–I3 headless Node fixtures | `delivery-support-matrix.md`, `evidence/6.8.md`, `evidence/6.5.md`, `evidence/6.6.md`, `evidence/6.7.md`, `evidence/7.5.md` | This row is **not** a claim that the UNAVAILABLE items passed; see the explicit pending index below. Godot measured deviation: `0.0166667 m` / `0.8318038°` GLB keyframe quantization against D2 adaptive bake (recorded tolerance `0.02 m`, `1.0°`, `1e-4` scale); `K_intensity = 1` is an uncalibrated candidate. |

**Status promotion rules are unchanged from D8.** Godot stays `TESTED` for the
headless `SceneTree` scope in `evidence/6.5.md` only. Unity stays `UNAVAILABLE`
until `node scripts/unity-probe/unity-probe-runner.mjs --out <report.json>`
produces measured host/importer/render-pipeline versions, clean + 4 s reimport
sample errors and explicit unsupported capabilities (`evidence/6.6.md`). Unreal
stays `UNAVAILABLE` until a `status: PASS`, `hostVerified: true`, `exitCode: 0`
`probe-evidence.json` has non-null `measured.editorVersion` and
`measured.importerPath` plus passing Original/Retimed comparisons
(`evidence/6.7.md`). `-nographics` and `-NullRHI` cannot measure framing, so
neither host can reach PASS without a real viewport.

## Full 54-task status ledger

All 54 roadmap IDs from `dependencies.md` are listed below with exact bead IDs,
existing evidence files and the scoped claim. `bd` status is recorded in the
**Status** column (`closed` unless noted); a closed bead can legitimately carry
an `UNAVAILABLE` or `conditional` claim when its acceptance explicitly
separated host verification from headless/contract verification. Supplementary
follow-up evidence files are cited alongside the primary roadmap file.

| Gate | Bead | Status | Evidence file(s) | Scoped claim | Host / fixture and conditions |
| --- | --- | --- | --- | --- | --- |
| I1 | `lowpoly-modler-5pss.7.1` (I0) | closed | `evidence/7.1.md` | `TESTED headless` | Node/vitest; deterministic I0 dressed/plain fixture, 816/2040 clocks, legacy defaults; budgets unverified, occupancy `planned-target-not-measured`. |
| I1 | `lowpoly-modler-5pss.1.2` (M02) | closed | `evidence/1.2.md` | `TESTED headless` | Typed clip property lanes + deterministic scene sampling; 99 tests; no live viewport playback (`1.3.1`). |
| I1 | `lowpoly-modler-5pss.1.3` (M03) | closed | `evidence/1.3.md`, `evidence/1.15.md` | `TESTED headless` | Property curve authoring/render + mixed-registry readback F2 fix; live viewport overlay playback `UNAVAILABLE` (`1.3.1`). |
| I1 | `lowpoly-modler-5pss.3.1` (R01) | closed | `evidence/3.1.md` | `TESTED headless` | Typed light node persistence, legacy presentation preserved; 72 tests. |
| I1 | `lowpoly-modler-5pss.3.3` (R03) | closed | `evidence/3.3.md` | `TESTED headless` | Spot/point/area shading resolution, CPU/reference response; GPU shader pixel parity `UNAVAILABLE`. |
| I1 | `lowpoly-modler-5pss.3.2` (R02) | closed | `evidence/3.2.md` | `TESTED headless` | Animated lights, global illumination controls, world aims; 27 tests. |
| I1 | `lowpoly-modler-5pss.3.8` (R08) | closed | `evidence/3.8.md` | `TESTED headless` | Bounded spotlight shadow atlas + penumbra CPU/GLSL-mirror tests; GPU shadow-map parity `UNAVAILABLE`. |
| I1 | `lowpoly-modler-5pss.3.4` (R04) | closed | `evidence/3.4.md` | `TESTED headless` | Lamp UI/DSL authoring (`createLamp`, `attachLamp`), headless viewport consumption; 978 tests. |
| I1 | `lowpoly-modler-5pss.7.2` (I1) | closed | `evidence/7.2.md`, `evidence/7.6.md` | `conditional` (`TESTED headless` CPU-reference) | I1 gate on cloned I0 dressed + R04 spot + 9 per-relay rest-off materials; host/GPU pixel parity `UNAVAILABLE` (`7.7`). |
| I2 | `lowpoly-modler-5pss.1.1` (M01) | closed | `evidence/1.1.md` | `TESTED headless` | Per-clip clocks and rational output sampling; 108 tests. |
| I2 | `lowpoly-modler-5pss.1.8` (M08) | closed | `evidence/1.8.md` | `TESTED headless` | Editable Bézier routes + arc-length traversal; 44 tests; persistence/wiring in `1.17`. |
| I2 | `lowpoly-modler-5pss.1.4` (M04) | closed | `evidence/1.4.md`, `evidence/1.4.1.md` | `TESTED headless` | Pure remap planner + DSL pinned dry-run/apply; 126 + 16 tests; v45 collection time owners pending (`1.20`). |
| I2 | `lowpoly-modler-5pss.1.9` (M09) | closed | `evidence/1.9.md` | `TESTED headless` | Path/look-at/socket/surface constraint solver; 142 tests; persistence/wiring in `1.17`. |
| I2 | `lowpoly-modler-5pss.1.5` (M05) | closed | `evidence/1.5.md` | `TESTED headless` | Shot regions, track folders, grouped timeline editing; 424 vitest tests + Rust lib 364. |
| I2 | `lowpoly-modler-5pss.1.10` (M10) | closed | `evidence/1.10.md` | `TESTED headless` | Camera rigs and shot blends; 35 new rig tests (212 total); headless sampled-shot parity. |
| I2 | `lowpoly-modler-5pss.4.2` (A2) | closed | `evidence/4.2.md` | `TESTED headless` | Opt-in `sequence-director` across MCP/ACP; TS + Rust 89 tests; `FULL_TOOLS_LIST_WIRE_BYTES` re-pin pending (`4.11`). |
| I2 | `lowpoly-modler-5pss.4.1` (A1) | closed | `evidence/4.1.md` | `TESTED headless` | Typed cinematic bindings from node extras; 176 tests; I0 `modlerCinematic` extras. |
| I2 | `lowpoly-modler-5pss.4.3` (A3) | closed | `evidence/4.3.md` | `TESTED headless` | Bounded cinematic planner → preflighted native transactions; TS 24 + Rust 364; no arbitrary raw batches. |
| I2 | `lowpoly-modler-5pss.1.6` (M06) | closed | `evidence/1.6.md` | `TESTED headless` | Ordered animation layers + curve editing; 43 layer tests (649 subset); headless seek parity. |
| I2 | `lowpoly-modler-5pss.1.7` (M07) | closed | `evidence/1.7.md` | `TESTED headless` | Nested clips + deterministic sequence time mapping; 33 nested tests. |
| I2 | `lowpoly-modler-5pss.4.4` (A4) | closed | `evidence/4.4.md` | `TESTED headless` | Flight path, subject camera, `retime-sequence` recipes; 51 + 216 tests; F1 compensation documented in `7.3`. |
| I2 | `lowpoly-modler-5pss.4.6` (A6) | closed | `evidence/4.6.md` | `library-only` | `analyzeShotRange` framing/motion analysis, 26 tests; `shot-analysis` wire registration `UNAVAILABLE` (`4.6.1`). |
| I2 | `lowpoly-modler-5pss.1.11` (M11) | closed | `evidence/1.11.md` | `TESTED headless` | Deterministic motion discovery sequence + CPU benchmark; pixel output and desktop 60 Hz `UNAVAILABLE` (F1 time owners `1.20`, F2 near-plane `3.30`). |
| I2 | `lowpoly-modler-5pss.7.3` (I2) | closed | `evidence/7.3.md` | `conditional` (`TESTED headless`) | I2 gate on cloned I0 dressed + +4 s ripple @24/@60; F1 rig compensation, F2 `3.30`, `4.6.1`, desktop/60 Hz `UNAVAILABLE`. |
| I3 | `lowpoly-modler-5pss.3.5` (R05) | closed | `evidence/3.5.md`, `evidence/3.13.md`, `evidence/3.14.md` | `TESTED headless` | Illumination/tone/dither separation + persistence + authoring surface; GPU shader compile `UNAVAILABLE`. |
| I3 | `lowpoly-modler-5pss.3.6` (R06) | closed | `evidence/3.6.md`, `evidence/3.17.md` | `TESTED headless` | Deterministic dithered distance/height fog + format 39 wiring; 141 + 18 tests; GPU pixel parity `UNAVAILABLE`. |
| I3 | `lowpoly-modler-5pss.3.7` (R07) | closed | `evidence/3.7.md`, `evidence/3.20.md`, `evidence/3.21.md` | `TESTED headless` | Depth-clipped local fog banks/shafts + format 40 wiring/authoring; GPU depth/capture parity `UNAVAILABLE` (`3.29`). |
| I3 | `lowpoly-modler-5pss.3.10` (R10) | closed | `evidence/3.10.md`, `evidence/3.22.md`, `evidence/3.24.md` | `TESTED headless` | Seeded dust/particles CPU mirror + format 41 wiring/authoring; GPU depth FBO `UNAVAILABLE` (`3.23`). |
| I3 | `lowpoly-modler-5pss.3.9` (R09) | closed | `evidence/3.9.md`, `evidence/3.25.md` | `TESTED headless` | Contact shadows / SSAO-lite / vertex bake + format 42 composition fixes; GPU depth/normal targets `UNAVAILABLE` (`3.26`). |
| I3 | `lowpoly-modler-5pss.3.11` (R11) | closed | `evidence/3.11.md` | `conditional` (`TESTED headless` CPU mirror) | Art profiles + cross-host CPU perf gates (`ART_PROFILE_LIBRARY_VERSION = 1`); GPU shader compile, 16.7 ms @720p GPU and contact-AO/particle GPU depth `UNAVAILABLE`; panel/profile wiring `3.28` open. |
| I3 | `lowpoly-modler-5pss.5.1` (G1) | closed | `evidence/5.1.md` | `TESTED headless` | Posed surface/intersection evidence; 41 tests; repair B1 resolved. |
| I3 | `lowpoly-modler-5pss.5.2` (G2) | closed | `evidence/5.2.md` | `TESTED headless` | Fragile surface/UV/conflict detection; 45 + 100 tests. |
| I3 | `lowpoly-modler-5pss.5.3` (G3) | closed | `evidence/5.3.md` | `TESTED headless` | Scoped diagnostics in viewport/paged inspection; `posedCache` guard `5.12` open (F-I3-4). |
| I3 | `lowpoly-modler-5pss.5.4` (G4) | closed | `evidence/5.4.md` | `TESTED headless` | Curved armor + seam bindings to editable supports; 47 + 165 tests; commands `5.10` open. |
| I3 | `lowpoly-modler-5pss.5.6` (G6) | closed | `evidence/5.6.md` | `TESTED headless` | Editable industrial seams, radial fittings, service runs; 66 + 515 tests. |
| I3 | `lowpoly-modler-5pss.5.5` (G5) | closed | `evidence/5.5.md` | `TESTED headless` | Supported apertures + beveled lips; 20 + 148 tests; command `5.11` open. |
| I3 | `lowpoly-modler-5pss.5.7` (G7) | closed | `evidence/5.7.md` | `TESTED headless` | Seeded partial fractures, debris, corrosion masks; 22 + 488 tests. |
| I3 | `lowpoly-modler-5pss.5.8` (G8) | closed | `evidence/5.8.md` | `TESTED headless` | Camera-driven modeling on synthetic `surveyCorridor`, 317 tests; consumed by I3 cold-start repair. |
| I3 | `lowpoly-modler-5pss.3.12` (R12) | closed | `evidence/3.12.md`, `evidence/7.4.md` | `conditional` (`TESTED headless` CPU-reference) | Inspection flight + fog reveal on I0 dressed, 24 tests; C-R12-3 named-host GPU/native parity `UNAVAILABLE` (`7.7`); `1.3.1` live viewport `UNAVAILABLE`; headless pins 239/240/360/816. |
| I3 | `lowpoly-modler-5pss.4.7` (A7) | closed | `evidence/4.7.md` | `library-only` | Paged beat contact-sheet planning, 15 tests; 0 live renders/files; text manifest in I3. |
| I3 | `lowpoly-modler-5pss.4.8` (A8) | closed | `evidence/4.8.md` | `library-only` | Temporal visibility/exposure/dither continuity on synthetic RGBA arrays, 19 tests; `gpuPixelParity: 'UNAVAILABLE'`. |
| I3 | `lowpoly-modler-5pss.4.9` (A9) | closed | `evidence/4.9.md` | `library-only` | Shot finding routing (`proposal-only`), 18 tests; `appearanceMeasured: false`. |
| I3 | `lowpoly-modler-5pss.4.5` (A5) | closed | `evidence/4.5.md` | `TESTED headless` | Spotlight/material wake/relay flicker/atmosphere cues; 42 planner tests; `SPOTLIGHT_EVALUATION_REGISTRY` merged-registry caveat F-I3-1. |
| I3 | `lowpoly-modler-5pss.4.10` (A10) | closed | `evidence/4.10.md` | `TESTED headless` | Specialist discovery sequence, 11 TS + 89 Rust tests; isolated desktop run and GPU/engine pixel parity `UNAVAILABLE`. |
| I3 | `lowpoly-modler-5pss.7.4` (I3) | closed | `evidence/7.4.md` | `conditional` (`TESTED headless`) | I3 dressed dithered sequence + cold-start repair + per-effect rollback; cross-host quality, GPU frame budget and C-R12-3 `UNAVAILABLE` (`7.7`). |
| I4 | `lowpoly-modler-5pss.6.1` (D1) | closed | `evidence/6.1.md` | `pure planner` | `cinematic-delivery-manifest@1`, 24-feature ledger, required omissions block before writes; `playbackVerified: false`. |
| I4 | `lowpoly-modler-5pss.6.4` (D4) | closed | `evidence/6.4.md` | `pure planner` | `prefab-family-delivery@1`, shared assets/sockets/clips, estimated vs measured split; no engine prefab binary. |
| I4 | `lowpoly-modler-5pss.6.2` (D2) | closed | `evidence/6.2.md` | `pure planner` | `runtime-sequence-bake@1`, adaptive TRS + half-open events, native-vs-bake parity; not an engine sample. |
| I4 | `lowpoly-modler-5pss.6.3` (D3) | closed | `evidence/6.3.md` | `pure planner` | `shot-camera-light-export@1`, sidecars + `lightingLimitations.ts` pairing, `calibrationStatus: 'unverified'`; not host playback. |
| I4 | `lowpoly-modler-5pss.6.6` (D6) | closed | `evidence/6.6.md` | `UNAVAILABLE` (Unity host) / `contract-only` | Candidate `2022.3.67f2` + `com.unity.cloud.gltfast@6.18.0`, 10 contract tests; no licensed editor or C# compiler, `ranImport: false`, `contractClaim: NONE`. |
| I4 | `lowpoly-modler-5pss.6.5` (D5) | closed | `evidence/6.5.md` | `TESTED Godot (headless SceneTree)` | Godot `4.7.2.stable.official.ed1daf0bf`, `godot-cinematic-adapter@1`, synthetic `project-d5-cinematic` clean/replay/+96-frame reimport; GPU pixels, `K` calibration, area lights, skinned cinematic rigs `UNAVAILABLE`. |
| I4 | `lowpoly-modler-5pss.6.7` (D7) | closed | `evidence/6.7.md` | `UNAVAILABLE` (Unreal host) / `contract-only` | 28 contract tests; no `UnrealEditor-Cmd`, `hostVerified: false`, `comparison.status: 'UNVERIFIED'`; `-NullRHI` excludes framing. |
| I4 | `lowpoly-modler-5pss.6.8` (D8) | closed | `evidence/6.8.md`, `delivery-support-matrix.md` | `combined evidence record` | Version pins, per-target matrix, 42-row feature matrix, repeatable delivery recipe; checker `scripts/delivery-check/check-support-matrix.mjs` PASS, 14 tests. |
| I4 | `lowpoly-modler-5pss.7.5` (I4) | in_progress | `evidence/7.5.md` | `combined evidence record` | This index; no new host probe, no artist scene work; bead left in progress for coordinator verification/close. |

## Explicit UNAVAILABLE / pending index

These items are **not passing**. Each row names the owning bead, the exact
reason it is unavailable and the evidence file that withholds the claim. No
unit test, CPU mirror, sidecar or contract suite promotes any of them.

| Pending item | Bead | Status | Required probe / condition | Evidence |
| --- | --- | --- | --- | --- |
| Named-host GPU/native capture parity for R12/I3 dressed sequence (C-R12-3: enabled/disabled differencing vs pins 239/240/360/816) | `lowpoly-modler-5pss.7.7` | `UNAVAILABLE` (open) | Named host GPU + native capture executing the enabled/disabled differencing; headless `DocumentScene` pins are the half already published. Blocks dressed-sequence cross-host quality claims. | `evidence/7.4.md`, `evidence/3.12.md` |
| Raw GPU frame budget: 16.7 ms @1280×720, p95 33.4 ms, missed frames, draw calls, GPU/CPU effect deltas | `lowpoly-modler-5pss.7.1` (budget pin), `lowpoly-modler-5pss.3.11` (perf gate) | `UNAVAILABLE` (`target-not-claim`) | Pinned hardware, build, backend, quality, resolution, warmup, sample size, small+dense workloads and a real WebGL/RAF clock. CPU p95 13.294 ms in `7.4` is a CPU/headless cost, not a 60 Hz frame measurement. | `evidence/7.1.md`, `evidence/3.11.md`, `evidence/7.4.md` |
| Live viewport property-overlay playback (C-R12-2) | `lowpoly-modler-5pss.1.3.1` | `UNAVAILABLE` (open) | Live editor samples clip property overlays into the viewport and inspector; headless `DocumentScene` sync/applyPose substitutes today. | `evidence/1.3.md`, `evidence/3.12.md`, `evidence/7.4.md` |
| Particle GPU depth target + capture parity (half-res opaque depth FBO) | `lowpoly-modler-5pss.3.23` | `UNAVAILABLE` (open) | GPU depth FBO in the capture/viewport host; CPU raycast provider only. | `evidence/3.10.md`, `evidence/3.22.md`, `evidence/7.4.md` |
| Contact-AO GPU depth/normal targets + shader parity | `lowpoly-modler-5pss.3.26` | `UNAVAILABLE` (open) | GPU depth/normal targets and shader consumption; CPU screen-tier field reference only (`8.691 ms` median / `13.294 ms` p95 @96×54 is not GPU). | `evidence/3.9.md`, `evidence/3.11.md`, `evidence/3.25.md`, `evidence/7.4.md` |
| Sky background pass (`orderedFogBackground` consumer in clear-color hosts) | `lowpoly-modler-5pss.3.29` | `UNAVAILABLE` (open) | Per-pixel ordered sky fog consumer; flat `setClearColor` supports `backgroundPolicy: 'clear'` only. | `evidence/3.12.md`, `evidence/7.4.md` |
| `deriveSceneClipRange` near/far for subject-relative camera rigs (I3 note "4.30") | `lowpoly-modler-5pss.3.30` | `UNAVAILABLE` (open) | Subject-relevant near/far or rig metadata; measured `near 150.178 m` vs `rig-i3-pullback` aim distance `19.391 m` → 68 `depth-unavailable` findings and A6 `fail`. | `evidence/7.3.md`, `evidence/7.4.md` |
| `shot-analysis` wire registration end-to-end (A6 phase 2) | `lowpoly-modler-5pss.4.6.1` | `UNAVAILABLE` (open) | `INSPECTION_QUERY_ALLOWED_FIELDS['shot-analysis']` registered across `editDsl`, `liveEditorApi`, schema and Rust intent counts. A6/A7/A8/A9 are `library-only` today. | `evidence/4.6.md`, `evidence/7.3.md`, `evidence/7.4.md` |
| Unity licensed host import/replay/reimport | `lowpoly-modler-5pss.6.6` | `UNAVAILABLE` | `node scripts/unity-probe/unity-probe-runner.mjs --out <report.json>` with licensed `2022.3.67f2` + `com.unity.cloud.gltfast@6.18.0`, measured versions, clean + 4 s reimport sample errors; `-nographics` cannot measure framing. | `evidence/6.6.md`, `delivery-support-matrix.md` |
| Unreal licensed host import/Sequencer reconstruction | `lowpoly-modler-5pss.6.7` | `UNAVAILABLE` | `node scripts/unreal-probe/runner.mjs` with `status: PASS`, `hostVerified: true`, `exitCode: 0`, non-null `measured.editorVersion`/`measured.importerPath`; `-NullRHI` excludes viewport framing. | `evidence/6.7.md`, `delivery-support-matrix.md` |
| Godot GPU pixels, shader/bloom/dither/fog output, `K_intensity` calibration, area lights, cinematic skinned rigs | `lowpoly-modler-5pss.6.5` | `UNAVAILABLE` | Real Godot render viewport + calibration probe; the otherwise tested headless `SceneTree` reads live object properties only, `area-panel` is a negative control and D5 fixture is rigid. | `evidence/6.5.md`, `evidence/6.3.md`, `delivery-support-matrix.md` |
| `FULL_TOOLS_LIST_WIRE_BYTES` re-pin and final catalog/schema count reconciliation | `lowpoly-modler-5pss.4.11` | `UNAVAILABLE` (open) | After schema-touching beads stabilize: measure cargo-built `tools/list` wire bytes env-unset, re-pin `src-tauri/crates/modler-mcp/src/lib.rs:247`, rerun full stdio env-unset suite. | `evidence/4.2.md`, `bd show lowpoly-modler-5pss.4.11` |
| Other open follow-ups carried as limitations (not release blockers for the headless editor qualification) | `1.20`, `5.12`, `4.13`, `3.28`, `5.10`, `5.11`, `5.9` | `UNAVAILABLE` / open | Named in `evidence/7.4.md` Findings F-I3-1…F-I3-5 and the individual workstream evidence files; consumed with explicit compensation or proposal-only routing. | `evidence/7.4.md`, `evidence/7.3.md` |

## Source preservation statement

- **33 initial untracked files were preserved.** At the start of the cinematic
  roadmap the working tree contained 33 initial untracked files (artist PNGs,
  `example/First Contact*.gif`, `docs/planning/yaoguang/`, planning docs and
  related local work). No implementation bead deleted, overwrote, staged or
  committed those artist or user files; they remain outside every owned-file
  list. No git operations were performed by this I4 bead.
- **Synthetic fixtures only.** Every qualification uses deterministic generated
  documents: `createCinematicFixtureDocument('dressed' | 'plain')`
  (`evidence/7.1.md`), `createSurveyCorridorFixture('repaired' | 'suspect')`
  (`evidence/5.8.md`, `7.4.md`), `buildSyntheticFixture()`
  (`scripts/godot-roundtrip/cinematic-adapter.mjs`, `evidence/6.5.md`), and
  isolated synthetic RGBA arrays (`evidence/4.8.md`). Fixtures are deep-cloned
  in-test; the seed document and its original IDs are asserted byte-unchanged.
- **No artist scene edits, live captures, renders, snapshots or exports.**
  I1/I2/I3 suites assert `renderCalls: 0`, `filesCreated: 0`,
  `a7Dispatch.renderCallsIssued: 0`; A7 emits text manifests only. User-facing
  contact sheets, snapshots and renders require an explicit request per
  `integration.md` failure handling and the workspace workflow rules. The
  Godot D5 probe runs in a disposable temporary stage with synthetic GLB and
  sidecars; it never exports an editor project.
- **Artifact determinism.** Archive writes pin a fixed local ZIP `mtime`
  (`new Date(1980, 0, 1, 0, 0, 0)` in `encodeProjectArchiveFromManifest`) so
  `encodeProjectArchive → decodeProjectArchive` is `toEqual` with byte-identical
  re-encode and stable cue digest `574383fe908c033a` (I3).

## Author recovery and rollback

| Situation | Recovery procedure | Verified evidence |
| --- | --- | --- |
| One effect breaks a dressed look (fog, local banks, particles, AO, tone or spot) | Disable the failing presentation lane via `patchProjectPresentation({orderedFog:null, localFogVolumes:null, seededParticles:null, contactAO:null, cinematicTone:null})` plus `patch-lamp {enabled:false}`. All `uOrderedFogActive`/`uLocalFogActive`/`uCinematicActive`/`uTypedParams[0].x` become `0` while parts, groups, materials, lights, `aimTargetNodeId`, property tracks, cuts, markers and camera rigs stay deep-equal. Two undos restore the exact qualified document. This is a **per-effect profile bypass**, not a document erase. | `evidence/7.4.md` §Rollback |
| Whole profile must come off | `applyArtProfileInverse(profileDocument, profilePlan)` returns `presentation === undefined` with `validateProjectDocument = []` and leaves authored lamp/lanes untouched. | `evidence/7.4.md`, `evidence/3.11.md` |
| A specialist recipe or retime misbehaves | Every accepted cinematic transaction is **one native preflighted batch = one undo step**. `undo()`/`redo()` restores exact pre/post document bytes; stale plans trigger fresh inspection (`stale-revision`), aborts produce zero findings and zero writes. A4 `retime-sequence` is one undo; the M11 F1 `modify-camera-rig` compensation is a separate one-undo batch. | `evidence/4.3.md`, `evidence/4.10.md`, `evidence/7.3.md` |
| Need byte-stable archive comparison | Re-encode with the deterministic `1980-01-01` ZIP mtime; compare document `toEqual`, re-encoded archive bytes and cue digest. Never replay stale IDs after a revision change. | `evidence/7.2.md`, `evidence/7.3.md`, `evidence/7.4.md` |
| Unsupported required delivery feature (area light, fog/dither under plain GLB, uncalibrated intensity, shear/cycle, unqualified LOD, budget failure) | Preflight with `assertCinematicDeliveryReady`, `assertRuntimeBakeReady`, `assertShotCameraLightExportReady`, `assertPrefabFamilyDeliveryReady` **before** writing; required omissions throw before any file is written. Relax the requirement to visible `losses[]`, switch to `GODOT_CINEMATIC_SHOT_PROFILE` for sidecar-order coverage (no GPU shader claim), or author a punctual emitter explicitly. Never enable `downgradedToPoint: true`; never substitute estimates for measured-only budgets. | `delivery-support-matrix.md` §§1, 7, `evidence/6.8.md` |
| Package rebuild / failed host import | Rebuild all stages from one pinned `sourceFingerprint` into a fresh disposable stage; a +4 s retime must be replanned D1–D4 and re-exported as a complete GLB + sidecar unit. Keep the previous successful package until every gate passes; D4 `integrity.writesAttempted: false`, `sourcesMutated: false`, `previousOutputsIntact: true`. Failure ⇒ discard stage only. | `delivery-support-matrix.md` §7 |
| Capability or role rollback | Discover advertised capabilities first; disable the failing opt-in role/capability rather than deleting authored fields. `generate-surface-details` stays `available: false` (`operation-unavailable`); read-only diagnostics and existing writer roles continue to work. | `evidence/4.2.md`, `evidence/4.10.md`, `evidence/7.4.md` |

## Teach the cinematic workflow — one consistent example

The example below follows **one** synthetic subject end to end: the I0 dressed
`grp-craft` flying toward the ~250 m machine `cin-machine-hull`, with pod
socket `(62, 34.8, 164.5)` at rest, the two same-albedo panels
`cin-panel-flat`/`cin-panel-angled`, stepped bow `cin-stepped-bow-step-04`,
nine per-relay materials `mat-relay-amber-01..09`, dormant eye `mat-eye-core`,
foreground `cin-foreground-main` and local mist `i3-mist-near`. Storyboard
clock: 34 s at 24 fps = 816 half-open samples (`cin-sample-00000@24fps` …
`cin-sample-00815@24fps`) plus independent terminal frame 816; 60 fps = 2040
samples plus terminal frame 2040 (`evidence/7.1.md`).

1. **Storyboard → fixture (I0, `7.1`).** Generate
   `createCinematicFixtureDocument('dressed')` and pin the nine beats at
   0, 3, 6, 10, 15, 19, 22, 25, 31 s. Treat `occupancyTargets[]` as
   `planned-target-not-measured`; do not claim visibility from planning targets.
   Keep plain variant for effect isolation and preserve legacy defaults
   (`ditheredLighting: true`, `presentation` absent).
2. **Animated blockout (A4/M10, `4.4`, `1.10`, `7.3`, `7.4`).** Author the
   `grp-craft` flight via `create-flight-path` (or the I0/I1 transform-keyed
   clip) with the nose facing `+Z` toward the machine and engines aft during
   powered travel. Add saved cameras (`shot-wide`, `shot-side-entry`,
   `shot-chase`, `shot-scan`, `shot-relay`, `shot-eye`, `shot-pullback`) and M05
   cut markers at `0, 72, 144, 240, 456, 528, 600, 744` @24 fps. Bind
   `rig-i2-chase`/`rig-i2-scan`/`rig-i2-pullback` with `bind-camera-to-subject`.
3. **Lighting test before detail (R01–R08, A5, `7.2`, `7.6`).** Create
   `lamp-survey-spot-i1` at the pod-lens rest socket and `attachLamp` to
   `grp-craft-pod` world-preserving; key spot `intensity` 0 at frames 0/239 →
   3 at 240 → 3 at 816 so pre-beam contribution is exactly 0. Key
   `mat-eye-core` black through 527 → faint blue `[0.04,0.18,0.55]` · 0.9 @600
   → pulse 1.15 @624 → hold 1.0 @660/816. Key nine `mat-relay-amber-01..09`
   `emissiveStrength` lanes starting at `456 + 6(i−1)` with a 0.15 flicker at
   `start+2` and hold 1 through 815/816. Check flat vs angled panel relief
   (CPU reference 6.17× in I1, 1.2231× in I3), `cin-stepped-bow-step-04`
   occlusion, and seek parity before adding atmosphere. Host-rendered beam and
   shadow-map pixels remain `UNAVAILABLE` (`7.7`).
4. **Camera-visible detail and ordered atmosphere (G3→A9→geometry, R11,
   `7.4`, `5.8`).** Apply `planArtProfile(doc, 'retro-industrial')` (4 levels,
   4×4 Bayer tile, `cellPx 2`, `orderedStrength 0.9`, 5 tone bands, bake-only
   contact AO), rescale distances to the ~250 m fixture, key `fogDensity` 0
   through 239 → 0.005 at 600/816, and place `i3-mist-near` so
   `cin-foreground-main` separates from the hull. Dress G8
   `surveyCorridor` ('repaired'). For the intentional clipped strip, locate
   `survey-lamp-strip` with G3/G2 (`0.6829 px` at `station-01`, penetration),
   route via A9 `conform-supported-detail` (`proposal-only`, seed
   `1713607304`), then apply the geometry 2-command one-undo repair →
   `2.7302 px`, 0 penetration; darkness @239 and relief @240 stay intact.
   Pass `{cache: null, posedCache: null}` until `5.12` lands.
5. **Timing polish (I2/`7.3`, M04 F1 compensation).** Apply A4
   `retime-sequence` `insert-gap` at 15 s (`atFrame 360 @24` / `900 @60`),
   `durationDeltaSeconds: 4`, `rippleScope: 'selected'`, protecting
   `property:material:mat-nav-red:emissiveStrength` and `marker:cue-nav-check`.
   `[10,15) → [10,19)`; amber begins 19→23 s, eye 22→26 s, final hold
   31–34→35–38 s, total 816→912 @24 (+96) and 2040→2280 @60 (+240).
   Because v45 rig/route/constraint collections are not M04 time owners yet
   (`1.20`), follow with the explicit `modify-camera-rig` compensation batch
   (`rig-i2-scan` 240–456 → 240–552 @24, `rig-i2-pullback` 600–744 → 696–840;
   ×2.5 @60) and verify one undo/redo plus byte-stable archive round-trip.
6. **Review with honest coverage (A6–A9, `7.4`, `4.6.1` pending).** Call
   `analyzeShotRange`, `planBeatContactSheets`, `analyzeVisualReviewEvidence`
   and `routeCinematicFindings` as `library-only` paths. Publish
   scheduled/inspected/omitted/unavailable counts and never turn 68
   `depth-unavailable` findings (`3.30`) or `offscreen-zero-silhouette`
   unknowns into a pass; A8 synthetic Bayer tiles give `meanRawDelta 0.15`,
   `meanTileDelta 0` (`stable-dither-pattern`) on data-only frames. Keep
   `renderCalls: 0` / `filesCreated: 0` unless an image review is explicitly
   requested. Same-host direct vs reversed-order sequential vs archive seek
   parity at 10 pins + 32 random seeks is bit-for-bit equal; cross-host quality
   waits on `7.7`.
7. **Engine handoff probe (D1–D8, `delivery-support-matrix.md`, `6.5`).**
   Pin the source fingerprint; run `planCinematicDelivery` +
   `assertCinematicDeliveryReady`, then D2/D3/D4 planners and
   `exportProjectGlb` into a disposable landed stage. Translate landed
   destinations to the five `godot-cinematic-adapter@1` stage files using
   `delivery-support-matrix.md` §3a (`cinematic-manifest.json` →
   `cinematic/manifest.json`; D2/D3 verbatim/consolidated;
   `prefabs/prefab-families.json` + per-family → `cinematic/prefab-family.json`
   with top-level `instances`; `models/model.glb` → `fixture.glb`). Reproduce
   the tested synthetic probe:
   ```bash
   node --import tsx scripts/godot-roundtrip/cinematic-adapter.mjs --out <report.json>
   ```
   Godot `4.7.2.stable.official.ed1daf0bf` with `--headless --editor --import`
   + `--headless --script cinematic-probe.gd` measured framing
   `1.947e-5 px` clean / `1.441e-5 px` retimed, aim `1.207e-6°`, event
   timing/order `0`, cut selection `0` failures, with recorded GLB keyframe
   quantization `0.0166667 m` / `0.8318038°`. Real landed packages are probed
   by injecting the translated stage into `runCinematicAdapter` (there is no
   `--fixture` CLI option). GPU pixels, `K` calibration, area lights, Unity
   and Unreal remain `UNAVAILABLE` — never report them as passing.

## Validation

```bash
node scripts/evidence-check/check-release-index.mjs
npx vitest run scripts/evidence-check/check-release-index.test.mjs
node scripts/delivery-check/check-support-matrix.mjs
```

The release-index checker verifies all 54 roadmap IDs from `dependencies.md`
appear in the ledger with existing evidence files and allowed scoped claims,
that gate rows I0–I4 and every named `UNAVAILABLE` item are present, and that
no `TESTED` host claim cites a missing or non-host evidence file. Full
verification results and bd status counts are recorded in
[`evidence/7.5.md`](evidence/7.5.md).
