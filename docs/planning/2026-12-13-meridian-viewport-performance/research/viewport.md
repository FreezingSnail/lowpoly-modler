# Meridian viewport evidence

## Reproducing the baseline

Use the archived [Meridian Colony](meridian-colony.lowpoly) with SHA-256 `729141761263f77237eadf614e609119c01967786ccc990d90c90fb2b4a0a028`. The archive has 57 groups after removal of the empty approach socket. The live review had 58. Both have 1,592 visible parts, 34,814 faces and 65,940 triangles. The older [Meridian example](../../../../example/meridian/Meridian.lowpoly) contains 435 parts.

Decode the archive with [decodeProjectArchive](../../../../src/storage/projectArchive.ts), call [DocumentScene.sync](../../../../src/viewport/sceneObjects.ts#L1566) and collect visible mesh groups at rest. Use `meridian-camera-hero` at 1024 × 730 with fixed DPR 1. For CPU pose cost, resolve the clip once, sample consecutive frames 1–115 with [sampleClipPose](../../../../src/editor/animationPose.ts#L379), call `applyPose` and discard the first 15 samples. In a separate WebGL run record the host, renderer, resolution, DPR and enabled effects. Warm up first, then compare identical orbit and playback sequences. Include p50 and p95 frame intervals and actual renderer calls and triangles per rendered frame. Identify overlays separately. Record GPU timer data only when available.

| Observation | Baseline | Interpretation |
| --- | ---: | --- |
| Visible geometry groups | 34,814 | Submission estimate before renderer passes |
| Adjacent compatible ranges | 1,827 | 94.8% fewer groups at equal triangle order |
| Rotating assembly | 1,285 parts, 25,360 faces | One animated parent affects most meshes |
| Matching geometry and material | 1,432 parts in 35 repeated sets | Candidate count before shader and edit checks |
| Raw RGBA bytes | 10,918,400 across 118 textures | 13 dimension-and-content matches use 1,589,024 bytes total |
| Sample plus pose application | 1.96 ms median, 3.64 ms p95 | Local Node measurement excludes React and GPU work |

The repeated-set probe filtered single-material opaque untextured meshes with positive determinant, then hashed derived attribute bytes and the material key. Implementation must also check layout, content equality, render state and supported transforms. Count raw bytes separately from driver memory. The projected group reduction needs a real viewport comparison before claiming a frame-rate gain.

## Rendering and editing

```mermaid
flowchart LR
  D[Document] --> G[Part geometry and face spans]
  G --> M[Three.js mesh groups]
  M --> V[Dirty WebGL frame]
  G --> H[Triangle index to editable face]
  T[Texture records] --> B[Effective bindings]
  B --> M
  P[Sampled ring pose] --> X[World matrices and bounds]
  X --> V
  X --> H
```

- [Part construction](../../../../src/viewport/sceneObjects.ts#L819) creates one GPU group per face span. [Picking](../../../../src/viewport/meshGeometry.ts#L525) uses triangle order. [Current tests](../../../../src/viewport/sceneObjects.test.ts#L122) assert group and span counts match. Replace that assertion with coverage and identity tests.
- [Viewport pointer paths](../../../../src/viewport/Viewport.tsx#L1912) query the scene root for several tools. [Dithered lighting](../../../../src/viewport/ditheredLighting.ts#L1112) needs both posed and rest transforms. These contracts govern batching.
- [Texture cache](../../../../src/viewport/sceneObjects.ts#L532) currently mutates same-size textures in place. Preserve consumer-level invalidation from `lowpoly-modler-5sr.3`.
- [Pose application](../../../../src/viewport/sceneObjects.ts#L1804) skips unchanged parts. [Parent composition](../../../../src/scene/sceneMath.ts#L225) still traverses shared ancestors for moving parts. Extend the [dense scene probes](../../../../src/viewport/denseSceneProfile.test.ts) and the guarantees from `lowpoly-modler-5sr.9`.
- The earlier [large-scene study](../../2026-12-12-large-scene-viewer/research/scene-scale-and-performance.md) describes matched workloads. Closed Bead `lowpoly-modler-xrj.2` addresses GLB surfaces. This study measures interactive rendering.
