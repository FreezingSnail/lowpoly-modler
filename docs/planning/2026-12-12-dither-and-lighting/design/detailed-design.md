# Adaptive shading, movable lights and large-scene performance

## Overview

lowpoly-modler-krs owns artist-facing work. lowpoly-modler-5sr owns the performance findings. The artist must be able to paint a large hull and tiny trim without changing the local grain, zoom in to inspect a fitting, and sweep the sun or move a lamp without displacing the pattern. Implementation is split into independent, demonstrable leaves. The values below define a starting design and explicit review gates.

## Detailed requirements

1. Support a stable surface pattern shared across mapped and solid pieces. Preserve authored UVs, geometry, paint, normals, alpha and material semantics. Avoid flicker and scale popping through orbit and zoom.
2. Offer independent size, strength and bands, five editable shading choices, explicit old behavior and five lighting rigs. Existing files keep their settings. Review Balanced on mixed scales before enabling it for new projects.
3. Move a directional light and up to eight point lights interactively. Provide numeric keyboard alternatives, world/camera key space, session-only guides and cancellable previews. Keep all effects outside model selection and geometry.
4. Reopen, undo, inspect and capture the same authored state. Compare equal cameras and pixel footprints. Explain native-only limitations in GLB output. Never bake lights into paint or export helper geometry.
5. Reduce demonstrated CPU and allocation costs while maintaining exact geometry and query semantics. Performance scope and evidence are in [the review](../research/performance.md).

## Architecture overview

```mermaid
flowchart LR
  Artist --> Panel
  Artist --> Helpers
  Panel --> Draft
  Helpers --> Draft
  Draft -->|live uniforms| Scene
  Draft -->|commit| Patch
  MCP --> Validator --> Patch
  Patch --> Session
  Session --> Document
  Document --> Archive
  Document --> Query
  Document --> Scene[DocumentScene]
  Scene --> Shader
  Camera --> Shader
  Shader --> Viewport
  Shader --> Capture
```

## Components and interfaces

### D

**Surface coordinates.** Keep the existing path verbatim for absent grain, subject to the point-light coordinate correction in L. For opted-in faces, bind a rest model transform per part from createPartWorldMatrix without poseOverrides, using the shared group lookup. Exclude outer pivot/capture transforms. Transform vertex position into project rest space and geometric normal using the inverse transpose. Pass the projected position on one plane to both solid and painted variants. Select the dominant absolute normal axis, breaking ties X then Y then Z. Drop X→ZY, Y→XZ, Z→XY. Use a single project origin. Shared planes must align even where part pivots and UV chart origins differ. Different dominant planes may have seams at corners.

Refresh rest data when committed geometry/hierarchy transforms change. Never update rest coordinates on pose-only changes, camera/light edits, texture allocation or viewport resize. A committed part reposition can re-anchor to the assembly. Keep material instances isolated per part when binding matrices. Handle singular or invalid normals with the existing safe plane fallback. Avoid per-frame scene traversal. A Map lookup per real sync is sufficient.

**Scale.** Add an internal frame input such as DocumentScene.setLightingFrame(camera, logicalHeight). Supply actual projection data and logical viewport height (CSS pixels in the editor, individual output cell pixels in captures). Use a positive finite height ≥1. For vertical projection coefficient p = abs(projectionMatrix[1][1]) and positive view depth z, world units per logical pixel are 2z/(height × p) in perspective or 2/(height × p) in orthographic. Guard zero or invalid divisors, clamp depth above epsilon and use a safe legacy pitch on malformed input.

Let t = cellPx × unitsPerPixel. Start with a 1/64 world unit lattice. Compute e = clamp(log2(max(t × 64, 1e-8)), -20, 24), s = 2^floor(e) / 64, w = smoothstep(0,1,fract(e)). Evaluate the same 4×4 Bayer function at floor(projectedRestXY / s) and floor(projectedRestXY / (2s)). Mix their **shaded results** with w. Do not interpolate threshold positions, UVs or pixel coordinates. At an octave edge both sides converge on the same fixed lattice. Nominal 2 px targets a front-facing mid-depth surface. Perspective foreshortening and animation scaling may differ. Keep the target predictable across part sizes. At grazing angles use derivatives of continuous projected coordinates to fade under-resolved levels toward continuous illumination over a 1–2 raster pixels-per-cell transition. Compute derivatives outside divergent branches. Test thin trim and actual DPR on WebGL. Avoid screen-space swimming and per-face adaptive bounds.

