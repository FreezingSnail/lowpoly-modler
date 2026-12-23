# Implementation sequence

## Acceptance checklist

Use Beads epic `lowpoly-modler-f9o3` for assignments, progress and completion. This checklist is a fixed index of the delivery contracts. Each row maps to one step. The [design](../design/detailed-design.md) owns the technical rules.

| Step | Bead | Deliverable | Priority | Requires |
| --- | --- | --- | --- | --- |
| A1 | `lowpoly-modler-f9o3.1` | Repeat selected closed node tracks into a new native clip | P0 | Independent |
| A2 | `lowpoly-modler-f9o3.2` | Support varied four-cycle animation in one bounded transaction | P0 | A1 |
| A3 | `lowpoly-modler-f9o3.3` | Expose clip reuse through Animate and bounded track discovery | P1 | A2 |
| B1 | `lowpoly-modler-f9o3.4` | Measure live playback cadence from completed viewport frames | P1 | Independent |
| B2 | `lowpoly-modler-f9o3.5` | Add a reproducible storm workload to the viewport benchmark | P1 | B1 |
| C1 | `lowpoly-modler-f9o3.6` | Remap solid palettes atomically without sending face IDs | P1 | Independent |
| C2 | `lowpoly-modler-f9o3.7` | Add relative brightness controls backed by palette remapping | P2 | C1 |
| D1 | `lowpoly-modler-f9o3.8` | Publish a repeatable native authoring comparison and agent examples | P2 | A3, B2, C2 |

Start with A1. B1 and C1 are independent, but all three may touch shared declarations, parser, planner or generated catalogs. Integrate shared-surface edits serially and regenerate artifacts against the latest tree. Add tests in the same change as behavior. Use isolated fixtures throughout. No routine renders or file exports against an open user project.

```mermaid
flowchart LR
  A1 --> A2 --> A3 --> D1
  B1 --> B2 --> D1
  C1 --> C2 --> D1
```

## A1. Repeat selected closed node tracks into a new native clip

**Objective and implementation.** Implement a pure immutable copy in animationEdits and a version-1 repeat-node-tracks command through the existing planner. Target a new clip created earlier in the same transaction. Support one group of 1–32 nodes per command, count before expansion, write ordinary tracks in one pass and leave unrelated lanes untouched.

**Start with tests.** Start with animationFixtures and a failing two-cycle pose parity test including omitted scale, rest start, held end, quaternion sign and mismatched seam. Test duplicate IDs, occupied target, unsafe range, per-command caps, late failure and a no-mutation preflight. Update declarations, parser, generated artifacts, applicable role gates and catalog checks with the new operation.

**Integration.** This can begin independently. Use animationPose, animationEdits, the live planner, schema generator and specialist command matrix. Share seam resolution with the existing evaluator.

**Demo and acceptance.** Run one native batch with create-clip and repeat-node-tracks on a deterministic assembly. Scrub across the seam and undo. Source, markers and cameras stay unchanged. Verify redo and archive round trip.

## A2. Support varied four-cycle animation in one bounded transaction

**Objective and implementation.** Compose disjoint track selections across chunks, enforce cumulative accounting and append explicit exception keys using normal set-key rules. Make preflight, compact receipt and journal fallback usable for large edits. Add the synthetic 129-track replay and a compact recipe.

**Start with tests.** Test a 3,437-key source, four partitions, 217 exception poses and a separate 161-key camera. Compare sorted source-derived and exception poses against an independently built explicit baseline, including boundaries and fractional samples. Fail the last chunk, repeat a node, exceed the aggregate budget, send a stale pin and simulate a lost reply. Check roles and tool discovery.

**Integration.** Build on A1. Extend editBatchTransaction and editPreflight coverage. Use the [timing profile](../research/timing-profile.json). Preserve legacy operation budgets. The generated-component receipt flow is a separate initiative.

**Demo and acceptance.** Demonstrate the 120-to-480-frame variation with 222 model commands in four chunks, a single revision and Undo, 13,219 stored model keys, and no edit to the original. Attach the independent camera and confirm 480-sample evaluation. Record command bytes, complete request bytes, time and memory on a named host.

