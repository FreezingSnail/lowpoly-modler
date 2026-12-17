# Normal maps and relief

Optional per-page normal layers give painted surfaces directional
detail (raised seams, recessed panels) without adding geometry.
Relief is owned by a **texture page**, not by a part: every face that
references the page shares its normal layer, strength and enable
state. Triangle and vertex counts never change when relief is added,
removed or edited.

A page's layer is one of two source kinds:

| Kind | Authored as | Edited by | Exported as |
| --- | --- | --- | --- |
| `png` | an external 8-bit RGB/RGBA tangent-space normal PNG | replace or remove only | the PNG pixels (linear) |
| `height` | an independent grayscale height field on the page | height pencil/line/rectangle/fill gestures, color seeding, reset | normals derived island-aware from the height field |

Both kinds persist in the project archive (format v26) and export to
glTF as `normalTexture` with generated tangents; strength is written
once as the texture scale. Importing a GLB/glTF with a supported
`normalTexture` binding recreates the page layer (see
[glTF import](gltf-import.md)).

## Creating and importing relief

In the paint view for a page:

- **Assign normal map…** loads a tangent-space PNG whose dimensions
  must match the page. Assigning again replaces the source (one undo
  step); removing the layer is a separate action.
- **Create height map** starts a neutral grayscale height field you
  paint with the height gestures. Color painting is untouched.
- **Seed height from color** derives an editable height field from
  the page's existing paint (page or region scope, optional invert).
  Seeding is explicit: later color edits never move the height.
- **Strength** (0–4) scales relief at draw time only. Strength
  changes never regenerate or re-upload the normal texture.
- **Enabled** toggles relief without deleting the source.
  Disabling and strength 0 both render flat and allocate no GPU
  normal texture; the authored bytes stay in the file. **Remove**
  deletes the layer (and its bytes) entirely.
- The **lit preview** shows the page under a movable directional
  light. Ordinary dithered view and unlit faces are unaffected:
  unlit materials never bind the normal layer.

Heights derive per mapped island: texels outside every face's UV
coverage stay neutral, mirrored UV loops keep their orientation, and
rectangular gesture edits recompute only the changed texels plus a
one-pixel halo.

## Compatibility and limits

- **Shared pages share relief.** To give one part different relief,
  give it its own page; equal paint on two pages never implies equal
  normals — each page allocates independently.
- **PNG vs height:** a PNG layer cannot be painted over; seed a
  height field from color (or create one) to author relief. Seeding
  or creating height replaces a PNG layer by explicit choice.
- **Copies, mirroring, resize and repacking** carry both source kinds
  and reorient vectors with the pixels. Unsupported remaps (for
  example destructive welds/reprojections with conflicting relief)
  fail by preflight and leave the original project intact.
- **Import support:** embedded or companion PNG `normalTexture`
  bindings with UVs are retained, including their scale. Materials
  without UVs, incompatible UV sets or unsupported image encodings
  import flat with a targeted warning instead of failing.
- **Corrupt declared bytes** render flat and never block saving;
  replacing the layer recovers.
- **MCP authoring is bounded:** one relief command may touch at most
  1,048,576 texels and every batch is revision-pinned (see below).
  Raw PNG transfer through MCP is intentionally not supported; the
  `assign_normal_map` tool instead assigns a PNG the user picks in
  Modler's native picker to one named page (see below).

## Memory model

- A mapped page costs `width × height × 4` GPU bytes for its normal
  texture (RGBA8, linear, no mipmaps): 4 MiB at 1024×1024.
- Plain, disabled, removed and strength-0 pages cost **zero** normal
  bytes. Color pages keep their existing sharing rules; normal
  textures are never deduplicated, even for byte-identical sources.
- Localized height edits upload only the changed rows plus halo
  (measured: 576 bytes for an 8×8 edit on a 1024×1024 page, versus
  4,194,304 for a full-page upload). First-render and whole-page
  edits take the full path.
- Repeated replace / undo / project-switch / capture-teardown cycles
  dispose each normal texture exactly once and return allocation
  counts to baseline.
- Historical acceptance measurements were recorded under
  `evidence/lowpoly-modler-7t3.10/` (not tracked); the colocated suite is
  `src/viewport/normalMemoryLifecycle.test.ts`.

## MCP examples

Inspect relief costs per page (authored bytes vs runtime normal
bytes) before editing:

