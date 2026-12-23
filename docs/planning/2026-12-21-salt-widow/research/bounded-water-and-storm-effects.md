# Bounded water and storm effects: design study

## Decision

Keep water and storm emissions as separate increments. The first water prototype should use a fixed-boundary surface with a deterministic height function; do not key 60 independently moving sections as the long-term representation. Keep foam attached to the surface sampler and let emission effects use their own seeded event stream. Do not build a general particle engine as part of water.

This recommendation is architectural, not a claim that water deformation is faster in the viewport. B2's generated CPU fallback measures `DocumentScene.applyPose` only. The headless WebGL run could not start because the sandbox denied Vite's localhost bind. Render cadence and submission cost therefore remain unknown.

## Current and proposed cost evidence

The source session reported a 60-section water surface and 30 foam parts inside a 155-part scene. It did not record key count, frame timing or render submissions. B2 used generated public fixtures and 30 warmups plus 300 CPU update samples per variant on Darwin arm64 / Node 26. The captured medians were:

| Generated variant | Parts | Tracks | Keys | Pose update median | p95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Static baseline | 18 | 0 | 0 | 0.0027 ms | 0.0055 ms |
| Normal playback | 18 | 3 | 15 | 0.0125 ms | 0.0262 ms |
| Waves only | 144 | 64 | 320 | 0.0813 ms | 0.1022 ms |
| Particles only | 144 | 48 | 240 | 0.0550 ms | 0.0899 ms |
| Sails only | 144 | 32 | 160 | 0.0436 ms | 0.0519 ms |
| All lanes | 144 | 144 | 720 | 0.1334 ms | 0.1781 ms |
| High key count | 18 | 18 | 4,320 | 0.0165 ms | 0.0185 ms |

These are synthetic pose-update costs, not full frame costs. The parts are box fixtures, the emitted particles are transform lanes rather than effects, and no deformation, transparency, shadows or water shader is measured. Draw calls, triangles, completed-render cadence, authoring cost and retained memory remain unavailable. The CPU results are recorded in `evidence/lowpoly-modler-f9o3.5/viewport-storm-cpu-fallback.json`.

| Cost dimension | Current keyed-section model | Proposed fixed-boundary field | Evidence status |
| --- | --- | --- | --- |
| Per-frame CPU | At least 60 section pose lanes plus 30 foam transforms are candidates for evaluation; B2's 64 moving lanes measured 0.0813 ms p50 and 0.1022 ms p95 for pose application. | Evaluate the shared height/normal field for surface vertices and attached foam samples. Cost is O(surface samples + foam records), plus deformation upload; B2 did not measure that path. | No matched 60-section renderer baseline; B2 figures are only a nearby synthetic CPU reference. |
| Retained memory | Ordinary tracks and pose keys grow as `sum(keys across 60 sections) + foam keys/events`; source key count and archive bytes were not captured. | One rest mesh plus bounded wave/event parameters; memory grows with vertex count and bounded event count, not clip key count. Exact bytes depend on vertex format and implementation. | Neither archive size nor GPU buffer size measured. |
| Authoring | Section motion can require independent track/key edits; actual authored key count and command count are unknown. | Author boundary, wave, damping and impact parameters once; foam/event seeds and event records remain separate. This is an expected authoring reduction, not measured evidence. | No paired authoring trial. |

The equations above are design complexity estimates only. Do not convert them into speed or memory claims until a paired generated 60-section/30-foam scene records track/key counts, archive bytes, pose-update samples, renderer submissions and viewport cadence on one labeled host.

## Proposed contracts

### Water surface

- Represent one bounded surface with stable rest vertices, a fixed perimeter and an authored extent. Displacement must be exactly zero at the rim at every time, including fractional frame samples and the loop seam.
- Share one pure sampler for height and normal. Bow, stern, port and starboard evaluation must query the same field at the same time. Normalize the analytic or finite-difference normal before returning it.
- Use a seeded sum of bounded, phase-stable waves. Time derives from clip frame, not wall-clock time. A looped clip uses periodic phase terms so seeking, playback and export evaluate the same surface.
- Keep the hull, keel and plinth as ordinary static geometry. Water surface generation clips or rejects all vertices below the configured waterline; test that no water geometry enters the plinth volume.
- Apply damping only to transient impact amplitude. Damping approaches zero with a documented bounded envelope and does not alter the fixed rim or seeded base waves.
- Compute impact timing from explicit event frames and authored positions. Do not derive event identity from current particle position or frame history.

### Foam, rain, smoke and spray

- Keep event definitions independent from water deformation. Each event stores a stable seed, start frame, duration, origin, count and bounded motion parameters.
- Derive each particle transform directly from `(seed, eventId, clipFrame, particleIndex)`. Resetting the seed and frame must reproduce byte-equivalent transforms. No mutable random stream, wall clock or prior-frame accumulator.
- Foam that follows water uses the shared surface height and normal sampler. Rain, smoke and spray do not depend on a general purpose particle runtime for the first increment.
- Start with one deterministic event type, likely bow spray, then add foam, rain and smoke as separately benchmarked toggles. All effects remain optional lanes and can be disabled independently.
- Report geometry and instance counts, authored event count, key count, measured update time and renderer submissions separately. Never infer GPU cost from CPU timings.

## Validation matrix

1. **Fixed rim:** sample every boundary vertex at clip start, end, fractional frames and random deterministic frames; displacement remains zero within 1e-7 model units.
2. **Seam:** for every looped clip verify height, normal and each effect transform at frame 0 and end frame; also test samples just before and after wrap.
3. **Frame seeking:** evaluate frames in ascending, descending and shuffled order and compare exactly within the numeric tolerance. No previous-frame state is allowed.
4. **Render-path parity:** compare editor viewport and export-side sampling inputs for height/normal and seeded effect transforms. Mark GPU render parity unavailable unless both paths can be independently measured.
5. **Plinth exclusion:** use closed meshes and test all displaced vertices and bounds against the plinth volume; reject fixture candidates that penetrate it.
6. **Seed repeatability:** same seed/event/frame produces identical transforms; a different seed changes at least one emitted transform; toggling one effect leaves all other lanes unchanged.
7. **Scale:** exercise 60 water sections and 30 foam records, then 240 sections and 120 foam records. Compare static, keyed-section baseline, fixed-surface water and each effect lane on the same host, camera, clip duration and warmup.

## Increments and stop criteria

1. Build the pure fixed-boundary sampler and tests. Do not add a renderer path until seam, frame-seek and plinth tests pass.
2. Add editor-only water deformation with a small generated fixture. Measure CPU update cost and WebGL completed-frame cadence separately.
3. Add foam as deterministic instances using the shared sampler, keeping it an opt-in toggle.
4. Add one seeded bow-spray event. Reuse that event contract for rain, smoke and later spray work only after the separate design passes the same deterministic checks.

Stop if the fixed rim cannot remain stable under fractional sampling, if viewport and export-side math diverge, if any seed or evaluation depends on frame history, or if the generated 240-section workload causes a material regression against keyed sections without a measurable authoring or memory gain. Do not proceed to rain/smoke while renderer evidence is unavailable; first obtain a labeled host run with the same settings and paired static baseline.
