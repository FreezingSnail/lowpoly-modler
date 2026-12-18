# Viewport costs and correctness

The [probe](cpu-probe.mjs) computes [root group counts](../../../../src/viewport/sceneObjects.ts#L2806) after existing instancing, then counts distinct material indices per mesh for nontransparent, depth-writing meshes. This is an optimistic estimate. It ignores ordering hazards, culling, overlays and additional passes.

| Archive | Groups today | Optimistic grouping |
| --- | ---: | ---: |
| [Garden](../../../../example/hadal-garden/Hadal-Garden.lowpoly) | 15,510 | 4,012 |
| [Optimized](../../../../example/hadal-garden/Hadal-Garden-Optimized.lowpoly) | 12,394 | 1,492 |
| [Titanium](../../../../example/hadal-garden/Hadal-Garden-Titanium.lowpoly) | 12,419 | 1,479 |
| [Abyss](../../../../example/nereid-abyss/Abyss.lowpoly) | 7,942 | 946 |
| [Colony](../../2026-12-13-meridian-viewport-performance/research/meridian-colony.lowpoly) | 559 | 442 |
| [Meridian](../../../../example/meridian/Meridian.lowpoly) | 120 | 117 |

Split shale alone has 1,900 groups over 16 materials on Optimized. See [raw counts](baseline.txt). The closed l5j work added [adjacent runs](../../../../src/viewport/sceneObjects.ts#L1650), repeated-part instancing, texture sharing and pose reuse. Its historical SwiftShader numbers cover a different render workload. Use the [existing browser harness](../../../../test/desktop/dom/viewport-performance-flow.mjs) and reuse the [planned frame inspection](../../2026-12-17-native-modeling-workflow/implementation/plan.md) in lowpoly-modler-4m0.12 when available.

```mermaid
flowchart LR
  D[Editable mesh] --> F[Canonical triangles and face spans]
  F --> G[Material ranges]
  G --> R[Render root and instance slots]
  R --> H[Ray hit]
  H --> I[Part ID and face index]
  I --> F
  F --> P[Face ID and interpolated paint UV]
```

[Hit resolution](../../../../src/viewport/sceneObjects.ts#L2841) handles instances. [readPartHit](../../../../src/viewport/meshGeometry.ts#L528) uses faceIndex as the canonical triangle offset. A reordered render index needs an inverse map for every hit and deterministic equal-depth handling. Preserve canonical geometry and compare transparent, cutout and coincident surfaces.

[Animation loop](../../../../src/viewport/Viewport.tsx#L1955) gates drawing but runs shape and pivot work each frame. [Edit Points](../../../../src/viewport/Viewport.tsx#L2695) refreshes all world matrices, projects corners, tests [five rays per visible point](../../../../src/viewport/shapeVisibility.ts#L118) and writes DOM state. Measured occlusion alone took 40.0 ms for 24 Garden corners and 11.7 ms for eight Colony corners, medians of 11 after three warmups. The synthetic overview camera found every tested point occluded. Add a mixed visible/silhouette fixture. Hover is separate from actual stroke samples.

[Transform preview](../../../../src/App.tsx#L2739) publishes documents, which trigger [structural sync](../../../../src/viewport/Viewport.tsx#L3531). A one-part Colony translation measured 4.5 ms versus 0.2 ms using a pose map, medians of 21 warm samples. This excludes React, handles and rendering. [Pose composition](../../../../src/scene/sceneMath.ts#L178) always uses the saved pivot. Existing [applyPose](../../../../src/viewport/sceneObjects.ts#L3506) skips rest updates. Retain the structural route for pivots, geometry edits and final commits.
