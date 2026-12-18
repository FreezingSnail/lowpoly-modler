# Portable compute and secondary workloads

[Normal bake jobs](../../../../src/editor/normalBakeJobs.ts#L555) already dispatch a [single-use worker](../../../../src/paint/normalBakeKernel.worker.ts) with [transferable buffers](../../../../src/paint/normalBakeKernel.ts#L1071). Raster work already runs off the UI thread. Optimizing it reduces time to results. Its [spatial index](../../../../src/paint/normalBakeKernel.ts#L333) expands bounds by projection distance and keeps oversize triangles separately. [Queries](../../../../src/paint/normalBakeKernel.ts#L470) repeatedly construct string keys across the same neighboring cells. Reusing the previous six integer bounds and ordered bucket references preserves narrow-phase evaluation.

| Full-coverage ridge, 2 × 2 samples | Current median | Reused buckets |
| --- | ---: | ---: |
| 256 square | 607.6 ms | 176.6 ms |
| 512 square | 2432.9 ms | 687.1 ms |

[Recorded run](baseline.txt) alternated five timed executions per variant after warmup and deep-compared each result to the original. The [fixture](../../../../src/paint/normalBakeKernel.test.ts) uses four source triangles and two receiver triangles. The comparison does not establish parity on real geometry, unaligned page edges or source-usage reports. No native or Wasm speedup has been measured.

```mermaid
flowchart LR
  J[Normal bake job] --> W[Worker]
  W --> K[Packed kernel]
  K --> U[RGBA pages and usage counters]
  U --> J
  M[Manifold Wasm worker] --> X[Weld exterior]
  X --> S[Surface mapping]
  S --> B[Texture bake]
```

- [Weld](../../../../src/editor/weldPartsAction.ts#L410) waits for the [Manifold worker](../../../../src/editor/weldKernel.worker.ts), then reconstructs, maps and [rasterizes](../../../../src/paint/weldSurfaceBake.ts#L546) on the caller. The full nearest-fragment loop is a sliver fallback. Measure stages separately. Both UI and [scripted candidates](../../../../src/scripting/liveEditorApi.ts#L23966) share the pipeline.
- [Intersection inspection](../../../../src/scripting/sceneIntersections.ts#L471) already pages world bounding boxes. Only returned pairs run the nested triangle test. Preserve its first witness. [Conform](../../../../src/editor/procedural/conformPart.ts#L60) caps work at 32,768. [Height previews](../../../../src/viewport/sceneObjects.ts#L872) already support a dirty region plus halo. [Simplification](../../../../src/editor/simplifyModel.ts#L688) depends on appearance and selection remapping. These facts lower the case for indiscriminate ports.
- [GIF capture](../../../../src/export/gifRenderer.ts#L301) uses synchronous readback and [a streaming encoder](../../../../src/export/gifRenderer.ts#L373). Separate palette sampling, rendering, readback and encoding. Coordinate with [fl8.8](../../2026-12-18-camera-and-gif/implementation/plan.md).
- [Vite](../../../../vite.config.ts) packages module workers, [desktop CSP](../../../../src-tauri/tauri.conf.json#L26) permits local Wasm, and [the Cargo workspace](../../../../src-tauri/Cargo.toml) has no portable compute crate. [Pages CI](../../../../.github/workflows/pages.yml) uses Node 22 and npm. [Pages build](../../../../scripts/build-pages.mjs) sets a nested base. Local rustup reported only Darwin ARM64 and Linux x64, without wasm-bindgen or wasm-pack on PATH. Plan a reproducible Wasm build explicitly. [Boxed numeric slices](https://wasm-bindgen.github.io/wasm-bindgen/reference/types/boxed-number-slices.html) copy between JS and Wasm. Include that cost and worker cold start.
