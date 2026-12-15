# Optional normal maps for Lowpoly Modler

Design proposal · Beads `lowpoly-modler-7t3` · [Implementation sequence](../implementation/plan.md)

## Overview

Give painted models directional surface detail at constant triangle count. A recessed seam should catch light from opposite sides as the key light moves. The effect leaves silhouettes, positions, collisions and shadows from geometry unchanged. A normal map describes surface orientation. Roughness continues to control highlight spread independently.

## Detailed requirements

**Confirmed.** Author grayscale height separately from color, import tangent-space PNGs and optionally derive height from color. Missing assignments are normal. Keep old models usable without migration or example edits. Include Godot import and lighting in validation.

**Proposed defaults.** One optional surface layer per paint page, sharing its UVs and dimensions. A layer stores either editable height or imported normals. Keep a single active source to make precedence and Undo predictable. Converting paint to height takes a snapshot. Later paint changes leave the relief alone. Replacing a source requires a preview and an explicit Apply. Removing and disabling are separate actions. Multiple blended layers, displacement, parallax, a second UV set and external height editing are outside this first plan.

A user selects a mapped page in Paint, sees its name, size and affected parts, then chooses a source. Solid faces offer the existing Make Paintable action. The page selector must disclose shared use before editing. Keep inaccessible parts protected. Give users a flat comparison toggle and a lit preview with movable light. Unlit materials keep their authored appearance. The UI explains why lighting changes are invisible on unlit faces.

## Architecture overview

```mermaid
flowchart LR
  UI[Paint controls] --> Ops[Shared surface edits]
  MCP[Revision checked MCP] --> Ops
  Ops --> Session[EditorSession]
  Session <--> Archive[Manifest and PNG assets]
  Session --> Resolve[Resolve page normals]
  Resolve --> Scene[DocumentScene and captures]
  Resolve --> Export[GLB builder]
  Export --> Godot[Godot import and lighting checks]
```

## Components and interfaces

| Boundary | Proposed responsibility |
|---|---|
| Paint page and editor session | Preview on a discarded copy. Commit one immutable update per gesture. Pin asynchronous loads to generation, revision and page ID. Cancel without dirtying the project. |
| Surface operations | Accept a page ID and a validated operation to assign, generate, paint, change strength, disable or remove. Return changed page IDs, affected parts and dirty bounds. Share validation between UI and MCP. |
| Normal resolver | Return no map, or linear tangent-space data with a separate strength. Cache by immutable source, dimensions, UV isolation regions and filter version. Changing strength alone updates a uniform. |
| TextureCache and lighting | Share color allocations independently of normals. Distinct maps on identical paint must render independently. Release resources on replacement, undo, teardown and capture disposal. |
| Archive and worker | Encode only authored sources. Check dimensions before allocation. Include new optional buffers in worker transfers and project snapshots. |
| Exchange | Resolve once for model, animated and shared-rig exports. Decode supported glTF normals separately from color. Preserve distinct bindings even when color is shared. |
| MCP | Expose bounded assignment summaries, generation, strength, enable/remove and height-region edits through the current DSL. Use existing page IDs. Keep binary PNG loading in the editor pending a bounded asset transport. |

```mermaid
flowchart TD
  Page[Paint page] --> Color[RGBA color]
  Page --> Layer{Optional surface}
  Layer -->|None or disabled| Flat[Existing lighting]
  Layer -->|Height| Derive[Local gradients]
  Layer -->|Normal PNG| Decode[Linear vectors]
  Derive --> Map[Tangent space map]
  Decode --> Map
  Map --> Strength[Apply XY strength once]
  Strength --> Light[View space lighting]
  Color --> Light
```

## Data models

Extend the texture record with an optional discriminated surface record. Proposed fields are kind, enabled, strength and immutable source bytes. Height uses one 8-bit channel, neutral 128. Normals use 8-bit RGB, canonical OpenGL orientation. Accept RGBA PNG input and disregard alpha. An explicit DirectX import option inverts green once. Proposed strength range is 0–4, default 1, finite only. Zero produces the flat path without erasing data. Invert height separately from flipping a normal's green channel.

Store an optional manifest entry pointing to one canonical lossless PNG under a dedicated surface directory. Allocate the next supported format version only when a layer exists, currently anticipated as 26. Preserve version selection for plain projects. Check mixed records for layouts, named materials, cameras, recipes, instance overrides and lighting. Version-specific writer branches currently risk dropping fields. Do not commit a version bump in isolation.

### Height workflow

