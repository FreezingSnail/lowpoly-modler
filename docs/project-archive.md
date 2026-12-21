# `.lowpoly` project archive reader contract

A `.lowpoly` file is a ZIP containing one UTF-8 JSON manifest and one PNG per
texture record. It is self-contained: a reader using only this document and the
archive can reconstruct the edited model, its mappings, and its pixels without
the original glTF, `.bin`, or image files.

```text
project.json
textures/<texture-id>.png
```

`src/storage/projectManifest.ts` owns the manifest codec and
`src/storage/projectArchive.ts` owns the ZIP and PNG codec.

## Manifest

```json
{
  "format": "lowpoly-project",
  "formatVersion": 1,
  "project": { "id": "project-id", "name": "Display name", "version": 1 },
  "groups": [],
  "parts": [],
  "textures": []
}
```

- `format` is always `"lowpoly-project"`.
- `formatVersion` is an integer from 1 through 32.
  - Version 1 is the original slot-texture archive. It has no clip list;
    readers open it with `clips: []`.
  - Version 2 adds explicit imported-texture records and animation clips.
    Version 2 requires a `clips` array, which may be empty. Any project with
    clips but no keyed scale is written as version 2.
  - Version 3 adds optional per-key local `scale` on animation poses. Version 3
    requires a `clips` array, which may be empty. A project is written as
    version 3 only when at least one key carries `scale`; otherwise the writer
    keeps the older version so existing projects stay byte-compatible.
  - Version 4 adds optional authored face settings (`smoothShading: true` and
    `twoSided: true` on face records, omission meaning flat/single-sided) and
    otherwise carries the same clip and texture fields as version 3. Version 4
    requires a `clips` array, which may be empty. A project is written as
    version 4 only when at least one face carries an authored setting;
    otherwise the writer keeps the older version so existing projects stay
    byte-compatible. Older readers reject version 4 explicitly rather than
    silently dropping those settings, and versions 1–3 are read without tags
    (authored settings in an older version are rejected).
  - Version 5 adds the optional Shared Rig declaration (`sharedRig`) and
    otherwise carries the same clip, texture, and face fields as version 4.
    Version 5 requires a `clips` array, which may be empty. A project is
    written as version 5 only when it declares a Shared Rig; otherwise the
    writer keeps the older applicable version so existing projects stay
    byte-compatible. Older readers reject version 5 explicitly rather than
    silently dropping the declaration, and versions 1–4 are read with no
    declaration (a declaration in an older version is rejected).
  - Version 10 adds the optional per-texture paint `layout`
    (`{regions: [{name, x, y, width, height}], locked}`; at most 64
    uniquely named in-bounds integer rectangles, overlaps allowed).
    A project is written as version 10 only when at least one texture
    carries a layout; otherwise the writer keeps the older applicable
    version so existing projects stay byte-compatible. Older readers
    reject version 10 explicitly rather than silently dropping
    layouts, and versions 1–9 are read with no layout (a layout field
    in an older version is rejected).
  - Version 27 adds extended saved-camera fields (`locked`, normalized
    `shift {x,y}`, manual paired `near`/`far` with `0 < near < far`) and the
    explicit output camera id (`presentation.outputCameraId`, independent from
    `presentation.defaultCameraId`). Projects without those fields keep their
    older version; older readers reject version 27 fields explicitly. Named
    camera records remain outside the group/part hierarchy, and removing a
    referenced camera clears its startup/output reference.
  - Version 28 adds optional per-camera animation lanes (`cameraTracks` on an
    animation clip). Projects without camera tracks keep their older
    applicable version and omit the field, so legacy documents stay
    byte-identical; older readers reject version 28 camera tracks explicitly
    at the clip path. Node tracks and camera tracks are independent, so a
    clip may animate both a part/group and a saved camera with the same id
    string.
  - Version 29 adds optional node bindings on saved camera records
    (`binding` with `attachment`/`aim` node ids, offsets in declared `local`
    or `world` spaces, optional `rotationOffset` and `rollDegrees`). Projects
    without bindings keep their older applicable version and omit the field,
    so legacy documents stay byte-identical; older readers reject version 29
    codings explicitly.
  - Version 30 adds an optional sorted hard-cut lane (`cameraCuts` on an
    animation clip, each entry `{frame, cameraId}`). An omitted or empty lane
    stays omitted and keeps the older applicable version/byte-identical
    output; older readers reject any `cameraCuts` field explicitly at the clip
    path.
  - Version 31 supports passive named timeline markers.
  - Version 32 supports stepped texture keys.
  - A still-only project with no imported texture metadata is written as
    version 1, so older fixtures stay byte-compatible.
  - Readers must reject other versions. New fields stay additive within the
    version that introduced them. Readers should ignore unknown fields they do
    not understand and must never silently drop keyed scale.