**Shading.** Let b = bands−1. For clamped diffuse term x and Bayer value T, use floor(b×x + mix(0.5,T,strength))/b. Strength zero gives deterministic hard levels. Hold endpoints, ambient floor and additive ambient fixed. Interpolate linear light between the two levels of detail, then apply tint and existing linear→output conversion once. Keep UV sampling, material alpha/discard, emission, physical specular and unlit bypass intact. On opted-in profiles accumulate local point diffuse independently of the sun's quantized factor. No per-point Bayer evaluations. Off retains existing off behavior, including other authored material/light effects.

```mermaid
flowchart TD
  Rest[Rest coordinates] --> Fine[Grid s]
  Rest --> Coarse[Grid 2s]
  Depth[Depth and projection] --> Scale[Octave and blend]
  Scale --> Fine
  Scale --> Coarse
  Sun --> Fine
  Sun --> Coarse
  Fine --> Mix[Mix linear diffuse]
  Coarse --> Mix
  Scale --> Mix
  Mix --> Surface
  Texel[Unchanged color or texel] --> Surface
  Points --> Surface
```

### L

**Space.** The direction points from a surface toward the light. +Y is up, +Z is front. With azimuth a and elevation e in radians, unit XYZ = (sin(a)cos(e), sin(e), cos(a)cos(e)). Display degrees. Use atan2(x,z) and asin(clamped normalized y), keep previous azimuth at poles and wrap to [−180,180). Drag right increases azimuth, drag up increases elevation, 0.5° per CSS pixel. Clamp elevation to ±90°. Arrows adjust 1°, Shift adjusts 10°. Never commit zero or nonfinite vectors. Reset clears directional and lock. A world key uses the view rotation. A camera key uses the saved vector directly in view space (+Z toward viewer). Convert with the active camera quaternion or inverse on toggle, ignoring translation and scale. Pose/camera movement never writes a document. Legacy model-rotating captures use the actual fixed raster camera.

**Point term.** Subtract world positions, normalize when distance > epsilon, rotate via mat3(viewMatrix) before dotting the view normal. Preserve the existing zero-distance guard and linear max(0,1−distance/range). Correct the mixed-space dot product for all lit projects, including legacy. This intentionally changes some old point-lit images. Preserve legacy coupling to the directional factor only in the legacy path. Range controls the existing linear falloff. Additional falloff laws, shadows and a second sun are outside scope.

**Interaction.** Place a new point at the active view target plus a camera-local offset (0.35,0.5,0.5) × r rotated into world space, where r is the finite positive visible bounding sphere radius. Initial range 2r, color [255,180,90], intensity 2. Use the current (2,2,2) and range 6 fallback for absent/empty bounds. Expose XYZ, range, color, intensity and remove by stable ID. Keep MAX_POINT_LIGHTS = 8. No automatic creation on selection. A selected point shows world translation handles and a non-pickable range sphere, only while helpers are enabled. Use separate overlay ownership outside DocumentScene.root and all offscreen renderers. Sun control is a screen-corner orbit disc with a hemisphere cue and angle fields. Lights yield to active editing. Handle input wins only on its actual hit, otherwise existing orbit/pick behavior applies.

**Rig presets.** Apply the following whole rig patch in world space. Colors are sRGB bytes expressed in hex. Preserve point lights, glow, camera, grain and other presentation fields. Reset clears authored sun, space and ambient together. Custom is derived from values, not persisted.

