# Implementation plan for lowpoly-modler-fl8

## Increment checklist

This is the design index. Use `bd ready --parent lowpoly-modler-fl8` and `bd show <id>` for live status, ownership and blockers. Each step is independently demonstrable after its listed prerequisites.

- [ ] 1. P0 · lowpoly-modler-fl8.1 · Export the current or a saved camera without automatic recentering
- [ ] 2. P0 · lowpoly-modler-fl8.2 · Offer portrait, landscape and custom GIF output dimensions
- [ ] 3. P0 · lowpoly-modler-fl8.3 · Scrub a clean output preview with framing guides before encoding
- [ ] 4. P0 · lowpoly-modler-fl8.4 · Edit and lock named cameras independently of startup and output selection
- [ ] 5. P0 · lowpoly-modler-fl8.5 · Pilot a camera with free look, local movement and a picked orbit pivot
- [ ] 6. P1 · lowpoly-modler-fl8.6 · Monitor the output camera alongside editor frusta and target handles
- [ ] 7. P1 · lowpoly-modler-fl8.7 · Plan trim, sampling rate, speed, reverse and ping-pong on an output clock
- [ ] 8. P1 · lowpoly-modler-fl8.8 · Tune GIF palette and dithering with an honest output size estimate
- [ ] 9. P1 · lowpoly-modler-fl8.9 · Save and reapply portable animation export presets
- [ ] 10. P1 · lowpoly-modler-fl8.10 · Key camera pose and optics on a dedicated clip timeline lane
- [ ] 11. P1 · lowpoly-modler-fl8.11 · Aim at or ride a moving node with editable camera offsets
- [ ] 12. P1 · lowpoly-modler-fl8.12 · Generate editable dolly, truck, orbit, crane and looping drift moves
- [ ] 13. P1 · lowpoly-modler-fl8.13 · Create follow presets and editable spline flythroughs
- [ ] 14. P1 · lowpoly-modler-fl8.14 · Check loop seams and preview boundary motion in output time
- [ ] 15. P1 · lowpoly-modler-fl8.15 · Expose revision-checked camera bindings and key edits through native MCP
- [ ] 16. P1 · lowpoly-modler-fl8.16 · Preview bounded shot plans and camera comparison sheets over MCP
- [ ] 17. P1 · lowpoly-modler-fl8.17 · Report visibility and seam evidence for moving camera shots
- [ ] 18. P1 · lowpoly-modler-fl8.18 · Offer an optional Cinematographer role with camera-only editing
- [ ] 19. P2 · lowpoly-modler-fl8.19 · Switch cameras with a hard-cut lane on the clip timeline
- [ ] 20. P2 · lowpoly-modler-fl8.20 · Queue one GIF per chosen camera with explicit destinations
- [ ] 21. P2 · lowpoly-modler-fl8.21 · Add lossless animated PNG output with full alpha
- [ ] 22. P2 · lowpoly-modler-fl8.22 · Add animated WebP output with runtime capability checks
- [ ] 23. P2 · lowpoly-modler-fl8.23 · Deliver a playable video file through a supported encoder and muxer

## Execution

Start with a failing test for each slice. Ship the working UI or native tool together with its tests and guidance. Apply the [shared design and test strategy](../design/detailed-design.md). The numbered order is a recommended delivery order. Beads edges express hard dependencies. Coordinate changes to GifExportDialog.tsx, gifRenderer.ts and archive version allocation even for independent tasks. Step 1 and step 2 converge in step 3. Steps 7 and 8 can begin on the current pipeline. Steps 21–23 can reuse the same capture and clock contracts without waiting for another codec.

## 1. Export the current or a saved camera without automatic recentering

lowpoly-modler-fl8.1 · P0 · Build on current behavior.

Keep a deliberate zoom, lens and off-center subject through GIF capture. Preserve quick Fit for legacy callers.

