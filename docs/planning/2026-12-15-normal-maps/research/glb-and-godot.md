# GLB and Godot interoperability

Architecture review • 15 December 2026 • Beads `lowpoly-modler-7t3`

## What was verified

The installed Godot executable reported `4.7.2.stable.official.ed1daf0bf` via `--version`. This review checked the matching importer source, official documentation and Modler's import/export paths. A read-only search of GLBs under evidence, test, imports and integrations found no positive normal-map fixture among the 40 files encountered. No mapped asset was imported into Godot or rendered for this research. The local version check and source review establish expected behavior, not a passing end-to-end test.

```mermaid
flowchart LR
  A[Modler native project] --> B[GLB scene builder]
  B --> C[GLB material and texture bindings]
  C --> D[Godot editor import]
  D --> E[Headless scene and material report]
  D --> F[Lit runtime comparison]
  C --> G[Modler glTF importer]
  G --> H[Current simplification warning]
```

## Current Modler behavior

[Export textures](../../../../src/export/exportGlb.ts#L131) keep document rows and use sRGB for color. [Geometry export](../../../../src/export/exportGlb.ts#L490) replaces viewport UVs with document UVs and removes the extra geometric-normal attribute. [Lit and unlit material creation](../../../../src/export/exportGlb.ts#L153) is shared. Check [model-only](../../../../src/export/exportGlb.ts#L575), [animated](../../../../src/export/exportGlb.ts#L1119) and [shared rig](../../../../src/export/exportGlb.ts#L1268) resource paths. [Export budget](../../../../src/export/exportGlb.ts#L445) counts distinct referenced color pages and decoded bytes. Maps require accounting that matches actual images, materials and shared resources.

The reverse path is separate. [glTF preflight](../../../../src/import/gltfImport.ts#L1251) explicitly warns about simplified PBR maps. [Metadata](../../../../src/import/gltfImport.ts#L2271) records a normal slot but retains the base image index. [Material conversion](../../../../src/import/gltfMaterials.ts#L485) shares a texture by base image index. Two materials may share color but use different normals or scales. Preserving those differences on import needs a binding model. Also decide how to handle normal-only materials, alternate UVs, texture transforms and unsupported images. Export support alone cannot guarantee a round trip back through Modler.

## Exchange contract to consider

- The [glTF material definition](https://registry.khronos.org/glTF/specs/2.0/glTF-2.0.html#material-normaltexture) defines an optional linear tangent-space RGB map, with +X right, +Y up and +Z toward the viewer. Alpha does not contribute. The [strength parameter](https://registry.khronos.org/glTF/specs/2.0/glTF-2.0.html#material-normaltextureinfo-scale) scales X and Y before normalization. Test omitted, zero, fractional and unit strengths. Avoid applying strength once to pixels and again to the material.
- [Godot 4.7.2's importer](https://github.com/godotengine/godot/blob/4.7.2-stable/modules/gltf/gltf_document.cpp#L2945-L2962) reads the normal texture and scale, enables normal mapping and warns when normal and base-color UV sets differ. Using one common UV set is the simplest interoperable starting point. Missing normal assignments are valid.
- [Godot's import settings](https://docs.godotengine.org/en/stable/tutorials/assets_pipeline/importing_3d_scenes/import_configuration.html) support generating missing tangents with Ensure Tangents. Record the actual setting and received vertex arrays. Compare against exporting an explicit MikkTSpace basis. A valid file with no usable tangent frame can still show incorrect relief.
- [Godot image import](https://docs.godotengine.org/en/stable/tutorials/assets_pipeline/importing_images.html) describes OpenGL-style normals and green-channel inversion for DirectX inputs. Built-in materials can reconstruct Z from red and green data. Use unit normals and compare lighting direction rather than exact imported RGB values. Keep image orientation independent of this conversion.
- [Godot's material shading modes](https://docs.godotengine.org/en/stable/tutorials/3d/standard_material_3d.html) distinguish per-pixel and unshaded surfaces. Choose per-pixel lighting for the positive test. Modler's dither bands, lights and preview controls do not travel automatically with the normal texture.

## Proposed verification strategy

| Layer | Observable result |
|---|---|
| Decoded GLB | Validator reports no errors. A mapped lit primitive references the expected image, UV set and scale. Plain materials omit the map. No extra surface geometry or unintended material merges. Check the model budget against decoded counts. |
| Clean Godot editor import | Stage an exported GLB in a fresh project. Record engine version, renderer, import settings, warnings and material names. Inspect normal enablement, texture dimensions, scale, UV and tangent arrays per surface, including a flat control and shared paint with different relief. |
| Light response | Use a separate lit scene with a fixed camera and exposure, neutral albedo, low ambient and one directional light. Flip light azimuth and elevation independently. Compare the sign of brightness differences across a known asymmetric ridge to the Modler view. Repeat on a mirrored patch and at a grazing angle. A neutral map should stay close to the control. |
| Negative controls | Check unshaded, absent map, strength zero and disabled normal mapping. Reimport after changing the source to detect stale cached normals. A headless resource inspection cannot establish a visual result. |

The existing [round-trip harness](../../../../scripts/godot-roundtrip/README.md) has synthetic and supplied-input modes. Its [report](../../../../scripts/godot-roundtrip/report.gd#L82) collects geometry, names and solid swatches. It currently skips textured swatches. Its supplied-input mode passes through Modler import before re-export. Until reverse import supports normals, use a direct GLB-to-Godot stage or a native mapped fixture to isolate outbound behavior. Preserve the existing no-map baseline and use new synthetic controls if approved.
