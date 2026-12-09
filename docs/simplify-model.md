# Simplify Model into one editable texture sheet

Planning deliverable for `lowpoly-modler-uqb`. This document defines the
behavior, data rules, and implementation boundary for a general **Simplify
Model** action and an optional **Simplify on Import** pass. The parent issue is
planning-only; this document must land before implementation beads start.

## Goal

Remove redundant coplanar seams inside a model and map every face in scope to
one editable texture sheet, without changing the source images' pixel
resolution or losing intentional UV overlap.

The pass must:

- make original imported images discoverable in Paint **before** simplification;
- merge only coplanar regions whose color and UV interpolation survive;
- preserve sharp edges, part boundaries, original UV seams, and painted detail;
- pack used source-image regions and solid-color islands into one sheet;
- copy each shared source region once so deliberately overlapping UVs continue
  to share pixels and paint;
- give each formerly solid face an independent paintable island;
- pad regions against bleeding and remap every in-scope face;
- retain old textures still referenced outside scope;
- commit as one Undo step, report faces removed and final sheet size, and give a
  clear retry path when a full-resolution sheet exceeds limits.

## Evidence: Bosozoku Camper

Measured from the live project at revision 67 and its source asset:

| Fact | Value |
| --- | --- |
| Groups | 4 |
| Parts | 48 |
| Faces | 1,136 |
| Faces on side image | 12 |
| Faces on front image | 2 |
| Solid faces | 1,122 |
| Side source | `bosozoku-camper-side`, 512 × 256 |
| Front source | `bosozoku-camper-front`, 256 × 128 |

The 12 side faces use six unique clamp-projected paint bounds, each appearing
twice. The adjacent side faces intentionally share source pixels. The raw side
UVs also extend outside the image (`u` roughly −2.1 to 2.66, `v` roughly −0.62
to 1.0), so clamp-to-edge sampling is part of the current appearance. The front
UVs use the full 0–1 image. A correct pack must therefore preserve both the
source image bytes and the clamp behavior for out-of-range coordinates.

Repro check used for planning:

- `lowpoly_modler.inspect_scene()` reports 48 parts and 1,136 faces.
- `inspect_scene({query:{kind:"face-paint",faceId:...}})` shows the side and
  front texture dimensions and per-face bounds.
- The imported image names and dimensions match the ComfyRV source metadata for
  `bosozoku-camper-side` and `bosozoku-camper-front`.

## Current architecture and constraints

- `src/editor/document.ts` is the immutable project document. A mapped face
  stores `textureId`, a non-negative integer `slot`, and one upper-left UV pair
  per corner. Imported images use arbitrary UVs and `kind: "imported"`.
- `src/editor/session.ts` treats an `EditorSession.apply` callback as exactly
  one undo step. Callers must never commit intermediate simplify or pack
  states.
- `src/editor/simplifyModel.ts` currently merges only within a part, on shared
  or coincident coplanar edges, and skips imported paint because
  `facesAllowAutomaticPaintMerge` treats arbitrary imported UVs as detailed.
  `src/editor/joinFaces.ts` bakes a merge into a fresh 32 × 32 slot. That is
  safe for uniform slot paint but must not be used to resample imported detail.
- `src/import/gltfMaterials.ts` stores imported images at source dimensions and
  keeps per-corner upper-left UVs. `src/storage/projectArchive.ts` persists
  imported images and UVs without resizing. `src/export/exportGlb.ts` embeds
  each referenced texture and writes document UVs directly.
- `src/ui/textureCanvasGeometry.ts` currently lists shared atlas pages, then
  images referenced by the selected part. `bosozoku-camper-side` is invisible
  in Paint when another part is selected, even though it is still in the
  project.
- The existing atlas allocator uses 32 × 32 slots and one texel-centre inset.
  The packed sheet should reuse that projection and padding discipline for
  solid islands, but it is a single arbitrary-UV texture, not a slot grid.

## Terminology

- **Scope**: part IDs selected for this pass. For the manual action these are
  all visible, unlocked parts. For import they are exactly the newly imported
  parts.
- **Source region**: pixels read from one source texture that are needed by one
  group of faces whose UV footprints overlap or touch. Copied once at 1:1.
- **Solid island**: an independent rectangle containing only one solid face's
  base color.
- **Sheet**: one new texture record referenced by every in-scope face after the
  pass. Store it with `kind: "imported"`, arbitrary UVs, and clamp sampling.
  This reuses the existing arbitrary-UV paint path and requires no archive
  version bump.

## UX and scope

### Original images before simplification

The Paint image picker must list every imported image in the project by
`source.name`, independent of the selected part, with a fallback name such as
`Image 1`. Selecting one shows that image and its UV guides for all visible
parts. The selected part still controls whether painting is allowed; an image
with no face on the selected part remains inspectable but not paintable until a
face using it is selected. This work must land before the pack pass so the
Bosozoku source images can be inspected before they are replaced.