## A3. Expose clip reuse through Animate and bounded track discovery

**Objective and implementation.** Add a paged track inventory with node ids, key counts and closure. Use it for a repeat action in Animate with source, new target, selected nodes, cycles and counts. Share the planner and offer clear errors for oversized or open selections. Include a matching compact MCP example with independent actor roles.

**Start with tests.** Test no per-face or per-key discovery, pinned cursor continuation, invalidation, cancel, keyboard controls, visible excluded lanes, over-limit refusal and parity between UI and DSL. Verify schema, docs and host compatibility.

**Integration.** Build on A2. Reuse animationTimelineController, AnimationTimeline and the A1 planner. Use existing cursor rejection and compact profiles. Keep model and camera role grants separate.

**Demo and acceptance.** Choose a short closed clip, preview four cycles and commit once. The selection exposes skipped lanes and copies no camera. One undo removes the new clip. Reproduce via a bounded MCP inspection and apply.

## B1. Measure live playback cadence from completed viewport frames

**Objective and implementation.** Extend the existing frame-receipt path with a bounded monotonic playback window, exposed through an opt-in viewport-stats query field. Reuse the last-frame classification and collect only live playback. Return an explicit insufficient or unavailable state and preserve the default response.

**Start with tests.** Test synthetic intervals, stalls, repeat wrap, pause, seek, background, context loss/restoration, clip/revision/generation and viewport size changes. Verify no redraw, no archive change, no mutation, bounded memory and an unchanged legacy query. Test schema and both MCP profiles.

**Integration.** This can begin independently. Wire the existing renderer completion receipt through the viewport observation and classifyViewportStats. Use the host playback lifecycle instead of inferring new sessions from frame deltas.

**Demo and acceptance.** Play a fixture and read interval percentiles and submission counts via inspect_scene. Pause or switch projects and show that stale evidence cannot be reported as current. Report timestamp precision and actual sample span.

## B2. Add a reproducible storm workload to the viewport benchmark

**Objective and implementation.** Extend the existing viewport benchmark with public deterministic fixtures for normal playback, many independently moving parts and a high key count. Add one-at-a-time toggles for waves, particles and sail tracks with equivalent cameras and duration. Use a static comparison and an active playback control.

**Start with tests.** Start with deterministic report and incomplete-host tests. Record per-run provenance, completed frame cadence, calls, triangles and instrumentation overhead. Run the existing flow with fixed warm-up and settings. Separate software and hardware results. Do not attribute timing to GPU without a timer.

**Integration.** Build on B1. Use test/desktop/dom/viewport-performance-flow.mjs and denseSceneProfile. Preserve previous benchmark behavior. This step can use existing explicit poses without A2.

**Demo and acceptance.** Produce a comparable report from a labeled host for baseline and each variant. Include unavailable measurements and a reproduction command. Recommend a specific follow-up only when supported by the evidence.

## C1. Remap solid palettes atomically without sending face IDs

**Objective and implementation.** Add bounded original-color inventory and a simultaneous remap-solid-palette operation for disjoint part selections. Preserve locks, material overrides, alpha, UVs, texture pixels, relief and unrelated parts. Reuse selector resolution and existing surface analysis. Include executable documentation and generated contracts.

**Start with tests.** Test identity, A-to-B plus B-to-C, duplicate keys, mixed material and mapped skips, hidden/locked behavior, stale cursor, oversized selection, multi-chunk rollback and exact undo. Check local and MCP paths and preserve default inspection output.

**Integration.** This can begin independently. Reuse surface-analysis, resolveSelectorCapped and bulk color validation. Select per-part ranges, validate original eligibility and preserve mapped pages without calling fill on them.

**Demo and acceptance.** Change 4,360 of 5,141 synthetic canvas faces across 11 parts using 48 source mappings with no client face enumeration. Verify all 781 protected faces, camera tracks and paint hashes. Report payload deltas.

## C2. Add relative brightness controls backed by palette remapping