In App.handleOpenGifExport freeze the full viewport state, effective up and clipping via Viewport.tsx and cameraControls.ts. Add explicit viewport, named and fit choices in GifExportDialog.tsx and gifDialogModel.ts. Extract fixed projection handling from turntableRenderer.ts into shared shot resolution. In gifRenderer.ts use the actual camera in world space and bypass GifCapturePivot and union fit for explicit views. Refresh lighting from the actual camera. Include source in request identity.

**Tests** — Extend gifRenderer.test.ts, renderProjection.test.ts and gifDialog.test.ts with panned perspective, zoomed ortho, top, rolled saved pose, hidden parts, missing ID, camera light and unchanged legacy fit. Compare projected landmarks within half a pixel at equal aspect. Assert the active document and rig stay unchanged.

**Demo** — At square aspect capture a cropped bow from the current view, then select garden-view while editing elsewhere. Both outputs retain their chosen framing. Fit still shows the entire animated scene.

## 2. Offer portrait, landscape and custom GIF output dimensions

lowpoly-modler-fl8.2 · P0 · Build on current behavior.

Let artists compose for the destination rectangle and see the actual dimensions before capture.

Normalize legacy size or explicit width and height in gifPlan.ts. Validate integer sides, pixel product and renderer limits. Add presets, swap, custom dimensions and viewport aspect shortcut to GifExportDialog.tsx. Carry dimensions into settings identity, frame buffers, logical lighting height, summary and encoded metadata. Keep vertical framing on aspect change. Exercise the existing fit path independently.

**Tests** — Extend gifPlan.test.ts, gifRenderer.test.ts, gifDialog.test.ts and gifEncoder.test.ts. Cover 960×540, 540×960, square compatibility, odd width row orientation, conflicting settings, zero, overflow and maximum dimensions. Decode dimensions and compare grid scale.

**Demo** — Select landscape and portrait on one clip, inspect the displayed size and decode matching rectangular frames with undistorted circles and no stretched pixels.

## 3. Scrub a clean output preview with framing guides before encoding

lowpoly-modler-fl8.3 · P0 · Integrate after lowpoly-modler-fl8.1, lowpoly-modler-fl8.2.

Judge the composition instantly and keep the final GIF preview available for color and timing checks.

Extract reusable private capture and single-sample access from withGifCaptureSession in gifRenderer.ts. Add a scrubber, current source frame, play/pause, thirds and safe guides to GifExportDialog.tsx. Reuse the frozen shot and gate for draft and encode. Cache the Fit union per plan. Coalesce drags, bound previews, supersede stale requests and revoke URLs. Keep Save tied to fresh encoded bytes.

**Tests** — Test gifDialogModel.ts and gifRenderer.ts for rapid scrubs, close, cancellation, project replacement, stale encodes, resource disposal and unchanged live playhead. Compare clean pixels with the same pre-encode frame. Extend test/desktop/specs/gif-export.e2e.mjs for byte identity.

**Demo** — Scrub a portrait crop at frames 0, 96 and 191 without a full encode. Toggle guides, encode once and verify the saved preview has no guides or editor helpers.

## 4. Edit and lock named cameras independently of startup and output selection

lowpoly-modler-fl8.4 · P0 · Integrate after lowpoly-modler-fl8.1.

Make a camera an inspectable scene object and protect the chosen shot while navigating elsewhere.

Add a Cameras section and inspector to App.tsx using namedCameraPicker.ts. Separate outputCameraId from presentation.defaultCameraId. Extend document.ts, projectManifest.ts, save-camera and edit validation for lock, manual near/far and normalized shift. Preserve up on capture and recall. Derive rotation, roll and reference focal length from canonical pose and FOV. Use the same optics in the resolver, including fixed render paths. Gate new fields and support undo.

**Tests** — Extend namedCameraPicker, cameraControls, projectManifest, projectArchive and renderProjection tests for up/roll, FOV conversion, invalid depth planes, lock bypass, deletion references, legacy combined features, startup, output choice, undo and redo. Run toolbar layout flow.