Implemented by `texturePagesForPart` in `src/ui/textureCanvasGeometry.ts`: the
picker orders shared atlas pages first, then every `kind: "imported"` texture in
document order, then the selected part's legacy pages. Imported labels use
`source.name` with an `Image N` fallback, and repeated names get a stable numeric
suffix so each entry stays distinguishable. Selecting a page only changes local
canvas state; it never edits the document, pixels, or undo history. The selected
part still gates painting, so an image it does not use shows UV guides for the
visible parts that do use it but rejects paint.

### General Simplify Model

- Available in every editor mode, not only Shape. Place it as a global action
  with the existing model/file actions, or expose the same action in every
  mode. Shape may keep a shortcut, but mode must not gate it.
- Disabled while a gesture is active, while no visible unlocked part exists,
  or while a plan is already running.
- Uses all visible unlocked parts. Hidden or locked parts are never touched.
- Does not join parts to each other. Part boundaries remain.
- On success report: merged regions, faces removed, source regions packed,
  solid islands created, final sheet dimensions, and the Undo hint.
- A no-op (nothing to merge and scope already uses one sheet) records no undo.
- Overflow and unsupported-UV failures return before any commit; the document,
  pixels, selection and history remain unchanged.

### Simplify on Import

- An explicit session-only **Simplify on Import** toggle, default off, sits near
  Import Model.
- When enabled, the imported candidate and only its new parts run the same
  merge and pack pass. Existing project parts and textures are outside scope.
- The import and the simplify pass become one `EditorSession.apply` snapshot.
  One Undo removes both.
- If the pack cannot fit, abort the import as a whole and report the retry
  path. Do not silently import an unsimplified model.
- The imported root group, framing and selection continue to use the imported
  part IDs; the report reflects post-simplify counts.

## Safe coplanar merge and remap

Use the existing candidate discovery in `simplifyModel.ts`: same part, clean
two-face shared edge (or coincident split endpoints), same outward normal,
coplanar within tolerance, and no non-manifold/overlap/hole case. Extend the
paint-safety decision:

1. **All solid candidate faces**
   - Merge only when every face is `textureId === null` and every base color is
     exactly equal.
   - The surviving face keeps the anchor face ID and the shared base color.
   - No paint is resampled.
2. **All mapped candidate faces**
   - Merge only when every face references the same texture ID.
   - For each face, fit a 2D affine map from its coplanar face-plane coordinates
     to its per-corner UVs. Every corner must match the fit within a small
     tolerance. Every face in the component must share the same map within that
     tolerance.
   - An affine match means merging cannot change image sampling. A UV seam,
     different texture, different mapping, detailed non-affine projection, or
     any out-of-tolerance corner is a hard stop; leave that component separate.
   - Build the merged outline with the existing Join Faces boundary validation.
     Assign UVs to the surviving boundary corners by applying the shared affine
     map, not by baking pixels or resampling.
3. **Mixed solid and mapped** never merge.
4. Keep the earliest face in part order as the survivor, preserve all unaffected
   face IDs, weld split seam endpoints only for the validated component, and
   prune orphaned vertices.
5. Preserve the existing face-id remap contract so selection and corner
   selections follow merges. Rerunning on the result is a no-op.

The merge must not use `copyJoinedFacePaint` or allocate a 32 × 32 slot for a
mapped merge. Those paths remain the manual Join Faces behavior; this pass needs
exact UV preservation.

## Packing and remapping

### Plan before mutate

Add a pure planning step, e.g. `planSimplifyModelSheet(document, scopeIds,
options)`, that returns either:

- an immutable replacement document plus a report; or
- an actionable failure (`overflow`, `unsupported-uv`, `no-scope`) with the
  computed required size and retry options.

No pixel buffer, texture record or face is changed until the plan succeeds. The
applier then produces one replacement document for one `session.apply`.

Default options:

```ts
{
  solidIslandSize: 32, // may be retried at 16 or 8
  gutter: 1,
  maxAxis: 4096,
  maxPixels: 8_388_608,
}
```

### Source regions

For every source texture referenced by in-scope mapped faces:

1. Convert each face's raw UV loop to continuous source pixel coordinates
   (`u * source.width`, `v * source.height`). Do not pre-clamp the loop; raw UVs
   are part of the current appearance.
2. Compute each face footprint's integer bounding rectangle. Group faces
   transitively when their footprints intersect or touch. This keeps every pair
   of surfaces that currently share pixels in the same source region.
3. For each group, take the union rectangle in source pixel space. Copy that
   rectangle once into the new sheet at 1:1 scale. Pixels inside the source
   image are copied exactly; pixels outside the source image are filled by
   clamp-to-edge replication from the nearest source edge. This preserves the
   existing `wrap: "clamp"` result without resizing or resampling source pixels.
4. Translate each face UV by the region offset:
   `newU = (sheetX + sourcePixelX - regionX) / sheetWidth`,
   `newV = (sheetY + sourcePixelY - regionY) / sheetHeight`.
   Shared regions therefore keep identical pixel coordinates and continue to
   share paint.
5. If a group's rectangle cannot fit the axis/pixel limits, report overflow
   with the region's dimensions. Do not silently clamp or resample it.

