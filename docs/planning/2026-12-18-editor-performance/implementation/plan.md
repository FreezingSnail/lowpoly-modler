# Implementation plan

## Delivery checklist

Each row maps to a single Bead. Use `bd ready --parent lowpoly-modler-a8h` and the individual Beads for live status. This table records the delivery sequence and required inputs. Priority orders independent work. See the [design](../design/detailed-design.md) for shared contracts, evidence requirements and rollback.

| Step | Bead | Priority | Requires | Outcome to verify |
| --- | --- | --- | --- | --- |
| A1 | `lowpoly-modler-a8h.1` | P0 | Independent | Reuse unchanged recovery archives across edits and selections |
| A2 | `lowpoly-modler-a8h.2` | P0 | Independent | Redraw point visibility and pivot overlays only when inputs change |
| A3 | `lowpoly-modler-a8h.3` | P0 | Independent | Batch eligible opaque triangles while preserving face and paint hits |
| A4 | `lowpoly-modler-a8h.4` | P0 | Independent | Reuse normal bake spatial buckets for neighboring samples |
| A5 | `lowpoly-modler-a8h.5` | P1 | Independent | Encode explicit saves and pinned snapshots off the UI thread |
| A6 | `lowpoly-modler-a8h.6` | P1 | A1, A5 | Persist recovery in the background without stale writes or lost reloads |
| A7 | `lowpoly-modler-a8h.7` | P1 | Independent | Use pose updates for eligible modeling drags |
| A8 | `lowpoly-modler-a8h.8` | P1 | A2, A3 | Cull raycast candidates conservatively during moving views |
| A9 | `lowpoly-modler-a8h.9` | P1 | Independent | Send desktop project and export bytes through binary Tauri IPC |
| A10 | `lowpoly-modler-a8h.10` | P1 | Independent | Move welded exterior and paint reconstruction into a cancellable worker |
| A11 | `lowpoly-modler-a8h.11` | P1 | A4 | Compare a portable Rust normal baker in an offline Wasm worker |
| A12 | `lowpoly-modler-a8h.12` | P2 | A11, A9 | Benchmark native Rust normal baking over cancellable desktop IPC |
| A13 | `lowpoly-modler-a8h.13` | P2 | A12 | Select and ship the measured normal bake backend per host |
| A14 | `lowpoly-modler-a8h.14` | P2 | Independent | Keep GIF encoding responsive with bounded frame handoff |
| A15 | `lowpoly-modler-a8h.15` | P2 | Independent | Prune exact triangle tests in paged scene intersection inspection |
| A16 | `lowpoly-modler-a8h.16` | P2 | A6 | Reuse unchanged archive inputs across repeated background saves |

```mermaid
flowchart LR
  A1 --> A6
  A5 --> A6
  A6 --> A16
  A2 --> A8
  A3 --> A8
  A4 --> A11
  A11 --> A12
  A9 --> A12
  A12 --> A13
  A7[ A7 Drag preview ]
  A10[ A10 Weld ]
  A14[ A14 GIF ]
  A15[ A15 Intersections ]
```

A1–A4 address the four strongest observations. Start there. A1, A5, A6 and A7 touch App.tsx. Coordinate those edits, especially the difference between preview and commit. A2, A3, A7 and A8 share the scene and viewport. A5 and A9 meet at the encoded byte boundary. Keep the A11–A13 experiments opt-in until the host decision. Coordinate A3 with lowpoly-modler-4m0.12 and A14 with lowpoly-modler-fl8.8 through related links. Neither requires waiting for an unrelated UI feature.

For each step, capture a baseline before changing behavior, add the regression first, integrate the working increment and attach the demo and validation evidence to its Bead. Keep fixtures read-only. Document unsupported hosts or inaccessible tools explicitly.

## A1. Reuse unchanged recovery archives across edits and selections

Remove redundant archive compression from the existing 400 ms recovery path while preserving v1 reload behavior. This step can start from the existing editor.

**Test first.** Extend unsavedRecovery.test.ts, session.test.ts and test/desktop/dom/unsaved-recovery-flow.mjs. Count encodes on two consecutive dirty gestures, selection, undo, replacement and save with an intervening edit. Exercise corrupt, oversized and quota-refused payloads.