**Demo** — Open a project on its startup camera, choose another as output, shift and roll it, then lock it. Navigate freely and reopen the project. Output stays framed and replacement is blocked until unlocked.

## 5. Pilot a camera with free look, local movement and a picked orbit pivot

lowpoly-modler-fl8.5 · P0 · Integrate after lowpoly-modler-fl8.4.

Remove dependence on the initial origin and make deliberate placement reversible.

Extend cameraControls.ts, cameraGesture.ts and Viewport.tsx with explicit orbit and fly controls, translation, speed adjustment, focus on selection and picked pivot indicator. Free look keeps the eye fixed. Pilot a draft from the camera browser, snapshot the original rig, then Apply once or Cancel and restore. Gate commands on focus, active tool, lock and revision.

**Tests** — Extend cameraControls.test.ts, cameraGesture.test.ts, viewportCameraScene.test.ts and test/desktop/dom/viewport-camera-flow.mjs. Cover pole views, panned pivots, large scenes, text focus, paint, modifier conflicts, lost focus, Escape, stale apply and a single undo entry.

**Demo** — Fly behind the cave arch, orbit a picked dock light, cancel back to the exact working view, then apply the shot in one reversible operation.

## 6. Monitor the output camera alongside editor frusta and target handles

lowpoly-modler-fl8.6 · P1 · Integrate after lowpoly-modler-fl8.3, lowpoly-modler-fl8.4.

Keep a small independent output view visible while editing from another angle.

Add frustum, aim line and editable target handles to the helper layer in Viewport.tsx. Reuse the clean shot preview in a collapsible monitor keyed by output, gate, revision and playhead. Keep helpers out of scene bounds, picks outside camera mode and capture. Cap preview refresh and resolution, skip hidden work and dispose on project replacement.

**Tests** — Extend viewportCameraScene.test.ts and editorRenderer.test.ts for independent rigs, locked handles, resize, stale revision, clean renders, bounded active requests and released targets. Exercise narrow desktop layout and compare render counts with monitor closed.

**Demo** — Orbit the editor around the sub while the monitor stays fixed on the dock. Drag the target once, undo, then hide the monitor and verify preview work stops.

## 7. Plan trim, sampling rate, speed, reverse and ping-pong on an output clock

lowpoly-modler-fl8.7 · P1 · Build on current behavior.

Choose which authored poses appear and how long they display without editing animation keys.

In gifPlan.ts separate monotone presentation time from source indices. Map FPS presets to supported frame steps and speed to rational time scaling. Build sample holds before quantizing cumulative GIF boundaries. Support forward, reverse and bounce with explicit endpoint rules. Wire range and effective cadence through GifExportDialog.tsx, gifDialogModel.ts and both gifRenderer.ts passes. Provide a format-neutral sample schedule.

**Tests** — Extend gifPlan.test.ts, gifDialog.test.ts and gifEncoder.test.ts. Include uneven step, reverse holds, a two-pose bounce, invalid ranges, 0.25× and 2× speed, repeated and once endpoints and independently decoded delays. Keep existing full-clip timing tests.

**Demo** — Play abyss-drift as a 192-frame 8-second loop and a 96-sample 8-second loop. Demonstrate a trimmed reverse and 0–4 bounce without doubled turnaround frames.

## 8. Tune GIF palette and dithering with an honest output size estimate

lowpoly-modler-fl8.8 · P1 · Build on current behavior.

Control banding around the cave glow and understand the file size tradeoff before saving.

Add global palette budgets, optional ordered color dithering and an explicit alpha policy to gifEncoder.ts and gifRenderer.ts. Keep existing defaults, transparency slot and deterministic palette sample limits. Expose controls in GifExportDialog.tsx and include them in gifDialogModel.ts. Estimate from a bounded sample of compressed frames plus overhead, distinguish from raw working bytes and replace with exact encoded size.

