# Scene extent and viewport performance

```mermaid
flowchart LR
    Scene[Document, visibility, and active pose] --> Sync[DocumentScene sync or pose update]
    Sync --> Meshes[Visible part meshes]
    Meshes --> Render[Dirty-frame WebGL render]
    Meshes --> Pick[Pointer raycasts]
    Meshes --> Corners[Shape corner occlusion]
    Meshes --> Bounds[Framing and clip bounds]
```

## Candidate costs

- Position or scale can make a two-part scene impossible to frame even when rendering is fast. A dense compact scene can fit easily while editing feels slow. Use a wide, sparse fixture to validate camera range and compact fixtures of increasing part count to measure interaction. Include a mixed-scale fixture for local detail and a grouped fixture for scene updates. The camera probe already confirms the extent problem. Performance candidates below come from code inspection.
- The viewport renders only when dirty, but the animation callback runs continuously and invokes shape overlay synchronization on every frame in Shape mode. Point editing can cast one occlusion ray per visible vertex of the active part against the full rendered part list. Object selection, face picking, paint, and eyedropper also raycast that list. Idle and pointer workloads should be measured independently. [Render loop](../../../../src/viewport/Viewport.tsx#L1440) · [Pointer picking](../../../../src/viewport/Viewport.tsx#L1468) · [Corner occlusion](../../../../src/viewport/Viewport.tsx#L2171)
- Transform-only mesh and material reuse is already implemented and recorded under `lowpoly-modler-7iz.6`. Scene sync and pose updates still compute world matrices per visible part. The shared parent-matrix helper rebuilds its group lookup each time it is called. The main viewport effect also calls scene sync after selection and tool-setting changes. Those operations are candidates for profiling with many parts and groups. [Scene sync](../../../../src/viewport/sceneObjects.ts#L667) · [Pose updates](../../../../src/viewport/sceneObjects.ts#L769) · [Parent lookup](../../../../src/scene/sceneMath.ts#L94) · [Viewport sync triggers](../../../../src/viewport/Viewport.tsx#L2749)
- The grid is a 20-unit world-space helper. Its usefulness falls as the scene gets wider or farther from the origin. It should be evaluated as a navigation aid independently of camera correctness. Existing tests require that camera gestures leave authored geometry and the world grid fixed. [Grid setup](../../../../src/viewport/Viewport.tsx#L634) · [World-space regression](../../../../src/viewport/viewportCameraScene.test.ts#L87)

## Measurement proposal

Generate repeatable fixtures with recorded world extent, part, group, face, and material counts. Sweep viewport size and scene complexity independently. On the same desktop or browser host, record renderer and device pixel ratio, warm the scene, then repeat orbit, pan, wheel, click or hover picking, transform drag, and idle Shape point editing. Capture p50 and p95 frame intervals during motion, p95 input-handler time, time to first usable frame, draw calls and triangles, and counts of full-scene scans and raycast candidates. Collect baseline and candidate measurements using identical inputs. A default performance acceptance budget needs the target workload and reference device. Prioritize the dominant measured cost before choosing culling, a spatial index, or rendering changes.

For camera work, a lightweight test can count scene traversals and confirm wheel or orbit uses cached bounds without visiting each part. Update bounds when displayed content, pose, or visibility changes. Keep part and face identity consistent for picking, and use the same current visible transforms when measuring clip planes and fitting a selection.
