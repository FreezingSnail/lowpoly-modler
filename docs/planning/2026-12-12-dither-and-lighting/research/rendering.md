# Rendering findings

Local sources, inspected for lowpoly-modler-krs. Paths are relative to the repository. No external library change is needed.

- [Lighting shader](../../../../src/viewport/ditheredLighting.ts#L485) selects one UV texel for mapped faces and locally projected coordinates scaled at 64 cells/world unit for solids. Thresholds use a 4×4 Bayer table, three bands and default floor 0.24. The split means painting alone can change grain. Model column lengths normalize scale but part-local origins do not align. The geometric normal is separate from the shading normal in [meshGeometry](../../../../src/viewport/meshGeometry.ts#L258).
- [Point loop](../../../../src/viewport/ditheredLighting.ts#L548) forms world-space offsets against a view-space normal. It also multiplies point energy by the directional factor. Transform the light vector into the normal's space. Separate this from how the new shading mode quantizes local light. Preserve old renders via the explicit compatibility contract.
- [DocumentScene.sync](../../../../src/viewport/sceneObjects.ts#L929) reconciles light uniforms once per sync, then traverses parts using a group lookup. [Viewport](../../../../src/viewport/Viewport.tsx#L1489) caps renderer pixel ratio at two. [Turntable](../../../../src/export/turntableRenderer.ts#L667) rotates a parent pivot on legacy views. [GIF](../../../../src/export/gifRenderer.ts#L239) updates poses independently. [MCP render](../../../../src/scripting/sceneRender.ts#L2060) applies explicit booleans over saved defaults. Keep helpers out of DocumentScene and use the same shader for these paths.
- A nominal 110-unit ship spanning 880 pixels projects a 1/64 unit cell to about 0.125 pixels. A 2 px cell there is about 0.25 units. A single fixed spacing fails across zoom. Pure screen coordinates slide under camera motion. Recomputing exact spacing continuously rescales every dot. Use fixed nested spacings and blend intensities.

```mermaid
flowchart LR
  Model[Rest transform and geometric plane] --> Grid[Shared grid]
  Camera[Projection and output height] --> Levels[Two fixed spacings]
  Levels --> Grid
  UV[Texture sample] --> Material
  Grid --> Shade
  Lights[Resolved rig] --> Shade
  Material --> Shade
  Shade --> Output[Viewport and captures]
```