- `project.version` is the editable document revision, not the archive format.
- `groups` and `parts` hold the node hierarchy.
- `textures` describes every PNG payload.

## Nodes, transforms, and pivots

Every group and part record has:

| Field | Meaning |
| --- | --- |
| `id` | Stable string id, unique across groups and parts. |
| `name` | Display name. Names need not be unique. |
| `parentGroupId` | Parent group id, or `null` for a top-level node. |
| `position` | Parent-space location of the node's pivot. |
| `rotation` | Local quaternion `{ x, y, z, w }`. |
| `scale` | Local `{ x, y, z }` scale; a negative value mirrors. |
| `pivot` | Local pivot point that anchors rotation and scale. |

The local matrix is:

```text
translate(position) * rotate(rotation) * scale(scale) * translate(-pivot)
```

World placement is the parent group chain multiplied by that local matrix. A
part's `mesh.vertices[].position` is in local object space, so the same matrix
places both vertices and texture-mapped faces. Top-level nodes have
`parentGroupId: null`; an imported model normally contributes one root group.

## Mesh and face references

A part adds `mesh`:

```json
{
  "vertices": [{ "id": "vertex-1", "position": { "x": 0, "y": 0, "z": 0 } }],
  "faces": [
    {
      "id": "face-1",
      "vertexIds": ["vertex-1", "vertex-2", "vertex-3"],
      "baseColor": [180, 170, 150, 255],
      "textureId": null,
      "slot": null,
      "uvs": null
    }
  ]
}
```

- `face.vertexIds` is an ordered loop of corner vertex ids in the same part.
  The first corner starts the loop. Every id must exist in that part.
- Vertex ids are unique within a part and across the project. Face ids are
  unique across the project.
- Render triangles are derived by triangulating the loop. The archive does not
  store a separate triangle list.
- `baseColor` is sRGB RGBA with integer channels `0..255`. It is the fallback
  colour and the colour used by a solid face.
- Version 4 faces may also carry `smoothShading: true` (smooth corner-normal
  blending across qualifying shared edges; omission means flat) and
  `twoSided: true` (explicit two-sided intent; omission means the existing
  one-face-part rule). No other values are valid for either field.

### Solid and mapped faces

- A solid face has `textureId: null`, `slot: null`, and `uvs: null`. It shows
  `baseColor`.
- A mapped face has a non-null `textureId`, a non-negative integer `slot`, and
  one `{ "u", "v" }` pair per corner in `uvs`, parallel to `vertexIds`.
- UVs are upper-left image coordinates: `u` grows right from the left edge and
  `v` grows down from the top edge. Values may sit slightly outside `0..1`
  after floating-point conversion; a reader must clamp to the image edge.
- Imported faces keep their source UVs unchanged and use clamp-to-edge,
  nearest-neighbour sampling. Their `slot` value is `0` and has no paint-slot
  meaning.
- Slot faces use the editor's fixed paint-page semantics. Their `slot` indexes
  a 32 x 32 region on a 256 x 265 paint page in the legacy layout. Imported
  images are independent of slot bounds.

## Texture records

```json
{
  "id": "import-1-texture-1",
  "ownerPartId": "part-1",
  "width": 1024,
  "height": 512,
  "image": "textures/import-1-texture-1.png",
  "kind": "imported",
  "source": {
    "name": "body.png",
    "uri": "body.png",
    "mimeType": "image/png",
    "width": 1024,
    "height": 512,
    "wrap": "clamp"
  }
}
```