**Implementation.** In src/editor/unsavedRecovery.ts and src/App.tsx retain at most the saved and latest committed encodings by immutable identity and project generation. Rebuild metadata, checksum and size check. Observe commit and baseline transitions independently of React document identity. Invalidate on clear, replacement and teardown.

**Acceptance.** After warming both slots, a new document encodes once and a selection-only change zero times. No preview is persisted. Reload restores latest committed data, baseline and selection. Clean and discard remove recovery.

**Demo.** Rename a Garden part, change selection, force reload and then save. Show encoding counts, restored state and clean reload.

## A2. Redraw point visibility and pivot overlays only when inputs change

Stop repeated visibility rays and DOM writes at rest without delaying camera or interaction feedback. This step can start from the existing editor.

**Test first.** Extend shapeVisibility.test.ts, shapeSelection.test.ts and test/desktop/dom/viewport-sync-flow.mjs with counters, mixed visible and hidden corners, moving occluders, projection changes, resize, leave and cancel. Verify paint sample order.

**Implementation.** Replace the perpetual overlay loop in src/viewport/Viewport.tsx with coalesced render, pivot, occlusion and layout invalidations. Handle camera, viewport, all occluders, pose, selection, modes, hidden state and renderer recreation. Coalesce hover only and drop stale pointer work.

**Acceptance.** After one settled frame, two idle seconds trigger zero new corner rays or pivot writes. Every relevant change refreshes by the next scheduled frame. No missed final input or post-dispose callback.

**Demo.** Enter Edit Points, stop moving, orbit, hide an occluder and switch modes. Show idle counts and accurate corner targets.

## A3. Batch eligible opaque triangles while preserving face and paint hits

Reduce material changes on painted Garden and Abyss meshes beyond adjacent-run coalescing. This step can start from the existing editor.

**Test first.** Extend sceneObjects.test.ts and meshGeometry.test.ts. Replace the universal A/B/A expectation with eligible and fallback cases. Cover indices above 65535, seam UVs, instance hits, ties, alpha, disposal and undo. Run denseSceneProfile.test.ts and matched viewport-performance-flow.mjs captures.

**Implementation.** In src/viewport/sceneObjects.ts and meshGeometry.ts add stable render-only material indices and an inverse triangle map at hit resolution. Preserve canonical spans, batch slots, UVs, normals, exports and ordering-sensitive fallbacks. Use the existing browser interception even if lowpoly-modler-4m0.12 is pending.

**Acceptance.** Eligible opaque A/B/A uses two groups with identical canonical hits. Unsupported surfaces retain order. Show fewer root groups and measured WebGL calls on Optimized Garden at equal visible triangles with image and pick parity. Report fallback counts and Colony regression data.

**Demo.** Orbit Split shale in Optimized Garden, pick and paint alternating faces, undo, and compare matched draw calls and screenshots.

## A4. Reuse normal bake spatial buckets for neighboring samples

Reduce repeated cell lookup work in the production TypeScript normal baker and set the comparison baseline. This step can start from the existing editor.

**Test first.** Extend normalBakeKernel.test.ts and normalBakeJobs.test.ts with ridge, cell crossings, moving sample directions, large and degenerate triangles, ambiguous hits, multiple pages, tighter budgets, timeout and cancellation. Compare full results against uncached execution.

**Implementation.** Cache just the last six grid bounds and ordered bucket references per invocation in src/paint/normalBakeKernel.ts. Always repeat narrow-phase rays, visited stamps, large-triangle checks, source usage and tie handling. Add deterministic query counters in the test harness.

**Acceptance.** Repeated equal bounds perform one bucket lookup pass. All pixels, statistics, source-use arrays and errors agree. Attach cold and warm benchmark data for 256/512/1024 and a real multi-page workload.

**Demo.** Bake the same receiver through the editor worker and show matching result digests, reduced lookup counts and elapsed time.

## A5. Encode explicit saves and pinned snapshots off the UI thread

Keep the editor usable while producing project archives for web download, desktop save and MCP snapshot. This step can start from the existing editor.

**Test first.** Cover worker startup, timeout, invalid reply, cleanup and round-trip textures including normals and height. Extend projectArchiveWorker, projectLifecycle, projectIo, projectFile and saveSnapshot tests. Check browser download, dialog cancellation, replacement, edits during save and immutable buffers.