**Tests** — Use independent decoding in gifEncoder.test.ts for color table size, alpha at 127/128, solid composition, repeated identical frames, deterministic dither and transparent disposal. Exercise cancellation, stale estimates, long clips and existing default parity in gifDialog and gifRenderer tests.

**Demo** — Compare low and high palette settings on a glow gradient. See a labeled estimate, then the actual byte count matching the encoded preview and saved file.

## 9. Save and reapply portable animation export presets

lowpoly-modler-fl8.9 · P1 · Integrate after lowpoly-modler-fl8.3, lowpoly-modler-fl8.7, lowpoly-modler-fl8.8.

Reuse aspect, timing and quality choices across projects without carrying stale scene references.

Add a versioned preferences adapter and named preset UI beside GifExportDialog.tsx. Normalize dimensions, timing, background, quality, direction and source strategy through the same planner. Keep camera, sequence and clip IDs project-local. Explain unresolved choices. Exclude paths and document data. Validate before replacing the current form.

**Tests** — Extend gifDialog.test.ts with round trips, conflicting names, unavailable storage, malformed or future settings, shorter clips, missing cameras, delete and preview supersession. Verify no project revision or undo impact.

**Demo** — Save a portrait looping preset, reopen another project, choose its own camera and clip and reproduce the same validated output controls.

## 10. Key camera pose and optics on a dedicated clip timeline lane

lowpoly-modler-fl8.10 · P1 · Integrate after lowpoly-modler-fl8.4.

Animate the output camera in sync with existing model motion and preview the same pose in GIF capture.

Add optional typed cameraTracks to animationTypes.ts. Extend animationClipValidation.ts, cloneAnimationClips, animationEdits.ts, document.ts and projectManifest.ts. Implement full camera pose keys, hold, linear and eased interpolation with shortest-arc quaternion rotation. Add keyed camera rows and key CRUD in AnimationTimeline.tsx and animationTimelineRows.ts. Connect playback and the animated source to the shot resolver and per-frame lighting. Keep GLB model tracks unchanged.

**Tests** — Test animationPose, animationEdits, animationClipValidation, timeline rows, storage and animatedExport for same-string node/camera IDs, lens/projection mismatch, duplicate and trimmed frames, clip copies, lock, undo and round trip. Compare out-of-order scrub, palette and render matrices at midpoint and endpoints.

**Demo** — Key an off-center move with a roll and lens change. Scrub and reopen the clip. Output follows the same path and ordinary model export retains only the original model tracks.

## 11. Aim at or ride a moving node with editable camera offsets

lowpoly-modler-fl8.11 · P1 · Integrate after lowpoly-modler-fl8.10.

Follow the vessel or attach a deck camera without inserting camera objects into the model hierarchy.

Add separate aim and ride controls to the inspector. Update document and manifest validation, clone paths, undo, delete and remap handling. Resolve after sampleClipPose using posed parent matrices. Transform points with scale and derive an orthonormal rotation for orientation. Store offsets in their declared spaces and preserve the world pose at binding and key conversion. Support aim plus roll and explicit detach.

**Tests** — Add resolver and archive cases for nested rotations, nonuniform scale, simultaneous ride and aim, moving parent, singular matrix, pole, missing node, zero direction, reparent, undo and frame order. Ensure scale does not change the lens and no orphan survives deletion.

**Demo** — Target nereid from a fixed camera, then ride it looking toward the dock. Detach at the current frame without an unexpected jump and reopen the saved binding.

## 12. Generate editable dolly, truck, orbit, crane and looping drift moves

lowpoly-modler-fl8.12 · P1 · Integrate after lowpoly-modler-fl8.10.

Create controlled camera movement quickly and leave normal editable keys behind.

Add pure camera motion generators next to animationEdits.ts and a timeline preset preview. Choose range, amplitude, axis, pivot, easing and loop intent. Sample multi-turn rotations into short arcs. Use periodic drift and orbit closure where applicable. Report key conflicts and preview a replacement range before one atomic edit. Preserve keys outside it.