**Objective and implementation.** Use the palette planner for gain and offset in the editor and an agent recipe. Let the user choose swatches and display affected and protected counts before commit. Evaluate the candidate from the original palette on every adjustment.

**Start with tests.** Test byte rounding, clamping, achromatic colors, protected trim, cancel and selection invalidation. Compare recipe and UI output with the same source and options. Verify no edits on a no-op.

**Integration.** Build on C1. Use the C1 planner for both editor gestures and the agent recipe. Preserve stable swatch selections and disjoint face windows.

**Demo and acceptance.** Lighten both sides of a cloth fixture while preserving hue differences, rope, wood, lighting and animation. Undo once and restore exactly. Demonstrate the explicit remap path for the original custom RGB transformation.

## D1. Publish a repeatable native authoring comparison and agent examples

**Objective and implementation.** Integrate the three workflows into the existing benchmark and agent guidance. Record cold and repeat authoring, bytes, logical edits, undo length, retained geometry/keys, visual evidence status and missing data separately. Prefer existing procedural receipts when available without making them a hard dependency.

**Start with tests.** Test report schema, redaction, reproducibility without private files, old host fallback, missing counters and mixed build rejection. Run paired original versus new commands on the same build. Validate docs against the compact catalog and use existing generation and role checks.

**Integration.** Build on A3, B2, C2. Reuse scripts/benchmark infrastructure and the worker role contracts. Keep project guidance in AGENTS.md and CLAUDE.md in sync if changed. Never conflate a missing deployment gate with a failed algorithm.

**Demo and acceptance.** Deliver one runnable native comparison with a small generated fixture and a scaled fixture. Include a cost table, reproduction steps, limitations and measured recommendations. Default live use must not render, snapshot or export.

## Replay and release evidence

[Timing profile](../research/timing-profile.json) records source frames by anonymous index and target timing only for exception tracks. No source geometry, artwork, project ids or transforms are needed. Build synthetic part/group hierarchies with deterministic nonconstant transforms. Include a missing scale, nonidentity rest scale, sign-equivalent quaternion and nonuniform scale. For the 129-track full fixture choose exactly closed endpoints and sorted records. Use a separate edge-case fixture for missing endpoints. Generate the reference expanded clip independently of the new code.

1. Recompute the count totals and verify distinct key frames. Compare positions and scales with editor tolerances and rotations by orientation. Verify all explicit exception frames separately from repeated motion.
2. Run a baseline using legacy batches and a candidate using the normal MCP envelope. Record wall time, actual request and response bytes, retained keys, stored document size, undo count and host details. Count failed attempts separately.
3. Match workloads, settings and host. For B2 use a warm-up, at least three equal-duration passes, median and p95 intervals and sample count. Record CPU stage timings only when independently instrumented. Mark unsupported metrics unavailable.
4. Run focused tests for touched modules, `npm run typecheck`, `npm run mcp:schema:check`, relevant Rust tests and desktop checks. For schema changes first run `npm run mcp:schema:generate`. For pacing use `npm run desktop:test:viewport-performance` on a supported host. Test suites and generated docs are part of each increment. Keep outstanding live checks open in Beads.

## Separate design studies

These are outside the delivery epic and never block it. Each study ends in a decision with evidence before any new implementation scope. Existing procedural work and the sail bug keep their own issues.

| Bead | Decision | Evidence prerequisite |
| --- | --- | --- |
| `lowpoly-modler-5y30` | Assess retained clip references after measuring the bounded bake | A2 |
| `lowpoly-modler-bnwm` | Design bounded water, surface following and deterministic storm effects | B2 |
| `lowpoly-modler-xqjk` | Investigate pinned wind deformation and two-sided cloth reuse | Independent |
| `lowpoly-modler-3cbg` | Scope parented and animated light control without losing dither contrast | Independent |
| `lowpoly-modler-lu33` | Compare reusable grain recipes with existing normal baking and regeneration | Independent |
| `lowpoly-modler-l67t` | Define mesh joining and coincidence welding safeguards | Independent |
