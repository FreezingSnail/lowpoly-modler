# Bone-free animation interchange

glTF 2.0 is sufficient for the requested rigid motion. An animated pivot can be an ordinary node with mesh-bearing descendants. A named glTF animation describes an action through channels that target node translation, rotation, or scale. Godot can import an asset with clips as a scene or import its animations as an `AnimationLibrary`. The files must export compatible node hierarchies for a Godot player to apply that library to more than one model. [glTF animations](https://registry.khronos.org/glTF/specs/2.0/glTF-2.0.html#animations), [Godot animation library import](https://docs.godotengine.org/en/stable/tutorials/assets_pipeline/importing_3d_scenes/import_configuration.html#using-animation-libraries)

## Interchange contract

| Concern | What the standard or importer does | Consequence for Lowpoly Modler |
| --- | --- | --- |
| Target identity | glTF channels identify a node by its index in the file. Godot animation tracks use paths resolved from the mixer's root node. | Preserve a common path namespace across library and model exports. Use stable names for controls and any intermediate nodes. Check the resolved paths in Godot, including the root and any names the importer transforms. [glTF channel target](https://registry.khronos.org/glTF/specs/2.0/glTF-2.0.html#reference-animation-channel-target), [Godot mixer root](https://docs.godotengine.org/en/stable/classes/class_animationmixer.html#class-animationmixer-property-root-node), [Godot import suffixes](https://docs.godotengine.org/en/stable/tutorials/assets_pipeline/importing_3d_scenes/node_type_customization.html) |
| Spaces and pivots | Node TRS is parent-local. glTF composes local transforms in TRS order and stores rotation as an XYZW quaternion. An animated TRS target uses TRS fields in place of a node matrix. | Preserve the existing animated carrier and fixed child offset convention. To reuse absolute pose keys, variants should share the control hierarchy, local rest TRS, and pivot offsets. Mesh geometry and mesh child names can vary where they are outside the animation target paths. [glTF transformations](https://registry.khronos.org/glTF/specs/2.0/glTF-2.0.html#transformations), [glTF animation channels](https://registry.khronos.org/glTF/specs/2.0/glTF-2.0.html#animations) |
| Timing and interpolation | A sampler stores increasing float timestamps in seconds. glTF defines `LINEAR`, `STEP`, and `CUBICSPLINE` interpolation. Linear quaternion tracks use spherical interpolation. Cubic tracks carry explicit tangents. | Retain the current frame-to-seconds conversion and linear interpolation for an initial authoring increment. Full wheel rotations need intermediate orientation keys, since identical start and end orientations alone describe no rotation. A future easing control needs a preview/export agreement on interpolation or baking. [glTF sampler and interpolation](https://registry.khronos.org/glTF/specs/2.0/glTF-2.0.html#reference-animation-sampler) |
| Playback | Core glTF stores keyframes. Looping, clip transitions, playback order, and autoplay are engine concerns. Godot recognizes clip names with a leading or trailing `loop` or `cycle` token. Godot can also trim clips or remove tracks containing only default values. | Keep the loop control for editor preview and document how to set it in Godot. Verify imported duration, looping and held endpoints under recorded import settings. Keep ordinary target names clear of engine suffixes with special behavior. [glTF animations](https://registry.khronos.org/glTF/specs/2.0/glTF-2.0.html#animations), [Godot loop naming](https://docs.godotengine.org/en/stable/tutorials/assets_pipeline/importing_3d_scenes/node_type_customization.html#animation-loop-loop-cycle), [Godot scene importer](https://docs.godotengine.org/en/stable/classes/class_resourceimporterscene.html) |

## Candidate export flow

```mermaid
flowchart LR
    R["Shared named pivot hierarchy"] --> A["Car A model GLB"]
    R --> B["Car B model GLB"]
    R --> L["Animation GLB with pivot nodes and clips"]
    A --> AP["Car A AnimationPlayer"]
    B --> BP["Car B AnimationPlayer"]
    L --> G["Godot AnimationLibrary"]
    G --> AP
    G --> BP
```

The animation GLB still needs the target nodes and their ancestors because core channels target nodes in the same asset. It can omit mesh and material references. Each model GLB needs to preserve the same exported control paths whether it bundles clips or is exported for use with a separate library. The bundled GLB remains useful for moving a complete asset into a game engine in one file. Another engine's ability to bind a separately imported library should be checked independently. [glTF channel target](https://registry.khronos.org/glTF/specs/2.0/glTF-2.0.html#reference-animation-channel-target), [Godot library import](https://docs.godotengine.org/en/stable/tutorials/assets_pipeline/importing_3d_scenes/import_configuration.html#using-animation-libraries)

## Local Godot check

Used the existing [animated hinge and scale GLB](../../../../evidence/lowpoly-modler-55z.2/godot-recheck-20261210/animated-scale-fixture.glb) in a temporary Godot 4.7.2 project. Imported the original as a scene. Created two model copies with their animations removed and the pivot hierarchy preserved. In the second copy, changed the door's mesh and the name of its mesh node. Created an animation copy that kept the same node hierarchy and clips and removed mesh and material references. Imported that copy as an `AnimationLibrary` and assigned the same resource to both variants' players with their roots set to the respective model roots.

Godot found all three library clips and resolved every track in `Hinge Swing` on both models. At 0.25 s, the hinge in each model had the same local quaternion as the bundled scene, approximately `(0, -0.19509, 0, 0.980785)`. The sampled pose differed from rest in both variants. This checks clip binding and motion at one non-key time on two meshes. Model copies preserved the animated export's nodes during preparation, so the check leaves the current static export path and future authoring UI unverified for reusable clips. The scratch run exited successfully with macOS sandbox warnings for Godot's global settings, user data, and certificate lookup.

For the product acceptance check, export two car variants and one shared library directly from the editor. Import the variants under different file names, apply the same library, and compare wheel and door transforms against the bundled export at rest, keyed frames, and between keys. Include a deliberate missing or renamed control to check the compatibility diagnostics.
