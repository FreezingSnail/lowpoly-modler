# Responsive editing and portable computation

## Overview

Epic `lowpoly-modler-a8h` addresses pauses after edits, repeated viewport work, expensive per-face rendering and long-running jobs. TypeScript owns the document, history, renderer, editor controls and worker supervision. Rust owns native file access and may execute packed computational jobs where measured results justify it. The web app must retain every supported editing operation without a desktop process.

The planning run observed 718–1,037 ms to prepare a large recovery snapshot and 12–40 ms to test one part's corner visibility. A bucket cache cut a synthetic 512-square bake from 2,433 to 687 ms. Optimized Garden has 12,394 root draw groups. These CPU measurements and group counts are baselines. Browser frame gains and comparative Rust speed remain open.

## Detailed requirements

1. Keep committed work recoverable with the current revision, saved baseline, generation, selection and dirty identity. Ignore transient previews. Retain v1 payload compatibility and current failure warnings.
2. Eliminate repeated point visibility work when the scene is idle. Preserve exact hit identity, visibility, stroke sampling, pivot and handle placement through camera and model changes.
3. Reduce opaque material submissions on painted meshes. Preserve topology, UVs, normals, face IDs, visual ordering, outlines, instancing, undo and export.
4. Keep the final drag sample, session hooks, one undo per actual edit, no history on cancel, unchanged animation and locked-part behavior.
5. Keep save, snapshot, weld and bake jobs bounded and cancellable where supported. Reject stale publication. Retain offline packaging and the current web project format.
6. Compare full workloads against optimized TypeScript. Enable a new backend only when its correctness, time and memory results support that host. No frame-rate promise, new file format, mandatory native dependency for browsing or replacement of the editor state model.

## Architecture overview

```mermaid
flowchart TD
  A[React and editor commands] --> E[EditorSession and ProjectLifecycle]
  E --> V[DocumentScene and overlays]
  V --> R[Three.js and WebGL]
  E --> S[Recovery and save coordinator]
  S --> W[Archive encoder worker]
  W --> L[Versioned recovery or download]
  W --> F[Tauri binary file commands]
  E --> J[Supervised compute jobs]
  J --> T[TypeScript worker]
  J --> B[Wasm worker]
  J --> N[Native Tauri compute]
  B --> K[Portable Rust bake crate]
  N --> K
```

Each job has a single selected executor. The supervisor holds the operation identity, cancellation and completion state. The renderer owns GPU resources. No IPC per vertex, frame, pointer event or sample. The portable crate is a benchmark candidate until promotion.

## Components and interfaces

### Persistence and file transport

```mermaid
sequenceDiagram
  participant S as Session and lifecycle
  participant C as Recovery coordinator
  participant W as Archive worker
  participant P as Local storage
  S->>C: Commit, baseline change or selection
  C->>C: Capture identity and debounce
  opt Missing archive
    C->>W: Job with owned input
    W-->>C: Encoded bytes or typed failure
  end
  C->>C: Check generation, revision and both identities
  alt Still current and dirty
    C->>P: Write current metadata and cached archives
  else Cleared or superseded
    C->>C: Ignore late result
  end
```

**A1, A5, A6, A16.** Maintain two bounded archive slots keyed by immutable document identity within one project generation. Keep only the current and saved entries, reuse on role changes and release on clear, replacement or teardown. Rebuild selection, timestamps, counters, checksum and length validation each time. Preserve v1, the 3,500,000-character cap and seven-day expiry. Do not retain entries for every undo state. Cache hits still require a successful storage write.

Add an asynchronous counterpart to encodeProjectArchive using the canonical codec. Requests own their input, and the returned archive buffer belongs to the caller. Never detach pixels, normal bytes or height sources referenced by an editor snapshot. Measure structured cloning on dispatch. For repeated same-generation work, split immutable records from a small ordered manifest of references if cloning dominates. Use generation-local identity tokens, acknowledge a successful seed, evict unused entries and force a full reseed after worker loss or a missing token. Limit to active jobs plus one coalesced pending recovery. Explicit saves take precedence and cannot be superseded by autosave.

Keep ProjectLifecycle.saveProject as the single writer authority for UI and pinned MCP saves. Capture snapshot_project's revision, generation, name and document before awaiting. Encode exactly that document and return its original metadata. Never let a late save target a newly opened file. Check ownership immediately before dispatching writes and use a Rust-side destination token for active saves if the path may change. Keep the original download behavior on web.

Drive recovery from committed events and baseline changes, including a save that finishes while a newer edit remains dirty. Compare committed revision even if the last preview and commit share an object. Keep the 400 ms debounce. A selection-only change can update metadata for a pending job. Clean, discard, undo to baseline, replacement and teardown invalidate outstanding writes. Maintain a durable stamp for exactly the persisted state. On unload reuse current bytes or synchronously encode the latest committed state using the canonical fallback. Apply the existing confirmation rule when persistence fails. Never rely on asynchronous unload completion or let an older successful write stand in for a new dirty revision. Never clear the last usable recovery merely because a new job started.