| Rig | Azimuth / elevation | Key RGB × intensity | Ambient RGB × intensity |
|---|---|---|---|
| Studio | 35° / 45° | FFF4E6 × 0.90 | DAE8FF × 0.24 |
| Deep space | −65° / 24° | E4EEFF × 1.15 | 779BCC × 0.08 |
| Rim light | 150° / 20° | BFE8FF × 1.25 | D8DFFF × 0.14 |
| Retro | 45° / 55° | FFE0B5 × 1.00 | 9386B2 × 0.16 |
| Overcast | 0° / 75° | E8F0FF × 0.55 | E8F0FF × 0.45 |

### P

**State and history.** App owns committed presentation. LightingPanel owns disclosure, selection by light ID and field drafts. Viewport owns temporary controls and guide resources. A shared controller snapshots the committed presentation, revision and generation on gesture start. Coalesce preview writes to the next requested frame, preview only live uniforms and helpers, and keep controls keyboard usable. On release cancel any queued callback and commit the final patch synchronously with one session.apply using patchProjectPresentation. Render the committed rig after release. A return to baseline records no undo step. On cancellation reset the preview to current committed state. Do not publish drafts into autosaves, inspection or captures. Disable conflicting actions or cancel first. No new transaction engine.

```mermaid
stateDiagram-v2
  Idle --> Preview: begin and snapshot
  Preview --> Preview: latest sample per frame
  Preview --> Idle: cancel or stale, restore
  Preview --> Commit: release on same revision
  Commit --> Idle: patch once or no-op
```

## Data models

Add two optional fields to ProjectPresentation and their nullable patch equivalents. Keep existing ditheredLighting as enable/disable. An absent grain means legacy, even if enabled. Clearing grain never forces enabled. Absent directionSpace means world. New explicit directions inherit current space unless patched. Accept directionSpace = "world" on input, canonicalize to absent. Persist only "camera", requiring a directional record. Clearing directional clears its space. Reject a patch simultaneously asking for camera and clearing direction. Resolve cross-field validity against the candidate, including existing records. Avoid stale properties when clearing or downgrading.

```ts
type Grain = { cellPx: number, strength: number, bands: number }
type LightingAdditions = { grain?: Grain, directionSpace?: "camera" }
type LightingPatch = { grain?: Grain | null, directionSpace?: "world" | "camera" | null }
```

Use complete finite records, cellPx 1–6 inclusive, strength 0–1 inclusive, bands integer 2–16. Stored RGB, intensity, world position, point ID and range retain existing validation. v23 is the next free version at planning time. Verify before implementing. Reader accepts all existing versions and gates new fields. Writer emits v23 only for these fields, otherwise the previous minimum. Test explicit 22 in reader and writer after moving the maximum. No changes to texture data or GLB geometry. Report native-only grain or camera-relative illumination via existing limitations when relevant.

| Shading choice | Enabled | cellPx | Strength | Bands |
|---|---|---|---|---|
| Flat | false | preserve | preserve | preserve |
| Retro | true | 3 | 1 | 3 |
| Balanced | true | 2 | 0.65 | 4 |
| Fine | true | 1.25 | 0.4 | 6 |
| Cel | true | 2 | 0 | 4 |

Legacy reset explicitly enables lighting and clears grain. Untouched legacy projects stay unmodified. New projects receive explicit Balanced in P05 after review. Numeric controls show percentage strength and allow fractional sizes. Presets are value patches, so divergent settings show Custom. The panel must be keyboard operable with labels and visible focus. Helper visibility, selected light and open sections are transient.

### M

Extend inspect_scene with `{"query":{"kind":"lighting"}}`. Return a strict read-only object with kind, revision, authored and effective. Authored contains cloned, present-only ditheredLighting, grain, directionSpace, ambient, directional, pointLights and glow. Effective contains enabled, grain (null for legacy), space (world or camera), normalized direction in that space, directional color/intensity, ambient color/intensity, ambientFloor, pointLights (empty array when absent), and glow. Use sRGB bytes for public colors. Default direction is normalized (6,10,8), white ×1, default ambient white ×0, floor 0.24. An authored ambient sets the floor to zero. No camera-relative conversion on inspection. No face arrays, helpers, cursors or grants. Avoid duplicating rig defaults. Keep query-free inspection and summary unchanged.