- `id` is a package-safe stable id. `image` is always the canonical path
  `textures/<id>.png`; readers must reject other paths, absolute paths,
  traversal, query strings, or remote URLs.
- `ownerPartId` names the part that owns the image. Faces on other parts may
  still reference it. If the owner is deleted, the project moves ownership to
  the first surviving part that references the image, and the image is removed
  only when no face uses it.
- `width` and `height` are the source pixel dimensions. The PNG payload must
  match them exactly.
- `kind` is `slot` or `imported`. Version-1 texture records omit `kind`, which
  means `slot`.
- `kind: "imported"` requires `source`, the explicit imported-image metadata.
  It preserves the source name, optional source-relative `uri`, MIME type,
  original dimensions, and `wrap: "clamp"` sampling policy.
- An imported image keeps its original pixels and dimensions; it is never
  downscaled, reoriented, or folded into the fixed paint atlas.
- `layout` (formatVersion 10 only) is the named paint-layout record:
  `regions` holds at most 64 `{name, x, y, width, height}` integer
  rectangles with unique nonblank names, fully inside the texture
  (overlaps allowed), and `locked` is the boolean lock flag protecting
  the layout geometry. Pixels are never part of the layout record.

The PNG payload is 8-bit RGBA (RGB is also accepted and treated as opaque). It
uses the normal PNG top-left row order, which matches the document's row-major
upper-left pixel convention. Imported faces' `uv` values therefore address the
PNG directly without a vertical flip. `source.mimeType` describes the original
source file; the in-package payload is always PNG.

## Animation clips

Versions 2 and later store committed animation clips in the manifest:

```json
{
  "clips": [
    {
      "id": "clip-door",
      "name": "Door swing",
      "endFrame": 24,
      "loop": false,
      "tracks": [
        {
          "nodeId": "group-door",
          "keys": [
            {
              "frame": 0,
              "position": { "x": 0, "y": 0, "z": 0 },
              "rotation": { "x": 0, "y": 0, "z": 0, "w": 1 },
              "scale": { "x": 1, "y": 1, "z": 1 }
            }
          ]
        }
      ]
    }
  ]
}
```

- Frames are integers at 24 frames per second. `endFrame` is a positive
  integer; frame zero is the clip start and keys must stay inside
  `0..endFrame`.
- `id` is unique within the project. `name` is a non-empty display label and
  need not be unique. `loop` is a boolean consumer preference.
- `tracks` is keyed by an existing group or part id. A clip must not repeat a
  target. An empty clip list, and a clip with no tracks, are valid.
- Each track's `keys` are sorted by strictly increasing frame and contain no
  duplicate frames. Every key stores the target's absolute local `position`
  and XYZW `rotation`; positions must be finite and rotations must be finite,
  nonzero unit quaternions.
- `scale` is optional and, when present, an absolute finite local
  `{ x, y, z }` vector. A key without `scale` inherits the target node's rest
  scale, so version 1/2 clips keep their exact meaning. Sampling interpolates
  each scale component linearly.
- Version 28 adds an optional `cameraTracks` array to a clip. Each track names
  one existing saved camera (`cameraId`) and must not repeat a camera id; ids
  live in the camera namespace, separate from node track ids. Each track has
  at least one key, and its keys have sorted, distinct integer frames within
  `0..endFrame`.

```json
{
  "cameraTracks": [
    {
      "cameraId": "camera-hero",
      "keys": [
        {
          "frame": 0,
          "eye": { "x": 0, "y": 2, "z": 10 },
          "rotation": { "x": 0, "y": 0, "z": 0, "w": 1 },
          "focus": 10,
          "fovDegrees": 50,
          "shift": { "x": 0.1, "y": 0 },
          "hold": 2,
          "easing": "eased"
        }
      ]
    }
  ]
}
```

