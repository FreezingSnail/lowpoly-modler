# Modler playback and concurrency review

23 December 2026 · Fleeting Glow runway · Bead `lowpoly-modler-6fl7`

**Keep pose sampling local. First measure and reduce the editor work triggered by each tick.** Modler already uses workers and native Rust for expensive jobs. The next Rust candidate is batched mesh contact testing, conditional on how much time remains there after reducing the cost of preparing each job.

## What we observed

Revision 103 had 305 parts, 19,853 faces, 27 groups and a four-second loop at 24 fps. These are representative partial windows from the live editor at 840 × 558 CSS pixels and 1680 × 1116 drawing pixels.

| View | Samples and duration | Completed Hz | Median interval | p95 | Draw calls | Submitted triangles |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Wireframe Only | 29 in 2.950 s | 9.49 | 105 ms | 119 ms | 1,003 | 209,722 |
| Solid | 32 in 2.907 s | 10.66 | 94 ms | 103 ms | 698 | 21,886 |

The clip advances by elapsed time. At 94 ms between completed frames the playhead typically advances over two authored frames, which can make a smooth stride look abrupt. Displaying every authored frame would allow about 41.7 ms per frame. The [viewport receipt](../../../src/viewport/Viewport.tsx#L5850) records CPU completion after WebGL submission. It cannot distinguish JavaScript, layout, scheduling delays and GPU backpressure, or establish actual presentation times. These short observations were taken while changing display settings. They support investigating costs shared by both modes, without assigning all lag to a single cause.

## Where the work runs

| Path | Execution and implications |
| --- | --- |
| Live animation | [App](../../../src/App.tsx#L3060) advances the workspace on `requestAnimationFrame`. The [workspace](../../../src/ui/animationWorkspace.ts#L539) reuses resolved tracks and publishes a fresh pose. The [root subscription](../../../src/App.tsx#L1987) makes the application eligible to render on every fractional frame. |
| Viewport | The [pose effect](../../../src/viewport/Viewport.tsx#L6182) applies matrices, updates bounds, selection and tools. Separate effects synchronize edges and rig display. A [coalescing scheduler](../../../src/viewport/Viewport.tsx#L2488) requests a render. These steps and Three.js submission share the UI thread. WebGL executes graphics work on the GPU. Scheduling callbacks asynchronously still leaves their CPU work on the same thread. |
| Background browser jobs | Web Workers handle [simplification](../../../src/scripting/runSimplifyWorker.ts), [Manifold mesh union](../../../src/editor/weldKernel.worker.ts) and [post-union reconstruction](../../../src/editor/weldPostUnion.worker.ts), [GIF encoding](../../../src/export/gifEncoderWorker.ts), [project archives](../../../src/storage/projectArchiveWorker.ts) and [incremental recovery](../../../src/storage/projectArchiveIncremental.ts). Several paths transfer owned buffers. Incremental recovery retains a worker and reuses encoded entries. |
| Motion diagnostics | [Automatic pair review](../../../src/scripting/liveEditorApi.ts#L33117) computes the base inspection synchronously before starting a [worker](../../../src/scripting/runMotionReview.ts#L7). The worker receives the document via structured cloning. This runs on request, separately from normal playback. |
| Desktop and Rust | The desktop host has [scene server threads](../../../src-tauri/src/scene/server.rs#L305), [texture service threads](../../../src-tauri/src/texture/server.rs#L50), [async file commands](../../../src-tauri/src/files.rs#L494) and a [native normal baker](../../../src-tauri/src/normal_bake.rs#L255) using `spawn_blocking`. The [bake host runner](../../../src/editor/normalBakeHostRunner.ts) selects Rust/Wasm in a worker on web and native Rust over binary IPC on desktop, with a TypeScript worker fallback. |

## CPU experiment

Run the [probe](cpu-probe.mjs) from the repository root with installed dependencies.

```sh
node --import tsx docs/planning/2026-12-23-runway-playback/cpu-probe.mjs
```

Ranges below are medians from three runs on Apple M3 Pro, Node 26.0.0. The synthetic scene has 305 untextured meshes, 19,840 faces, 27 groups and 2,326 model keys across 40 tracks. It excludes camera keys, React, layout, native IPC and WebGL drawing. Each operation was measured independently.

| Operation | Median per operation |
| --- | ---: |
| Sample resolved tracks | 0.007 ms |
| Resolve and sample tracks again | 0.286–0.315 ms |
| Read timeline loop status and row data for one normal dock update | 1.30–1.37 ms |
| Apply pose and read scene bounds | 0.338–0.349 ms |
| Synchronize model edge display in Solid | 0.120–0.129 ms |
| Automatic review of 24 parts over 97 samples | 33.2–36.7 ms per job |
| Caller time posting the full document to a warm Node worker | 12.34–12.50 ms per job |
| Caller time posting only requested meshes, retaining all nodes and tracks | 1.58–1.60 ms per job |

The probe checks equality of the complete and scoped review results, including four candidate pairs and all 97 samples. The transport timer covers the synchronous call to `postMessage` only. It excludes payload preparation, worker startup, receiver work and return. Production scoping must handle group expansion, intended pairs, track targets, parent transforms and stale revisions. Never transfer live editor buffers that would become detached.

## Decisions

**Playback first · `w2ir`.** Trace one sample from clock to store publication, React commit, layout and effects, pose application, render scheduling and submission. Record GPU time separately where supported. Compare warmed production desktop and web runs against development with the same camera, resolution, selection and overlays. Use median and p95 intervals and input latency. The isolated CPU figures leave most of the 94 ms interval unexplained.

The [dock](../../../src/ui/AnimationTimeline.tsx#L78) and [transport](../../../src/ui/AnimationTimelineTransport.tsx#L26) together ask for four [loop evaluations](../../../src/ui/animationTimelineController.ts#L474) per normal render. The [track area](../../../src/ui/AnimationTimelineTracks.tsx#L156) visits 2,327 key buttons including the camera. Cache closure by document and clip identity, cache rows with selection inputs, and separate playhead updates from stable rows. Keep play, pause, scrub, undo, drag and selection behavior intact. A mutable controller alone is an unsafe memoization key. Avoid a worker or native round trip for each pose.

**Secondary work · `mtv8` and `yaxx`.** [Model display](../../../src/viewport/modelDisplay.ts#L229) still synchronized 305 edge entries in Solid. Defer hidden work when useful and refresh before showing edges. The measured warm cost was small. For authoring, [batch painting](../../../src/scripting/liveEditorApi.ts#L20935) calls a [full pixel copy](../../../src/paint/shapes.ts#L189) per covered primitive. Prefer one private scratch buffer per validated batch. Painting costs do not recur during ordinary playback.

**Rust experiment · `fjzv` then `lxcz`.** Scope motion requests and resolve tracks once per job. Currently [automatic review](../../../src/editor/automaticMotionReview.ts#L116) calls [clipPoseOverrides](../../../src/editor/animationPose.ts#L857) on every sample. Then profile [exact surface checks](../../../src/editor/surfaceDistance.ts#L450) on contact-heavy jobs. If they dominate, compare optimized TypeScript with one packed job per review using portable Rust/Wasm and native Rust. Keep editing, undo and revision acceptance in the editor.

There is a useful [precedent in the normal-bake measurements](../2026-12-18-editor-performance/research/a13-normal-bake-selection.md#measurements-apple-m3-pro-macos-arm64-node-v2600). On the multi-page case the warm desktop median fell from 1,149 to 444 ms and the web median from 1,302 to 712 ms. The small web case had a cold-start regression. Use the same suggested adoption threshold of 20% lower end-to-end median on two large jobs per host, including packing and transport. Check a small control, cold start, peak memory, responsiveness, equivalent geometry results, cancellation and stale responses. Retain the simpler path if the benefit is inconclusive.