Solid faces each become their own source region-like island: a 32 × 32 interior
filled with the base color, plus the one-pixel gutter. Use the existing face
projection/fit rules so the face maps without distortion; map corners to texel
centres inside the island. Every solid face gets a distinct island, so filling
or painting one cannot change another.

### Padding and UVs

- Add a one-pixel gutter around every source region and solid island.
- Fill a source-region gutter by replicating that region's edge pixels; fill a
  solid-island gutter with its base color.
- Keep all face UVs inside the paintable interior. For solid islands use the
  existing texel-centre inset discipline. For source regions, translate exact
  raw UVs into the interior; the replicated gutter protects nearest sampling.
- Do not share a solid island between faces. Do not merge source regions that
  have no overlapping pixels (it is safe but wastes space); grouping is
  intentionally conservative for overlap correctness.

### Deterministic layout

- Regions are ordered by a stable key: source groups first (source texture
  order, then region min X/Y), then solid islands by part order, face order.
- Shelf-pack height-descending, width-descending, then stable key. Try candidate
  widths from the next power of two at least the widest region up through 4096.
  Round the used height up to a power of two. Choose the smallest pixel area,
  breaking ties by smaller maximum axis, then smaller width.
- The result is deterministic for the same document, scope and options.
- New sheet ID: `project-sheet` if free, otherwise the lowest free
  `project-sheet-N`. The record owner is the first in-scope part.
- Texture record:
  `kind: "imported"`, `source: { name: "Packed simplify sheet", uri: null,
  mimeType: "image/png", width, height, wrap: "clamp" }`, with fresh pixel bytes.
- Every in-scope face gets the new `textureId`, a stable small `slot` value for
  diagnostics, and its mapped UVs. Face IDs and vertex IDs do not change during
  packing.

### Texture cleanup

After rewriting in-scope faces:

- Keep every old texture still referenced by an out-of-scope face, and keep its
  bytes and dimensions exactly.
- Remove old texture records with no remaining face references. If a retained
  record's `ownerPartId` points to a deleted or out-of-scope node, reassign it to
  the first part that still references it, or leave a valid owner under the
  existing rules.
- The new sheet is the only texture referenced by a fully in-scope model.

## Undo, overflow, save, and GLB

- **Undo**: one committed session edit covers merge, UV remap, sheet creation,
  texture cleanup and face-ID remap. Undo restores the exact prior document,
  including source pixels. A failed plan records no history.
- **Overflow**: preflight before allocating. Message must include required
  sheet size, current axis/pixel limits, and retry options: retry with 16 or
  8 px solid islands, reduce scope by locking/hiding parts, or import without
  Simplify on Import. A retry is a new explicit action; never silently lower
  source resolution.
- **Save/reopen**: the sheet is a normal `kind: "imported"` texture at its full
  dimensions, so the existing archive version 2 writes its PNG and UVs. Reopen
  restores exact pixels, source name/dimensions, UVs and face references. The
  Paint canvas treats it as an arbitrary-UV image, so it remains editable.
- **GLB**: every in-scope face references the one sheet; `exportGlb` embeds one
  image for those materials. Original textures retained only for out-of-scope
  faces are not referenced by in-scope materials. Do not add a packed texture
  to the GLB if no face references it.

## Implementation boundary for child beads

The implementation should stay in these seams:

- Paint image discovery: `src/ui/textureCanvasGeometry.ts`,
  `src/ui/TextureCanvas.tsx`, `src/App.tsx`, focused tests.
- Merge: `src/editor/simplifyModel.ts`, a paint-preserving join helper beside
  `joinFaces.ts`, `src/paint/facePaintUniformity.ts` if its classification needs
  a shared helper, focused tests.
- Packing: new pure module under `src/paint/` (for example
  `src/paint/packTextureSheet.ts`) plus tests. Keep it renderer-free.
- Action wiring: `src/editor/simplifyModelAction.ts`, `src/App.tsx`,
  `src/ui/` controls and tests.
- Import: `src/import/modelImport.ts`, `src/App.tsx`, and focused tests.
- Checkpoint evidence: `evidence/lowpoly-modler-uqb/` with the real camper,
  source-image discovery, simplify report, edited solid island, bleed check,
  hidden/locked scope, import scope, overflow, undo, save/reopen and GLB.

## Child beads

| Bead | Work | Depends on |
| --- | --- | --- |
| `lowpoly-modler-uqb.1` | Imported source images discoverable by name in Paint | — |
| `lowpoly-modler-uqb.2` | Safe coplanar merge with exact UV remap | uqb.1 |
| `lowpoly-modler-uqb.3` | Packed sheet planner/applier and texture cleanup | uqb.2 |
| `lowpoly-modler-uqb.4` | Global action, one-step undo, overflow retry | uqb.3 |
| `lowpoly-modler-uqb.5` | Simplify on Import for incoming parts only | uqb.3 |
| `lowpoly-modler-uqb.6` | Real Bosozoku Camper end-to-end checkpoint | uqb.1–uqb.5 |
