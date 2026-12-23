# Luna implementation plan for the runway review

The [second performance pass](../performance/implementation/plan.md) covers frame timing, playback subscriptions, texture holds, helper reuse and repeated reviews under `lowpoly-modler-ncvw`.

## Delivery checklist

| Step | Bead | Demonstrable outcome | Priority | Requires |
| --- | --- | --- | --- | --- |
| [P1](#p1) | `lowpoly-modler-w2ir` | Keep the playhead responsive on a dense timeline | P1 | None |
| [P2](#p2) | `lowpoly-modler-mtv8` | Skip hidden wireframe updates in Solid | P2 | None |
| [R1](#r1) | `lowpoly-modler-xpyy` | Make animated pivots easy to reveal | P2 | None |
| [R2](#r2) | `lowpoly-modler-vx2b` | Isolate a character without drawing placement spokes | P2 | None |
| [S1](#s1) | `lowpoly-modler-yaxx` | Copy the paint sheet at most once per shape command | P2 | None |
| [S2](#s2) | `lowpoly-modler-xo42` | Reuse painted motifs when edits may be shared | P2 | None |
| [M1](#m1) | `lowpoly-modler-fjzv` | Send bounded motion reviews and resolve tracks once | P2 | None |
| [M2](#m2) | `lowpoly-modler-lxcz` | Decide whether exact contact checks merit Rust | P2 | [M1](#m1) |
| [A1](#a1) | `lowpoly-modler-6xv0` | Carry character decisions between Luna workers | P2 | None |
| [A2](#a2) | `lowpoly-modler-t0bk` | Check a two-step walk before polishing the model | P2 | None |

This is a delivery index for the ten runway follow-ups. Beads owns claims, status and completion. The [architecture review](../architecture.md) explains the measurements, and [the backlog review](#backlog-review) locates the other 49 active issues at intake. The planning record is `lowpoly-modler-irzj`.

## How to assign work

Start with **P1** for playback, **S1** for batch paint and **A1** for agent handoffs. These three have separate files. Start R1 or M1 as capacity opens. M2 depends on the optimized M1 baseline. Other ordering suggestions avoid overlapping edits or help compare measurements.

| Shared area | Coordination |
| --- | --- |
| Playback and overlays | Capture the P1 baseline before measuring P2 or R2 together with it. Keep P2 in the edge controller. Have one worker at a time integrate shared changes in `App.tsx` or `Viewport.tsx`. |
| Rig controls | R1 owns reveal and masking feedback. R2 can develop its filter separately, then connect through the same controls. Coordinate with the [viewport controls proposal](../../2026-12-22-modler-usability/implementation/plan.md#x3). |
| Editor API | S1 owns the shape loop. M1 owns automatic review dispatch. Merge those regions separately and rerun both suites together. S2 can compare the old and compact recipes before or after S1 on a fixed build. |
| Agent recipes | A1 owns the shared example. A2 owns the walk fixture and recipe. Keep the [blind trial protocol](../../2026-12-20-character-workflow/evaluation/README.md) and the original hop case independent. |

### Worker handoff

Read the Bead with `bd show <id>`, check `bd ready` and claim the assigned item with `bd update <id> --claim`. Start with the failing case below. For a recipe, show the failure of the old instructions on the same input. Ship a usable increment with its regression case. Each command below runs existing coverage. Include new tests in the run and use `npm run typecheck` for TypeScript changes.

Use disposable native fixtures and preserve other edits. Keep the user's scene open and untouched. No automatic renders, snapshots or exports. Return files and affected functions, the initial failure, commands and results, demo observations, any remaining limitations and which host checks ran. Record unavailable measurements explicitly. A synthetic pass cannot establish desktop behavior.

### Measurement protocol

Use the [CPU probe](../cpu-probe.mjs) for a quick synthetic comparison from the repository root.

```sh
node --import tsx docs/planning/2026-12-23-runway-playback/cpu-probe.mjs
```

For P1 and P2, use a disposable live editor project with 305 parts, 27 groups, 40 model tracks and a 24 fps clip over frames 0–96. The CPU probe has no camera key. Include one in the editor fixture. Record exact counts and any mismatch. Match camera, viewport, pixel ratio, selection, clip, timeline visibility and overlays across builds. The original viewport was 840 × 558 CSS pixels with a 1680 × 1116 buffer.

Repeat equal warmed windows in Solid and Wireframe Only using the [playback recipe](../../2026-12-21-salt-widow/implementation/workflows.md#diagnose-uneven-motion). Separate development, production web and packaged desktop. Report sample counts and incomplete windows. Link clock, publish, React commit, layout, pose, rig, edges, render wait and CPU submission to the same sample. Avoid summing overlapping spans. Report GPU measurements only when supported. The observed 9.49–10.66 Hz measures CPU completions. It cannot identify the bottleneck by itself.

For M2, use the [normal-bake experiment](../../2026-12-18-editor-performance/research/a13-normal-bake-selection.md) as a comparison method. For A1 and A2, use the [character instructions](../../2026-12-20-character-workflow/agent-instructions.md) and [specialist workflow](../../../specialist-workflow.md#character-workflow).

## P1

**Keep the playhead responsive on a dense timeline** · `lowpoly-modler-w2ir` · [Index](#delivery-checklist)

**Ownership and integration**

Own `src/ui/animationTimelineController.ts`, `src/ui/AnimationTimelineTracks.tsx` and `src/ui/AnimationTimelineTransport.tsx`. Touch `src/App.tsx` or `src/viewport/Viewport.tsx` only for measured subscription or timing work. Start with the existing playback window and the synthetic CPU probe.

**First failing case**

Mount the dock with 40 tracks, 2,326 model keys, one camera key and 97 sample positions. Count closure evaluations, row construction and key renders across fractional ticks. The range and playhead must advance while the unchanged key layer stays still. Include a change to a key at the same clip ID to catch stale caching.

**Implementation**

Capture the current editor baseline first. Cache loop closure by immutable document and clip, rows by those inputs plus editable node and selected camera. Separate the playhead and scrub range from the key grid. Pass changing selection, drag, disabled and layout inputs explicitly to a memoized grid. Use the current controller for events. If the trace shows unrelated root work, narrow the subscription and keep pose and camera on the same clock.

```sh
npm test -- src/ui/AnimationTimeline.test.ts src/ui/animationTimelineRows.test.ts src/ui/animationWorkspace.test.ts
```

**Demo**

Play, pause, scrub, select, drag, undo, change node visibility and change clips while a camera track runs. Report calls per tick and before/after completed Hz, median and p95 intervals and input delay. Compare to 41.7 ms for 24 fps. If slower, identify the largest remaining measured stage and any unmeasured gap. Share the baseline with P2.

## P2

**Skip hidden wireframe updates in Solid** · `lowpoly-modler-mtv8` · [Index](#delivery-checklist)

**Ownership and integration**

Own `src/viewport/modelDisplay.ts` and `src/viewport/modelEdgeOverlay.ts`. Use P1’s recording method with the same settings. This work can start independently. Coordinate any shared viewport changes with P1.

**First failing case**

Spy on edge geometry construction and matrix work over a 305-part Solid playback run. Pose and edit geometry while hidden, change selection and style, then reveal edges. Assert zero steady hidden line updates and an accurate first visible frame. Test repeated toggles and generation replacement.

**Implementation**

Gate expensive synchronization on resolveModelDisplayRenderPlan(...).showEdges. Retain current mode, size, pixel ratio, style and scope. Invalidate stale buffers on topology or generation changes and reconcile from the latest document and pose before the first visible draw. Bound hidden resource retention. Preserve depth passes, model meshes, picking, disposal and the controller’s changed result.

```sh
npm test -- src/viewport/modelDisplay.test.ts src/viewport/modelEdgeOverlay.test.ts src/viewport/displayIsolation.test.ts
```

**Demo**

Switch Solid → Solid + Wireframe → Wireframe Only after edits and isolation. Check current edges, occlusion, X-Ray, shape and paint hits, and disposal after project replacement. Compare allocations, updates and live intervals in each mode. Report a small or negligible cadence change honestly.

## R1

**Make animated pivots easy to reveal** · `lowpoly-modler-xpyy` · [Index](#delivery-checklist)

**Ownership and integration**

Own `src/ui/viewportDisplay.ts` and `src/ui/ViewportDisplayStrip.tsx`. Read `resolveRigViewportGate` in `src/viewport/rigViewport.ts`. Coordinate with the existing viewport controls plan c6e1.3. R2 extends this surface.

**First failing case**

Start from defaults on a keyed group with no Shared Rig. Cover all combinations of Bones, Rig and Clean View, with keyboard access and visible feedback for each masked state. One deliberate reveal action should make a joint visible when Clean View is off.

**Implementation**

Offer a single reveal action that enables the two required display flags in one transition. Keep the individual options and unrelated preferences. Explain when Clean View masks the rig and offer an explicit exit. Describe animated pivots versus Shared Rig controls, show current scope, and keep Bone X-Ray independent. Preserve the existing gate for Animate picking.

```sh
npm test -- src/ui/viewportDisplay.test.ts src/ui/ViewportDisplayStrip.test.ts src/viewport/rigViewportInteraction.test.ts
```

**Demo**

Reveal a group-only animation from defaults, select its pivot in Animate, switch modes and toggle Clean View twice. Show restored grid, overlay and X-Ray choices plus unchanged revision, undo history and animation data.

## R2

**Isolate a character without drawing placement spokes** · `lowpoly-modler-vx2b` · [Index](#delivery-checklist)

**Ownership and integration**

Own the display scope in `src/viewport/rigViewport.ts` and its integration in `src/viewport/Viewport.tsx`. Read `src/ui/rigTreeModel.ts` and `src/viewport/rigDisplayModel.ts`. Reuse R1’s scope label and coordinate shared UI files. The two underlying changes are independently testable.

**First failing case**

Build a synthetic placement root with several direct torso children, leg and arm chains, plus a separate stage with 12 keyed inlays. Branch isolation alone leaves placement spokes. Assert that scoped display and hit targets omit those spokes and the stage while knee, ankle, elbow and wrist links remain.

**Implementation**

Offer All and a session-only selected hierarchy view with an explicit option to exclude its placement pivot and incident links. Pin the chosen root across selection changes. Intersect the branch with existing visibility and lock masks, keeping the mesh and edit masks intact. Apply one result to visible geometry, labels, hover and picking. Clear stale hover and reset an invalid scope on removal or replacement. Avoid guessing from names, height or scale.

```sh
npm test -- src/viewport/rigDisplayModel.test.ts src/viewport/rigOverlay.test.ts src/viewport/rigViewportInteraction.test.ts src/ui/rigTreeModel.test.ts src/ui/rigSyncIntegration.test.ts
```

**Demo**

Pick an ankle while playing in the scoped view. Restore All and inspect the inlays and root again. Repeat with a genuine low joint and hidden or locked branches. Compare the same document, world poses, keys, selection behavior and serialized inputs across switches. Leave parenting and export code unchanged.

## S1

**Copy the paint sheet at most once per shape command** · `lowpoly-modler-yaxx` · [Index](#delivery-checklist)

**Ownership and integration**

Own `src/paint/shapes.ts` and the `applyDrawFaceShapes` function in `src/scripting/liveEditorApi.ts`. Coordinate that file with M1. Preserve the public single-shape behavior for interactive paint.

**First failing case**

Compare the current ordered single-shape fold with a batch on the same mapped face. Count full pixel clones for intersecting lines, rectangles, overlapping alpha writes, clipping to a nonrectangular UV island, identical colors, and a write that restores an earlier color. Include a shared texture and a failing final command.

**Implementation**

Keep all host, mapping, lock, bounds and candidate-visit checks before drawing. Share the coverage calculation and raster rules. Lazily allocate a private pixel copy on the first changed texel and reuse it for the command. Keep original identity for a true no-op and preserve the existing changed and affected-ID semantics for write-then-restore. Never leak scratch bytes across preflight, failure, undo or distinct commands.

```sh
npm test -- src/paint/shapes.test.ts src/scripting/paintSheet.test.ts src/scripting/renderProjection.test.ts
```

**Demo**

Run a synthetic 512 × 512 RGBA sheet with 6,734 shapes in 27 legal commands through preflight and apply separately. Show byte parity, rejected-batch atomicity and undo/redo. Report full-sheet raster copies per traversal, at most 27 for this workload, along with time and memory. Distinguish other editor clones.

## S2

**Reuse painted motifs when edits may be shared** · `lowpoly-modler-xo42` · [Index](#delivery-checklist)

**Ownership and integration**

Own a synthetic example under scripts/headless/ and its recipe. Use `src/scripting/paintSheet.test.ts` and `src/scripting/projectUv.test.ts` as API examples. Keep S1’s pixel-copy improvement separate by comparing both authoring strategies on the same build.

**First failing case**

Create several curved strips with an asymmetric mark. Include a translated duplicate, a mirror, a recolor and an identical strip that must remain independently editable. Show that naive deduplication breaks orientation or changes the independent neighbor. Establish a per-strip `draw-face-shapes` baseline.

**Implementation**

Compare `create-paint-sheet` or `allocate-face-region`, supported `paint-pattern` kinds and explicit UV corners on newly authored meshes. Reuse a painted region only with intentional shared editing and a verified mapping. Use separate regions for distinct edits. Preserve IDs, pivots, attachments and tracks. Preflight revision-pinned commands and report unsupported conversions without deleting and recreating existing meshes. Propose an API extension only if the example exposes a measured gap.

```sh
npm test -- src/scripting/paintSheet.test.ts src/scripting/sheetLayout.test.ts src/scripting/projectUv.test.ts
```

**Demo**

Run the new headless example twice with deterministic input and include its command in the recipe. Compare sampled texels at corresponding corners and interiors, then edit one motif and undo. Report compact JSON bytes, primitive and command counts, repairs and preflight/apply times. The observed 1,851 repeated shapes are a lead for investigation. Count model tokens only from telemetry.

## M1

**Send bounded motion reviews and resolve tracks once** · `lowpoly-modler-fjzv` · [Index](#delivery-checklist)

**Ownership and integration**

Own `src/editor/automaticMotionReview.ts`, `src/editor/motionReview.worker.ts`, `src/scripting/runMotionReview.ts` and the `inspectDetailsAsync` motion branch in `src/scripting/liveEditorApi.ts`. Coordinate that file with S1. This path runs on explicit review requests.

**First failing case**

Compare a complete-document oracle with the actual worker message on nested groups, a nonselected moving ancestor, unselected keyed parts, camera tracks and unrelated heavy textures. Check default scope, duplicate and unknown IDs, intended pairs, skipped frames, final short steps, caps and partial triangle budgets. Count track resolutions on the sampling path.

**Implementation**

Share group expansion and validation with `reviewMotion`. Preserve its 128-part and 256-sample limits and the async caller’s 64-pair cap. Pack only requested geometry, preserving transforms, ancestry, target rest data and clip inputs needed for whole-clip closure. Exclude unrelated pixel data. Call `resolveClipTracks` outside the loop and preserve `clipPoseOverrides` semantics when sampling. Keep the base inspection, merge, errors and nonworker path equivalent. Terminate on abort and reject late replies after revision, generation or caller changes. Never detach live buffers.

```sh
npm test -- src/editor/automaticMotionReview.test.ts src/editor/animationPose.test.ts src/scripting/motionAnalysis.test.ts
```

**Demo**

Show equal ordered findings and unchanged editor data over 97 samples on 24 of 305 parts. Force cancellation, replacement and worker failure. On web and desktop separate base sampling, packing, synchronous post, startup, worker sampling, exact geometry, return, main-thread stalls and total time. Hand M2 the remaining exact-test fraction and reproducible fixtures.

## M2

**Decide whether exact contact checks merit Rust** · `lowpoly-modler-lxcz` · [Index](#delivery-checklist)

**Ownership and integration**

Requires M1 (lowpoly-modler-fjzv). Own a disposable benchmark under scripts/benchmark/ and its report. Use `src/editor/surfaceDistance.ts` and `src/scripting/sceneIntersections.ts` as the oracle. Consult the normal-bake comparison for the host boundary.

**First failing case**

Use a small control and two substantial, distinct workloads such as overlapping articulated shells and near-coplanar panels. Inject a wrong pair order or truncated budget and prove the comparator detects it. Cover touching, separation at tolerance, coplanar and degenerate triangles, partial results and deterministic ordering.

**Implementation**

Measure optimized TypeScript end to end first. If subtracting measured nonoverlapping exact-test time from each run cannot reduce the median by 20% on both large cases for a host, ship the benchmark and documented decision to retain TypeScript. Otherwise compare one packed review job in a Wasm worker and native Rust with the same fixtures, budgets and precision rules. Include packing and transfer. Exercise cancellation, stale replies, failures and fallback. Keep the experiment outside production dispatch and ordinary playback.

```sh
npm test -- src/scripting/sceneIntersections.test.ts src/editor/automaticMotionReview.test.ts
```

**Demo**

Provide a repeatable command, fixture definitions and raw cold/warm results per host. Report wall time, p95, main-thread stalls, peak memory, parity and the small-case cost. Recommend promotion only with equivalent results and at least 20% lower end-to-end median on both large cases for that host. Record unsupported hosts explicitly. Any production switch needs separate work.

## A1

**Carry character decisions between Luna workers** · `lowpoly-modler-6xv0` · [Index](#delivery-checklist)

**Ownership and integration**

Own the character section of `docs/specialist-workflow.md` and the example linked from `docs/desktop-mcp.md`. Start from the existing agent instructions. Use the character intent and discovery tests in `src-tauri/crates/modler-mcp/src/lib.rs`. Preserve ordinary, guided and role-scoped behavior.

**First failing case**

Give a fresh reader a synthetic outfit with two conflicting variants, a missing profile measurement and a changed revision. Have the reader reconstruct which reference wins, the editable scope and the outstanding checks from the current handoff. Demonstrate the missing decision. Include a failing example that mixes variants or would write against a stale revision.

**Implementation**

Supply a compact filled director brief and returned example. Include source per view, exclusions, character-relative sides, normalized proportions, inferred depth, shape versus paint, attachment parent and pivot, protected IDs, writer, revision, evidence and open questions. Use existing typed fields only in specialist mode. In ordinary mode pass the record in instructions. Refresh changed references or revision, inspect affected IDs and preflight once before one writer applies. Preserve all catalog and permission boundaries.

```sh
cargo test --manifest-path src-tauri/crates/modler-mcp/Cargo.toml character_workflow_is_discoverable_in_both_profiles
```

**Demo**

Walk through the corrected handoff with and without specialist tools. Have the director compare the combined head/profile, negative spaces and attachments before detailing, and show how unavailable evidence is reported. Run the ordinary stdio and guided handoff tests if host guidance changes. Record tool calls, corrections and new art direction separately. Leave the 41bo blind protocol unchanged.

## A2

**Check a two-step walk before polishing the model** · `lowpoly-modler-t0bk` · [Index](#delivery-checklist)

**Ownership and integration**

Own a separate two-leg fixture alongside `src/editor/characterFixture.ts`, a workflow case patterned on `src/scripting/characterWorkflow.test.ts` and a native agent recipe. The existing one-leg hop and blind controls stay intact. Return findings in A1’s format when available. Use P1’s playback measurement separately.

**First failing case**

Make two loops with identical endpoints at 24 fps. Put a reversed knee or planted-foot slide between key poses in one. Require the bad loop to fail on the affected side and interval while the control passes. Include a deliberate mild crossover and a case where normal stance must stay uncrossed. Keep movement thresholds specific to the fixture.

**Implementation**

Record support, release, passing and strike on both sides. Use bounded `motion-analysis` and world-space hip, knee, heel and toe samples to check bend direction, support drift relative to the ground, lateral path and attachment clearance. Use `target-preview` only for proposed corrections. Check clip and frame through `screen-layout` at a stated resolution up to 1024 pixels per side and `shot-plan` for framing. Report a feature’s displacement relative to its parent in pixels. Read `viewport-stats` during playback before diagnosing timing.

```sh
npm test -- src/scripting/characterWorkflow.test.ts src/scripting/animationPreview.test.ts src/scripting/motionAnalysis.test.ts src/scripting/viewportStats.test.ts
```

**Demo**

Run the recipe against the disposable pair. Show the correctly localized failure despite closure, correct just its affected keys and rerun. Compare protected tracks, rest pose and attachment IDs. Report sampled and missing frames, measurement limits and what still requires artistic judgment. A missing live timing window stays unknown. No automatic images, exports or change to the open scene.

## Backlog review

At intake on 23 December 2026 the other 49 records comprised 39 open, six blocked and four in progress. Seven records were parent epics. This reference gives their original titles and scope. For current status use `bd show lowpoly-modler-<suffix>`.

### Editing and animation shortcuts

The [existing X steps](../../2026-12-22-modler-usability/implementation/plan.md#x1) cover these proposals. R1 and R2 share display controls with X3. The A2 gait check can use existing queries without waiting for X16.

| Suffix | Existing scope |
| --- | --- |
| `c6e1` | Evaluate additional Modler editing and animation shortcuts |
| `c6e1.1` | X1 Use consistent names, relevant tools and one operation message |
| `c6e1.2` | X2 Put framing and temporary solo within one reach |
| `c6e1.3` | X3 Reduce permanent viewport controls and restore panel layout |
| `c6e1.4` | X4 Show tool-specific snap steps and offer fine adjustments |
| `c6e1.5` | X5 Offer safe contextual actions, drill-down and predictable Escape |
| `c6e1.6` | X6 Repeat a compatible modeling action |
| `c6e1.7` | X7 Adjust a recent operation and preview risky geometry changes |
| `c6e1.8` | X8 Preview alignment and evenly distribute selected parts |
| `c6e1.9` | X9 Duplicate along an axis or create a mirrored counterpart |
| `c6e1.10` | X10 Show the difference between aligning and attaching a prop |
| `c6e1.11` | X11 Clarify painting scope and connect related recoloring actions |
| `c6e1.12` | X12 Summarize the actual export camera and frame range |
| `c6e1.13` | X13 Expose recovery health and named history entries |
| `c6e1.14` | X14 Make saved poses and mirroring discoverable |
| `c6e1.15` | X15 Copy poses between frames and close a selected loop |
| `c6e1.16` | X16 Grab a hand or foot to pose a two-joint chain |
| `c6e1.17` | X17 Preview common motion presets on a selected target |
| `c6e1.18` | X18 Evaluate reusable chain presets and symmetric limb placement |

### MCP discovery and model context

The [context plan](../../2026-12-18-mcp-context-efficiency/implementation/plan.md) concerns what models receive. S2 measures the cost of sending paint edits. Keep real model trials and desktop verification distinct from local byte counts.

| Suffix | Existing scope |
| --- | --- |
| `xzvi` | Reduce Modler MCP context cost while preserving JSON and modeling accuracy |
| `xzvi.8` | Measure real Terra and stronger-model task outcomes with TOON enabled and disabled |
| `xzvi.9` | Publish the TOON support decision and verify rollback per host |
| `xzvi.10` | Qualify TOON for hierarchy pages and filtered animation keys |
| `xzvi.11` | Qualify TOON for repeated surface and material analysis rows |
| `i95g` | Verify TOON inspection through the isolated desktop WDIO host |
| `dtw` | Make Modler MCP easier for smaller models to discover, use and verify |
| `dtw.19` | Capture real paired Terra and stronger-model full/compact five-prompt benchmark runs |

### Procedural authoring

The [procedural plan](../../2026-12-21-procedural-authoring/implementation/plan.md) covers generated components and repeatable edits. S2 can demonstrate native UV and paint options without extending the generated component format.

| Suffix | Existing scope |
| --- | --- |
| `yd8v` | Build procedural models locally and apply native Modler transactions through MCP |
| `yd8v.7` | A7 Expose the opt-in generated component tool and runnable agent workflow |
| `yd8v.10` | A10 Apply and recover live regeneration as one undoable update |
| `yd8v.11` | A11 Add a comparative authoring harness and first-build examples |
| `yd8v.12` | A12 Deliver second-iteration recipes and publish measured rollout guidance |

### Animation and character evaluation

The [character trial](../../2026-12-20-character-workflow/evaluation/README.md) has a separate protocol. A1 and A2 add examples and controls. GIF job latency and exported cadence are separate from P1 playback.

| Suffix | Existing scope |
| --- | --- |
| `o8xz` | General-purpose animation and asset authoring in Modler |
| `o8xz.14` | Verify GIF dialog during playback on a desktop host |
| `irx5` | Verify native GIF jobs and dialog latency on a running desktop GPU build |
| `4bkk` | Verify character reference overlay and clearance in desktop UI |
| `41bo` | Run blind paired character guidance trials |

### Beginner workspace

Use the [workspace plan](../../2026-12-22-beginner-workspace/implementation/plan.md) for onboarding, participant evidence and prop work. R1 should leave the rest of the workspace undisturbed.

| Suffix | Existing scope |
| --- | --- |
| `ydco` | Make Modler approachable through a compact workspace, built-in props and My Props |
| `ydco.18` | F1 Pilot configurable wheels without destructive regeneration |
| `l5f1` | Verify beginner workspace geometry, placement and persistence on browser and desktop hosts |
| `wie7` | Observe first-time authors assembling a cart and editing a hand from Add |

### Salt Widow

The [native authoring recipes](../../2026-12-21-salt-widow/implementation/workflows.md) provide playback inspection examples. The ship has its own project and host checks.

| Suffix | Existing scope |
| --- | --- |
| `yzmj` | Build weathered high seas galleon in Modler |
| `gv46` | Salt Widow — mizzen sail disappears when viewed from behind |
| `2k97` | Verify Salt Widow desktop UI and frame cadence on an isolated WebGL host |

### Recovery and worker cancellation

Coordinate interruption cases with M1. A local abort test leaves desktop fault recovery and Save verification outstanding.

| Suffix | Existing scope |
| --- | --- |
| `y6fo` | Make agent-driven Modler sessions recoverable, responsive and verifiable |
| `y6fo.5` | Exercise timeout recovery, worker cancellation and Save on a real desktop host |

### Live texture editing

S1 needs to preserve texture ownership and avoid mutation of existing pixel buffers. Pairing and editor links remain with the Aseprite work.

| Suffix | Existing scope |
| --- | --- |
| `d1c` | Link Aseprite to Lowpoly Modler for live texture editing |
| `d1c.2` | Aseprite extension pairing and link pinning |

### Paint UI

Connecting the palette panel is independent of S1 raster changes and S2 motif reuse.

| Suffix | Existing scope |
| --- | --- |
| `oxt0` | Connect the Solid Palette panel to Paint |
