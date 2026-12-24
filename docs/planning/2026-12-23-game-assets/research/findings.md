# Evidence behind the game asset plan

Reviewed 2026-12-23. The observations here describe the starting point. The [design](../design/detailed-design.md) and [delivery sequence](../implementation/plan.md) describe proposed work. The review used disposable fixtures, never the artist's open project.

## What already works

| Observed path | What the implementation establishes | Consequence |
| --- | --- | --- |
| [Shared Rig capture](../../../../src/editor/sharedRig.ts#L255) and [compatibility](../../../../src/editor/sharedRig.ts#L665) | One declared hierarchy per project. Capture visits pivot groups recursively, skipping socket subtrees. Rest position, rotation, scale, pivot and parents matter. Labels can change after capture. | Preserve stable binding names. Keep incidental grouping and attachments outside new skeleton capture. A local check cannot certify a second file. |
| [Mesh derivation](../../../../src/viewport/meshGeometry.ts#L672) | A part has logical vertex IDs. Triangulation expands corners for shading and UVs, with face IDs and corner indices retained. | Persist weights on source vertices. Scatter to emitted corners before any indexing. |
| [Editor tools](../../../../src/editor/animationTargetEdits.ts), [pose library](../../../../src/editor/poseLibrary.ts) and [motion reviews](../../../../src/scripting/runMotionReview.ts) | There are already solvers, planted intervals, ordinary key baking, pose reuse and worker reviews. | Extend the evaluated pose, diagnostics and UI. Avoid adding a second animation clock or parallel pose store. |
| [Socket fit](../../../../src/scene/socketFit.ts#L344) and [component insertion](../../../../src/editor/componentInsert.ts) | Static fit rejects keyed frames, including ancestors. Native insert remaps local identities. | A new swap operation must change owned attachments without moving the keyed host. Do not relax generic snap safety. |
| [Asset checks](../../../../src/scripting/assetCheck.ts#L366) and [scoped export](../../../../src/scripting/sceneExport.ts#L324) | Partial static export rejects a Shared Rig intersection. Counting geometry uses that same guard. Skipped checks can coexist with an overall pass. | Decouple measurement from slicing. Show scope and coverage. |
| [GLB builder](../../../../src/export/exportGlb.ts#L519) and [staging](../../../../scripts/stage-model/README.md) | Materials can be shared. Buckets are within parts. Existing staging pairs saved source and model-only GLB with a deterministic receipt. | Preserve the old CLI and receipt. Add explicit animated delivery and optional export-only consolidation. |
| [Clip bridge](../../../../src/export/projectAnimationExport.ts) and [Godot workflow](../../../godot-animation.md) | Transform clips use integer authoring frames converted to seconds at 24 fps. Loop settings require engine setup. Editor paint changes and timeline markers are outside this transform stream. | Preserve duration. Package loop intent, markers, root motion and omissions separately. |
| [Import](../../../../src/import/gltfImport.ts#L1150) and [scene conversion](../../../../src/import/gltfScene.ts#L1145) | The current importer refuses skins and omits animation clips. | Keep native archives as the editable exchange format. Test outbound GLBs directly in the engine. |

## Reproduction record

The preceding review `lowpoly-modler-xwd8` ran 41 targeted test files with 561 passes and five skips. Headless Godot 4.7.2 imported the seven-mesh chair with 84 triangles. The two car variants from [godotWorkflowFixture.ts](../../../../src/export/godotWorkflowFixture.ts#L343) used the same Drive and DoorOpen library. On each variant the body, wheel and door samples at 0, 0.25, 0.5, 0.75 and 1 second met the checked tolerances. This is local fixture evidence. The tracked [unit tests](../../../../src/export/godotAnimationWorkflow.test.ts) use Three.js and the [round-trip CLI](../../../../scripts/godot-roundtrip/README.md) covers model checks. Restoring automated engine playback is part of R2.

* **R1 / lowpoly-modler-xmzk.** For each car, compare `countModelExport(doc)` with `analyzeAsset(doc, doc.sharedRig.rootGroupId, {maxMeshes:100,maxSurfaces:100})`. The respective counts are 3/3 and 4/4. Both limit checks fail on scope. With no limits the fixtures report pass while ground, span and limits are skipped.
* **R2 / lowpoly-modler-v2vm.** Capture the second car independently with the door label changed to Pilot Door before capture, retaining namespace car. Its own hierarchy is compatible. Pair it with the first library. Godot warns about the missing driver_door_Pivot and still plays the wheel. The door stays at 0° instead of reaching −60°. A display rename after capture is a separate positive case.
* **Authoring stress.** A complex example produced 242 meshes, 242 primitives, 17 exported materials and 12,716 triangles. This is a useful fragmentation workload, not a platform budget or a draw-call measurement. The contact search in a separate assembly review exhausted its pair budget. Incomplete evidence needs its own status.
* **Timing.** A 96-frame interval at 24 fps is four seconds. Changing display sampling to 60 Hz should yield 240 presentation intervals over the same four seconds. A GIF viewer is not an engine timing oracle.

## Planning experiment on a new skin

During planning I generated four minimal synthetic GLBs in temporary storage and tested them locally with the repository's Khronos validator and Godot 4.7.2 headless. These were hand-built probes, not output from a finished Modler skin exporter.

1. Make joint nodes `arm` and its child `elbow` translated one unit along +Y. Give the model a second scene root carrying one triangle, positions (−0.1,0,0), (0.1,0,0), (0,2,0). Bind the bottom two vertices fully to joint 0 and the tip to joint 1. Skin order is [arm, elbow]. Inverse binds are identity and translation (0,−1,0).
2. Make three animation files with the same node names and one linear elbow rotation from identity to +90° around Z over one second. Include no skin, a skin declaration with inverse binds but no mesh, or the same skinned triangle respectively.
3. Freshly import the base as Scene and the three others as Animation Library using the [repo importer settings](../../../godot-animation.md#importer-settings-both-workflows) with 120 Hz sampling and optimization off. Attach each library to its own fresh model instance. Resolve the track, seek to one second and read the elbow bone rotation.

| Library payload | Observed path | Rotation | Validator |
| --- | --- | ---: | --- |
| Nodes and channels only | `arm/elbow` unresolved | 0° | No errors or warnings |
| Nodes, channels and skin declaration | `Skeleton3D:elbow` | 89.999996° | No errors or warnings, informational `UNUSED_OBJECT` for the skin |
| Skinned mesh and animation | `Skeleton3D:elbow` | 89.999996° | No errors or warnings |

The macOS host reported an unrelated certificate-store diagnostic on startup. The imports, seeks and reads completed. The probe checked the target bone, not GPU vertex deformation, runtime swapping, bounds or persistence. It only establishes this importer/version combination. An optimizer that removes the unreferenced skin can break the mesh-free route. Test the final bytes consumers receive.

The installed Three.js GLTFExporter collects skins from skinned meshes. A nodes-only library cannot rely on that path. S0 should pin a mesh-free profile for verified Godot versions, validate the declared skin survives packaging and keep a bundled fallback for unsupported consumers. A glTF validator alone cannot certify the model/library pair.

## External contracts

* [Khronos glTF 2.0, skins](https://registry.khronos.org/glTF/specs/2.0/glTF-2.0.html#skins) defines joint indexing, bind matrices and vertex transforms. [Animation channels](https://registry.khronos.org/glTF/specs/2.0/glTF-2.0.html#animations) address nodes within an asset. Separate GLBs need a binding convention at import.
* [Godot skeletal reuse](https://docs.godotengine.org/en/stable/tutorials/assets_pipeline/retargeting_3d_skeletons.html) explains the importance of matching names and rest transforms. [MeshInstance3D](https://docs.godotengine.org/en/stable/classes/class_meshinstance3d.html), [Skin](https://docs.godotengine.org/en/stable/classes/class_skin.html) and [BoneAttachment3D](https://docs.godotengine.org/en/stable/classes/class_boneattachment3d.html) define the runtime surfaces to exercise. The recorded engine version and regression fixtures take precedence over assumptions about other releases.