**Implementation.** Add an encoder alongside src/storage/projectArchiveWorker.ts. Use the canonical codec with owned inputs and transferable output. Connect src/ui/projectFile.ts, src/desktop/projectIo.ts, App.tsx and liveEditorApi.ts. Pin generation, revision and filename before awaiting. Guard write dispatch against replacement and preserve one pending save.

**Acceptance.** Successful saves advance only the captured baseline. MCP snapshots decode with their original metadata. No new project can receive an old write. Supported worker paths perform zero main-thread ZIP/PNG encodes. Report dispatch clone, encode, return and peak memory separately.

**Demo.** Save Colony, edit during encoding and reopen the output. Show the captured version on disk, the newer edit still dirty and a responsive UI.

## A6. Persist recovery in the background without stale writes or lost reloads

Move uncached recovery work off the interaction path while protecting the latest committed revision. Build on A1 and A5.

**Test first.** Delay and reorder fake worker completions around save, undo, discard, active preview, selection and project replacement. Run unsaved-recovery-flow.mjs and test/desktop/specs/unsaved-recovery.e2e.mjs with forced reload, refusal and over-limit cases.

**Implementation.** Use A1 slots and A5 encoding in App.tsx and unsavedRecovery.ts. Keep one in-flight and one latest pending recovery, prioritize explicit saves, and invalidate by epoch on clear or replacement. Refresh metadata when selection changes. Reserve synchronous fallback for lifecycle boundaries or unsupported environments. Measure dispatch and storage separately.

**Acceptance.** Old completions cannot resurrect cleared recovery. A pending newer revision cannot reuse an earlier success flag. Dirty unload persists the latest committed snapshot or warns. Normal debounced recovery runs zero UI-thread archive encodes. Report p95 and longest task on both large fixtures.

**Demo.** Make rapid edits and reload before and after completion. Show the latest committed state or protection prompt, then save and confirm no late recovery.

## A7. Use pose updates for eligible modeling drags

Reduce full-scene work during transform gestures without changing undo or animation semantics. This step can start from the existing editor.

**Test first.** Extend session, partTransform and denseSceneProfile tests and run multi-transform-flow.mjs plus viewport-sync-flow.mjs. Compare nested groups, linked parts, lights, mirrored transforms, selection or lock changes, Escape, Auto Key and undo to the structural path.

**Implementation.** Route baseline-relative position, rotation and scale previews through the existing DocumentScene.applyPose path in App.tsx and Viewport.tsx. Keep session hooks, exact final sample, bounds, guides, outlines, rest lighting and picking coherent. Retain structural fallback for pivots, changed topology, animation and unsupported selections.

**Acceptance.** Eligible drag motion causes zero structural scene syncs after setup. Release applies the final sample and performs one committed sync and undo step for a change. Cancel and no-op create none. Report matched drag latency and matrix parity.

**Demo.** Drag a Colony assembly, cancel, repeat to release and undo. Show pose and structural counters with correct outlines and final placement.

## A8. Cull raycast candidates conservatively during moving views

Reduce the remaining per-frame cost of moving Edit Points and hover on dense scenes. Build on A2 and A3.

**Test first.** Compare accelerated and exhaustive queries in shapeVisibility, shapePicking, paintInteraction and denseSceneProfile tests. Include silhouettes, thin geometry, equal-depth ties, near/far restoration, stale bounds, instance slot changes, hidden parts and moved parents.

**Implementation.** Add a bounds query at the sceneObjects.ts and Viewport.tsx boundary. Refit with pose, instance and visibility changes. Preserve root order, exact hit filtering, five-offset depth rule and canonical remapping. Reuse scratch storage and keep a full-scan fallback. Benchmark build cost before adding a deeper hierarchy.

**Acceptance.** Every sampled hit, UV and corner visibility agrees with the reference. Reduce exact object tests on sparse views and report construction, refit and moving-camera p95 on dense and small projects. Avoid enabling a slower path on small inputs.

**Demo.** Orbit a mixed-visibility Garden part and paint near an occlusion edge. Show fewer candidates and identical targets with acceleration toggled.

## A9. Send desktop project and export bytes through binary Tauri IPC

Remove avoidable number-array conversions from large desktop writes and measure readback separately. This step can start from the existing editor.

**Test first.** Use projectIo.test.ts, Rust file tests and desktop workflow and GIF specs. Cover Unicode, invalid metadata, cancellation, empty and large payloads, stalled active save across replacement, staging failure and unchanged prior file. Compare byte digests and transport allocation.