**Tests** — Test generated keys, zero radii, too few frames, 360-degree rotation, boundary position and angular velocity, lock, collision cancellation, repeatability and undo. Verify playback in GIF capture.

**Demo** — Build an eight-second drift around the submarine, edit an intermediate key and undo the entire preset application. Show an orbit completing a full revolution.

## 13. Create follow presets and editable spline flythroughs

lowpoly-modler-fl8.13 · P1 · Integrate after lowpoly-modler-fl8.11, lowpoly-modler-fl8.12.

Stage an escort shot or a path threading through foreground flora with predictable aim.

Add a follow preset over ride and aim bindings. Provide control-point editing in Viewport.tsx and timeline duration, path preview and open/closed choices. Sample a centripetal spline by approximate arc length, stabilize up and bake bounded ordinary camera keys with explicit error and key-count limits. Reuse the preset collision preview and single undo transaction.

**Tests** — Cover repeated points, open endpoints, closed tangents, tight turns, near-vertical motion, uneven spacing, moving targets, excessive key demand and deterministic bake. Check the generated camera after a save/load cycle.

**Demo** — Preview and bake a path past a cave arch, then use follow to escort the submarine. Scrub both, edit resulting keys and confirm no geometry or model animation changed.

## 14. Check loop seams and preview boundary motion in output time

lowpoly-modler-fl8.14 · P1 · Integrate after lowpoly-modler-fl8.3, lowpoly-modler-fl8.7, lowpoly-modler-fl8.10.

Distinguish camera jumps and velocity changes from the intentionally omitted loop endpoint.

Add a pure seam report over the resolved shot and presentation schedule. Compare start and authored boundary, near-boundary motion, projected target displacement and lens changes. Show last-displayed, boundary and first samples together with source IDs in the preview. Separate deliberate cuts and ping-pong turns from missing coverage. Keep tolerances visible and advisory.

**Tests** — Test a seamless drift, equal endpoints with mismatched tangents, q and negative q, uneven steps, reverse, ping-pong, occluded target and one-shot range. Verify no extra output frame, mutation or automatic repair.

**Demo** — For abyss-drift show frames 191, 192 and 0, with 192 excluded from forward repeat bytes. Introduce and identify a lens discontinuity and a separate velocity jump.

## 15. Expose revision-checked camera bindings and key edits through native MCP

lowpoly-modler-fl8.15 · P1 · Integrate after lowpoly-modler-fl8.11.

Let an agent inspect and author the same camera data as the artist without editing model tracks.

Extend save-camera and add typed key and binding operations with scoped inspection in editDsl.ts and liveEditorApi.ts. Share editor validators, locks and undo. Include camera ID, clip ID, key selection and coordinate space in replies. Keep full and compact catalogs, generated edit schema, Rust helper references and docs/desktop-mcp.md in sync. Allow explicit key batches independent of preset availability.

**Tests** — Exercise DSL and native bridge, Rust stdio and schema checks for dry-run, stale revision, unknown node, invalid lens, locked camera, mixed-batch rollback, ID collision and paged inspection. Retain legacy camera command tests.

**Demo** — Inspect garden-view, create a separate tracking camera, preflight and commit two keys atomically, then inspect the sampled pose and undo. No scene object or existing motion track changes.

## 16. Preview bounded shot plans and camera comparison sheets over MCP

lowpoly-modler-fl8.16 · P1 · Integrate after lowpoly-modler-fl8.3, lowpoly-modler-fl8.7, lowpoly-modler-fl8.8, lowpoly-modler-fl8.10.

Let agents configure and compare intended output without saving media or moving the editor camera.

Extend sceneRender.ts and liveEditorApi.ts with a read-only validated shot plan and sampled previews. Reuse the output clock, gate and resolved camera. Accept explicit camera/frame pairs within existing sheet limits. Return revision, source frames, effective gate, per-cell matrices, timing, coverage and normalized settings suitable for the dialog. Update compact_render_preview.rs, full schemas, examples and helper metadata. Keep legacy static calls stable.

