# Rendering, lighting and performance

Architecture review • 15 December 2026 • Beads `lowpoly-modler-7t3`

## Existing renderer

```mermaid
flowchart TD
  A[ProjectDocument] --> B[Derived positions, UVs and corner normals]
  A --> C[TextureCache]
  B --> D[DocumentScene]
  C --> D
  D --> E{Surface}
  E -->|Unlit| F[Basic material]
  E -->|Lit| G[Custom lighting shader]
  G --> H[Sun, point lights, specular and dither]
  F --> I[Viewport or offscreen capture]
  H --> I
  I --> J[MCP render, turntable or GIF]
  A --> K[Separate GLB scene builder]
```

[Geometry derivation](../../../../src/viewport/meshGeometry.ts#L337) carries corner normals for lighting and geometric normals for projection. It [flips V](../../../../src/viewport/meshGeometry.ts#L465) for Three.js. [Texture upload](../../../../src/viewport/sceneObjects.ts#L897) reverses color rows and uses sRGB with nearest sampling. Color management and alpha handling would corrupt vector data if applied to normals. Store and sample direction data as linear values. Treat PNG row order, UV origin and the sign of the green channel as three separate concerns.

[Material construction](../../../../src/viewport/sceneObjects.ts#L944) branches to an unlit basic material or a custom shader. A built-in material property alone would leave the custom shader unchanged. [The GPU instancing fast path](../../../../src/viewport/sceneObjects.ts#L1275) currently excludes textured surfaces. Linked source and instance editing still need correct map ownership.

[Turntable](../../../../src/export/turntableRenderer.ts#L667) and [GIF](../../../../src/export/gifRenderer.ts#L239) instantiate the same scene machinery as the viewport. [MCP capture](../../../../src/scripting/sceneRender.ts#L2317) uses turntable rendering. [GLB delivery](../../../../src/export/exportGlb.ts#L153) builds separate materials.

## Where the light response changes

The shader builds a view-space surface normal and accounts for back faces [before computing Lambert lighting](../../../../src/viewport/ditheredLighting.ts#L1289). A tangent-space normal must be transformed into this frame before evaluating the directional term, [specular](../../../../src/viewport/ditheredLighting.ts#L1420) and [point lights](../../../../src/viewport/ditheredLighting.ts#L1449). Keep geometric projections, grain coordinates, outlines, picking, depth and bounds unchanged. The normal map cannot change the silhouette or cast a geometric shadow.

A critical preview distinction is [the dither switch](../../../../src/viewport/ditheredLighting.ts#L1406). With dither disabled the shader substitutes a constant factor for the sun's banded diffuse term. A matte surface under a directional light alone may then look flat even with a valid map. Metallic highlights and point lights have separate paths. Decide whether to preserve this behavior, offer a dedicated lit inspection view or provide continuous lighting for mapped surfaces. Keep ordinary unlit materials unlit.

## Basis options to compare

| Approach | Benefit | Risk to measure |
|---|---|---|
| Compute a frame from fragment derivatives of view position and UVs | Avoid adding a mesh attribute. Compatible with current custom WebGL shader structure. | Degenerate UVs, reflected islands and nonuniform scaling need a finite fallback. Results may differ from a baked tangent basis. |
| Compute MikkTSpace tangents for mapped geometry and export the same basis | Provides one basis for authoring and downstream use. | Extra CPU work, memory and possible vertex splits. Update caches for geometry or UV changes and preserve hard boundaries. |

The [glTF geometry specification](https://registry.khronos.org/glTF/specs/2.0/glTF-2.0.html#meshes) describes tangent handedness and generation when tangents are absent. Compare the options using asymmetric directional features. A circular bump alone can hide an axis error.

## Memory and refresh behavior

[TextureCache](../../../../src/viewport/sceneObjects.ts#L634) deduplicates by fingerprint and pixel equality and supports in-place updates. Equal paint does not imply equal normals. Cache identity must distinguish different direction fields while allowing the same image at different strengths to share storage. Check disposal on replacement, deletion, Undo, project switch and capture teardown. Test switching the optional shader branch on and off on an existing part.

An uncompressed 1024² RGBA8 map uses 4 MiB per full-resolution copy. A full mip chain brings a GPU copy to about 5.33 MiB. Account separately for archive bytes, decoded CPU data, temporary work, history and GPU uploads. A strength-only change should be measured separately from regenerating pixels. For live generation, compare full-page work with dirty rectangles expanded by the filter radius. Test seams, padding, zoomed-out shimmer and memory over repeated paint and undo.

## Evidence needed later

Use identical geometry and camera framing for a flat control, a neutral map and an asymmetric engraved line. Sweep one light from left to right, then above and below. Verify that the bright edge reverses and that the flat control is unchanged. Repeat with mirrored UVs, a smooth curved patch, a hard edge, two-sided faces and degenerate UVs. Compare viewport, MCP and exported lighting qualitatively. Do not demand identical pixels across renderers.