- A camera key stores the world-space `eye` position, XYZW unit `rotation`
  quaternion, positive `focus` distance along local forward (`-Z`) to the
  target (`target = eye + forward * focus`), one projection-specific lens,
  optional normalized `shift {x,y}`, and optional outgoing `hold` frames and
  `easing` (`"linear"` default or `"eased"` smoothstep). Perspective keys
  require finite `0 < fovDegrees < 180`; orthographic keys require finite
  positive `orthoHeight`. The opposite lens field is rejected, keeping a
  camera's projection fixed for the whole lane while still allowing keyed lens
  changes within that projection (for example an animated focal length).
- Document, manifest and archive validation reject a `cameraTracks` lane whose
  `cameraId` no longer names a saved camera or whose lens fields are
  incompatible with that camera's projection; a dangling or projection-mismatched
  lane is an invalid project and fails archive decode with `invalid-manifest`.
  Consequently `save-camera` rejects removing a camera referenced by any clip
  track or camera cut with `camera-in-use` and rejects a projection-changing
  replace that would make existing clip tracks incompatible with
  `camera-projection-incompatible`; both typed errors carry
  `affectedClipIds`, and same-projection replacement remains valid.
- Sampling holds the first/last key outside the keyed range and holds each
  key for its outgoing `hold` before interpolating toward the next key. Eye,
  focus, lens and shift interpolate with the same outgoing eased parameter;
  rotation uses shortest-arc spherical interpolation. Local forward and up
  convert to the shared shot resolver's target/up, so animated optics use the
  same projection, framing shift and clip planes as a fixed saved camera.
- Camera animation is never exported as model animation: GLB model-only and
  animated exports keep only the original node tracks and geometry. Animation
  adds no ZIP entries. The PNG layout is unchanged.
- Timeline Camera Move presets, **Camera Follow** ride/aim bakes and
  **Flythrough Path** spline bakes commit through the same existing
  `cameraTracks` key records; they add no manifest fields or format-version
  bump (still version 29). Generated keys deep-clone, validate and round-trip
  through save/load like any authored camera key, and the source model tracks,
  geometry, textures and original archive remain unchanged.

## Timeline annotations and animated paint

Clip `markers` contain `{id, name, frame}`. IDs are unique within a clip.
Markers can share a frame and do not trigger playback actions. Clip
`textureKeys` contain `{textureId, variantId, frame}`, with at most one key
per base texture and frame. Frame numbers are integers from zero through
the clip end. Both fields are optional. Empty lanes are omitted on save.

The most recent key at or before the sample frame selects a same-sized
paint page. A null variant or no preceding key selects base paint.
All lookups use the original pixels so simultaneous swaps cannot cascade.
UVs and geometry stay fixed. GLB keeps the base paint.

## Clip camera cuts

Version 30 adds an optional `cameraCuts` array to a clip:

```json
{
  "cameraCuts": [
    { "frame": 0, "cameraId": "camera-wide" },
    { "frame": 48, "cameraId": "camera-escort" },
    { "frame": 144, "cameraId": "camera-dock" }
  ]
}
```

- A non-empty lane requires its first cut at frame 0, strictly ascending
  distinct integer frames within `[0, endFrame]`, and camera ids that name
  existing saved camera records. Unknown cameras, duplicate/unsorted/
  out-of-range frames and non-zero first cuts reject document, manifest and
  archive validation (`invalid-manifest` in archives).
- Cuts select a camera for sequence playback; they never mutate, lock or
  replace the referenced camera record. Explicit camera selections ignore the
  lane. Sequence playback resolves the last cut at or before the source frame
  before evaluating that camera's animated track or binding.
- Deep cloning copies each cut object, edits keep the lane sorted/immutable,
  shrinking a clip rejects cuts past the new end frame, and removing the last
  cut omits the field so legacy documents stay byte-identical. A non-empty cut
  lane causes archive version 30 to be written; older versions reject the
  field explicitly.

## Saved camera node bindings

Version 29 adds an optional `binding` record to a saved camera:

```json
{
  "id": "camera-hero",
  "name": "Riding escort",
  "position": { "x": 0, "y": 0, "z": 5 },
  "target": { "x": 0, "y": 0, "z": 0 },
  "projection": "perspective",
  "fovDegrees": 55,
  "binding": {
    "attachment": {
      "nodeId": "part-rider",
      "offset": { "x": 0, "y": 1, "z": 0 },
      "space": "local"
    },
    "aim": {
      "nodeId": "part-dock",
      "offset": { "x": 0, "y": 0.5, "z": 2 },
      "space": "world"
    },
    "rollDegrees": 12
  }
}
```

- `attachment` (ride) and `aim` are independently optional, but a binding
  must declare at least one. Each names an existing part or group id in the
  same document (`nodeId`), a finite `offset`, and its declared `space`.
  `local` transforms the point through the node's posed world matrix,
  including pivot, rotation and inherited scale; `world` adds the offset in
  world axes to the node origin. Both stay outside the model node hierarchy.
- `rotationOffset` is an optional local orientation quaternion used by
  riding cameras without aim; `rollDegrees` is a finite authored twist about
  the view direction. Node and camera ids live in separate namespaces.
- Resolution evaluates node poses and world matrices first (after
  `sampleClipPose` when a clip is active), then camera keys, then attachment,
  aim and roll. Attachment supplies the transformed eye and orthonormal node
  rotation; scale is applied to points but never changes the lens. Aim points
  toward the transformed target offset with the authored twist, using world
  +Y as reference up and a deterministic -Z fallback at the poles. Frame
  sampling is independent of request order.
- Bound clip camera keys store attachment-space eyes (and local rotations
  when not aiming) so binding preserves world placement at the specified
  frames; keyed aims retain world-authored twist. Detaching at a frame bakes
  the resolved world pose and keys back to ordinary record fields without a
  jump (inserting a world key at the current frame when needed).
- Readers reject missing binding nodes, non-finite offsets/rotations/rolls,
  invalid spaces, empty bindings and bindings below version 29. Deleting a
  referenced node clears that binding reference (and the whole binding when
  no node remains) in the same undoable edit; remapping node ids rewrites
  matching references. GLB export adds no camera nodes or tracks for bound
  cameras.

## Shared Rig declaration

Version 5 manifests may carry one optional `sharedRig` declaration:

```json
{
  "sharedRig": {
    "exportNamespace": "car",
    "rootGroupId": "group-car",
    "controls": [
      {
        "groupId": "group-car",
        "bindingName": "car",
        "parentGroupId": null,
        "rest": {
          "position": { "x": 0, "y": 0, "z": 0 },
          "rotation": { "x": 0, "y": 0, "z": 0, "w": 1 },
          "scale": { "x": 1, "y": 1, "z": 1 },
          "pivot": { "x": 0, "y": 0, "z": 0 }
        }
      }
    ]
  }
}
```

- `exportNamespace` is the unique project-local namespace (lowercase ASCII
  letters, digits and underscores, starting with a letter). `rootGroupId`
  is the top-level group the declaration was captured from.
- `controls` records the root group and its descendant pivot groups in
  captured tree order. `bindingName` is generated once at capture from the
  control's display label and never changes afterwards; renaming a group
  does not rename its binding. `parentGroupId` is the recorded parent
  control, or `null` for the root control. `rest` is the control's local
  rest transform and pivot at capture.
- The declaration is structurally validated on its own (unique group ids
  and binding names, a connected acyclic tree rooted at `rootGroupId`,
  finite rest values with unit rotations), independent of the live scene.
  A structurally valid declaration whose controls were later moved,
  reparented or deleted still reads and round-trips; the editor reports it
  as stale and names the affected control. Mesh attachments and display
  labels do not participate in that comparison.

## Asset profiles (spatial contract)

A top-level group may carry an explicit spatial contract as
`extras.assetProfile` (A1). It rides the generic bounded-extras
machinery introduced in format version 7 — a profile adds no new
top-level manifest fields, so archives containing profiles are written
at exactly the version an extras-bearing document already requires
(version 7, or higher when other versioned features are present); no
new format version exists for profiles.

```json
"extras": {
  "assetProfile": {
    "version": 1,
    "assetId": "vehicle.camper",
    "family": "vehicle",
    "units": "meters",
    "up": "+Y",
    "forward": "+X",
    "right": "+Z",
    "origin": { "position": [0, 0, 0], "label": "ground-center" }
  }
}
```