```json
{ "query": { "kind": "relief-pages" } }
```

Apply one small revision-pinned height edit and a strength change in
a single batch:

```json
{
  "dslVersion": 1,
  "baseRevision": 42,
  "label": "panel seam",
  "commands": [
    { "type": "draw-height-shape", "faceId": "panel-front", "kind": "filled-rectangle",
      "start": { "x": 40, "y": 40 }, "end": { "x": 60, "y": 60 }, "value": 210 },
    { "type": "set-relief-strength", "textureId": "page", "strength": 1.25 }
  ]
}
```

Other bounded commands: `generate-height-from-paint` (seed from
color, page or rect scope), `set-relief-enabled`, `remove-relief`.
A stale `baseRevision` or an oversized region rejects the whole
batch atomically; re-inspect (`relief-pages` or `summary`) and retry
with the fresh revision.

Assign a picked external PNG (never bytes through the protocol) to
one named page — the MCP counterpart of **Assign normal map…**, with
the same 8-bit RGB/RGBA, exact-dimension, shared-page lock and
one-undo guarantees. Optional `directXInput` inverts green once for
DirectX-convention sources; `strength` (0–4, default 1) and
`enabled` (default true) match the Paint controls. Cancellation,
stale drift and invalid picks preserve the previous layer:

```json
{ "baseRevision": 42, "textureId": "page", "directXInput": true }
{ "baseRevision": 42, "requestId": "normal-map-1" }
```

### Rest-pose bakes under rigid animation

`bake_surface_normals` keeps the strict default: any keyed source or
receiver lineage rejects typed `keyed`. When a rigidly animated assembly
shares one common animated ancestor, opt in explicitly with
`posePolicy: "rigid-rest"` on `start`:

```json
{
  "action": "start",
  "baseRevision": 42,
  "sourcePartIds": ["detail"],
  "receiverPartIds": ["hull"],
  "projectionDistance": 0.6,
  "posePolicy": "rigid-rest"
}
```

The bake still projects the committed rest pose, but validation now proves
that every keyed node on the selected ancestry lies on the single common
ancestor chain and animates only translation/rotation, so source-to-receiver
relative transforms are invariant. Independent keys below that chain
(`relative-motion`), animated scale (`scale-animation`), ambiguous ancestry
(`ambiguous-ancestry`), uncertain clip dependencies (`rig-dependency`), links
and locks reject typed with bounded `blockers` naming the blocking nodes and
a suggestion to bake before keying in a new workflow. Keyed sources remain
protected from removal and all removals are disabled in this mode
(`removalSupported: false`); hierarchy, clips, tracks and keys are compared
and preserved byte-for-byte through start, status, preview, commit, Undo and
Redo. Never delete or rebuild a clip as recovery; on unsupported motion bake
the static parts before keying instead.

## Godot

Exported GLBs carry `normalTexture` (linear), tangents and the
strength scale. In Godot, keep the importer defaults that generate
tangents (`meshes/ensure_tangents`); note that Godot drops normal
mapping on **unshaded** materials, so an unlit surface correctly
reports no normal texture.

Diagnose a handoff headlessly with the shipped round-trip tool
(requires the Godot binary at `/Applications/Godot.app` by default;
see [`scripts/godot-roundtrip`](../scripts/godot-roundtrip/README.md)):

```bash
# Direct inspection of an exported GLB (no Modler re-import masking)
npm run godot:roundtrip -- --direct --normals --input path/to/model.glb --out report.json

# Directional-light fixture: opposing shadowless lights, fixed camera
npm run godot:roundtrip -- --lit --normals --captures captures/ --out report.json
```

The report records engine version, importer parameters, renderer,
per-surface normal enable/scale/texture size, UV presence and
tangent handedness. `--lit` captures run windowed under the
Compatibility renderer (`gl_compatibility`); where no windowed GL
driver exists the run reports `lit.status: "unverified"` rather than
guessing.

Troubleshooting:

- **Relief looks inverted on one axis:** check the source PNG's
  green-channel convention and tangent handedness in the `--normals`
  report before re-authoring.
- **Flat in Godot but ridged in Modler:** the material is unshaded,
  disabled, strength 0, or missing UVs/tangents — the report's
  per-surface fields name which.
- **Ridge direction mirrored on one part:** that part's UV loop is
  mirrored; mirroring the part in Modler reorients the vectors.