**Tests** — Extend sceneRender.test.ts, renderProjection.test.ts and Rust full/compact fixtures. Compare preview and pre-encode frames, test invalid combinations, oversized sheets, missing camera, stale revision, cancellation and no file or history effects.

**Demo** — Compare a static view and moving escort at matching source frames in one bounded sheet. Reuse the returned plan in the dialog and show equivalent composition and duration.

## 17. Report visibility and seam evidence for moving camera shots

lowpoly-modler-fl8.17 · P1 · Integrate after lowpoly-modler-fl8.14, lowpoly-modler-fl8.16, lowpoly-modler-4m0.16.

Find sampled frames where the moving camera clips the bow or foreground flora conceals the vessel.

Build on the existing static margin and contrast issue lowpoly-modler-4m0.16. Feed each resolved camera matrix and posed target into sceneRender.ts and compact_review_model.rs. Aggregate per-frame clipping, occlusion, separation, worst sampled margins and seam evidence with exact IDs and omitted counts. Require matched matrices when comparing baselines. Respect existing visibility and payload limits.

**Tests** — Extend reviewVisibility.test.ts, reviewBaselineCompare.test.ts and Rust compact review tests with moving cameras, deliberate crops, transparent foreground, missing masks, incomplete coverage, different matrices and changed lighting. Assert no conclusions about unsampled frames.

**Demo** — Compare a passing-camera shot and an escort over sampled Hadal Garden frames. Show the weakest measured margin, distinguish occlusion from intentional crop and include boundary evidence without claiming full coverage.

## 18. Offer an optional Cinematographer role with camera-only editing

lowpoly-modler-fl8.18 · P1 · Integrate after lowpoly-modler-fl8.15, lowpoly-modler-fl8.16, lowpoly-modler-4m0.6.

Delegate composition while protecting the model, appearance, model animation and delivery permissions.

Extend the trusted role matrix, prompts, routes and allowlists in modler-mcp/src/specialist.rs, src-tauri/src/acp/specialist.rs and desktopAcpClient.ts. Integrate setup from lowpoly-modler-4m0.6. Permit scoped camera data and key changes, subject reads and shot previews. Enforce nested command restrictions, writer ownership and revision checks. Route review independently. Document activation and unsupported hosts.

**Tests** — Add role fixtures beside specialistAnimationKiosk.test.ts and specialistModeC.test.ts plus Rust stdio and acp_specialist tests. Verify advertised and enforced capability parity, denied mixed edits, attempted role escalation, stale handoff, no export grants and unchanged default workflow.

**Demo** — Opt in, assign a camera move, preview it and hand it to a fresh reviewer. Demonstrate denial of a model-key edit and a file save. Disable the role and verify the legacy catalog.

## 19. Switch cameras with a hard-cut lane on the clip timeline

lowpoly-modler-fl8.19 · P2 · Integrate after lowpoly-modler-fl8.10, lowpoly-modler-fl8.16.

Compose an establishing view, escort and dock reveal on one continuous clip.

Add a sorted optional cut list to the clip, with native validation, clone, history and manifest gates. Add insert, retime and remove in AnimationTimeline.tsx. Resolve by source frame before camera evaluation, expose sequence mode to the preview, GIF and MCP shot plan. Explicit camera override ignores cuts. Reject unresolved IDs and surface intentionally discontinuous transitions in review.

**Tests** — Test first cut at zero, duplicate, delete, trim, copy, reorder, exact cut frame, step across a cut, reverse, repeat, locked cameras and round trip. Verify static overrides and continuous node motion. Update schemas and native tests.

**Demo** — Switch among three cameras at 0, 48 and 144 in abyss-drift. Scrub both sides of the cuts, compare the MCP sheet and output, and play the same clip through one override camera.