Load-time validation (`validateAssetProfile` in `src/editor/document.ts`,
mirrored by the `set-asset-profile` edit command — one shared validator)
rejects archives where:

- the profile is not an exact `{version, assetId, family, units, up,
  forward, right, origin}` record (`version` must be `1`);
- `assetId` violates the stable-id grammar, or two profiles in the
  document share an `assetId` (uniqueness is document-wide);
- `family` or `origin.label` is blank or exceeds 120 code points;
- `units` is not `"meters"` or `up` is not `"+Y"`;
- `forward`/`right` are not signed horizontal axes (`+X`/`-X`/`+Z`/`-Z`),
  or are the same/opposite axis (collinear);
- `origin` is not exactly `{position, label}` with `position` an array
  of exactly 3 finite numbers. `position` is in the root group's
  **local** space;
- the key appears anywhere other than a top-level group's extras
  (`parentGroupId: null`): nested groups and parts carrying
  `assetProfile` reject the archive.

Profiles are descriptive metadata only: they never move geometry, and
they publish unchanged as the root node's GLB `extras.assetProfile`.

Socket groups (A2) similarly ride version-7 extras as
`extras.socket = {version: 1, name, role, spanM?}` on an (empty)
unit-scale group, where `name` must equal the group's display name,
`role` is one of `mount`/`ground-contact`/`hitch`/`placement`, and
`spanM` (when present) is finite and `> 0`. Load validation rejects
mismatched names, unknown roles/versions/fields, and socket records on
parts. Like profiles, sockets add no top-level manifest fields and do
not change the archive format version.

## Reconstruction

1. Unzip the archive and parse `project.json`.
2. Reject a missing manifest, unsupported `format`/`formatVersion`, duplicate
   ids, unknown node or texture references, mismatched UV counts, invalid clip
   targets or keys, an invalid Shared Rig declaration, or missing PNGs. A
   version 1 manifest ignores any clip field and opens with an empty clip
   list; versions 2–5 must carry `clips`. Versions 1–4 open with no Shared
   Rig declaration.
3. For every texture record, read `texture.image`, decode the PNG, and verify
   its decoded dimensions equal `width` x `height`. Store RGBA bytes in
   top-left row-major order.
4. Build the hierarchy from `parentGroupId`, compose transforms with the pivot
   rule above, and triangulate each face loop.
5. Read version 2–5 clips, default keys without `scale` to the target's
   rest scale, resolve each track against the reconstructed group and part ids,
   and keep the loop preference with the editable project. Read the version 5
   Shared Rig declaration as stored project metadata; it is not resolved
   against the reconstructed hierarchy, so a stale declaration survives the
   round trip.
6. For a solid face, shade with `baseColor`. For a mapped face, sample the
   referenced texture at each corner's `uv`, with clamp-to-edge and nearest
   filtering.

Material details simplified during glTF import are recorded as messages in the
import result, not lost silently. Solid glTF base-colour factors are converted
from linear space to the sRGB `baseColor` tuple. A tinted base-colour image
keeps its pristine stored PNG; the linear tint rides separately as
`mapTint` (archive formatVersion 10, M3) and is multiplied into the
sampled map once in linear space by preview and export. Older archives
with baked-in tint pixels load unchanged at identity tint. Unlit
surfaces stay unlit (M1); other PBR-only shading features are simplified
to the editor's flat lit shading; the base colour and base-colour image
remain.

## Imported material conversion

`src/import/gltfMaterials.ts` turns the appearance descriptors from
`convertGltfScene` into these records:

- faces without a base-colour image become solid faces;
- faces with a base-colour image become mapped faces;
- one pristine image record is reused inside an import for every tint
  referencing the same source image; different tints stay independent
  surfaces via their `mapTint` factors;
- generated texture ids use the import's fresh id prefix, so separate imports
  never share identities;
- duplicate and mirror copy every referenced imported image once per action,
  including when the image owner is outside the copied part, preserve sharing
  inside the copy, and leave the original image independent.