Extend set-presentation in place. Omitting a key preserves it, null clears it, supplied grain replaces the whole record and pointLights replaces the whole array. Validate unknown keys and complete nested records in both runtime and schema. Example command inside a dslVersion 1 batch pinned to the inspected revision:

```json
{"type":"set-presentation","ditheredLighting":true,"grain":{"cellPx":2,"strength":0.65,"bands":4},"directional":{"direction":{"x":0,"y":0.6,"z":0.8},"color":[255,244,230],"intensity":0.9},"directionSpace":"camera"}
```

Use the existing explicit ditheredLighting render flag, then saved enabled, then true. Explicit true respects the saved grain. For custom profiles edit the project intentionally. No new render-only schema or extra MCP tool. Re-read points before updating one, preserve all unrelated records and handle stale state via fresh inspection.

### Performance

The [performance review](../research/performance.md) is the benchmark specification. F01–F09 share existing cache ownership. Fast paths must compare against cold construction, respect immutable replacement, and preserve existing error, cursor and disposal rules. Keep mesh-only keys separate from bound appearance. Avoid global caches that retain scenes. Reuse the existing lookup counters. Selection and shading previews should not invoke full scene synchronization. A mesh change must invalidate outlines even if transforms are identical. Parameter-only light changes never modify topology. Keep the collision narrow phase exact. Page-scoped memory bounds are independent from worst-case pair count. See [the plan](../implementation/plan.md) for each algorithm and its tests.

## Error handling

Invalid values leave document, revision and undo unchanged. Preserve invalid-presentation and invalid-point-lights with nested command field paths, existing archive errors with presentation paths, and existing query error semantics. Validate finite inputs before normalization. If a drag loses its pointer, generation, revision, active light, mode or renderer, release capture, listeners and orbit locks and drop queued writes. A competing committed edit wins. Preview overrides are caller-owned. Imported old files and explicit disable states must work without migration. On invalid camera frame data use a finite fallback without writing to the project.

## Testing strategy

Start each leaf with the failing example in its issue. Use Vitest in the repository's Node environment for pure logic, renderer structures and codec tests. Use the desktop DOM harness for pointer, keyboard, WebGL and layout proof. Vitest UI tests may use pure controller logic or React server rendering. Do not assume jsdom. A missing browser or WebGL context is a named gap. Capture comparison at DPR 1/2, logical widths 360 and 1280, perspective and orthographic, 1× and 40× geometry, translated/rotated parents, adjacent painted and solid faces, zoom across two octaves, and lamp motion at fixed camera. Record mean intensity, Bayer cell positions, seam crops and pose. At exact octave spacing require equal cell indices for the same coplanar rest sample, independent of UVs. Check a continuous blend at the boundary with bracketing epsilon and no abrupt full-grid flip. Use a stable midtone for spacing, with samples away from edges and silhouette. Compare viewport and capture with identical matrices, logical height, no vertex snap, no AA or glow. Require ≤2 byte levels per channel on opaque interiors in the same runtime. Keep GLB, mask and undo tests and existing legacy fixtures. Apply the same-host performance gate separately.

## Appendices

**Technology choices.** Reuse Three ShaderMaterial, document/session, native archive and existing MCP DSL. No new rendering dependency. The comparison tool uses deterministic generated geometry.

**Research findings.** [Rendering](../research/rendering.md), [editor and MCP](../research/editor-and-protocol.md), [performance probes](../research/performance.md).

**Alternative approaches.** Screen-locked dithering swims over the model. Constant world spacing disappears in overview. Texture-size-derived spacing recreates the original seam. A single continuously rescaled grid crawls. Two fixed lattices use more fragment work, so compare GPU timings and observe moiré before changing defaults. Continuous point fill avoids up to eight additional threshold evaluations. Per-part rest projection tolerates seams at changes of dominant plane. Shadow maps, GI, new light types, geometry modifications and reworking the separate cap-freeze bug are outside this plan.