## 20. Queue one GIF per chosen camera with explicit destinations

lowpoly-modler-fl8.20 · P2 · Integrate after lowpoly-modler-fl8.3, lowpoly-modler-fl8.7, lowpoly-modler-fl8.8, lowpoly-modler-fl8.10.

Produce separate angle variations without changing the active viewport or manually repeating the entire setup.

Add a multi-camera queue to GifExportDialog.tsx over a shared frozen plan. Show sanitized unique file names before writing. Render serially, release per-job bytes and respect browser download and desktop destination consent through gifFile.ts and src-tauri/src/files.rs. Support per-item outcomes, cancel pending jobs and retry failed selections. Never silently overwrite an existing destination.

**Tests** — Test duplicate and unsafe names, changed projects, disk errors, chooser cancellation, partial completion, repeated runs, bounded memory and consistent timing. Exercise native save and browser download routes with temporary destinations.

**Demo** — Queue three camera views of one clip, cancel after the first, inspect the outcome and retry the remaining views without rewriting the first file.

## 21. Add lossless animated PNG output with full alpha

lowpoly-modler-fl8.21 · P2 · Integrate after lowpoly-modler-fl8.3, lowpoly-modler-fl8.7.

Offer a full-color alternative for luminous gradients and soft edges while retaining the same shot and timing.

Reuse the private frame stream and rational schedule from the GIF workflow. Add an APNG sink with full-frame RGBA, explicit frame controls, sequence numbering, CRCs, fractional holds and loop semantics. Evaluate existing PNG and compression utilities for reuse. Add format choice, preview, MIME, extension and save adapters on desktop and web. Preserve GIF defaults.

**Tests** — Independently decode output for timing, color, alpha, row orientation and repeat count. Verify partial transparency at moving edges, malformed sizes, cancellation, long clips, correct extension and no GIF regressions.

**Demo** — Preview and save a transparent rectangular animation in a disposable test directory, decode the first and midpoint frames and compare their RGBA and total duration against the clean capture.

## 22. Add animated WebP output with runtime capability checks

lowpoly-modler-fl8.22 · P2 · Integrate after lowpoly-modler-fl8.3, lowpoly-modler-fl8.7.

Offer compact full-color loops where an animated encoder is supported.

Choose and record a compatible animated WebP encoder after testing packaging, license, alpha, performance and offline use on supported targets. Implement a bounded adapter with explicit loop, blend and disposal, cumulative millisecond timing, quality and transparency options. Wire supported previews, file filtering and save routes. Explain unavailable targets before capture.

**Tests** — Decode a multi-frame WebP independently and check frame count, alpha, disposal, duration and loop flags. Test encoder absence, one-frame fallback rejection, oversized jobs, abort, web and desktop capability reporting and unchanged GIF export.

**Demo** — On a supported target save a moving escort view as animated WebP, verify playback length and demonstrate the unavailable-format message on a simulated unsupported target.

## 23. Deliver a playable video file through a supported encoder and muxer

lowpoly-modler-fl8.23 · P2 · Integrate after lowpoly-modler-fl8.3, lowpoly-modler-fl8.7.

Export a longer camera move with predictable timestamps and a widely playable container.

Select and document one viable codec and container using runtime capability probes and a packaging and licensing check. Pair encoder and muxer, e.g. supported WebCodecs plus a compatible WebM muxer. Use source-independent timestamps from the shared plan, bounded queues, flush and close, explicit opaque background and a single pass for a non-looping player. Expose actual MIME, extension, preview and native or web save. Explain unsupported targets before rendering.

**Tests** — Use an independent demux and decode check for dimensions, seekable duration, first and last timestamps, moving camera and correct color. Cover unsupported codec, odd sizes, cancellation, flush error, released frames, playback and correct save extension. Verify no raw chunk stream is presented as a file.

**Demo** — Play a complete eight-second dock approach in a supported external player from a disposable fixture. Show a clear fallback when that codec and container pair is unavailable.