**Implementation.** Coordinate src/desktop/projectIo.ts, src-tauri/src/files.rs and command registration. Use raw binary requests with validated display-name metadata. Keep path authority, destination ownership, existing extensions, atomic staging and dialog outcomes. Profile open before changing its response. Keep the browser and public MCP transports unchanged.

**Acceptance.** Converted writes send one raw buffer with zero byte-array expansion. Output bytes and display names match. Failed or canceled writes preserve prior state. Record IPC times and memory for large archive and export payloads and a disposition for reads.

**Demo.** Save and reopen a painted project with a Unicode name, export a GIF, cancel another save and compare payloads and transport profiles.

## A10. Move welded exterior and paint reconstruction into a cancellable worker

Keep UI and MCP weld candidates responsive after the existing Manifold union finishes. This step can start from the existing editor.

**Test first.** Run weldPartsAction, weldExterior, weldSurfaceMapping, weldSurfaceBake, weldPreview and liveEditorApiWeld tests. Exercise slivers, partial coverage, textured seams, overflow, cancellation in each phase, worker crash and project replacement. Verify offline packaged Weld Parts.

**Implementation.** Instrument src/editor/weldPartsAction.ts and src/paint/weldSurfaceBake.ts by phase. Offload exterior reconstruction, mapping and rasterization using minimal owned inputs, deterministic reserved IDs and copied source textures. Share candidate computation with liveEditorApi.ts. Preserve staged errors and validate revision and generation before applying.

**Acceptance.** UI and MCP produce equivalent geometry, UVs, texture bytes and counts. No partial publication, detached document pixels or leaked worker on failure. Report union, reconstruction, mapping, raster and transfer costs.

**Demo.** Weld painted parts, cancel after union, then repeat successfully and undo. Compare preview and final surface digests.

## A11. Compare a portable Rust normal baker in an offline Wasm worker

Determine whether a shared Rust implementation improves on the optimized TypeScript worker in the web app. Build on A4.

**Test first.** Use Rust golden vectors and the same TypeScript ridge, overlap, source usage, real multi-page, malformed and budget fixtures. Check cancellation, unavailable module fallback, cold dev startup, production subpath, CSP and offline packaged load. Measure JS/Wasm copies, cold and warm time, asset size and memory.

**Implementation.** Add a Tauri-free Rust bake crate and a small wasm-bindgen adapter in the src-tauri workspace. Expose an opt-in comparison through normalBakeKernel.worker.ts using A4 packed jobs. Pin build inputs and emit local assets for Vite and the nested Pages base. Keep ordinary builds working with the default TypeScript path.

**Acceptance.** Run a real bake through both executors and record full result and error parity or a reproducible rejection. Deliver an isolated repeatable comparison and a per-workload recommendation. No full-scene serialization or production switch.

**Demo.** Select each executor in a comparison build, bake the same pages offline, cancel another job and display digests and phase timings.

## A12. Benchmark native Rust normal baking over cancellable desktop IPC

Find out whether avoiding Wasm on desktop repays native transfer and supervision costs. Build on A11 and A9.

**Test first.** Validate Rust parsing of lengths, overflow, stride, count, version and trailing bytes before allocation. Exercise timeout, cancel, late replies, teardown and generation changes in normalBakeJobs and packaged normal-bake-kernel flows. Benchmark the same jobs as TypeScript and Wasm with packing and transport.

**Implementation.** Reuse the A11 crate and A9 raw request conventions. Implement a bounded, versioned binary job frame and off-thread Tauri executor with per-window request ownership, cancellation between rows, cleanup, and stale-result rejection. Keep the experimental command out of normal builds pending A13.

**Acceptance.** Produce native parity and end-to-end timing and memory evidence or document an explicit technical rejection with a reproducer. No partial state, persistent jobs or cross-window results. Preserve the existing packaged defaults.

**Demo.** Run a packed multi-page bake through desktop comparison mode, cancel mid-job and compare successful output to the web reference.

## A13. Select and ship the measured normal bake backend per host

Finish the experiment with a supported default on web and desktop and no unused runtime dependencies. Build on A12.