**A9.** Start with project and export writes. Pass raw bytes to a Tauri command and validate any bounded filename metadata separately, including Unicode and file extension handling. Keep paths, cancellation, overwrite handling, staging and destination restoration in Rust. Where readback profiling warrants it, return a versioned binary response with length-delimited UTF-8 display name and bytes, distinct cancel status and strict length checks. Do not change MCP Base64 or browser download contracts.

### Render and interaction

```mermaid
flowchart LR
  C[Camera, viewport or scene changes] --> I[Dirty flags]
  H[Pointer hover] --> Q[Latest pending hover]
  I --> F[One scheduled frame]
  Q --> F
  F --> B[Bounds candidates and exact rays]
  B --> O[Corner and handle DOM]
  F --> G[Render geometry]
  G --> M[Render triangle to canonical triangle]
  M --> P[Canonical face and image UV]
```

**A2 and A8.** Distinguish render, pivot, point occlusion, handle layout and hover invalidations. Schedule one frame when an input changes. Requeue invalidations arriving during a frame. Keep playback and active controls ticking as needed. Cache corner visibility using geometry and world/visibility versions for all occluders, camera view and projection, viewport dimensions, selected part and point mode. Invalidate on hide/show, resize, DPR, antialias recreation, edits, pose, camera switch, undo and replacement. Updating selection styling alone can reuse occlusion. Clear pending hover on leave, drag or mode switch. Keep actual press, stroke and release handling synchronous and lossless.

For expensive moving views, filter world bounds conservatively before exact intersections, with stable root order, instance mapping, and the existing five-offset rule and tolerance. Update or refit bounds on every relevant world or instance change. Skip acceleration for tiny sets or uncertain bounds. Compare with the unfiltered raycaster. An occluded sample may terminate the Boolean query. Avoid mutating shared raycaster state on exit.

**A3.** For eligible opaque depth-writing meshes, group whole triangles stably by resolved material index in a render-only index buffer. Use 32-bit indices when required. Preserve existing position, normal, UV and face-span arrays. Map rendered triangle offsets back to canonical ordinals once before face and UV lookup. Use an identity path for unchanged meshes. Keep stable ordering for equal-depth hits and fall back when order matters, including blended, cutout, ambiguous coplanar and unsupported shader cases. Preserve canonical order for exports and original instance eligibility. Dispose of derived buffers with their mesh. Distinguish renderer calls, root groups and export estimates. Use the existing deterministic draw interception or the frame receipt from lowpoly-modler-4m0.12.

**A7.** Limit the fast path to eligible position, rotation and scale gestures in modeling mode. Preserve session begin, baseline-relative preview, commit, guard and cancel semantics. Coalesce absolute preview samples and flush the last one before release. Explicitly identify the preview's baseline and nodes so the viewport can render the baseline plus pose overrides without structural sync. Refresh dependent bounds, outlines, guides, gizmos, linked transforms and picking. On commit restore structural sync and rest-space uniforms exactly once for a genuine change. Cancel restores the original pose. Fall back for pivot, geometry, paint, locked or changed selection, Auto Key, animation and unsupported constraints. Test rest lighting during the gesture too.

### Computational jobs

**A4.** Keep one previous query's six integer bounds and ordered bucket references per bake invocation. Invalidate on any bound change. Always evaluate the ray, per-sample visited stamp, oversize list, facing, tie, ambiguity and usage counters. Discard cache with its source index.

**A10.** Keep the existing Manifold union. Supervise exterior reconstruction, surface mapping and rasterization with one cancellation scope using only required operand attributes, reserved IDs and copied textures. Return the candidate mesh, texture additions and counts. Keep final validation and publication in the editor. Preserve deterministic fragment order, the sliver fallback and row-major gutter propagation. Bin fragments only if profiling warrants it.

**A11–A13.** Add a portable crate in the existing src-tauri workspace with no Tauri dependencies. A narrow wasm-bindgen adapter and an optional desktop adapter share the same pure bake function. The first integration is an opt-in offline comparison through the existing job contract. Keep experiment builds separate from default production until selection. Pin the toolchain and matching bindings, generate local assets before Vite when enabled, support the Pages subpath and test cold dev, packaged and offline behavior. No remote module loads. Use single-thread Wasm in the existing worker initially. Keep the UI responsive during startup.

For the native trial, invoke one bounded binary job, offload CPU work from the event loop and support token-based cancellation between rows. Reject stale completions and remove registry entries on every terminal path. Measure request packing, worker or IPC startup, Wasm memory copies, kernel, response and peak memory separately. A backend decision can retain optimized TypeScript on either or both hosts. Keep a tested fallback and remove losing production dependencies.

