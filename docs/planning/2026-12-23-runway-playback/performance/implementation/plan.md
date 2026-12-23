# Second runway performance pass for Luna workers

| Step | Bead | Deliverable | Needs |
| --- | --- | --- | --- |
| [F1](#f1) | `lowpoly-modler-ncvw.1` | Trace playback from the animation clock to completed viewport frames | Independent |
| [T1](#t1) | `lowpoly-modler-ncvw.2` | Preserve viewport document identity while texture variants are held | Independent |
| [W1](#w1) | `lowpoly-modler-ncvw.3` | Reuse an idle motion review worker with bounded lifetime and isolated cancellation | Independent |
| [F2](#f2) | `lowpoly-modler-ncvw.4` | Move fractional playback subscriptions out of the editor shell | F1, T1 |
| [O1](#o1) | `lowpoly-modler-ncvw.5` | Update existing selection and contact outlines during pose changes | F1 |
| [R1](#r1) | `lowpoly-modler-ncvw.6` | Determine whether rig topology reuse improves visible Bones playback | F2, O1 |
| [G1](#g1) | `lowpoly-modler-ncvw.7` | Separate draw submission, GPU cost and batching opportunities on mixed scenes | F2, O1 |
| [N1](#n1) | `lowpoly-modler-ncvw.8` | Reassess native contact checks only after measuring warm TypeScript reviews | W1 |

This is the implementation plan for `lowpoly-modler-ncvw`. Use `bd list --label runway-perf --limit 0` for current status and `bd ready --label runway-perf` for available work. The [previous plan](../../implementation/plan.md), [architecture review](../../architecture.md) and [performance suite](../../../../../scripts/benchmark/runway/README.md) define the starting point. Beads owns assignments, acceptance, blocking relationships and completion.

## Integration order

**First wave.** Capture the unmodified baseline before merging changes. F1 owns diagnostic wiring and host measurement. T1 can develop the texture resolver independently and then integrate the rendered document in App. W1 owns the async review path. Coordinate shared report changes through one integrator. Record the configuration of each run, including whether workers were fresh or reused.

**Second wave.** F2 owns App and the subscription boundaries once F1 and T1 are available. O1 can proceed after F1 in the viewport helper code. Preserve each isolated result before combining the patches. W1 can be measured independently of these rendering changes.

**Conditional investigations.** R1 and G1 use the combined F2 and O1 baseline. N1 uses the warmed W1 baseline. Each investigation produces a reproducible decision. Proceed to a prototype only where measurements justify one. Record a separate implementation Bead for any proposed production migration.

**Host verification.** Use the existing `lowpoly-modler-nimc` for the first wave of historical checks and to establish comparable host baselines. Record final second-pass results on the epic if the earlier checks have already closed. The epic requires both hosts. Local inability to bind a listener leaves a measurement outstanding.

**Waves 4–7.** After performance acceptance, hand the measured build and results to `lowpoly-modler-c6e1`. The [post-performance roadmap](../../../2026-12-22-modler-usability/implementation/plan.md#post-performance-roadmap) schedules all 18 usability trials, starting with saved poses, loop editing, two-joint posing and reusable rig chains.

## Worker handoff

Read `bd show <id>`, confirm it is ready, then run `bd update <id> --claim` before implementation. Keep the initial failure and demo in the same increment. Coordinate edits to App, Viewport, shared benchmark schemas and package scripts explicitly. Preserve the uncommitted suite and rig fixes when preparing a baseline or an isolated checkout. Keep the user's current scene untouched. Use disposable synthetic projects without generating previews, scene exports or screenshots.

Run focused tests first, then `npm run typecheck`, `npm run perf:test` and `npm run build` for integrated source changes. Use `npm test -- <paths>` for new tests outside the performance script. Attach touched paths, exact commands and outcomes, observed counters, limitations, host coverage and the integration revision when available. Close only fulfilled work. If live evidence is part of the assigned acceptance, keep the item open until measured. Keep claims and closures visible with `bd history <id> --events`.

## Measurement contract

Use the [suite instructions](../../../../../scripts/benchmark/runway/README.md) for invocation and baseline compatibility. The fixture has 305 parts, 19,840 faces, 27 groups, 40 model tracks, 2,326 model keys and one camera key. Repeated sphere meshes approximate scene scale. The original live model had 19,853 faces. Keep the 24 fps clip, frames 0–96 and fractional playback. A 16.67 ms interval is a useful reference for 60 Hz displays. Report the gap to 24 completed frames per second separately. Neither number is evidence of GPU presentation.

- Preserve the historical comparison before `f7c3a86` versus the first wave. For the second pass use the same suite and fixes on both sides. Record worktree differences because HEAD alone can omit the harness. For schema changes rerun a compatible control. Keep cold and warm jobs separate.
- Run `npm run perf` on an idle machine. Compare repeated trials using the same Node version and workload. The existing median gate requires an increase exceeding both 25% and 0.2 ms. Inspect p95, counts and raw samples separately. Use deterministic work counts for correctness. The synthetic estimates below motivate experiments and do not establish real-editor speedups.
- Run `npm run build` then `npm run perf:web`, and `npm run desktop:test:build` then `npm run perf:desktop` on an isolated host. Match browser or webview version, camera, viewport, DPR, timeline, overlay settings, selection and clip. Record any discrepancy from the historical 840 × 558 CSS viewport at DPR 2.
- After warmup collect three fresh two-second windows for Solid, Solid plus Wireframe and Wireframe Only. Repeat with build order reversed. Reject insufficient coverage, generation or revision changes, stale receipts, mode changes and mismatched workloads. Show median and p95 intervals, completed Hz, pause delay, stage counts and missing samples per mode and host. Keep overlapping spans separate. Keep diagnostic overhead visible.
- Exercise scrub, drag, selection, clip and camera switches, pause, undo, picking, hiding and reveal outside timed playback. Check cancellation and project replacement independently of successful reviews. Record missing measurements explicitly. Use the [original host procedure](../../implementation/plan.md#measurement-protocol) for continuity.

## F1

**Trace playback from the animation clock to completed viewport frames** · `lowpoly-modler-ncvw.1` · P1 · [Index](#second-runway-performance-pass-for-luna-workers)

A CPU tick of roughly 0.3 ms omits React, scheduling and drawing. Earlier short editor windows measured about 9.5–10.7 completed frames/s. The current host runner reports cadence and pause delay but cannot attribute a slow frame.

**Ownership** — src/ui/animationWorkspace.ts, src/App.tsx, src/viewport/Viewport.tsx, src/viewport/viewportFrameReceipt.ts and scripts/benchmark/runway/{editor,metrics}.mjs

**First failing case** — Drive a fake clock through two publishes before one render, one render without an advance, a loop wrap and a mode change. Today there is no bounded record pairing a completed render with the sample it displays.

1. Add an opt-in, per-viewport diagnostic recorder with a bounded ring, monotonic clock and sequence independent of clip frame. Disable by default. Keep only scalar counters and timestamps. No new public MCP payload or per-tick React state.
2. Carry the sequence with the published pose and committed viewport inputs. Mark advance, publish, committed layout effect, structural sync or pose, bounds, helpers, rig, edges, request, draw start and return. Label publish-to-commit latency accurately. Use an appropriate profiling build for React self-time, separately from production. Count coalesced samples and unrelated redraws explicitly.
3. Reset on pause, generation, revision, clip, renderer, viewport and display discontinuities using existing continuity rules. Keep missing spans missing. Aggregate median, p95, counts and optional supported long-task observations in the disposable runner. Do not add nested spans or infer GPU time from submission.
4. Record build identity including dirty changes, host, browser or webview, viewport, DPR, display, selection, overlays, timeline and fixture. Compare diagnostics on/off to bound overhead. Hand the protocol to nimc. Preserve the existing uninstrumented run.

**Verification** — Extend viewportFrameReceipt.test.ts, viewportStats.test.ts and runway.test.mjs for coalescing, absent spans, bounded storage, reset, disabled path and invalid windows. Exercise one editor trace per mode where supported.

**Demo** — Show one completed frame and one coalesced advance in a synthetic trace. A host run must identify dominant spans, missing data and pause delay, with no forced redraws or project edits. Keep live evidence in nimc.

**Rollback** — Switch off the recorder and use existing receipts. No diagnostic code may require a profiler build for normal playback.

## T1

**Preserve viewport document identity while texture variants are held** · `lowpoly-modler-ncvw.2` · P1 · [Index](#second-runway-performance-pass-for-luna-workers)

The evaluator creates a new document on every fractional tick with an active replacement. Structural sync plus bounds measured about 1.93 ms against 0.32 ms for pose plus bounds in a synthetic case. Clips without keys already return the original document.

**Ownership** — src/editor/textureKeys.ts, its tests, the renderedDocument derivation in src/App.tsx and a held-variant fixture in scripts/benchmark/runway/

**First failing case** — At frames 0, 0.5 and 1 inside one hold, assert strict identity of the evaluated document while poses advance. Cross a real variant change and assert new pixels. Repeat a key assigning the same variant and require stable identity.

1. Keep evaluateTextureKeys as the stateless oracle. Add a per-consumer, bounded resolver keyed by source document, clip and effective replacements. Use exact key boundaries for fractional and reverse seeks. Compare effective source pages on interval changes. Preserve first matching tie behavior and reads from the original textures.
2. Return the original object for no effective replacement. Retain only the last resolved view and minimal lookup data. Never mutate pixels, keys or history. Invalidate on page edits, clip replacement, changed preview baseline, undo, project replacement and leaving animation.
3. Wire the resolver into renderedDocument while preserving ghost, bone preview and transform-preview precedence. Share the same view between viewport and other animated consumers. Coordinate the final subscription location with F2.
4. Add a benchmark case with one held page, a repeated key, a real switch and a reset. Compare documentSyncCount and poseSyncCount against a no-key control under fixed viewport settings. Version changed report formats.

**Verification** — Extend src/editor/textureKeys.test.ts for independent pages, null, self, missing or wrong-size variants, non-cascading reads, repeated keys, reverse seek, wrap and edits. Compare every frame to the oracle and cover viewport counters with the disposable host runner.

**Demo** — Play and scrub through the hold. After initial sync, require zero texture-induced structural syncs within a hold, exactly one refresh per effective transition and correct rest pixels after exit. Show pose progress and median/p95 separately.

**Rollback** — Remove resolver integration and use the pure evaluator. Do not relax document sync for actual edits.

## W1

**Reuse an idle motion review worker with bounded lifetime and isolated cancellation** · `lowpoly-modler-ncvw.3` · P1 · [Index](#second-runway-performance-pass-for-luna-workers)

Repeated Node jobs measured about 192 ms fresh versus 34 ms warm with the tsx loader. Real webview savings are unknown. This affects automatic reviews, outside the playback loop.

**Ownership** — src/scripting/runMotionReview.ts, inspectDetailsAsync in src/scripting/liveEditorApi.ts, src/editor/motionReview.worker.ts and scripts/benchmark/runway/{run,worker}.mjs

**First failing case** — Use a counting worker factory for two sequential automatic jobs. Both currently start and terminate a worker. Add overlapping requests where cancelling one must leave the other result intact.

1. Own a single idle slot per editor API instance. Lease it exclusively, start fresh when empty, and preserve concurrent request behavior with independent one-shot overflow workers. Keep at most one idle worker. Use an injectable idle timeout and explicit teardown for host disposal and project replacement. No retained document or result cache.
2. Give each job a unique request ID and once-only completion. Detach message, error, messageerror and abort listeners on every path. Return only a healthy worker after validated success. Terminate on abort, send failure, malformed or mismatched response, worker error or expiration. Prevent a late callback or timer from terminating a later lease.
3. Preserve current base inspection, scoped packing, maxPairs, synchronous fallback and revision, session generation, project token and isCurrent checks on success and failure. Invalidate old leases across lifecycle boundaries. Keep error mapping compatible.
4. Update the Node adapter to release workers and timers in finally. Distinguish fresh jobs from repeated ones and caller time from end-to-end time. Version the changed benchmark schema and document how to generate a compatible baseline. Coordinate shared report edits with F1 and T1.

**Verification** — Use fake timers and a worker double in runMotionReview tests plus automaticMotionReview.test.ts, motionAnalysis.test.ts and runway.test.mjs. Exercise pre-abort, mid-job cancellation, overlap, stale result, project replacement, idle expiry, failed start/post, malformed response, retry and clean process exit.

**Demo** — For the 97-frame, two-group query assert exact result parity with the reference, one construction for a sequential burst and none retained after teardown. Report cold and warm median/p95, caller latency and construction counts. Report web and desktop separately in nimc.

**Rollback** — Use the one-shot factory on every job. Do not fall back to heavy synchronous review on worker failure.

## F2

**Move fractional playback subscriptions out of the editor shell** · `lowpoly-modler-ncvw.4` · P1 · [Index](#second-runway-performance-pass-for-luna-workers)

App subscribes to the complete AnimationWorkspace snapshot. publish creates a new pose map and staging array on every advance. Timeline rows are already cached. Rebuilding the rest of the editor on every fractional tick is still possible.

**Ownership** — src/ui/animationWorkspace.ts, src/App.tsx and small subscribed components around Viewport, timeline transport, OutputMonitorPanel and frame-sensitive animation controls

**First failing case** — Mount a commit counter around the shell, timeline grid and live consumers. Advance a playing clip by 48 fractional ticks in separate updates. The shell currently observes all ticks. Capture F1 counts and latency before editing.

1. Inventory every animation.frame, poseOverrides and snapshot consumer including root data attributes, imperative callbacks, camera, preview plan, motion review, scale, timeline, texture and output monitor. Classify as structural state, live display or event-time read. Do not let callbacks capture an old playhead.
2. Keep a single workspace, clock and immutable full snapshot. Expose a referentially stable structural snapshot for active, clip, playing, auto-key and staged changes. While paused publish frame and pose edits immediately. Ensure terminal pause, clip end and project reset publish the final current state. Avoid selectors allocating on every read.
3. Subscribe the smallest live components with useSyncExternalStore. Derive pose, camera, T1 texture view, receipt frame and enabled previews from the same publication. Keep data-animation-frame and accessible transport state current. Read fresh state at action boundaries for edits and gestures. Preserve the single RAF and GIF pause behavior.
4. Connect one vertical slice first, then move remaining subscribers before switching the root. Compare with F1 on identical inputs. Avoid frame throttling, broad memo comparisons and a second pose evaluator.

**Verification** — Cover animationWorkspace.test.ts, AnimationTimeline.test.ts, animationTimelineRows.test.ts and a mounted subscription regression. Exercise play, fractional wrap, one-shot end, manual pause/rounding, scrubbing, auto-key, undo, GIF, document replacement and unmount. Check monitor, camera, texture, sampled pose and receipt coherence.

**Demo** — For an isolated run after Play, show no shell or stable grid commits attributable solely to the 48 advances. Show progressing live pose and playhead, then pause and set a key on the displayed frame. Report before/after commit counts and p95 publish-to-commit from F1.

**Rollback** — Rebind the shell to getSnapshot while retaining the clock, cached timeline and texture resolver. Revert the split if it introduces stale controls or visual disagreement.

## O1

**Update existing selection and contact outlines during pose changes** · `lowpoly-modler-ncvw.5` · P2 · [Index](#second-runway-performance-pass-for-luna-workers)

The pose effect disposes and allocates helpers each tick. A synthetic 305-part selection measured about 0.82 ms rebuilt versus 0.075 ms updated. The empty and single-selection cases need their own controls.

**Ownership** — src/viewport/Viewport.tsx setSelection, setIntersectionHighlight, their cleanup and visibility paths, src/viewport/partSelection.ts and a viewport-owned helper reconciler

**First failing case** — Apply successive poses with an unchanged selection and pair. Count helper, geometry, material and group creations and disposals, including an empty selection. Assert stable identity and new bounds on the second pose.

1. Separate membership reconciliation from pose refresh. Preserve selectionOutlinePartIds ordering, primary fallback and existing group behavior. Match by part ID and actual Three object identity. Reconcile group and contact helpers separately. Avoid allocating a group for an empty selection.
2. After matrix updates use BoxHelper.update for retained part helpers. Copy recomputed world bounds into existing Box3Helper boxes for groups and contacts. Preserve colors, depth, ordering, dataset IDs, constraints on hit testing and existing visibility semantics.
3. On masking, skip invisible refresh work safely and force a fresh reconciliation before reveal. Handle deleted or replaced objects with reused IDs, hidden descendants, changed group membership, antialias recreation, project replacement and teardown. Dispose removed resources exactly once without touching shared scene materials.
4. Compare steady pose ticks for 0, 1, 100 and 305 selections, a group and a confirmed pair. Keep selection and transform controls synchronized with the structural effect as well as the pose-only path. Integrate in a separate Viewport edit window from F1.

**Verification** — Extend partSelection.test.ts and add reconciler lifecycle tests using real Three objects and disposal spies. Compare world boxes to fresh helpers, including transformed parents, undo, masked reveal, pair swap and same-ID replacement. Run sceneObjects.test.ts and perf:test.

**Demo** — Show zero helper allocations and disposals on stable visible ticks after setup, no stale geometry on reveal, and zero owned resources after clear. Report median/p95 for each selection size and use F1 to distinguish overlay work from submission.

**Rollback** — Retain the clear-and-rebuild implementation for an unsupported membership transition. Remove the reconciler if disposal or visibility parity fails.

## R1

**Determine whether rig topology reuse improves visible Bones playback** · `lowpoly-modler-ncvw.6` · P3 · [Index](#second-runway-performance-pass-for-luna-workers)

The full display builder measured about 0.14 ms on the synthetic fixture. Only investigate a cache when the visible rig is a repeatable contributor after the other frame changes.

**Ownership** — src/viewport/rigDisplayModel.ts, rigViewport.ts, rigOverlay.ts and syncRigOverlayNow in Viewport.tsx

**First failing case** — Compare Bones off, full hierarchy and pinned terminal joint on identical frames. Count display builds, topology traversals, overlay updates and hit targets. Verify the hidden gate already skips work and bound how much time is actually avoidable.

1. Use F1 to separate model construction, overlay updates and picking from unrelated scene work. If the visible cost is within repeated-run noise or lies elsewhere, publish the profile and keep the current builder.
2. If warranted, prototype an immutable plan for parent links, IDs and invariant diagnostics tied to document topology and rig inputs. Keep world positions, coincident-link tests, pose-sensitive diagnostics, masking, hover and pick eligibility dynamic. Keep one plan per viewport and clear on replacement.
3. Compare each sampled result to uncached buildRigDisplay, including diagnostics and segment order. Preserve existing root-spoke filtering and terminal-joint behavior. Decide whether a production patch warrants a separate implementation Bead.

**Verification** — Run rigDisplayModel.test.ts, rigOverlay.test.ts, rigPicking.test.ts, rigViewportInteraction.test.ts and rigSyncIntegration.test.ts. Cover zero-length links separating under motion, reparent, scope, isolation, project reset and hidden-to-visible transitions.

**Demo** — Show per-mode median/p95 and count evidence. Deliver a keep-or-change decision with reproducible commands. Recommend a cache only for repeatable improvement above measured noise with full result parity.

**Rollback** — Leave buildRigDisplay as the source of truth. Keep experiments out of normal editor execution.

## G1

**Separate draw submission, GPU cost and batching opportunities on mixed scenes** · `lowpoly-modler-ncvw.7` · P3 · [Index](#second-runway-performance-pass-for-luna-workers)

The synthetic runway uses repeated untextured spheres. Existing material grouping and LiveInstanceBatch already optimize repeats. That case may overstate the benefit of new batching for textured characters.

**Ownership** — src/viewport/sceneObjects.ts, src/viewport/denseSceneProfile.test.ts, existing viewport receipts and scripts/benchmark/runway/

**First failing case** — Run a repeat-heavy control and an equal-scale mixed fixture with distinct meshes, UVs, material boundaries and transparency. Confirm the current harness can distinguish draw runs, instance eligibility, visible triangles and wait time.

1. Add a reproducible mixed fixture alongside the control without importing the live user model. Hold camera, mode, selection and DPR fixed. Count calls, passes, geometry, eligible slots, fallback reasons, bounds and submit time with F1.
2. Measure matched Solid, Solid plus Wireframe and Wireframe Only runs. Where supported use asynchronous GPU timers, discard disjoint or missing samples, and never block the render loop with finish or readback. Record unsupported timing as unavailable. Use a separate DPR sweep only as a diagnostic.
3. Identify the dominant cost. Only prototype one change to the measured bottleneck when warranted. Preserve transparent order, material state, pose and rest matrices, culling, part mapping and editing. File a narrow follow-up for an evidenced rendering change.

**Verification** — Run denseSceneProfile.test.ts, sceneObjects.test.ts, modelDisplay.test.ts and viewportFrameReceipt.test.ts. Check mixed fixture counts, unsupported timers, picking, X-Ray, selection, transforms and wireframe transitions. Verify existing draw ceilings.

**Demo** — Supply a host-by-fixture table of cadence, CPU submit, draw counts and available GPU durations with an evidence-based decision. Do not claim GPU saturation from draw count or CPU receipts alone.

**Rollback** — Keep current batching and visual quality. Remove diagnostic GPU resources on context loss, disabled diagnostics or disposal.

## N1

**Reassess native contact checks only after measuring warm TypeScript reviews** · `lowpoly-modler-ncvw.8` · P3 · [Index](#second-runway-performance-pass-for-luna-workers)

The earlier Rust and Wasm prototypes missed the 20% end-to-end threshold. Packing world triangles on the main thread consumed much of the gain. Worker startup can distort the comparison.

**Ownership** — scripts/benchmark/contact-review.mjs, contact-review.test.mjs, scripts/benchmark/runway/ and implementation/m2-contact-rust-decision.md in the runway planning directory

**First failing case** — Reproduce the small, articulated-shell and near-coplanar comparisons with the W1 warm path. Measure how much warm time remains in exact checks versus base inspection, packing, queueing and return. Ensure intentionally wrong pair order and zero-budget output fail.

1. Record cold and warm distributions, synchronous caller time, exact-stage share and transfer bytes. Use the same input, limits and TypeScript oracle. If the remaining exact cost cannot plausibly meet the previous promotion bar, stop with the measured decision.
2. If justified, benchmark a worker-local prototype with immutable local geometry and compact transforms. Charge initialization, invalidation and geometry upload to the correct runs. Bound retained bytes and invalidate on revision and project changes. No native IPC in the playback clock.
3. Compare persistent TypeScript, native and Wasm fairly on both large fixtures and the control. Preserve tolerances, distance and intersection semantics, stable ordering, budgets, partial results and cancellation. Write the decision alongside the old measurements. Production integration needs its own follow-up.

**Verification** — Run npm run perf:contact and npm run perf:test with the documented Rust target where available. Check oracle parity, invalidation, cold startup, failed initialization and stale jobs. Report unavailable tooling separately from a measured rejection.

**Demo** — Recommend promotion only with correct results, at least 20% end-to-end gain on both larger workloads, and no material caller or control regression. Otherwise document why TypeScript stays. Keep playback claims separate.

**Rollback** — Retain the optimized TypeScript path and keep native experiments isolated from production builds.