Offer pencil, line, rectangle, fill, sample and reset in the height channel with a grayscale value control. Height represents relative elevation. Equal heights produce a neutral normal. Use a deterministic luminance conversion for the optional seed, with preview, invert and selection or page scope. Preserve existing heights outside the selected area. Ignore transparent color during seeding. Make the source page and overwrite scope visible before Apply.

Use normalized height and centered differences with a one-texel halo. Clamp samples to the active mapped island or use the center height at gaps. In image coordinates increasing downward, encode the vector proportional to negative horizontal slope, positive downward slope and positive Z for the canonical Y-up authoring convention. Validate both axes against a known asymmetric reference before freezing the convention. Keep the resulting map independent of strength. Recompute only affected regions during strokes. Compare incremental and full results byte for byte.

### Rendering and exchange

Use one consistent tangent basis across viewport and export. Prefer MikkTSpace generated for lit mapped surfaces from final document UVs and corner normals, with handedness preserved through mirrored transforms. Measure vertex splitting and memory during the first slice. If a derivative basis is needed, require the same orientation tests and explicit comparison against Godot before adoption. Degenerate UVs use an unperturbed normal. Account for the existing viewport V flip exactly once.

Transform the resolved normal before diffuse, specular and point-light evaluation. Keep geometric normals for outlines and grain projection. Preserve the current dither-off appearance by default and provide a separate continuous lit comparison in the surface preview. Test ordinary viewport, turntable, GIF and MCP captures with lighting enabled.

Export linear `normalTexture` using the primary UVs, scalar strength and explicit tangents for applicable surfaces. Omit inactive and unlit bindings. Preserve the native height source on save. A GLB carries the resolved directions and cannot reconstruct editable height. Incoming assets with shared color and different map bindings require distinct page identities or equivalent binding separation. Warn specifically about unsupported UV transforms or incompatible UV sets. Do not silently attach a misaligned map.

```mermaid
sequenceDiagram
  participant User
  participant Editor
  participant Resolver
  participant Renderer
  User->>Editor: Begin height stroke
  Editor->>Resolver: Preview dirty region and halo
  Resolver->>Renderer: Update affected normals
  alt Apply
    Editor->>Editor: Publish one undoable edit
  else Cancel or stale target
    Editor->>Renderer: Restore committed bindings
  end
```

## Error handling

| Condition | Expected behavior |
|---|---|
| No assignment, including mixed projects | Open normally with no warnings, placeholder allocation, forced conversion or dirty flag. |
| Declared source missing or corrupt | Proposed archive-integrity policy gives a precise page and path error and preserves the open session. Never silently discard authored data. |
| Wrong dimensions, channel format or invalid numeric input | Reject before publication and explain the required format. Preserve previous source and history. |
| Stale generation, busy editor, hidden or locked shared part | Reject atomically. Do not replay a write on another project. |
| Unsupported UV remap or destructive bake | Preserve both channels or stop before mutation with affected pages and recovery guidance. |
| Excessive request or decoded size | Use existing limits, fail without disconnecting or partially applying and verify a subsequent summary succeeds. |

## Testing strategy

Use new synthetic fixtures only. Start with one page shared by two boxes, a neutral patch, an asymmetric stepped ridge, a mirrored island and a plain control. Add a curved patch, degenerate UV and adjacent high-contrast islands. Hold camera and geometry fixed. Opposing lights must swap the bright side on both axes. Compare signs and edge locations across renderers because lighting models differ. Record GPU and CPU allocations, refreshed texels, frame latency and exported counts. Require zero extra triangles, zero normal allocations on ordinary pages, bounded dirty uploads and no resource growth across repeated replace/remove cycles.

Run project type checking, focused Vitest suites and a production build. Exercise actual WebGL, native archive reopening, GLB validation and a clean Godot project. A headless import verifies bindings. A rendered light sweep verifies the effect. Capture versions and settings with evidence. No existing example needs rewriting.

## Appendices

### Technology choices

Use existing document transactions, PNG codec, Three.js pipeline, generated DSL and Godot diagnostic harness. Measure any new tangent dependency separately for worker loading and distribution.

### Research findings

[Archive and paint](../research/document-and-paint.md) covers sharing and loss risks. [Lighting](../research/rendering-and-lighting.md) explains the dither switch. [GLB and Godot](../research/glb-and-godot.md) documents primary UV and tangent constraints. [MCP](../research/mcp-and-workflow.md) records the request and response limits.

### Alternative approaches

A material-only binding cannot cover anonymous painted faces without extra ownership rules. Automatic live generation would emboss markings on every repaint. Separate multiple overlapping layers could support compositing later, at a cost in storage, history and blending semantics. Revisit those choices if the initial workflows prove insufficient.