**A14–A16.** Profile GIF readback and encoding independently. A worker may own the palette and encoder with bounded backpressure. Keep the exact encoded preview/save result. Intersection inspection keeps existing scoped paging and candidate order. Add conservative triangle bounds only inside returned pairs and preserve the first witness. For repeated saves, reuse unchanged texture encodings within a measured byte budget. Existing localized height updates, capped conform and appearance-sensitive simplification receive no speculative rewrite.

## Data models

| Boundary | Proposed contract and invariants |
| --- | --- |
| Recovery | Session and lifecycle generation, committed and saved revisions, immutable current/saved references, selection sequence, write epoch. References stay local. Persist existing v1 only. |
| Archive | Request ID, operation, generation and owned document or acknowledged record deltas. Result tagged with ID and bytes or typed failure. Never expose a partial archive. |
| Rendering | Optional render index, Uint32 render-to-canonical triangle map, material ranges and geometry version. Canonical triangle index remains the public hit identity. |
| Normal bake | Same request ID, Float32 source positions and normals at stride 9, ordered pages with receiver stride 25, distance, supersample, gutter and usage flag. Return top-row-first RGBA, statistics and optional hit/through/ambiguity data in source order. |
| Native framing | Version, operation, bounded section lengths, metadata and little-endian contiguous buffers. Validate checked arithmetic, section alignment, finite inputs, strides and counts before allocating. Reject unknown versions and trailing bytes. |
| Evidence | Fixture SHA, host, runtime, executor, build, dimensions, sampling, warmups, repetitions, counts, result digest, phase times, peak memory and disposition. Label unavailable data. |

## Error handling

Preserve typed archive and bake errors, budget rejection, timeouts, safe cancellation, worker termination and cleanup. Current bake defaults are 300,000 source triangles, 200,000 receiver triangles, 4,194,304 texels, 32 million samples and 24 pages. Honor tighter caller limits. Use identical bounds in every executor. Backend initialization failure may select TypeScript before input transfer or after reconstructing owned inputs. Never retry an invalid, canceled or already-published job. Keep one terminal result. Missing storage, quota errors and oversized recovery cannot mark the project clean. Unsupported rendering cases use the known-good path.

## Testing strategy

Write a failing regression or counter first in each increment. Run focused Vitest suites, typecheck and build for changed app paths. Run relevant Cargo tests for Rust, Pages build for web delivery and packaged flows for native features. Compare unchanged small projects and the [hashed fixtures](../research/baseline.txt). Retain before/after evidence in the owning Bead. Use deterministic CI assertions for counts, identities, parity and cleanup. Keep device timings as review evidence.

- Collect at least five warm repetitions per batch size plus cold start. For the viewport use the same camera, lighting, outlines and DPR, 1024 × 730 at DPR 1, 30 warmup frames and matching idle, orbit, Edit Points, drag and playback traces. Record rendered frames, p50/p95 intervals, longest UI task, calls, triangles and screenshots. Report hardware and software rendering separately. Never infer FPS from group counts.
- Compare optimized TypeScript, Wasm and native where available using full-page ridge at 256/512/1024, representative real multi-page geometry, overlaps, malformed and over-limit inputs. Require exact output pixels, counters, identifiers and failure categories. Compare end-to-end median, cold time and peak working memory. Proposed promotion bar per host is at least 20% lower warm end-to-end median on two representative large jobs, no new UI stalls, and documented acceptable small-job, packaging and memory costs. Rerun noisy comparisons. Missing evidence leaves TypeScript as default.
- Validate recovery by forced reload before and after a save, selection-only changes, repeated edits, active gesture and pending worker races. Validate render changes with face/UV parity, locked/hidden parts, instance hits, lighting, undo, disposal and project round trips. Run failure paths without destructive writes to example files.

## Appendices

### Technology choices

Reuse Three.js and existing Vite module workers. Keep native file authority in Tauri. Benchmark a single portable computation before introducing general-purpose abstractions. No shared-memory or cross-origin isolation requirement in the first trial.

### Research findings

[Recovery and transport](../research/persistence.md), [viewport](../research/viewport.md) and [compute and packaging](../research/compute.md) document code paths, measurements, dependencies and limitations. The [probe](../research/cpu-probe.mjs) captures CPU evidence for this planning revision.

### Alternative approaches

Moving the full document behind IPC would duplicate ownership and complicate undo and browser parity. Increasing debounce alone moves the pause. Reordering stored faces would alter public identity. A global Wasm replacement would obscure startup and transfer costs. Reconsider a native archive codec, texture math or additional geometry ports after stage-level evidence identifies residual CPU costs.