**Test first.** Run cold and warm comparisons on two substantial jobs per host and small controls. Verify exact pixels, counters, errors, fallback, timeouts, offline asset loading, Pages base, packaged desktop and no dev reload. Check typecheck, builds and relevant Cargo suites.

**Implementation.** Use the design promotion criteria to choose an executor per host. Integrate winners into normalBakeJobs and the existing worker supervisor with a tested TypeScript fallback. Wire reproducible toolchain steps into Pages and desktop builds only where required. If neither wins, retain A4 and remove experimental production wiring. Publish the decision and rollback steps.

**Acceptance.** Document executor, versions, timing, transfer, peak memory and size for each host. Promote only with parity, stable packaging and the proposed 20% end-to-end median benefit on two large jobs without new UI stalls. Inconclusive results retain optimized TypeScript. No stranded commands or mandatory unused tools.

**Demo.** Use the ordinary Bake action on web and packaged desktop without a comparison switch. Demonstrate fallback with the optional backend unavailable.

## A14. Keep GIF encoding responsive with bounded frame handoff

Separate GPU readback from palette and compression costs and reduce export stalls without changing GIF output. This step can start from the existing editor.

**Test first.** Extend gifRenderer, gifEncoder and gifDialog tests and desktop GIF export. Independently decode timing, disposal, transparency, solid backgrounds and palette results. Exercise cancellation during sampling and encoding, stale dialogs, slow consumers and long clips.

**Implementation.** Instrument src/export/gifRenderer.ts and gifEncoder.ts across palette sampling, capture, readback, encode and finish. Where encoding dominates run StreamingGifEncoder in a worker with bounded outstanding frames, ordered acknowledgments and owned buffers. Where readback dominates, optimize capture scheduling first. Coordinate with lowpoly-modler-fl8.8 without adding palette controls.

**Acceptance.** Preserve default output, frame order, timing and exact preview/save bytes. Bound queue depth and peak memory independently of frame count beyond existing encoded output. Show lower UI blocking on a representative clip with phase data and clean cancellation.

**Demo.** Export a Garden clip, interact during processing, cancel and retry. Compare readback, encode, maximum queue depth and decoded frames.

## A15. Prune exact triangle tests in paged scene intersection inspection

Reduce expensive triangle pair scans inside returned overlap rows while preserving the inspection contract. This step can start from the existing editor.

**Test first.** Extend sceneIntersections.test.ts and desktop intersection flow with disjoint triangles inside overlapping boxes, coplanar and grazing contacts, degenerate inputs, large coordinates, early and late pages and selected scopes. Compare exact results with exhaustive enumeration and count narrow tests.

**Implementation.** Profile intersectPair in src/scripting/sceneIntersections.ts. Add lazy conservative per-triangle bounds or an ordered local index for sufficiently dense pairs. Use tolerance-aware expansion and stable source order. Keep current scoped broad phase, bounded paging, first witness and cursor behavior. Avoid cross-generation cache retention.

**Acceptance.** Identical rows, penetration data, witness points and cursors on the reference corpus. Fewer exact triangle tests on a sparse-contact dense pair. Report index cost, small-scene crossover and worst-case overlap.

**Demo.** Inspect a dense pair before and after pruning, page forward and highlight the same contact with fewer narrow-phase tests.

## A16. Reuse unchanged archive inputs across repeated background saves

Reduce repeated project cloning and texture PNG work after worker-backed recovery is available. Build on A6.

**Test first.** Compare decoded archives and manifests on rename, one-page paint, normal/height changes, remove/reinsert, undo, same ID in a replacement, eviction and out-of-order worker replies. Profile transfer, PNG counts, ZIP time and peak retained bytes on Colony and Garden.

**Implementation.** Use A5/A6 phase measurements to choose the highest-cost unchanged records. Send generation-scoped identity tokens for acknowledged worker inputs, ordered deltas and removal lists. Reuse unchanged encoded texture entries within a documented byte ceiling. Reseed on cache miss, eviction or worker restart. Keep the canonical serializer and v1 recovery.

**Acceptance.** Warm rename sends no unchanged texture buffers and causes zero unchanged PNG encodes. An isolated paint edit invalidates the affected page. Reset and eviction safely reproduce the full encode. Report remaining main-thread work and enforce the cache budget.

**Demo.** Rename, paint one texture, undo and save after restarting the encoder. Compare byte transfer, encoded page counts and restored appearance.
