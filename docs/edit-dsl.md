# Versioned JSON editing DSL (v1)

The editing DSL lets an external agent inspect an open project and submit one
validated batch of document edits. This schema is pure TypeScript: it imports
only plain document types, never React, Three.js objects, or browser globals.
Applying a batch to the live session is a separate layer. See
[live-editor-api.md](./live-editor-api.md) for the browser-side inspection and
execution API published as `window.lowpolyEditorApi`.

Source: `src/scripting/editDsl.ts`.

`dslVersion` stays `1`: animation and painting extend the existing
discriminated command union and result envelope without changing the request
envelope or the four original command contracts.

## Request envelope

Every request is a JSON object with exactly these fields:

| Field | Required | Contract |
| --- | --- | --- |
| `dslVersion` | yes | Literal `1`. Any other value is `unsupported-version`. |
| `baseRevision` | yes | Non-negative safe integer returned by inspection. |
| `label` | no | Non-empty string of at most 120 characters. |
| `includeCompactResult` | no | Boolean opt-in. Only `true` adds a `compact` block to a successful result; omitted or `false` keeps the legacy result shape. Any non-boolean value is `invalid-compact-result`. |
| `commands` | exactly one of | Legacy single batch: 1-64 commands. Mutually exclusive with `chunks`. |

Unknown envelope fields are rejected. A request is valid only when
`validateEditBatch` returns an empty issue list. `parseEditBatch` returns a
typed request or throws `EditBatchValidationError`.

### Multi-chunk transaction envelope

Constructions that exceed 64 commands may submit ordered `chunks` instead of
`commands`:

```json
{
  "dslVersion": 1,
  "baseRevision": 12,
  "label": "relay construction",
  "chunks": [
    { "commands": [{ "type": "add-part", "primitive": "box", "position": { "x": 0, "y": 0, "z": 0 } }] },
    { "commands": [{ "type": "create-group", "groupId": "relay-bank", "name": "Relay Bank" }] }
  ]
}
```

- `chunks` is required instead of `commands`; each chunk carries `commands`
  with 1-64 entries, and a transaction has 1-4 chunks. `previewDigest` is not
  accepted on a transaction (single-batch preview only).
- All chunks share one `baseRevision`, one detached working document and the
  same aggregate expansion and modifier-work budgets. Earlier chunk ids are
  visible to later chunks and generated ids use the global command index, so
  they never collide across a chunk boundary.
- `validateEditBatchTransaction` reports chunk issues under
  `chunks[c].commands[j]` with the global `commandIndex`; the transaction
  commits as exactly one revision and one undo step, and any failure leaves
  the session untouched.
- `weld-parts` is rejected before planning with `weld-async-required` on its
  chunk path. Submit Weld through a legacy single batch on the asynchronous
  desktop path.

## Shared value rules

- Each command is a strict JSON object with a required `type` and the listed
  fields. Unknown fields are rejected, including inside new `position`,
  `rotation`, and point records.
- New clip IDs use the existing 1-128 character stable-ID grammar
  `/^[A-Za-z0-9][A-Za-z0-9._-]*$/`.
- References in new commands accept an exact nonblank stored ID from
  inspection. The reference is not trimmed and the new-ID grammar is not
  applied to saved legacy IDs.
- New display names are nonblank, at most 120 Unicode code points, and stored
  as supplied. Duplicate display names are valid.
- A frame is a JavaScript safe integer. `endFrame` is positive. Every key
  frame is nonnegative.
- A vector is an exact `{ x, y, z }` record of finite numbers.
- A rotation is an exact `{ x, y, z, w }` record of finite numbers with a
  finite `Math.hypot` norm greater than `1e-8`.
- A colour is exactly four integer channels in `0..255`.
- A point is exactly `{ x, y }`.
- A Shared Rig export namespace matches `/^[a-z][a-z0-9_]*$/` (lowercase ASCII
  letters, digits and underscores, starting with a letter), the same grammar
  the editor uses; anything else is `invalid-rig-namespace`. The optional
  `replace` flag on `capture-shared-rig` must be a boolean when present.

## Commands

`type` is the required discriminant. V1 accepts the command names below.

### `add-part`

Create one primitive from the editor's Add menu at an explicit local transform.
The editor generates a deterministic stable part id and derives every vertex and
face id from it with the existing `createPrimitivePart` helper. Optional
`name`, `baseColor` and `parentGroupId` select a display name, a solid colour
for every unmapped face and an existing parent group in the same command.
Optional `segments` selects 8, 16 or 32 radial segments for `cylinder`,
`tube` and `sphere` only (a 32-sided tube keeps its bore open); omitting it
keeps the original eight-sided default geometry exactly. Optional
`smoothShading: true` tags those primitives' curved faces smooth (cylinder
caps and tube rims stay flat); omitting it keeps flat shading.

```json
{
  "type": "add-part",
  "primitive": "box",
  "position": { "x": 1, "y": 0.5, "z": -2 },
  "rotation": { "x": 0, "y": 0, "z": 0, "w": 1 },
  "scale": { "x": 2, "y": 1, "z": 0.5 },
  "name": "Crate",
  "baseColor": [235, 180, 60, 255],
  "parentGroupId": "group-cargo"
}
```

| Field | Contract |
| --- | --- |
| `primitive` | One of `box`, `chamfered-box`, `plane`, `cylinder`, `tube`, `sphere`, `wedge`, `pyramid`, `car-body`. Any other value is `unknown-primitive`. |
| `position` | Required local pivot position `{ x, y, z }` with finite components. |
| `rotation` | Optional `{ x, y, z, w }` quaternion with finite components and non-zero length. Defaults to identity. Non-unit input is normalized deterministically. |
| `scale` | Optional positive local `{ x, y, z }` scale. Defaults to `{ x: 1, y: 1, z: 1 }`. |
| `name` | Optional display name using the same nonblank, 120-code-point rule as `set-part`. Defaults to a title of the primitive kind. |
| `baseColor` | Optional `[r, g, b, a]` base colour, each channel an integer in `0`-`255`. Every new face starts solid. Defaults to the primitive's existing grey. |
| `segments` | Optional radial segment preset for `cylinder`, `tube` and `sphere`: one of `8`, `16`, `32`. Defaults to `8` (the original geometry) when omitted. Any other value, or any other primitive, is `invalid-segments` at `segments` and rolls back the batch. |
| `smoothShading` | Optional boolean smooth-shading opt-in for `cylinder`, `tube` and `sphere`: curved faces smooth, caps/rims flat. Defaults to flat when omitted. A non-boolean value, or any other primitive, is `invalid-smooth-shading` at `smoothShading` and rolls back the batch. |
| `parentGroupId` | Optional exact stored group id; `null` or omitted means the scene root. An unknown id is `unknown-group`; a part id is `invalid-parent`. |

Position, rotation and scale are parent-local. The parent lookup matches
`create-group`, so a group created earlier in the same batch can be used. A
missing or wrong-kind parent fails at `parentGroupId` and rolls back the whole
batch.

The generated id is `part-<primitive>-r<baseRevision>-<commandIndex>`. For
example, the first command in a batch based on revision `0` is
`part-box-r0-0`. If that id already exists as a group or part, a deterministic
numeric suffix is appended: `part-box-r0-0-1`, `part-box-r0-0-2`, and so on.
Replaying the same inspected document and batch therefore produces the same
ids. The part name defaults to a deterministic title of the primitive kind,
such as `Box` or `Chamfered Box`. Faces created this way are solid and unmapped
until `make-face-paintable` allocates them; supplying `baseColor` changes no
texture or texture record. Adding to an existing group lists that parent in
affected `groupIds`.

### `transform-part`

Replace explicitly supplied local transform fields on an existing part. Fields
that are omitted keep their current value. At least one transform field is
required.

```json
{
  "type": "transform-part",
  "partId": "part-box-r0-0",
  "position": { "x": 3, "y": 1, "z": 0 },
  "rotation": { "x": 0, "y": 0.7071067811865476, "z": 0, "w": 0.7071067811865476 },
  "scale": { "x": 2, "y": 1, "z": 0.5 }
}
```

| Field | Contract |
| --- | --- |
| `partId` | Stable id of an existing part. An id absent from the open document is `unknown-part`. |
| `position` | Optional replacement local pivot position with finite components. |
| `rotation` | Optional replacement quaternion with finite components and non-zero length. Non-unit input is normalized deterministically. |
| `scale` | Optional replacement positive local scale. |
| (at least one) | Omitting all three fields is `invalid-transform`. |

`transform-part` changes only the listed transform fields. The part's mesh,
pivot and name are preserved. A transform whose supplied values equal the
current values is a no-op and contributes no affected id.

### `create-group`

Create a group node at a caller-supplied stable id. Later commands in the same
batch can use the new id as a parent, so a complete nested rig can be built in
one batch. Omitted transform fields default to a zero pivot, an identity
rotation and unit scale.

```json
{
  "type": "create-group",
  "groupId": "group-body",
  "name": "Body",
  "parentGroupId": null,
  "position": { "x": 0, "y": 0.5, "z": 0 },
  "rotation": { "x": 0, "y": 0, "z": 0, "w": 1 },
  "scale": { "x": 1, "y": 1, "z": 1 }
}
```

| Field | Contract |
| --- | --- |
| `groupId` | New stable id, unique across every part and group. A collision is `duplicate-id`. |
| `name` | Nonblank display name of at most 120 Unicode code points. |
| `parentGroupId` | Optional exact stored group id; `null` or omitted means the scene root. An unknown id is `unknown-group`; a part id is `invalid-parent`. |
| `position` | Optional local pivot position with finite components; defaults to the origin. |
| `rotation` | Optional quaternion with finite components and non-zero length; defaults to identity. Non-unit input is normalized deterministically. |
| `scale` | Optional positive local scale; defaults to unit scale. |

The new group is appended to `groups`, receives a zero pivot, and is listed in
affected `groupIds`. An existing parent is listed too because its child list
changed.

### `reparent-node`

Attach an existing part or group to a parent group, or detach it to the root
with `null`. The world placement at rest is preserved by deriving the new local
transform from the current world transform and the new parent's inverse world
transform.

```json
{
  "type": "reparent-node",
  "nodeId": "part-door",
  "parentGroupId": "group-hinge"
}
```

| Field | Contract |
| --- | --- |
| `nodeId` | Exact stored id of an existing part or group. Unknown is `unknown-node`. |
| `parentGroupId` | Exact stored parent group id, or `null` to detach. Unknown is `unknown-group`; a part id is `invalid-parent`. |

A reparent that would need shear is `reparent-shear`. A cycle is
`reparent-cycle`. A singular target parent is `singular-parent`. A target
subtree that already contains authored animation keys is `keyed-subtree`.
Reattaching to the current parent is a no-op. The result lists the moved node,
its old parent and its new parent as affected ids. The command is previewable
(`previewBatch`) through the same planner as apply, including its keyed-subtree
and lock refusals.

| Field | Contract |
| --- | --- |
| `preserveMotion` | Optional boolean, default `false`. `true` converts the moved root's rest transform and its own keys across the static frame change, preserving world motion; `false`/omitted keeps the strict legacy move. Non-boolean is `invalid-preserve-motion`. |

With `preserveMotion: true` the old and new ancestor chains must be static
(no authored keys on any ancestor, otherwise `animated-parent`), the new parent
invertible (`singular-parent`) and `inverse(newParentWorld) * oldParentWorld` a
positive uniform scale without shear (`reparent-shear` for shear,
`motion-conversion-unsupported` for non-uniform or mirroring scale and
non-representable poses). Descendant-local tracks, pivots and every
clip/track id stay untouched; interpolation stays exact under that conversion.
A keyed subtree is accepted only through this opt-in.

### `transform-group`

Replace explicitly supplied parent-local transform fields on an existing group.
Omitted fields keep their current value, and at least one transform field is
required. Validation, normalization and no-op behaviour match
`transform-part`. Nested parts and groups move with the group through the
existing hierarchy, and export retains that hierarchy.

```json
{
  "type": "transform-group",
  "groupId": "group-body",
  "position": { "x": 4, "y": 0, "z": 0 },
  "rotation": { "x": 0, "y": 0.7071067811865476, "z": 0, "w": 0.7071067811865476 }
}
```

| Field | Contract |
| --- | --- |
| `groupId` | Stable id of an existing group. Unknown is `unknown-group`. |
| `position` | Optional replacement local pivot position with finite components. |
| `rotation` | Optional replacement quaternion with finite components and non-zero length. Non-unit input is normalized deterministically. |
| `scale` | Optional replacement positive local scale. |
| (at least one) | Omitting all three fields is `invalid-transform`. |

### `resize-part`

Scale one local axis of a part by a positive factor.

```json
{
  "type": "resize-part",
  "partId": "part-wall",
  "axis": "y",
  "factor": 1.5
}
```

| Field | Contract |
| --- | --- |
| `partId` | Stable id string, 1-128 characters. |
| `axis` | One of `"x"`, `"y"`, `"z"`. |
| `factor` | Finite number in the inclusive range `0.001`-`1000`. |

### `set-part`

Rename an existing part and/or recolour every unmapped face in one command.
The stable part id and any animation references are retained. At least one of
`name` or `baseColor` is required.

```json
{
  "type": "set-part",
  "partId": "part-sphere",
  "name": "Orb",
  "baseColor": [200, 100, 50, 128]
}
```

| Field | Contract |
| --- | --- |
| `partId` | Exact stored id of an existing part. Unknown is `unknown-part`. |
| `name` | Optional replacement display name: nonblank, at most 120 Unicode code points, stored as supplied. |
| `baseColor` | Optional replacement `[r, g, b, a]` base colour, each channel an integer in `0`-`255`. |
| (at least one) | Omitting both `name` and `baseColor` is `invalid-part-update` on `type`. |

`baseColor` changes only faces whose `textureId` is `null`. Mapped faces keep
their base colour, UVs, slot, texture record and texture bytes exactly as they
were. No texture is allocated or modified, so one `set-part` can recolour a
32-face solid sphere. The part's name changes while its stable id stays the
same. Identical values are a no-op.

A following `make-face-paintable` in the same batch initializes the new atlas
slot from the face's current base colour. Put `set-part` before
`make-face-paintable` to allocate the new colour; after allocation the face is
mapped, so a later `set-part` leaves it untouched. The result reports the part
and every face whose colour changed.

### `set-pivot`

Move one part's saved pivot, expressed in the part's local space, while
preserving its resting world pose. The planner compensates the parent-local
`position` by the rotated and scaled pivot delta, so vertices, rotation, scale
and the placement of descendant groups stay unchanged. An identical pivot is a
no-op.

```json
{
  "type": "set-pivot",
  "partId": "part-leg",
  "pivot": { "x": 0, "y": 0.15, "z": -0.05 }
}
```

| Field | Contract |
| --- | --- |
| `partId` | Exact stored id of an existing part. Unknown is `unknown-part`. |
| `pivot` | Required node-local `{ x, y, z }` vector with finite components. |

A part with authored animation keys is rejected as `keyed-target` on `partId`
because those keys describe motion around the old hinge. Send `set-pivot`
before the first `set-key` for that part in a mixed batch, or remove the
existing keys first. A compensation that would produce a non-finite transform
is rejected as `pivot-not-representable` on `pivot`. The result reports the
part in `partIds`.

### `set-group-pivot`

Move one group's saved pivot, expressed in the group's local space, while
preserving its resting world pose — the same compensation as `set-pivot`, for
groups. An identical pivot is a no-op.

```json
{
  "type": "set-group-pivot",
  "groupId": "group-arm",
  "pivot": { "x": 0.25, "y": 0.5, "z": -0.25 }
}
```

| Field | Contract |
| --- | --- |
| `groupId` | Exact stored id of an existing group. Unknown is `unknown-group`; a part id is rejected as `unknown-group` on `groupId`. |
| `pivot` | Required node-local `{ x, y, z }` vector with finite components. |

A group with authored animation keys is rejected as `keyed-target` on
`groupId`; send `set-group-pivot` before the first `set-key` for that group in
a mixed batch. A locked descendant part rejects the edit as `part-locked` on
`groupId`, matching the group lock policy used by `transform-group`. A
compensation that would produce a non-finite transform is
`pivot-not-representable` on `pivot`. The result reports the group in
`groupIds`.

### `capture-shared-rig`

Capture an existing top-level group and its current nested groups as the
project's single Shared Rig declaration, using the same binding-name and
rest-layout rules as the editor's Create Shared Rig action. Mesh parts below
the groups are attachments, not controls. Repeating the capture with the same
root and namespace over an identical layout is a no-op. If the live layout has
changed since the stored declaration, capture a revised layout only with
explicit replacement intent and a different namespace.

```json
{
  "type": "capture-shared-rig",
  "rootGroupId": "group-body",
  "exportNamespace": "car",
  "replace": true
}
```

| Field | Contract |
| --- | --- |
| `rootGroupId` | Exact stored id of an existing top-level group. Unknown is `unknown-group`; a part id or a nested group is `invalid-rig-root`. |
| `exportNamespace` | Required namespace matching `/^[a-z][a-z0-9_]*$/`. Anything else, and replacing under the existing namespace, is `invalid-rig-namespace`. |
| `replace` | Optional boolean replacement intent. A non-boolean value is `invalid-replace`. Replacing a differing declaration without `replace: true` is `shared-rig-exists` on `replace`. |

Replacement still requires a distinct `exportNamespace` even with
`replace: true`; the revised layout then supersedes the old declaration in the
same batch. A successful batch whose stored declaration differs from the
declaration before the batch reports `affected.sharedRigChanged: true`; an
identical recapture is a no-op and omits the flag. Changing a live control
after capture can make the declaration stale without changing its stored
definition — that alone does not set the flag.

### `clear-shared-rig`

Remove the Shared Rig declaration. Pivot groups, meshes and clips stay in the
editable project. Clearing an absent declaration is a no-op. A batch that
actually removes a declaration reports `affected.sharedRigChanged: true`.

```json
{ "type": "clear-shared-rig" }
```

### `delete-part`

Remove one mesh part. Groups are rejected; use the human editor for group
deletion. The part, its vertices and its faces leave the document. Keyed tracks
that targeted the part are removed in the same command. A texture owned by the
part is removed when no surviving face references it; otherwise ownership moves
to the first surviving part that references the texture, so retained texture
bytes keep a valid owner.

```json
{ "type": "delete-part", "partId": "part-leg" }
```

| Field | Contract |
| --- | --- |
| `partId` | Exact stored id of an existing part. Unknown is `unknown-part`; a group id is rejected as `unknown-part` on `partId`. |

The result reports the removed part, its faces, every texture that was removed
or re-owned and every clip whose track list changed. The command is previewable
(`previewBatch`) through the same planner as apply, so a candidate deletion
removes the same tracks and re-owns shared textures; a `delete-part` followed by
an `add-part` with the same `partId` replaces a part in one batch and one undo.
Previewing does not touch the committed part, tracks or texture owner.

### `update-annular-recipe`

Regenerate a part that owns a persisted annular recipe (VUB.4). Omitted
dimensions keep the stored recipe value; at least one override is required.
The same part id, parent, transform, pivot, extras and authored animation keys
are preserved, and the resolved mesh is replaced in place. The stored ownership
and geometry signature are checked first: an authored vertex/topology edit
rejects with `recipe-stale` before any rewrite. Faces whose corner vertex ids
survive keep their paint/material/UV/colour appearance; a texture- or
material-dependent face the new topology would drop rejects with
`recipe-conflict`. One undo step.

```json
{
  "type": "update-annular-recipe",
  "partId": "ring-habitat",
  "innerRadius": 4.5,
  "outerRadius": 9,
  "height": 2.5
}
```

| Field | Contract |
| --- | --- |
| `partId` | Exact stored id of an existing part that owns a recipe; otherwise `unknown-recipe`. |
| `innerRadius` / `outerRadius` / `height` | Optional finite numbers > 0; `outerRadius` must stay greater than `innerRadius` after the merge (`invalid-recipe-update`), otherwise the update rejects and the document is unchanged. |
| `spanDegrees` | Optional finite span in `(0, 360]`; `segments` optional safe integer 1–256 with each interval below 180°. |
| `contour` | Optional replacement 3–32 point normalized `{radial, axial}` contour, validated and canonicalized counter-clockwise. Omitted keeps the stored contour or rectangular section. |

### `update-longitudinal-loft`

Regenerate a part that owns a persisted longitudinal-loft recipe in place
with changed profile parameters. Omitted fields keep the stored recipe
value; at least one override is required. The same part id, parent,
transform, pivot, extras and authored animation keys are preserved, and
compatible face paint/materials survive by corner vertex id. The stored
ownership ids and geometry signature are checked first: manual vertex
edits, artist drift or topology changes reject before any rewrite. Only
matching topology and stable ids are supported: changing station count,
`segments`, `caps` or total intervals rejects with corrective guidance to
detach with `bake-recipe` and create a new loft. One undo step; a no-op
update publishes nothing.

```json
{
  "type": "update-longitudinal-loft",
  "partId": "hull",
  "stations": [
    { "at": -10, "width": 14, "height": 6 },
    { "at": 0, "width": 26, "height": 8 },
    { "at": 10, "width": 9, "height": 4 }
  ]
}
```

| Field | Contract |
| --- | --- |
| `partId` | Exact stored id of an existing part that owns a longitudinal-loft recipe; otherwise `unknown-recipe`. Locked parts reject with `part-locked`. |
| `stations` | Optional replacement parametric station list with the same station count, strictly increasing `at`, positive section dimensions and valid Bézier handles when `interpolation` is `"bezier"`. Invalid station order or dimensions reject `invalid-recipe-update`. |
| `segments` / `caps` | Optional overrides that must match the stored topology; any change rejects `invalid-recipe-update` with corrective guidance. |
| `axis` / `interpolation` | Optional topology-preserving profile controls validated with the parametric loft rules. |
| `subdivisions` | Optional per-gap positive integer or list; the resulting total interval count must equal the stored topology, otherwise the update rejects with corrective guidance. |
| `smoothShading` | Optional boolean re-tagging regenerated side faces while caps remain flat and paint/materials are preserved. |

### `create-paired-control-surfaces`

Create a paired-control-surface assembly bound to one normalized station of
an editable longitudinal-loft hull. The command builds two mirrored
control-surface parts through the `create-surface` builder, wraps them in two
owned static attachment groups under a new static root group, and persists a
`paired-control-surfaces` recipe. `update-longitudinal-loft` later recomputes
only those two owned mount transforms from the hull's new section.

```json
{
  "type": "create-paired-control-surfaces",
  "hullPartId": "hull",
  "station": 0.5,
  "offset": { "x": 1, "y": 0, "z": 0 },
  "mountingBasis": { "x": 0, "y": 0, "z": 0, "w": 1 },
  "idPrefix": "foils",
  "points": [
    [[0, 0, 0], [0, 0.6, 0]],
    [[2, 0.2, 0], [2, 0.6, 0]]
  ],
  "uSegments": 2,
  "vSegments": 2
}
```

| Field | Contract |
| --- | --- |
| `hullPartId` | Exact stored id of an existing part that owns a longitudinal-loft recipe; a limb part without such a recipe rejects `unknown-recipe`, an unknown part `unknown-part`. Locked hulls reject `part-locked`. |
| `station` | Required normalized axial station in the inclusive `0..1` range (`0` = first authored loft station, `1` = last). The hull section at that station is evaluated with the hull's exact interpolation mode, including Bézier handles. |
| `offset` | Required hull-local `{x, y, z}` offset. Components on the loft cross-section axes are fractions of the sampled station half-width/half-height (so beam and taper changes move the mounts); the component along the loft axis is metres. Starboard uses the offset as given and port reflects it across `mirrorAxis`. |
| `mirrorAxis` | Optional hull-local mirror-plane normal (`x`, `y` or `z`); must be a cross-section axis, not the hull loft axis (`invalid-axis`). Defaults to `x`, or `y` when the hull axis is `x`. |
| `mountingBasis` | Optional hull-local mounting-basis rotation quaternion; defaults to identity. The port mount uses the reflected rotation (negated quaternion components on the two axes not equal to `mirrorAxis`). |
| `idPrefix` | Required stable id base. Generates `${idPrefix}-root` (static root group), `${idPrefix}-port-mount`, `${idPrefix}-starboard-mount` (owned static attachment groups), `${idPrefix}-port-surface` and `${idPrefix}-starboard-surface`. Generated ids longer than 128 characters reject `invalid-id`, existing ids reject `duplicate-id`. |
| `parentGroupId` | Optional; defaults to the hull part's parent and must stay that same parent so hull-local station coordinates map into the root's parent space (`invalid-parent` otherwise). |
| `points` / `uSegments` / `vSegments` / `wrapU` / `wrapV` / `interpolation` / `smoothShading` | Same control-net contract as `create-surface`. The port net reflects the mirror-axis coordinate and reverses row order so face winding stays outward. |
| `name` / `baseColor` / `scale` | Optional display-name base (`Paired Control Surfaces`), solid colour and positive local scale for both surface parts. |

Mounts compose the hull rest transform around its pivot and decompose into
the root parent space; hull position, rotation and scale are carried onto
both mount transforms. Both surfaces are preflighted together against the
shared expansion budgets (`2` generated parts and `2 ×` worst-case faces).
The recipe owns the root group, both mount group poses and both surface part
ids. Detach with `bake-recipe { "sourceGroupId": "<idPrefix>-root" }` keeps
every resolved group, part and mesh.

**Contract and limitations.** The recipe follows hull profile updates from
`update-longitudinal-loft`; it recomputes only the two owned mount group
transforms and updates their recorded poses and signature. Descendant
transforms, paint and animation tracks below the mount groups (including
sliding/twisting tracks on the child surfaces or nested descendants) survive
unchanged. Unsafe keyed owned static groups (root or mounts), pose drift on
the root or a mount, missing owned mount/surface children, reparented mounts
or surfaces and duplicate/cyclic ownership across paired or radial recipes
reject `recipe-conflict`/`recipe-stale` before mutation, leaving the
document, revision and history untouched. The mount transform follows the
hull part's rest transform and profile only: animating the hull part itself
does not move sibling mounts, so animate below the mount groups instead.
Each recipe binds one pair at one station; create another recipe with a
distinct `idPrefix` for additional stations. The paired record stores the
normalized control net for provenance; hull updates do not regenerate the
surface meshes, so artist edits to either surface mesh are preserved.

### `bake-recipe`

Drop (detach) one persisted recipe while keeping the current resolved
geometry exactly. The part id, every vertex/face, paint, material bindings,
transform and keyed tracks are untouched; only the recipe record and ownership
are removed. One undo step restores the recipe. Exactly one of `partId`
(annular-sector or longitudinal-loft) or `sourceGroupId` (radial-assembly or
paired-control-surfaces, using the pair root group id) is required.

```json
{ "type": "bake-recipe", "partId": "ring-habitat" }
```

| Field | Contract |
| --- | --- |
| `partId` | Exact stored id of a part that owns an annular-sector or longitudinal-loft recipe; otherwise `unknown-recipe`. |
| `sourceGroupId` | Exact stored id of a group that owns a radial-assembly or paired-control-surfaces recipe; otherwise `unknown-recipe`. |

### `radius`-driven radial assemblies (VUB.5)

`radial-group-array` gains `recipe: true` plus optional spoke fields. With
`recipe: true` the resolved ring is persisted as a `radial-assembly` recipe
inside the same version-24 `recipes` array as annular-sector records: the
source group, every slot root, the source-node correspondence, the pose each
slot last generated and FNV digests of each owned part's geometry and face
appearance (painted slot pixels included). Ordinary arrays omit `recipe` and
stay byte-identical below format version 24.

| Field | Contract |
| --- | --- |
| `recipe` | Optional boolean, default `false`. Persists slot ownership and digests; spoke fields require it. |
| `spokePartId` | Optional part inside the source subtree (`recipe: true` only) fitted as one spoke per slot; the included source slot fits the template itself. |
| `spokeAxis` | Optional canonical part-local long axis (`x` default) used by the shared fit-between math. |
| `spokeRingOffset` | Optional district-local ring contact offset (default the origin); the hub end is always the pivot. |
| `spokeHubInset` / `spokeRingInset` | Optional finite distances `>= 0` pulled in from each end; together they must stay below the slot span. |

`update-radial-assembly` regenerates the layout in place. Omitted fields keep
the stored value; at least one override is required. Surviving slots keep
their ids, independent paint/material overrides and authored keys, and take
the new bearing/radius; every attached spoke is refitted between the pivot and
its district ring anchor. Additions copy the current source subtree with fresh
ids, paint and no keys and are preflighted against the shared expansion
budgets. Removed slots must be pristine: authored keys, pose/geometry/paint
edits or instance links referencing their nodes reject with `recipe-conflict`
naming the affected ids. Planning happens on a detached document, so any
failure publishes nothing; one undo step restores the prior layout.

```json
{
  "type": "update-radial-assembly",
  "sourceGroupId": "district",
  "count": 24,
  "radius": 12
}
```

| Field | Contract |
| --- | --- |
| `sourceGroupId` | Exact stored id of a group that owns a radial-assembly recipe; otherwise `unknown-recipe`. Locked owned nodes reject with `part-locked`. |
| `count` | Optional safe integer 1–256; added/removed slots follow the pristine-removal rules above. |
| `radius` | Optional finite number `> 0`: re-places the source root on its current bearing at this distance from the pivot. |
| `phaseDegrees` | Optional finite initial angle offset; the included source slot is never moved by phase. |
| `sweepDegrees` | Optional finite signed sweep with `|sweepDegrees| <= 360`, using the same seam rules as `radial-group-array`. |

### `duplicate-part`

Duplicate one part with fresh ids, or mirror it across a parent-origin axis
plane. The caller chooses `newPartId` so later commands in the same batch can
target the copy. The copy is inserted immediately after the source and starts
without animation tracks.

```json
{
  "type": "duplicate-part",
  "partId": "part-fin-starboard",
  "newPartId": "part-fin-port",
  "name": "Port fin",
  "mirrorAxis": "x"
}
```

| Field | Contract |
| --- | --- |
| `partId` | Exact stored id of an existing part. Unknown is `unknown-part`; a group id is rejected as `unknown-part` on `partId`. |
| `newPartId` | Required new stable id, unique across parts and groups. A collision is `duplicate-id` on `newPartId`. |
| `name` | Optional nonblank display name of at most 120 Unicode code points. Defaults to the source name plus ` copy` or ` mirror`. |
| `mirrorAxis` | Optional `x`, `y` or `z`; reflects the copy across that plane through the parent origin. Any other value is `invalid-axis`. |

Every copied vertex, face and owned or referenced imported texture receives a
fresh id. Owned textures and referenced imported images are copied by value, so
painting either part never changes the other. Atlas-mapped faces allocate fresh
project-wide slots; each source slot's pixel block is copied into the new slot
and the copied UVs are translated by the same pixel offset. The existing
UV-to-pixel correspondence is therefore preserved. A mirror reverses each corner
loop together with its UVs to restore outward winding while keeping each corner
paired with its pixels.

An atlas allocation or pixel-copy failure is `paint-allocation-failed` or
`copy-failed` on `newPartId`. Because planning is atomic, an earlier command in
the batch is rolled back and neither texture bytes nor Undo history change. The
result reports the created part, all of its faces and every added or modified
texture.

### `create-clip`

Append one empty animation clip. The caller chooses `clipId` so following keys
in the same batch can reference it.

```json
{
  "type": "create-clip",
  "clipId": "clip-hinge-smoke",
  "name": "Hinge Smoke",
  "endFrame": 24,
  "loop": false
}
```

| Field | Contract |
| --- | --- |
| `clipId` | New stable id, unique within the project. A duplicate is `duplicate-clip`. |
| `name` | Nonblank display name of at most 120 Unicode code points. |
| `endFrame` | Optional positive frame. Defaults to `24`. |
| `loop` | Optional JSON boolean. Defaults to `false`. |

### `update-clip`

Replace metadata on an existing clip. Supply at least one metadata field.
Omitted properties retain their values.

| Field | Contract |
| --- | --- |
| `clipId` | Exact stored clip id. An unknown id is `unknown-clip`. |
| `name` | Optional replacement display name. |
| `endFrame` | Optional replacement positive final frame. |
| `loop` | Optional JSON boolean. |
| (at least one) | Omitting all three is `invalid-clip-update` on `type`. |

Apply order is length, then name, then loop. A length reduction fails with
`clip-truncates-keys` when a surviving key exceeds the new `endFrame`. Earlier
commands in the same batch can move or delete those keys first. The message
includes the blocking node and frame. A field equal to its current value
contributes no affected id.

### `delete-clip`

Remove a clip and its tracks. An unknown id is `unknown-clip`.

```json
{ "type": "delete-clip", "clipId": "clip-hinge-smoke" }
```

### `set-key`

Upsert one absolute pose at an authored frame in `0..endFrame` inclusive.

```json
{
  "type": "set-key",
  "clipId": "clip-hinge-smoke",
  "nodeId": "part-box-b3d25cde-7422-40cf-bf00-fa82660ba1cb",
  "frame": 12,
  "position": { "x": -1.05, "y": 0.5, "z": 0 },
  "rotation": { "x": 0, "y": 0.7071067811865476, "z": 0, "w": 0.7071067811865476 },
  "scale": { "x": 2, "y": 0.5, "z": 1 }
}
```

| Field | Contract |
| --- | --- |
| `clipId` | Existing clip. |
| `nodeId` | Existing part or group. |
| `frame` | Nonnegative safe integer within the clip's `endFrame`. |
| `position` | Absolute parent-space location of the pivot. |
| `rotation` | Absolute parent-local XYZW quaternion, normalized before storage. |
| `scale` | Optional absolute local scale with finite components. Omitted means the target node's rest scale. |

The command preserves existing rest transforms and pivot; it never rewrites
the node's rest scale. `scale` is the absolute local scale stored on the key.
When omitted, preview and export fall back to the target node's rest scale, so
clips authored before scale was animatable keep their exact meaning. Authored
components may be any finite number, matching the animation document model.
Keys are inserted in ascending order, and a track is created when needed. An
exact repeat of the stored pose, or of its normalized equivalent up to
quaternion sign, is a no-op and preserves the stored quaternion. Scale
comparison uses the effective value, so an omitted scale matches a stored rest
scale and vice versa. Animation changes the clip, so it reports `clipIds` only.

### `move-key`

Move one existing key without changing its pose.

| Field | Contract |
| --- | --- |
| `clipId` | Existing clip. |
| `nodeId` | Existing part or group. |
| `fromFrame` | Existing source frame. A missing key is `missing-key`. |
| `toFrame` | Destination within the clip. A destination beyond `endFrame` is `frame-out-of-range`. An occupied destination is `key-collision`. |

Moving to the same frame is a no-op. Clip, node and frame bounds are resolved
before source and destination occupancy.

### `delete-key`

Remove one authored key. The key must exist. Remove its track when it was the
final key and retain the clip.

```json
{
  "type": "delete-key",
  "clipId": "clip-hinge-smoke",
  "nodeId": "part-box-b3d25cde-7422-40cf-bf00-fa82660ba1cb",
  "frame": 12
}
```

### Camera key and binding commands (FL8.15)

Camera animation uses the clip's `cameraTracks` lane keyed by a saved camera
id; these commands never modify scene objects or model (`clip.tracks`) motion.
Every command is revision-checked through the batch `baseRevision` and shares
the editor validators, locks and one-step undo. Successful replies report
`affected.cameraIds`, `affected.clipIds` and `affected.cameraEdits` receipts
naming `cameraId`, `clipId`, `keySelection` (affected frames) and
`coordinateSpace`; `edit-batch-preflight` dry-runs include the same receipts.

- `set-camera-key` — upsert one full typed key `{cameraId, clipId, frame, eye,
  rotation, focus, fovDegrees? | orthoHeight?, shift?, hold?, easing?,
  coordinateSpace?: "world" | "binding"}`. `coordinateSpace` defaults to
  `"world"`: eye/rotation/focus are absolute world values and convert into the
  camera's stored binding space when it has an attachment binding; `"binding"`
  stores the stored key space directly. Perspective cameras require
  `fovDegrees` in `(0,180)` and forbid `orthoHeight`; orthographic cameras
  require positive `orthoHeight` and forbid `fovDegrees` (`invalid-lens`).
  Unknown camera/clip reject `unknown-camera`/`unknown-clip`, locked cameras
  `camera-locked`, out-of-range frames `frame-out-of-range`. Identical keys are
  no-ops.
- `replace-camera-keys` — replace every camera key in the inclusive
  `[startFrame, endFrame]` range with 1–256 explicit full keys (`keys`), each
  with a distinct in-range frame and matching projection lens; keys outside the
  range and all model tracks stay untouched. Works without any motion preset.
  Duplicate key frames reject `key-collision`, out-of-range keys
  `frame-out-of-range`, invalid lenses `invalid-lens`; identical replacement is
  a no-op.
- `move-camera-key` — move an existing key `fromFrame` to `toFrame` without
  changing its pose; missing source rejects `missing-key`, occupied destination
  `key-collision`.
- `delete-camera-key` — remove the existing key at `frame`; removing the last
  key removes the empty camera track.
- `bind-camera` — bind one saved camera to an attachment (ride) and/or aim
  node `{cameraId, attachmentNodeId?, attachmentOffset?, attachmentSpace?,
  aimNodeId?, aimOffset?, aimSpace?, aimRollDegrees?, clipId?, frame?}` with at
  least one node id. Omitted offsets derive pose-preserving values in local
  (default) or world space; existing clip camera keys convert into binding
  space so keyed placement is preserved. Unknown nodes reject `unknown-node`,
  locked cameras `camera-locked`, unknown clips `unknown-clip`, out-of-range
  frames `frame-out-of-range`; receipt includes `coordinateSpace` and
  `attachmentSpace`/`aimSpace`.
- `detach-camera` — detach a bound camera `{cameraId, clipId?, frame?}`,
  baking the resolved world pose into the record and converting clip keys back
  to world space (inserting a key at the reference frame when already keyed
  between keys) so no frame jumps. No binding is a no-op.

```json
{ "dslVersion": 1, "baseRevision": 7, "commands": [
  { "type": "replace-camera-keys", "cameraId": "escort-cam",
    "clipId": "clip-walk", "startFrame": 0, "endFrame": 24,
    "keys": [
      { "frame": 0, "eye": { "x": 0, "y": 2, "z": 12 },
        "rotation": { "x": 0, "y": 0, "z": 0, "w": 1 },
        "focus": 12, "fovDegrees": 50 },
      { "frame": 24, "eye": { "x": 6, "y": 2, "z": 12 },
        "rotation": { "x": 0, "y": 0, "z": 0, "w": 1 },
        "focus": 12, "fovDegrees": 50 }
    ] }
] }
```

### `animate-rotation`

Bake a signed procedural spin about one local axis into ordinary pose keys
on an existing clip — the keys it writes are exactly `set-key` keys, so the
timeline, the `keys` inspection query, the changes journal and GLB export
treat them as authored animation. The rest pose is the node's current local
position and rotation in the working document when the command applies
(sequential batch semantics: an earlier `transform-part`/`transform-group`
or `create-clip`/`update-clip` in the same batch counts). Each baked key
stores the rest position verbatim and rotation
`axisQuat(axis, phaseDegrees + 360*turns*(frame-startFrame)/(endFrame-startFrame)) * restRotation`
(premultiply convention, as `radial-array`); keys carry no `scale`, so the
node's rest scale is preserved.

```json
{
  "type": "animate-rotation",
  "clipId": "clip-spin",
  "nodeId": "part-arc-a",
  "axis": "y",
  "turns": -1,
  "startFrame": 0,
  "endFrame": 288
}
```

| Field | Contract |
| --- | --- |
| `clipId` | Existing clip (`unknown-clip`). |
| `nodeId` | Existing part or group (`unknown-node`). |
| `axis` | Local axis `x`, `y` or `z` (`invalid-axis`). |
| `turns` | Signed finite turns, may be fractional, never zero, within ±512 (`invalid-turns`). Negative spins the opposite way. |
| `startFrame` / `endFrame` | Integer range with `endFrame > startFrame` (`invalid-animate-range` on `endFrame`); `endFrame` must lie within the clip (`frame-out-of-range`). |
| `phaseDegrees` | Optional finite starting angle offset, default `0` (`invalid-phase`). |
| `onConflict` | Optional `reject` (default) or `overwrite` (`invalid-rotation-conflict`). |

Sampling: `requiredSteps = ceil(|360*turns| / 90)` (`MAX_ROTATION_STEP_DEGREES`).
Quaternion interpolation takes the shortest arc, so steps are capped at 90
degrees — half the 180-degree limit at which a step could interpolate
backwards — which preserves the *signed* direction through full turns
(a `-1` turn passes through `-90` degrees at its quarter frame, not `+90`).
Samples sit at `startFrame + round(k*(end-start)/requiredSteps)` for
`k = 0..requiredSteps`, deduplicated by frame, and the exact `startFrame`
and `endFrame` keys are always baked at their exact angles. A range with
fewer frames than steps rejects with `animate-rotation-range-too-short` on
`endFrame` instead of merging samples, and more than 2048 generated keys
(endpoints included) rejects with `animate-rotation-key-cap` on `turns`.

Conflicts are explicit: existing keys on the `(clipId, nodeId)` track inside
`[startFrame, endFrame]` reject the whole batch by default with
`animate-rotation-conflict` on `startFrame` (the message carries the count
and the first conflicting frame). `onConflict: "overwrite"` replaces only
the in-range keys; keys outside the range and the rest of the track are
untouched. A missing track is created; keys stay sorted by frame.

Loop closure: integer turns end at the start rotation *as a rotation*
(quaternion absolute dot 1; an odd turn count flips the stored sign, which
the interpolator handles). Fractional turns end elsewhere, so a looping
clip jumps at the seam — bake whole or half turns for seamless loops. Like
`set-key`, animation authoring bypasses the part lock policy. The command
reports the clip in `clipIds` and is one undo step.

### `animate-orbit`, `animate-oscillate`, `animate-pulse`

Bake related motion across one or more nodes into ordinary pose keys in a
single command, reusing the `animate-rotation` baker's conflict, sampling
and key-cap machinery. All motion is in each node's **parent-local** space,
computed from the node's current local rest position/rotation/scale in the
working document at apply time. The three commands share these fields:

| Field | Contract |
| --- | --- |
| `clipId` | Existing clip (`unknown-clip`). |
| `nodeIds` | 1–64 distinct existing part/group ids (`invalid-node-ids`); an unknown entry rejects the whole batch (`unknown-node` on `nodeIds[i]`). |
| `cycles` | Signed finite cycles over the range, may be fractional, never zero (`invalid-cycles`); ±512 for orbit, ±128 for oscillate/pulse. Negative reverses the motion. |
| `startFrame` / `endFrame` | Integer range with `endFrame > startFrame` (`invalid-animate-range`); `endFrame` within the clip (`frame-out-of-range`). |
| `phaseCycles` | Optional finite base phase in cycles, default `0` (`invalid-phase-cycles`). |
| `staggerCycles` | Optional finite per-target phase increment, default `0` (`invalid-stagger-cycles`). Target `i` (list order) uses `phaseCycles + i*staggerCycles`. |
| `onConflict` | Optional `reject` (default) or `overwrite` (`invalid-motion-conflict`). |

With progress `p = (frame-startFrame)/(endFrame-startFrame)` and per-target
phase `phase_i`:

- **`animate-orbit`** (`axis`, `pivot`, optional `alignRotation` default
  `true`, `invalid-axis` / `invalid-align-rotation`): with
  `theta = 360*(cycles*p + phase_i)` degrees, position is
  `pivot + R_axis(theta)*(restPosition - pivot)` and rotation is
  `axisQuat(axis, theta)*restRotation` when aligning, else the rest
  rotation verbatim. No scale is stored. Steps are
  `ceil(|360*cycles|/90)`, exactly like `animate-rotation`.
- **`animate-oscillate`** (`direction`, `amplitude`): `direction` is
  normalized (a zero vector rejects with `invalid-direction`);
  `amplitude` is finite and `>= 0` (`invalid-amplitude`, zero is legal and
  bakes the rest pose). Position is
  `restPosition + dirHat*amplitude*sin(2*pi*(cycles*p + phase_i))`; the rest
  rotation is stored verbatim and no scale is stored.
- **`animate-pulse`** (`amplitude` in `[0, 1)`): the key scale is
  `restScale * (1 + amplitude*sin(2*pi*(cycles*p + phase_i)))` on every
  axis; position/rotation stay at rest. `amplitude >= 1` rejects with
  `invalid-pulse-amplitude` because the factor would reach zero or flip
  sign.

```json
{
  "type": "animate-orbit",
  "clipId": "clip-motion",
  "nodeIds": ["part-a", "part-b", "part-c"],
  "axis": "y",
  "pivot": { "x": 0, "y": 0, "z": 0 },
  "cycles": 1,
  "staggerCycles": 0.25,
  "startFrame": 0,
  "endFrame": 288
}
```

```json
{
  "type": "animate-pulse",
  "clipId": "clip-motion",
  "nodeIds": ["part-a", "part-b"],
  "amplitude": 0.3,
  "cycles": 4,
  "staggerCycles": 0.125,
  "startFrame": 0,
  "endFrame": 288
}
```

Sampling: oscillate/pulse use `SAMPLES_PER_CYCLE = 16` (steps
`ceil(|cycles|*16)`; at 16 samples per cycle the linear-interpolation error
of the sine is about 1.9% of the amplitude). All three sample at
`startFrame + round(k*(end-start)/steps)` with exact endpoints, require one
distinct frame per step (`animate-orbit-range-too-short` /
`animate-oscillate-range-too-short` / `animate-pulse-range-too-short` on
`endFrame`), cap each target at 2048 keys (`animate-*-key-cap` on `cycles`)
and the whole command at 8192 keys across targets
(`animate-total-key-cap` on `nodeIds`). All caps and conflicts are
preflighted before any track is written: existing in-range keys on **any**
target reject the whole batch by default (`animate-*-conflict` on
`startFrame`, naming the node, count and first frame; other targets stay
untouched); `onConflict: "overwrite"` replaces only the in-range keys per
target. Like `set-key`, animation authoring bypasses the part lock policy.
The command is one undo step and journals one `keyChanges` entry per
changed target.

**Scale in keys.** Pose keys optionally carry `scale` (`PoseKey.scale`).
`animate-pulse` writes it on every baked key; `set-key` and the other
bakers write keys without it (their shape is unchanged). Playback
(`resolveClipTracks`/`sampleClipPose` in `animationPose`) resolves a key
without scale to the node's rest scale and interpolates scale linearly
between neighbouring keys, so pulse tracks compose with older bare keys.
The GLB exporter emits a scale channel exactly when a track has at least
one scale-bearing key, filling bare keys with the rest scale so the channel
stays consistent; clips authored before scale was animatable keep their
exact old channel shape. Key scale persists in the archive round-trip;
older archives without key scale load unchanged. (Scale components in
loaded documents are validated finite; signed scales remain legal because
mirrored nodes legitimately rest at negative scale and a pulse factor is
always positive, so it never flips a sign.)

Loop closure: integer cycles end at the start pose for **any** phase (orbit
position and rotation, oscillate position, pulse scale — the sine and the
rotation are periodic), so staggered integer-cycle bakes loop seamlessly.
Fractional cycles end elsewhere and jump at the seam.

### `close-loop`

Copy every open track's resolved frame-zero pose to the clip's end frame,
through the same loop-closing operation as the editor. A track with no
frame-zero key starts from the node's rest pose; a missing end key holds the
final authored pose. Already-closed tracks are left intact, and a closed or
empty looping clip is a no-op. Enable looping first with `update-clip` in the
same batch when needed.

```json
{ "type": "close-loop", "clipId": "clip-drive" }
```

| Field | Contract |
| --- | --- |
| `clipId` | Exact stored id of an existing looping clip. Unknown is `unknown-clip`; a clip with loop disabled is `clip-not-looping` on `clipId`. |

The result reports the clip in `clipIds` when a seam actually changed.

### `set-edge-length`

Resize one part edge symmetrically about its saved midpoint, in part-local
units, through the same operation as the editor's Edge Length action. Face
loops, UVs, paint bytes and the part transform are untouched, so painted
regions follow the reshaped surface. Discover the endpoint pair and current
length through a `part-topology` edges query before sending this command.

```json
{
  "type": "set-edge-length",
  "partId": "part-awning",
  "vertexIds": ["vertex-awning-front-left", "vertex-awning-front-right"],
  "length": 1.5
}
```

| Field | Contract |
| --- | --- |
| `partId` | Exact stored id of an existing part. Unknown (including a group id) is `unknown-part`. |
| `vertexIds` | Exactly two distinct stored vertex ids on the part. A malformed pair is `invalid-vertex-pair`; an unknown endpoint is `unknown-vertex` on `vertexIds[i]`; endpoints forming no edge are `unknown-edge`. |
| `length` | Finite positive part-local length. Zero, negative or non-finite is `invalid-edge-length`, as is a length that would collapse or flip a neighbouring face. |

Locked parts reject with `part-locked` and hidden parts with `part-hidden`
on `partId`, mirroring the editor action. Resizing to the current length is
a no-op. A changed resize reports the part, the incident faces and both
endpoint vertex ids.

### `move-vertices`

Translate 1-256 distinct vertices of one part by one shared part-local
delta, through the same `translateVertices` kernel as the editor's Shape-mode
corner drag. A vertex shared by many faces moves once; face loops, UVs,
shading flags, paint bytes and the part transform are preserved, so painted
regions follow the reshaped surface. The delta is in part-local mesh space:
a rotated parent group or part transform never changes the local result.
Discover vertex ids (and their current positions) through a `part-topology`
vertices query before sending this command.

```json
{
  "type": "move-vertices",
  "partId": "part-wall",
  "vertexIds": ["vertex-wall-2", "vertex-wall-3"],
  "delta": { "x": 0, "y": 0.5, "z": 0.25 }
}
```

| Field | Contract |
| --- | --- |
| `partId` | Exact stored id of an existing part. Unknown is `unknown-part`; a group id reports that it is a group, not a part. A locked part is `part-locked` (the same lock gate as `transform-part`). |
| `vertexIds` | 1-256 distinct stored vertex ids, every one on the part. An empty, oversized, malformed or duplicate list is `invalid-vertex-ids`; an unknown id is `unknown-vertex` on `vertexIds[i]`, and an id belonging to another part rejects with a distinct `unknown-vertex` message on `vertexIds[i]`. |
| `delta` | Exact `{ x, y, z }` part-local offset with finite components. A missing component, extra field or non-finite value is `invalid-delta`. |

A zero delta is a no-op (revision and history unchanged), but the part,
lock and vertex checks above still run first. A changed move reports the
part, the moved vertex ids in command order, and every incident face in
mesh order, each once.

### `taper-part`

Reshape one part along an axis in stored mesh space, in exactly one of
two forms. Each vertex keeps its axial coordinate; its normalized
axial position over the part bounds extremes selects transverse scale
factors applied about the transverse bounds centres. Topology, face
ids, UV correspondence and paint are preserved — only transverse
positions change — and the change commits as one undo step reporting
the part, moved vertices in mesh order and incident faces in mesh
order. The command is previewable (`previewBatch`).

**Legacy form (G02).** `startFactor` + `endFactor` (both required,
finite and > 0) linearly interpolate one scale factor from the minimum
axial extreme to the maximum.

**Profile form (M01).** `profile` is 2–64 knots
`{ t, scale: [a, b], in?, out? }` at strictly increasing normalized
positions including both endpoints `0` and `1`. Each scale (and each
Bézier handle) is a finite, strictly positive transverse pair whose
components follow the S02 cyclic order for `axis`: `z` scales
`[x, y]`, `x` scales `[y, z]`, `y` scales `[z, x]`. `interpolation`
selects the D02 curve between knots — `linear` (default), `smooth`,
`catmull-rom`, `bezier` (requires `out` on each left knot and `in` on
each right knot). A two-knot linear profile reproduces the legacy
taper exactly. An optional shared falloff `region`
`{ axis, min, max, falloff? }` (part-local units, profile form only)
gates the effect by the vertex coordinate along `region.axis`:
weight `0` outside `[min, max]`, `1` beyond the fade, smoothstep
through each fade of length `falloff` (default `0`, which selects the
inclusive interval; `0 ≤ falloff ≤` half the region span, and
`min < max` is required). Omitting `region` means full weight.

Bulge recipe — identity ends with a larger middle knot widens the
midsection while the ends stay put:

```json
{
  "type": "taper-part",
  "partId": "hull",
  "axis": "z",
  "profile": [
    { "t": 0, "scale": [1, 1] },
    { "t": 0.5, "scale": [2, 1.5] },
    { "t": 1, "scale": [1, 1] }
  ]
}
```

With a region, the bulge itself can be localized: the same profile
with `"region": { "axis": "z", "min": -45, "max": 45, "falloff": 45 }`
only fully affects the middle of that span, fades smoothly to no
effect at its boundaries, and leaves everything outside exactly
pinned.

| Field | Contract |
| --- | --- |
| `partId` | Exact stored id of an existing part. Unknown is `unknown-part`; a group id reports that it is a group, not a part. A locked part is `part-locked`. |
| `axis` | Required: `"x"`, `"y"` or `"z"`, the part-local axial direction (other values are `invalid-axis`). |
| `startFactor` / `endFactor` | Legacy form only: both required together, finite and > 0 (`invalid-taper-factor` otherwise; zero rejects). Combining either with `profile` is `invalid-taper-form` on that field. |
| `profile` | Profile form only (see above): malformed knots reject with `invalid-taper-profile` at the indexed sub-path (count, endpoints, ordering, a nonpositive/nonfinite scale or handle component, a missing Bézier handle, an unknown knot field). |
| `interpolation` | Profile form only: `"linear"` (default), `"smooth"`, `"catmull-rom"` or `"bezier"` (`invalid-taper-interpolation` otherwise). Without `profile` it is `invalid-taper-form`. |
| `region` | Profile form only: `{ axis, min, max, falloff? }` as above (`invalid-taper-region` at the indexed sub-path for a bad axis, nonfinite bound, `min ≥ max`, or a falloff outside `[0, half-span]`). Without `profile` it is `invalid-taper-form`. |

Identity scales, a region that pins every vertex, and a degenerate
zero-extent axis are exact no-ops (revision and history unchanged)
after the checks above. A result whose interpolated scale goes
nonpositive, whose positions overflow to non-finite values, or that
would collapse or invert any previously non-degenerate face rejects
with `collapsed-geometry` (on `startFactor` in the legacy form, on
`profile` in the profile form) and leaves the document unchanged.

### `twist-part`

Rotate one part about an axis in stored mesh space (S05). Each vertex
keeps its axial coordinate and rotates in the plane transverse to
`axis` about the transverse bounds centres by
`angleDegrees × normalized axial position × region weight`, where the
normalized position runs over the part's current bounds extremes — so
the minimum-axial ring stays fixed and the maximum-axial ring takes
the full signed angle. Positive angles are right-handed about the
positive axis direction: in the S02 cyclic transverse order `(u, v)`
for the axis (`z`: `[x, y]`, `x`: `[y, z]`, `y`: `[z, x]`) the rotation
is `u′ = u·cos − v·sin`, `v′ = u·sin + v·cos`. Topology, face ids, UV
corner order, paint and materials are preserved — only positions
change — and the change commits as one undo step reporting the part,
moved vertices in mesh order and incident faces in mesh order. The
command is previewable (`previewBatch`).

An optional shared falloff `region` `{ axis, min, max, falloff? }`
(part-local units, the M01 shape) gates the angle by the vertex
coordinate along `region.axis`: weight `0` outside `[min, max]`, `1`
beyond the fade, smoothstep through each fade of length `falloff`
(default `0`, which selects the inclusive interval; `0 ≤ falloff ≤`
half the region span, and `min < max` is required). Omitting `region`
means full weight.

Quarter-twist recipe — the first ring of a segmented rail stays put
while its far end turns 90°:

```json
{
  "type": "twist-part",
  "partId": "rail",
  "axis": "z",
  "angleDegrees": 90
}
```

| Field | Contract |
| --- | --- |
| `partId` | Exact stored id of an existing part. Unknown is `unknown-part`; a group id reports that it is a group, not a part. A locked part is `part-locked`. |
| `axis` | Required: `"x"`, `"y"` or `"z"`, the part-local axial direction (other values are `invalid-axis`). |
| `angleDegrees` | Required: signed twist in degrees, finite with `\|angle\| ≤ 360` (`invalid-twist-angle` otherwise). Zero is an exact no-op. |
| `region` | Optional: `{ axis, min, max, falloff? }` as above (`invalid-twist-region` at the indexed sub-path for a bad axis, nonfinite bound, `min ≥ max`, or a falloff outside `[0, half-span]`). |

A zero angle, a degenerate zero-extent axis and a region that pins
every vertex are exact no-ops (revision and history unchanged) after
the checks above. A result that would collapse or invert any
previously non-degenerate face, or overflow to non-finite positions,
rejects with `collapsed-geometry` on `angleDegrees` and leaves the
document unchanged — paint is never deleted to make a fold fit.

### `shear-part`

Shear one part in stored mesh space (M03). Each vertex moves along
`transverseAxis` by `factor × (axial coordinate − axial midpoint) ×
region weight`, where the axial midpoint is the centre of the part's
current bounds extremes along `axis` — so opposite rings offset
equally in opposite directions and the midpoint ring stays fixed.
Positive `factor` displaces the maximum-axial side toward positive
`transverseAxis`. Axial and third-axis coordinates, topology, face
ids, UV corner order, paint, materials, part transform, pivot and
parent are preserved — only part-local positions change — and the
change commits as one undo step reporting the part, moved vertices
in mesh order and incident faces in mesh order. The command is
previewable (`previewBatch`).

An optional shared falloff `region` `{ axis, min, max, falloff? }`
(part-local units, the M01 shape) gates the displacement by the
vertex coordinate along `region.axis`: weight `0` outside
`[min, max]`, `1` beyond the fade, smoothstep through each fade of
length `falloff` (default `0`, which selects the inclusive interval;
`0 ≤ falloff ≤` half the region span, and `min < max` is required).
Omitting `region` means full weight.

Upper-section recipe — shear only the top of a named rail while the
lower rings stay put (the region starts at the axial midpoint, so
the midpoint ring itself does not move):

```json
{
  "type": "shear-part",
  "partId": "rail",
  "axis": "z",
  "transverseAxis": "x",
  "factor": 0.5,
  "region": { "axis": "z", "min": 0, "max": 2, "falloff": 0 }
}
```

| Field | Contract |
| --- | --- |
| `partId` | Exact stored id of an existing part. Unknown is `unknown-part`; a group id reports that it is a group, not a part. A locked part is `part-locked`. |
| `axis` | Required: `"x"`, `"y"` or `"z"`, the part-local axial direction measured from its bounds midpoint (other values are `invalid-axis`). |
| `transverseAxis` | Required: `"x"`, `"y"` or `"z"`, the displaced part-local direction; must differ from `axis` (`invalid-axis` on `transverseAxis`). |
| `factor` | Required: signed shear factor, finite (`invalid-shear-factor` otherwise). Zero is an exact no-op. |
| `region` | Optional: `{ axis, min, max, falloff? }` as above (`invalid-shear-region` at the indexed sub-path for a bad axis, nonfinite bound, `min ≥ max`, or a falloff outside `[0, half-span]`). |

A zero factor, a degenerate zero-extent axis and a region that pins
every vertex are exact no-ops (revision and history unchanged) after
the checks above. A result that would collapse or invert any
previously non-degenerate face, or overflow to non-finite positions,
rejects with `collapsed-geometry` on `factor` and leaves the
document unchanged — paint is never deleted to make a fold fit.

### `smooth-part`

Relax one part mesh in stored mesh space (M04). Each of
`iterations` simultaneous passes moves every movable vertex
`strength × region weight` of the way toward the average of its
indexed mesh neighbours, reading only the previous pass's buffer —
so the result never depends on vertex storage order (an in-place
update would). Vertices on the mesh boundary (incident to an edge
used by exactly one face) are pinned and never move, but pinned
neighbours still anchor averages; isolated vertices stay put.
Topology, face ids, UV corner order, paint, smooth-shading flags,
materials, part transform, pivot and parent are preserved — face
shading is independent of the relaxation — and only part-local
positions change. The change commits as one undo step reporting
the part, moved vertices in mesh order and incident faces in mesh
order. The command is previewable (`previewBatch`).

An optional shared falloff `region` `{ axis, min, max, falloff? }`
(part-local units, the M01 shape) gates the movement by the
vertex coordinate along `region.axis`, computed once from the
initial positions: weight `0` outside `[min, max]` (pinned), `1`
beyond the fade, smoothstep through each fade of length `falloff`
(default `0`, which selects the inclusive interval; `0 ≤ falloff ≤`
half the region span, and `min < max` is required). Omitting
`region` means full weight.

Sheet recipe — reduce the centre bump of a gridded sheet while its
four sides remain fixed (one full-strength pass: centre `y` 2 → 1,
its orthogonal neighbours 1 → 0.5, diagonals 0 → 0.5; every border
vertex keeps its exact position):

```json
{
  "type": "smooth-part",
  "partId": "sheet",
  "iterations": 1,
  "strength": 1
}
```

| Field | Contract |
| --- | --- |
| `partId` | Exact stored id of an existing part. Unknown is `unknown-part`; a group id reports that it is a group, not a part. A locked part is `part-locked`. |
| `iterations` | Required: simultaneous passes, a safe integer in 1..16 (`invalid-smooth-iterations` otherwise). |
| `strength` | Required: relaxation strength in `[0, 1]` (`invalid-smooth-strength` otherwise). Zero is an exact no-op. |
| `region` | Optional: `{ axis, min, max, falloff? }` as above (`invalid-smooth-region` at the indexed sub-path for a bad axis, nonfinite bound, `min ≥ max`, or a falloff outside `[0, half-span]`). |

Work is preflighted before any pass runs: `iterations × (vertices
+ neighbour entries)` counts against a cumulative 32,768
modifier-work budget shared by every `smooth-part` in the batch
(zero strength charges none); exceeding it rejects with
`expansion-budget-exceeded` on `iterations` and leaves the document
unchanged. A face referencing an unknown vertex rejects with
`invalid-topology` on `partId`. Zero strength and a fully
pinned/isolated mesh are exact no-ops (revision and history
unchanged) after the checks above. A result that would collapse or
invert any previously non-degenerate face, or overflow to
non-finite positions, rejects with `collapsed-geometry` on
`strength` and leaves the document unchanged — paint is never
deleted to make a fold fit.

### `displace-part`

Add seeded relief along a part's surface normals (M05). Each
vertex moves along the averaged unit normal of its incident
faces — computed from the original geometry, before anything
moves — by one signed scalar:
`amplitude × (2u − 1) × region weight`. `u` is the next draw of
the mulberry32 stream seeded by `seed` (the same integer-only
stream and `draw / 4294967295` mapping as `randomize-vertices`;
never `Math.random`). Vertices draw exactly once each in stored
mesh order, whatever their region weight, so a vertex's noise
depends only on its stored index: the same seed and input repeat
exactly after undo, a different seed differs, and offsets are
bounded by `|amplitude|`. A negative amplitude flips every
offset. Because the direction is the local surface normal — not
a Cartesian jitter — curved stations bulge along their own
normals. This is not `randomize-vertices`, and `smoothShading`
flags are neither read nor written: topology, face ids, UV
corner order, paint, materials, part transform, pivot and parent
are preserved (face shading stays independent) and only
part-local positions change. The change commits as one undo step
reporting the part, moved vertices in mesh order and incident
faces in mesh order. The command is previewable (`previewBatch`).

An optional shared falloff `region` `{ axis, min, max, falloff? }`
(part-local units, the M01 shape) gates the displacement by the
vertex coordinate along `region.axis`, computed once from the
initial positions: weight `0` outside `[min, max]` (pinned),
`1` beyond the fade, smoothstep through each fade of length
`falloff` (default `0`, which selects the inclusive interval;
`0 ≤ falloff ≤` half the region span, and `min < max` is
required). Omitting `region` means full weight. Region-pinned
vertices still consume their stream draw (see above), so pinning
a predecessor never changes a later vertex's noise.

Curved recipe — subtle repeatable relief on a half-cylinder
station ring (seed 42, amplitude 0.05: the top station moves
along +z only, by ≈ +0.035; every vertex moves at most 0.05
along its own averaged normal). One undo restores the exact
original positions and reapplying the same seed reproduces the
relief bit-for-bit:

```json
{
  "type": "displace-part",
  "partId": "curve",
  "seed": 42,
  "amplitude": 0.05
}
```

| Field | Contract |
| --- | --- |
| `partId` | Exact stored id of an existing part. Unknown is `unknown-part`; a group id reports that it is a group, not a part. A locked part is `part-locked`. |
| `seed` | Required: unsigned 32-bit mulberry32 seed, a safe integer in 0..4294967295 (`invalid-displace-seed` otherwise). |
| `amplitude` | Required: signed displacement bound in part-local units, finite (`invalid-displace-amplitude` otherwise). Negative flips the relief; zero is an exact no-op. |
| `region` | Optional: `{ axis, min, max, falloff? }` as above (`invalid-displace-region` at the indexed sub-path for a bad axis, nonfinite bound, `min ≥ max`, or a falloff outside `[0, half-span]`). |

Error rules: a vertex that would move (nonzero amplitude,
region weight > 0) but has no unambiguous averaged normal —
isolated, incident only to degenerate faces, or incident unit
normals cancelling to a sum of magnitude ≤ 1e-12 — rejects the
whole batch with `ambiguous-normal` on `partId`; region-pinned
vertices never need a normal, and zero amplitude needs none.
A face referencing an unknown or duplicate vertex, or repeating
a corner, rejects with `invalid-topology` on `partId`. Zero
amplitude and an empty part are exact no-ops (revision and
history unchanged) after the checks above. A result that would
collapse or invert any previously non-degenerate face, or
overflow to non-finite positions, rejects with
`collapsed-geometry` on `amplitude` and leaves the document
unchanged — paint is never deleted to make a fold fit.

### `bend-part`

Bend one part along a circular arc in stored mesh space (G03; preview
registration S06). The longitudinal `axis` becomes arc length about the
bounds midpoint with radius `axial extent / |angle|`, the
`transverseAxis` becomes radial offset from the arc centerline
(measured from the transverse bounds centre), and the third axis is
unchanged. Positive angles arch both longitudinal ends toward negative
transverse. Topology, face ids, UV corner order, paint and materials
are preserved — only positions change — and the change commits as one
undo step reporting the part, moved vertices in mesh order and
incident faces in mesh order. The command is previewable
(`previewBatch`) through the same copy-on-write planner as apply:
lock, radius, finite and collapse checks run on the working copy, so
the arc previewed is exactly the arc applied and nothing bent leaks
into the session.

| Field | Contract |
| --- | --- |
| `partId` | Exact stored id of an existing part. Unknown is `unknown-part`; a group id reports that it is a group, not a part. A locked part is `part-locked`. |
| `axis` | Required: `"x"`, `"y"` or `"z"`, the part-local longitudinal direction (other values are `invalid-axis`). |
| `transverseAxis` | Required: `"x"`, `"y"` or `"z"`, the radial direction; must differ from `axis` (`invalid-axis` on `transverseAxis`). |
| `angleDegrees` | Required: signed bend in degrees, finite with `\|angle\| ≤ 180` (`invalid-bend-angle` otherwise). Zero is an explicit no-op returning the identical document. |

Zero angle and a degenerate zero-extent longitudinal axis are exact
no-ops (revision and history unchanged) after the checks above. The
inner radius — radius minus the maximum transverse deviation from the
bounds centre — must stay strictly positive, and a result that would
collapse or invert any previously non-degenerate face, or overflow to
non-finite positions, rejects with `collapsed-geometry` on
`angleDegrees` and leaves the document unchanged. Note the current
signed arc map is orientation-reversing for negative angles on
area-bearing faces, so the existing Newell guard rejects those bends
as `collapsed-geometry`; positive bends are the supported curvature
direction under the current centre convention.

Segmented curved-rail recipe (S06) — subdivide first so the walls have
intermediate rings to follow the arc, then bend the segmented part;
preview the whole batch, apply it with the returned digest, and one
undo removes the whole construction. The same named batch is published
as the `subdivide-bend-rail` modeling example
(`get_modeling_reference` with `{ "topic": "examples", "name":
"subdivide-bend-rail" }`):

```json
{
  "commands": [
    {
      "type": "add-part",
      "partId": "example-rail",
      "primitive": "box",
      "name": "Example rail",
      "position": { "x": 0, "y": 0, "z": 0 },
      "scale": { "x": 4, "y": 0.5, "z": 0.5 }
    },
    { "type": "subdivide-part", "partId": "example-rail", "axis": "x", "segments": 8 },
    {
      "type": "bend-part",
      "partId": "example-rail",
      "axis": "x",
      "transverseAxis": "y",
      "angleDegrees": 60
    }
  ]
}
```

Bending a box without the intermediate sections only moves its two end
rings, so the walls stay straight chords; the subdivided box carries
nine rings whose centres lie on the analytic arc.

### `subdivide-part`

Slice a straight extrusion at shared axial planes (M02). The part must
be a straight prism along `axis`: planar convex quad walls with two
vertices on each opposing end plane and axial edges parallel to the
axis, optional planar end caps lying on either end plane, and no
vertex between the end planes (no existing intermediate rings). Each
wall is rebuilt as `segments` ordered strips at uniform axial planes.
The cut on each distinct axial edge is created once and reused by
every neighbouring strip — one shared inserted vertex per edge per cut,
so neighbouring walls never crack apart. The first strip of each wall
retains the source face id; later strips get deterministic
collision-safe `${faceId}-sub-${n}` ids, and inserted vertices get
`${loVertexId}-sub-${k}` ids. Mapped UVs interpolate per face edge
between the axial partners in that face, so a vertex shared across a
painted seam keeps distinct UVs per face; texture slot, material
binding and appearance carry to every strip. End caps and original
vertices are retained unchanged. The change commits as one undo step
reporting the part, inserted vertices in creation order and rebuilt
strip faces in output order. The command is previewable
(`previewBatch`), and composes with `bend-part`: subdivide first, then
bend the segmented part (see the named `subdivide-bend-rail` recipe
under `bend-part` above).

```json
{
  "type": "subdivide-part",
  "partId": "rail",
  "axis": "z",
  "segments": 8
}
```

| Field | Contract |
| --- | --- |
| `partId` | Exact stored id of an existing part. Unknown is `unknown-part`; a group id reports that it is a group, not a part. A locked part is `part-locked`. |
| `axis` | Required: `"x"`, `"y"` or `"z"`, the part-local extrusion direction (other values are `invalid-axis`). |
| `segments` | Required: axial intervals per wall, a safe integer in 2..64 (`invalid-segments` otherwise). |

A capped box at 8 segments grows from 8 vertices / 6 faces to 36
vertices / 34 faces with closed incidence intact. Full replacement
counts preflight the generated-mesh caps (8192 vertices, 4096 faces,
16384 corners) and the batch expansion ledger before anything is
built; over-budget rejects with `expansion-budget-exceeded` on
`segments`. Unsupported meshes — tapered extrusions, nonplanar or
non-convex walls, triangle walls, intermediate rings, nonmanifold
edges, unreferenced vertices, cap-only or zero-extent parts — reject
with `unsupported-geometry` on `partId` and leave the document
unchanged.

### `shell-part`

Shell a planar sheet into a closed thin solid (M06). The part must be
one connected, consistently wound planar sheet of solid faces with a
single simple convex boundary cycle — a flat plate, a triangulated
panel and a quad grid all qualify; collinear boundary corners are kept.
Front faces retain their ids and objects, and one inner vertex per
original vertex is generated, offset inward (against the sheet normal)
by `thickness` and shared by every incident inner face — the surface
is duplicated by index, never offset polygon by polygon, so shared
edges cannot gap. Inner faces reverse their source loops on the inner
vertices, and rim quads bridge only the boundary edges, copying the
appearance of the face owning each rim edge (a deterministic solid
rim). Inner ids are collision-safe `${vertexId}-shell` /
`${faceId}-shell` / `${fromVertexId}-shell-${toVertexId}`. A 2×1 plate
at thickness 0.25 grows from 4 vertices / 1 face to 8 / 6 with closed
incidence (every edge on exactly two faces) and signed volume 0.5. The
change commits as one undo step reporting the part, inner vertex ids
in stored order and generated face ids (inner copies, then rim
bridges) in output order. The command is previewable (`previewBatch`).

```json
{
  "type": "shell-part",
  "partId": "plate",
  "thickness": 0.25
}
```

| Field | Contract |
| --- | --- |
| `partId` | Exact stored id of an existing part. Unknown is `unknown-part`; a group id reports that it is a group, not a part. A locked part is `part-locked`. |
| `thickness` | Required: finite, strictly positive part-local thickness (`invalid-thickness` otherwise). |

Mapped faces reject in this version, as do nonplanar sheets, sheets
with holes (more than one boundary cycle), concave boundaries,
duplicate directed edges, disconnected sheets and closed solids —
all with `unsupported-geometry` on `partId`, leaving the document
unchanged. Full replacement counts (duplicated surface plus
perimeter) preflight the generated-mesh caps (8192 vertices, 4096
faces, 16384 corners) and the batch expansion ledger before anything
is built; over-budget rejects with `expansion-budget-exceeded` on
`thickness`.

### `conform-part`

Conform one part onto a different target part along a signed
source-local axis (M07). Target triangles (stored face order, then
triangle order) are transformed through the relative world matrix
`inverse(sourceWorld) × targetWorld` into source space — each part's
full parent chain composes, so a source and a target in different
transformed groups align exactly — and every source vertex moves
along `axis × direction` to its closest nonnegative hit within
`maxDistance`, ties keeping the earliest triangle. Transverse
coordinates are verbatim; topology, face ids, UVs, paint, materials,
transforms, pivots and parents stay. The target is read-only and
may be locked; it never appears in the affected ids. The change
commits as one undo step reporting the source part, moved vertices
in mesh order and incident faces in mesh order. The command is
previewable (`previewBatch`).

```json
{
  "type": "conform-part",
  "partId": "panel",
  "targetPartId": "hull",
  "axis": "z",
  "direction": -1,
  "maxDistance": 5
}
```

| Field | Contract |
| --- | --- |
| `partId` | Exact stored id of the existing source part. Unknown is `unknown-part`; a locked source is `part-locked`. |
| `targetPartId` | Exact stored id of a different existing part. Equal to `partId` is `invalid-target`; unknown is `unknown-part` on this field. |
| `axis` | Required: source-local ray axis `x`, `y` or `z` (`invalid-axis` otherwise). |
| `direction` | Required: exactly `1` (toward positive axis) or `-1` (`invalid-direction` otherwise; the schema integer bound admits 0, rejected at runtime). |
| `maxDistance` | Required: finite, strictly positive reach in source-local units (`invalid-max-distance` otherwise). The nearest hit wins; a nearest hit beyond it rejects. |

Singular source or target world transforms reject
`singular-transform` on the offending field. Search work (source
vertices × target triangles) preflights the cumulative 32768
modifier-work cap before any ray runs (`expansion-budget-exceeded`
on `targetPartId`). Any vertex with no hit, or whose nearest hit
lies beyond `maxDistance`, rejects `no-hit` on `targetPartId`
leaving positions and paint untouched. A result collapsing or
inverting a face rejects `collapsed-geometry` on `maxDistance`.

### `bridge-loops`

Bridge two open boundary loops within one part (M08). `loopA` and
`loopB` are ordered vertex-id cycles paired index-wise
(`loopA[i]` stitches to `loopB[i]`) and traversed in opposite
boundary senses: one loop follows the directed walks of its
adjacent faces, the other opposes them. Strips then walk every
boundary edge opposite its existing face, so adjacent winding
never flips. Existing faces, vertices and paint are preserved
verbatim; solid bridge faces are appended — planar strips stay
quads, warped strips split along the first-to-third diagonal
(corners 0–2, the S01 rule). Ids are
`${loopA[i]}-bridge-${loopB[i]}` (split second triangles
`${base}-b`). One undo step reports the part and bridge faces.
The command is previewable (`previewBatch`).

```json
{
  "type": "bridge-loops",
  "partId": "tube",
  "loopA": ["a0", "a1", "a2", "a3"],
  "loopB": ["b0", "b1", "b2", "b3"]
}
```

| Field | Contract |
| --- | --- |
| `partId` | Exact stored id of the existing part. Unknown is `unknown-part`; a group id reports that it is a group, not a part. A locked part is `part-locked`. |
| `loopA` | Required: 3–32 distinct stored vertex ids on the part forming an open boundary cycle (`invalid-vertex-ids` at shape validation). |
| `loopB` | Required: same contract, equal in length to `loopA` and disjoint from it, traversed in the opposite boundary sense. |
| `baseColor` | Optional solid RGBA for the new faces; omitted inherits the face owning the first `loopA` edge. |

Every loop edge must be an open boundary edge incident to exactly
one face and every loop vertex must touch exactly two boundary
edges: closed loops, occupied stitch edges, nonmanifold input and
pinch vertices reject `unsupported-geometry` on the loop field, as
do same-sense traversals (reverse one loop). Coincident corners
and collapsed or reversed strips reject `collapsed-geometry`.
Replacement counts preflight the generated-mesh caps and the batch
ledger (`expansion-budget-exceeded` on `loopA`).

### `pull-face`

Pull one face along its outward normal, through the same
`pullFaceWithUvs` kernel as the editor's face pull (explicit pull only, no
neighbouring auto-join). The cap keeps its id, base colour, texture, slot
and UVs, so its paint stays fixed while the face moves; each perimeter edge
gains a new outward-wound side quad with its own allocated paint region,
and the original corners stay in place for neighbouring faces. Discover
face ids through a `part-topology` faces query before sending this command.

```json
{
  "type": "pull-face",
  "partId": "part-wall",
  "faceId": "face-wall-front",
  "distance": 0.5
}
```

| Field | Contract |
| --- | --- |
| `partId` | Exact stored id of an existing part. Unknown is `unknown-part`; a group id reports that it is a group, not a part. A locked part is `part-locked`. |
| `faceId` | Exact stored id of a face on that part in the working document. Unknown is `unknown-face`; a face owned by another part rejects with a distinct `unknown-vertex`-style message on `faceId`, and a face removed by an earlier command in the batch rejects as unknown. |
| `distance` | Finite nonzero part-local distance along the outward normal. Zero or non-finite is `invalid-distance` at validation; a negative value is `invalid-distance` at planning (the kernel requires a positive distance). |

A face with fewer than three corners or a degenerate normal rejects with
`unsupported-geometry` on `faceId`. If allocating paint for the new sides
fails, the whole batch rejects with `paint-allocation-failed` on `faceId`
and publishes nothing (no partially pulled geometry). A changed pull
reports the part, the cap face id, the new side face ids, the new cap
vertex ids, and any touched texture ids.

### `inset-face`

Inset one face at the editor's fixed scale (`INSET_FACE_SCALE`, 0.75),
through the same paint-preserving `insetFaceWithPaint` kernel as the
editor's Inset Face action. The centre keeps the requested face id: for a
shared-atlas mapped face it keeps its texture, slot and paint with UVs
cropped by the same factor, and each border quad receives its own
allocated paint region sampled from the original mapping. An unmapped
face is remapped by allocation. The original outer corners stay for
neighbouring faces.

```json
{ "type": "inset-face", "partId": "part-wall", "faceId": "face-wall-front" }
```

| Field | Contract |
| --- | --- |
| `partId` | Exact stored id of an existing part. Unknown is `unknown-part`; a group id reports that it is a group, not a part. A locked part is `part-locked`. |
| `faceId` | Exact stored id of a face on that part in the working document. Unknown is `unknown-face`; a face owned by another part rejects with a distinct message on `faceId`, and a face removed by an earlier command in the batch rejects as unknown. |

Non-convex, nonplanar or degenerate faces, and mappings the helper cannot
preserve (legacy per-part pages, imported textures, a missing texture, or
UVs leaving their atlas slot) reject with `unsupported-geometry` on
`faceId`. A full atlas or any allocation failure rejects with
`paint-allocation-failed` on `faceId` and publishes nothing. A changed
inset reports the part, `affected.faceIds` with the centre id first
followed by the border ids in loop order, the centre vertex ids, and any
touched texture ids — so the centre id can be consumed directly by a
later `pull-face` revision.

### `align-parts`

Align 2-64 parts so each world-bounds centre coordinate on one world axis
matches an explicit anchor part's, through the same `alignPartsToAnchor`
kernel as the editor's Align action. Only that one world coordinate
moves (converted through each part's parent chain, so rotated or
non-uniformly scaled parents translate exactly); the other two world
coordinates, rotations, scales, pivots and the anchor record are
preserved. Discover part ids by inspection before sending this command.

```json
{
  "type": "align-parts",
  "partIds": ["wheel-0", "wheel-1", "wheel-2", "wheel-3"],
  "anchorId": "wheel-0",
  "axis": "y"
}
```

| Field | Contract |
| --- | --- |
| `partIds` | 2-64 distinct stored part ids, including the anchor. Fewer, more, malformed or duplicate lists are `invalid-part-ids`. Unknown entries are `unknown-part` on `partIds[i]`; a group id reports that it is a group, not a part. |
| `anchorId` | Exact stored id of the anchor part. It must be one of `partIds`; otherwise `invalid-part-ids` on `anchorId` at planning. The anchor never moves and is never reported as affected. |
| `axis` | World axis to match: `x`, `y` or `z`. Anything else is `invalid-axis`. |

Every listed part — anchor included — must be editable, mirroring the
editor align action: locked parts reject with `part-locked` and hidden
parts with `part-hidden` on `partIds[i]`. Keyed parts align at rest like
`transform-part` (animation tracks are preserved). A non-anchor part
under a singular parent transform rejects with `singular-parent` on
`partIds[i]`. Vertex-less parts contribute no bounds and are skipped,
following the kernel. Aligning an already-aligned set is a no-op. A
changed alignment reports only the moved part ids.

### `set-dimensions`

Set exact part-local lengths on one or more axes by adjusting only the
part's local scale. A length on an axis is defined as:

```
length(axis) = (local mesh extent on axis) × |local scale on axis|
```

measured from the part's own mesh vertices **before ancestor transforms**
— a scaled or rotated parent group therefore does not enter the
definition, and the resulting world length may differ. The new scale is
`scale × (target / currentLength)`, so the scale sign is preserved
(mirroring keeps its sign), and position, rotation, pivot and mesh
(including UVs) are untouched. Unspecified axes keep their scale.

```json
{
  "type": "set-dimensions",
  "partId": "wheel-0",
  "dimensions": { "x": 0.5, "y": 2, "z": 2 }
}
```

| Field | Contract |
| --- | --- |
| `partId` | Exact stored id of an existing part. Unknown is `unknown-part`; a group id reports that it is a group, not a part. A locked part is `part-locked`. |
| `dimensions` | Exact record with at least one of `x`, `y`, `z` and no other keys. Each present length must be finite and positive; empty, malformed or non-positive records are `invalid-dimensions`, unknown keys are `unknown-field`. |

A requested axis with zero local extent (including a vertex-less mesh)
rejects with `zero-extent` on `dimensions.<axis>`. The required factor
must reuse the `resize-part` protections: finite and within
`0.001`-`1000`, producing a finite nonzero scale, otherwise
`invalid-factor` on `dimensions.<axis>`. Setting an already-exact length
is a no-op. A changed set reports only the part.

### `set-face-shading`

Set or clear the authored smooth-shading flag on faces of one part, through
the same operation as the editor's shading controls. Sidedness, paint, loops
and UVs are preserved; clearing removes the flag entirely.

```json
{
  "type": "set-face-shading",
  "partId": "part-box",
  "smoothShading": true,
  "faceIds": ["face-box-front", "face-box-side"]
}
```

| Field | Contract |
| --- | --- |
| `partId` | Exact stored id of an existing part. Unknown is `unknown-part`; locked is `part-locked`, hidden is `part-hidden`. |
| `smoothShading` | JSON boolean; anything else is `invalid-smooth-shading`. |
| `faceIds` | Optional nonempty list of known unique face ids on the part. Omission selects every face on the part. An empty, malformed or duplicate list is `invalid-face-ids`; an unknown or foreign face is `unknown-face` on `faceIds[i]`. A part with no faces rejects with `invalid-face-ids` when the list is omitted. |

Only faces whose flag actually changed are reported in `faceIds`; when every
selected face already carries the requested flag the command is a no-op.

### `cut-face`

Cut one planar convex four-corner face along a segment joining points at the
same fraction on two opposite edges, through the same operation as the
editor's Cut Face action. Neighbouring loops that walk a cut edge gain the
same new vertex with their own affine UV, and both children keep the source
texture binding with cropped UV polygons. Cutting a two-sided panel stamps
explicit two-sided intent on both children. The child containing the
original first corner keeps the source face id; the other child's id and the
two new vertex ids are reported, never guessed.

```json
{
  "type": "cut-face",
  "partId": "part-sign",
  "faceId": "face-sign-front",
  "direction": 0,
  "fraction": 0.5
}
```

| Field | Contract |
| --- | --- |
| `partId` | Exact stored id of an existing part. Unknown is `unknown-part`; locked is `part-locked`, hidden is `part-hidden`. |
| `faceId` | Exact stored id of a face on that part. Unknown or foreign is `unknown-face`. |
| `direction` | `0` joins loop edges 0 and 2; `1` joins edges 1 and 3. Anything else is `invalid-cut-direction`. |
| `fraction` | Finite number in the inclusive `0.05`-`0.95` range; outside it is `invalid-cut-fraction`. |

Ineligible topology or geometry (non-quad, concave, nonplanar, or not a
closed mesh / two-sided panel) rejects with `ineligible-cut` on `faceId`; a
non-affine or otherwise unsupported paint mapping rejects with
`unsupported-paint-mapping`. A changed cut reports the part, the retained
face, the new face, conforming neighbour faces, and both new vertex ids.

### `bevel-edge`

Bevel one eligible convex edge of a closed, consistently wound mesh, through
the same operation as the editor's Bevel Edge action. Retained incident and
end faces keep their affine paint; the new strip faces receive fresh atlas
paint regions allocated in the candidate. The whole batch is discarded when
the width, topology, paint map or allocation fails. The two bevel endpoints
are retired by the trim and are not reported as affected vertices.

```json
{
  "type": "bevel-edge",
  "partId": "part-box",
  "vertexIds": ["vertex-box-top-front-left", "vertex-box-top-front-right"],
  "width": 0.1,
  "segments": 2
}
```

| Field | Contract |
| --- | --- |
| `partId` | Exact stored id of an existing part. Unknown is `unknown-part`; locked is `part-locked`, hidden is `part-hidden`. |
| `vertexIds` | Exactly two distinct stored vertex ids on the part forming one edge. Malformed pair is `invalid-vertex-pair`; unknown endpoint is `unknown-vertex`; no shared edge is `unknown-edge`. |
| `width` | Finite positive part-local setback. Zero, negative or non-finite is `invalid-bevel-width`; a width that does not fit rejects with `ineligible-bevel` on `width`. |
| `segments` | `1`, `2` or `3`; anything else is `invalid-segments`. |

Other ineligible topology or geometry rejects with `ineligible-bevel` on
`vertexIds`; a non-affine paint mapping rejects with
`unsupported-paint-mapping`; strip allocation failure rejects with
`paint-allocation-failed`. A changed bevel reports the part, the retained
incident and end faces, the new strip faces, the changed texture records,
and every newly allocated profile vertex id.

### `transform-parts`

Apply one world-space delta to two or more explicit parts about their
combined world-bounds centre, the same centre the shared viewport gizmo
uses, through the editor's shared move/transform planners. Members may sit
under different parents; each keeps its parent, pivot, mesh and clips. With
centre `c` and translation `t`, the delta is `T(c + t) * R * S * T(-c)`.
A translation-only delta uses the move planner and preserves each part's
rotation and signed scale exactly. At least one delta field is required.

```json
{
  "type": "transform-parts",
  "partIds": ["part-seat-base", "part-seat-back"],
  "translation": { "x": 0.5, "y": 0, "z": -1 },
  "rotation": { "x": 0, "y": 0.7071067811865476, "z": 0, "w": 0.7071067811865476 },
  "scale": { "x": 1.5, "y": 1, "z": 1 }
}
```

| Field | Contract |
| --- | --- |
| `partIds` | Unique list of at least two stored part ids. A short, malformed or duplicate list is `invalid-part-ids`; an unknown member (or a group id) is `unknown-part` on `partIds[i]`. |
| `translation` | Optional world-space translation delta `{ x, y, z }` with finite components. Defaults to zero. |
| `rotation` | Optional world-space `{ x, y, z, w }` quaternion delta with finite components and non-zero length; non-unit input is normalized. Defaults to identity. |
| `scale` | Optional positive world-space scale multipliers `{ x, y, z }`. Defaults to unit scale. |
| (at least one) | Omitting `translation`, `rotation` and `scale` is `invalid-transform`. |

Locked members reject with `part-locked` and hidden members with
`part-hidden` on `partIds[i]`, mirroring the shared gizmo. A singular delta
or a result that would need shear for any member rejects the whole batch
with `transform-not-representable` (on `partIds`, or on the offending
`partIds[i]`) and publishes nothing. Keyed parts follow the rest-transform
rules used by `transform-part`: their rest pose moves and existing clips
are preserved. An identity delta is a no-op. Changed members are reported
in `partIds`.

### `group-parts`

Group two or more sibling parts under a new caller-supplied group through
the editor's sibling-group operation. The new group keeps an identity local
matrix with its saved pivot at the group centre, so every child keeps its
local transform, world placement, pivot and animation tracks. The caller
chooses `groupId` so later commands in the same batch can reference the new
group.

```json
{
  "type": "group-parts",
  "partIds": ["part-seat-base", "part-seat-back"],
  "groupId": "group-seat",
  "name": "Seat"
}
```

| Field | Contract |
| --- | --- |
| `partIds` | Unique list of at least two stored sibling part ids. A short, malformed or duplicate list is `invalid-part-ids`; an unknown member (or a group id) is `unknown-part` on `partIds[i]`; members under different parents are `not-siblings` on the first mismatching `partIds[i]`. |
| `groupId` | New stable id, unique across every part and group. A collision is `duplicate-id` on `groupId`. |
| `name` | Nonblank display name of at most 120 Unicode code points. |

Locked members reject with `part-locked` on `partIds[i]`. The result
reports the regrouped parts in `partIds`, the new group in `groupIds`, and
the previous parent group too when it is not the scene root.

### `weld-parts`

Fuse two or more closed sibling solids into one destination part through the
editor's cancellable Weld worker (solid union, exterior reconstruction and
paint transfer/bake — the same pipeline as the interactive Weld action). The
destination keeps its id, local transform, pivot and parent; every other
input is consumed. The rebuilt exterior is always flat and single-sided, even
when a source face was authored smooth or two-sided. Compatible paint
transfers directly; mixed surfaces are baked onto a new sheet owned by the
destination, and textures a surviving face still references keep their bytes
under the destination owner. Ancestor-group animation remains available to
the welded part; directly keyed inputs are rejected.

```json
{
  "type": "weld-parts",
  "partIds": ["part-seat-base", "part-seat-back"],
  "destinationId": "part-seat-base"
}
```

| Field | Contract |
| --- | --- |
| `partIds` | Unique list of at least two stored sibling part ids. A short, malformed or duplicate list is `invalid-part-ids`; an unknown member (or a group id) is `unknown-part` on `partIds[i]`; members under different parents are `not-siblings` on the first mismatching `partIds[i]`. |
| `destinationId` | One of `partIds`, preserved as the welded part. A destination outside the list is `invalid-destination`. |

Locked members reject with `part-locked` and hidden members with
`part-hidden` on `partIds[i]`; directly keyed members reject with
`keyed-target`. Unsupported solids, disconnected or contact-only exteriors
and surface-mapping failures are `ineligible-weld`; bake allocation failures
are `paint-allocation-failed`; worker or kernel failures are `weld-failed`;
aborts are `weld-cancelled`; deadline or worker-timeout expiry is
`weld-timeout`. Every failure publishes nothing.

`weld-parts` needs the asynchronous desktop execution path: the batch is
planned in order on an immutable candidate, the worker union is awaited, and
the request grant, project generation, remaining deadline, revision and
lock/visibility state are rechecked synchronously immediately before the
single commit (one undo step for a mixed batch; later commands may reference
the destination id). The synchronous live API and the browser bridge reject
a Weld batch with `weld-async-required` instead of running it inline. If the
response is lost after a commit, the existing unknown-outcome recovery
applies: inspect the scene fully before editing again — never blindly retry.
The result reports the destination and consumed parts in `partIds`, the new
exterior faces in `faceIds`, the new vertices in `vertexIds`, the source
parent group in `groupIds` when it is not the scene root, and every changed
texture in `textureIds`.

### `linear-array`

Repeat one part along a parent-local offset as a bounded row of independent
editable copies — the declarative replacement for authoring dozens of
`duplicate-part` commands. Step `k` sits at the source position plus
`k * offset`. `count` is the total number of steps: with `includeSource`
true (the default) step 0 is the existing source part, which keeps its id
and is not recreated, and steps `1..count-1` are new copies, so `count: 1`
is a no-op. With `includeSource: false` the source is not counted and
steps `1..count` are new copies. A zero `offset` is legal and stacks the
copies exactly on the source. The whole array is one command in the
64-command envelope and commits as one undo step.

```json
{
  "type": "linear-array",
  "partId": "part-tile",
  "offset": { "x": 1.5, "y": 0, "z": 0 },
  "count": 80,
  "idPrefix": "tile-row"
}
```

| Field | Contract |
| --- | --- |
| `partId` | Exact stored id of an existing part (or one created earlier in the batch). Unknown is `unknown-part` on `partId`; a group id is rejected the same way. A source deleted by an earlier command in the batch is unknown. |
| `offset` | Required exact `{ x, y, z }` with finite components, added once per step in the source parent's space. Malformed or non-finite values are `invalid-transform` on `offset`; a stepped position that overflows to non-finite is the same code on `offset`. Zero is allowed. |
| `count` | Required total steps, a safe integer from 1 to 256. Any other value is `invalid-count` on `count`. |
| `idPrefix` | Required stable id base. Step `k` is created with id `${idPrefix}-${k}` (prefix `tile-row`, step 2 → `tile-row-2`); the prefix itself is never created. A malformed prefix is `invalid-id`; a prefix whose generated ids would exceed 128 characters is also `invalid-id` on `idPrefix`. A generated id already used by a part or group — including one created earlier in the batch — is `duplicate-id` on `idPrefix`. |
| `includeSource` | Optional JSON boolean, default `true`. A non-boolean is `invalid-source-inclusion` on `includeSource`. |

Copies follow `duplicate-part` semantics exactly: fresh part, vertex, face
and texture ids; owned and referenced imported textures copied by value;
atlas-mapped faces allocated fresh project-wide slots with the source
pixels carried over and UVs translated by the same offset, so repainting
one copy never changes the source or a sibling copy. Copies keep the
source parent, rotation, scale and pivot, start without animation tracks,
and are named `${source name} ${k}`. Unlike `duplicate-part`, a locked
source or a locked ancestor group rejects with `part-locked` on `partId`
before anything is created.

Generation is preflighted against the shared expansion budgets before the
first copy is created: faces generated by this command against the
per-command cap (4,096), and generated parts (512), faces (8,192) and work
— parts + faces + vertices (32,768) — summed across the whole batch,
ordinary `add-part`/`duplicate-part` commands included, against the
per-batch caps. Over-budget input rejects with
`expansion-budget-exceeded` on `count` and publishes nothing: the
document, revision and undo history are unchanged, exactly as for any
rejected batch. Atlas allocation or copy failures are
`paint-allocation-failed` or `copy-failed` on `idPrefix` and likewise
roll the whole batch back. The result reports every created part and face
in step order and every added or modified texture; with
`includeCompactResult: true` the compact block counts the row exactly
while its id lists stay bounded and flag truncation.

### `radial-array`

Repeat one part around a parent-local axis through an explicit pivot as a
bounded circular arrangement of independent editable copies — the
declarative replacement for authoring a ring of `duplicate-part` commands.
Step `k` sits at `pivot + axisRotation(phaseDegrees + k * stepAngle) *
(source position - pivot)`, computed in the source parent's space (copies
keep the source parent, scale and pivot). `count` and `includeSource` mean
exactly what they mean for `linear-array`: by default step 0 is the
existing source — never moved, not even by `phaseDegrees` — steps
`1..count-1` are new copies, and `count: 1` is a no-op; with
`includeSource: false` the source is not counted and steps `1..count` are
new copies. The endpoint divisor uses the total step count (`count` with
the source included, `count + 1` without it, since the uncounted source
slot still occupies the circle):

- **Complete circle** (`|sweepDegrees| == 360`): `stepAngle` is the sweep
  divided by the total step count, so the last copy stops one step short
  of the seam and no two items share a position — a 16-panel ring at
  22.5° steps has 16 distinct positions and no duplicated endpoint.
- **Partial arc** (`|sweepDegrees| < 360`): `stepAngle` is the sweep
  divided by total steps minus one, so both endpoints are inclusive and
  the last copy lands exactly on the sweep angle.

`phaseDegrees` (default `0`) is added to every copy step angle; a zero
sweep stacks every copy at the phase angle, and a source sitting on the
pivot (radius zero) stacks every copy at the pivot while rotation
alignment still applies. The whole array is one command in the 64-command
envelope and commits as one undo step.

```json
{
  "type": "radial-array",
  "partId": "part-panel",
  "axis": "y",
  "pivot": { "x": 0, "y": 0, "z": 0 },
  "sweepDegrees": 360,
  "count": 16,
  "idPrefix": "panel-ring"
}
```

| Field | Contract |
| --- | --- |
| `partId` | Exact stored id of an existing part (or one created earlier in the batch). Unknown is `unknown-part` on `partId`; a group id is rejected the same way. A source deleted by an earlier command in the batch is unknown. |
| `axis` | Required parent-local rotation axis: one of `"x"`, `"y"`, `"z"`. Anything else is `invalid-axis` on `axis`. |
| `pivot` | Required exact `{ x, y, z }` with finite components: the parent-local centre of rotation. Malformed or non-finite values are `invalid-transform` on `pivot`; a computed copy position or rotation that overflows to non-finite is the same code on `pivot`. |
| `sweepDegrees` | Required signed total sweep in degrees, finite with absolute value at most 360. Values beyond ±360, and non-finite or non-number values, are `invalid-sweep` on `sweepDegrees`. Negative sweeps mirror the angles. `±360` is a seam-free complete circle; smaller magnitudes are endpoint-inclusive partial arcs. |
| `count` | Required total steps, a safe integer from 1 to 256. Any other value is `invalid-count` on `count`. |
| `idPrefix` | Required stable id base. Step `k` is created with id `${idPrefix}-${k}`; the prefix itself is never created. A malformed prefix, or generated ids over 128 characters, is `invalid-id` on `idPrefix`. A generated id already used by a part or group — including one created earlier in the batch — is `duplicate-id` on `idPrefix`. |
| `phaseDegrees` | Optional finite initial angle offset in degrees, added to every copy step angle (default `0`). A non-finite or non-number value is `invalid-phase` on `phaseDegrees`. The included source is never moved. |
| `alignRotation` | Optional JSON boolean, default `true`: copy rotation is `axisRotation(stepAngle) * sourceRotation` so copies face along the circle. `false` keeps the source rotation verbatim. A non-boolean is `invalid-rotation-alignment` on `alignRotation`. |
| `includeSource` | Optional JSON boolean, default `true`. A non-boolean is `invalid-source-inclusion` on `includeSource`. |

Copies follow `duplicate-part` semantics exactly: fresh part, vertex, face
and texture ids; owned and referenced imported textures copied by value;
atlas-mapped faces allocated fresh project-wide slots with the source
pixels carried over and UVs translated by the same offset, so repainting
one copy never changes the source or a sibling copy. Copies keep the
source parent, scale and pivot, start without animation tracks, and are
named `${source name} ${k}`. Unlike `duplicate-part`, a locked source or a
locked ancestor group rejects with `part-locked` on `partId` before
anything is created.

Generation is preflighted against the shared expansion budgets — the same
ledger as `linear-array`, summed across the whole batch — before the first
copy is created: faces generated by this command against the per-command
cap (4,096), and generated parts (512), faces (8,192) and work (32,768)
against the per-batch caps. Over-budget input rejects with
`expansion-budget-exceeded` on `count` and publishes nothing, exactly as
for any rejected batch. Atlas allocation or copy failures are
`paint-allocation-failed` or `copy-failed` on `idPrefix` and likewise roll
the whole batch back.

### `mirror-group`

Duplicate a whole group subtree as an editable mirrored hierarchy — the
declarative replacement for mirroring every part and subgroup by hand. The
**mirror plane is the named axis plane through the origin of the source root
group's parent space**: a point expressed in that parent space maps to itself
with its `axis` coordinate negated, whatever transforms sit above the parent
(the same parent-origin convention as `duplicate-part` with `mirrorAxis`,
applied once at the subtree root rather than per part). The mirrored root
group is parented under that same parent, and every descendant group and part
keeps its place in the hierarchy under remapped ids. Each copied node's local
transform is conjugated by the reflection — position and pivot reflected,
scale kept, rotation replaced by `R * rotation * R⁻¹` — and each copied part's
mesh vertices reduce to the local reflection, with face loops reversed
together with their UVs so winding stays outward and paint stays paired to
its corners. The result is exact at any nesting depth: for every descendant
part, its world origin and every mesh vertex land on the reflection of the
source point in the root parent space, including through rotated and
non-uniformly scaled ancestors inside the subtree. The whole mirror is one
command in the 64-command envelope and commits as one undo step.

```json
{
  "type": "mirror-group",
  "groupId": "group-wing",
  "axis": "x",
  "idPrefix": "mir"
}
```

| Field | Contract |
| --- | --- |
| `groupId` | Exact stored id of an existing group (or one created earlier in the batch). Unknown is `unknown-group` on `groupId`; a part id is rejected the same way with an “is a part, not a group” message. |
| `axis` | Required mirror-plane axis in the source root's parent space: one of `"x"`, `"y"`, `"z"`. Anything else is `invalid-axis` on `axis`. |
| `idPrefix` | Required stable id base. Every mirrored node is created with id `${idPrefix}-${sourceId}` (for example source `wing` with prefix `mir` becomes `mir-wing`); the prefix itself is never created. A generated id already used by a part or group — including one created earlier in the batch, or a duplicate inside the generated set — is `duplicate-id` on `idPrefix`, preflighted before any copy. A generated id over 128 characters is `invalid-id` on `idPrefix`. |
| `name` | Optional display name for the mirrored root group only; defaults to `${source root name} mirror`. Every other mirrored group and part is named `${source name} mirror`. |

Copied parts follow `mirror-part` semantics exactly: fresh part, vertex, face
and texture ids; owned and referenced imported textures copied by value;
atlas-mapped faces allocated fresh project-wide slots with the source pixels
carried over and UVs translated by the same offset, so repainting one side
never changes the other. Copied parts keep their (reflected) pivot and scale,
start without animation tracks, and sit under the remapped parent groups.
An **empty group mirrors to a single empty mirrored group** under the same
parent (no parts are generated, so no budget is consumed).

Three subtree policies reject explicitly with the document unchanged — keys
and rig membership are never copied, dropped or partially mirrored:

- any locked node in the subtree (the root, a descendant group or part) or a
  locked ancestor of the source root rejects with `part-locked` on `groupId`;
- any part or group in the subtree with authored keys in any clip rejects
  with `keyed-subtree` on `groupId` (the message names the node and clip);
- any Shared Rig control in the subtree rejects with
  `mirror-group-rig-member` on `groupId` (the message names the binding).

Non-finite node transforms and zero part scales reject with
`invalid-transform` on `groupId`. Generation is preflighted against the
shared expansion budgets — the same ledger as the array commands, summed over
the whole subtree and across the batch — before anything is created:
subtree faces against the per-command cap (4,096), and generated parts
(512), faces (8,192) and work (32,768) against the per-batch caps.
Over-budget input rejects with `expansion-budget-exceeded` on `groupId` and
publishes nothing, exactly as for any rejected batch. Atlas allocation or
copy failures are `paint-allocation-failed` on `idPrefix` or `copy-failed`
on `groupId` and likewise roll the whole batch back. The result reports
every created group and part (in remap order: root group first, then
descendant groups depth-first, then parts in document order) and every
created face.

### `scatter-parts`

Scatter independent editable copies of one part at deterministic seeded
positions inside parent-local bounds — the declarative replacement for
authoring a star or debris field placement by placement. It is
**copies-only**: unlike the arrays there is no `includeSource`; `count`
is the number of *new* copies (ids `${idPrefix}-${k}`, `k = 1..count`),
the source is untouched and uncounted, and copies are parented exactly
like the source in its parent space (where `bounds` and `exclusions`
are expressed). The whole scatter is one command in the 64-command
envelope and commits as one undo step.

```json
{
  "type": "scatter-parts",
  "partId": "part-shard",
  "idPrefix": "debris-field",
  "seed": 7,
  "bounds": {
    "min": { "x": -20, "y": -20, "z": -20 },
    "max": { "x": 20, "y": 20, "z": 20 }
  },
  "count": 80,
  "rotationDegrees": { "min": 0, "max": 360 },
  "scaleRange": { "min": 0.5, "max": 1.5 },
  "exclusions": [
    { "min": { "x": -5, "y": -5, "z": -5 }, "max": { "x": 5, "y": 5, "z": 5 } }
  ]
}
```

The example above recreates an 80-fragment field with a clear central
region (the exclusion box is the box approximation of a central sphere)
from one request and the same seed.

| Field | Contract |
| --- | --- |
| `partId` | Exact stored id of an existing part (or one created earlier in the batch). Unknown is `unknown-part` on `partId`; a group id is rejected the same way. A source deleted by an earlier command in the batch is unknown. A locked source or ancestor group is `part-locked` on `partId`. |
| `idPrefix` | Required stable id base. Copy `k` is created with id `${idPrefix}-${k}`; the prefix itself is never created. A malformed prefix, or generated ids over 128 characters, is `invalid-id` on `idPrefix`. A generated id already used by a part or group — including one created earlier in the batch — is `duplicate-id` on `idPrefix`. |
| `seed` | Required unsigned 32-bit mulberry32 seed: a safe integer from 0 to 4,294,967,295. Anything else is `invalid-seed` on `seed`. |
| `bounds` | Required parent-local `{ min, max }` box of exact `{ x, y, z }` records. Copy origins are sampled componentwise in the inclusive range per axis (`min = max` is legal). Malformed, non-finite or `min > max` boxes are `invalid-bounds` on `bounds`. |
| `count` | Required number of new copies, a safe integer from 1 to 256. Any other value is `invalid-count` on `count`. |
| `rotationDegrees` | Optional inclusive `{ min, max }` angle range in degrees, finite with both ends within −360..360; defaults to `{ min: 0, max: 360 }` (full random orientation). Malformed, non-finite, inverted or out-of-window ranges are `invalid-rotation-range` on `rotationDegrees`. |
| `scaleRange` | Optional inclusive `{ min, max }` uniform-scale range, finite with `0 < min <= max`; defaults to `{ min: 1, max: 1 }` (source scale verbatim). Anything else is `invalid-scale-range` on `scaleRange`. |
| `exclusions` | Optional list of at most 32 parent-local `{ min, max }` boxes, validated like `bounds` (`invalid-bounds` on `exclusions` / `exclusions[i]`). Defaults to none. |

**Determinism (the sampling contract).** Placement is a pure function
of the seed and the command shape, produced by a **mulberry32** PRNG:
integer ops only (`Math.imul`, `>>>0`), never `Math.random`, so the
stream is identical across runs and platforms. Each unit sample is
`nextUint32() / 4294967295` in [0, 1], mapped inclusively into its
range (`min + u * (max − min)`) and clamped, so both range ends are
reachable and rounding never escapes the range. Per attempt the stream
draws, in this fixed order:

1. position `x`, `y`, `z` — the sampled copy origin (parent-local);
2. if the origin is inside any exclusion (boundary inclusive) the
   attempt is discarded after exactly those three draws and resampled;
3. otherwise a rotation axis triple (components `2u − 1`, normalized; a
   triple with squared norm below 1e-12 is discarded and redrawn);
4. the rotation angle from `rotationDegrees`;
5. the uniform scale scalar from `scaleRange`.

Steps 3–5 are drawn on every accepted attempt even when a range is
omitted (defaults above) or degenerate, so the stream depends only on
the seed and the attempt sequence. Copy rotation is
`axisRotation(angle) * sourceRotation`, normalized (angle 0 keeps the
source rotation); copy scale is the sampled scalar times the source
scale on every axis. Overlaps between copies are not checked —
placement is point sampling of origins, with no volume. The same seed
and command against the same document reproduce identical ids,
positions, rotations and scales; a different seed produces a different
stream.

Attempts are bounded at 100 position samples per copy and 4,096 per
command. All placements are computed before any copy is created: if
`count` copies cannot be placed within the caps (for example an
exclusion covering the whole bounds) the whole command rejects with
`scatter-placement-failed` on `count` and publishes nothing — document,
revision and undo history untouched. A computed position, rotation or
scale that overflows to non-finite rejects with `invalid-transform`
on `bounds`, `rotationDegrees` or `scaleRange` respectively, likewise
before any copy exists.

Copies follow `duplicate-part` semantics exactly: fresh part, vertex,
face and texture ids; owned and referenced imported textures copied by
value; atlas-mapped faces allocated fresh project-wide slots with the
source pixels carried over, so repainting one copy never changes the
source or a sibling. Copies keep the source parent and pivot, start
without animation tracks, and are named `${source name} ${k}`.
Generation is preflighted against the shared expansion budgets — the
same ledger as the arrays, summed across the whole batch — before the
first copy is created: faces against the per-command cap (4,096), and
generated parts (512), faces (8,192) and work (32,768) against the
per-batch caps. Over-budget input rejects with
`expansion-budget-exceeded` on `count` and publishes nothing. Atlas
allocation or copy failures are `paint-allocation-failed` or
`copy-failed` on `idPrefix` and likewise roll the whole batch back.

### `create-arc`

Create one editable open tubular arc — a circular tube swept along an
arc — as a single part, instead of a chain of overlapping primitives.
Placement follows `add-part` exactly: `position` is required and
`rotation` (identity), `scale` (unit), `name` (`Arc`), `baseColor` and
`parentGroupId` are optional, and the part id is the deterministic
add-part id for kind `arc` (`part-arc-r{baseRevision}-{index}`,
collision-suffixed deterministically) unless an optional caller-chosen
`partId` is supplied (D01, see `add-mesh`). Vertex ids are
`${partId}-vertex-ring-{i}-{j}` plus cap centres
`${partId}-vertex-cap-start` / `-vertex-cap-end`; face ids are
`${partId}-face-side-{i}-{j}` plus cap fans
`${partId}-face-cap-start-{j}` / `-face-cap-end-{j}`.

```json
{
  "type": "create-arc",
  "position": { "x": 0, "y": 0, "z": 0 },
  "radius": 2,
  "tubeRadius": 0.5,
  "spanDegrees": 270,
  "arcSegments": 6,
  "tubeSegments": 8,
  "caps": true
}
```

| Field | Contract |
| --- | --- |
| `position` | Required parent-local pivot, a strict finite `{ x, y, z }` vec3 (as `add-part`). |
| `rotation` / `scale` / `name` / `baseColor` / `parentGroupId` | Optional, exactly as `add-part` (rotation defaults to identity, scale to unit, name to `Arc`; a non-null parent must name an existing group). |
| `radius` | Required centreline radius from the +Y axis: finite and > 0, otherwise `invalid-arc-radius` on `radius`. |
| `tubeRadius` | Required cross-section radius: finite, > 0 and strictly less than `radius`. At or past `radius` the tube hole closes and the swept ring self-intersects: `invalid-arc-tube-radius` on `tubeRadius`. |
| `spanDegrees` | Required signed sweep: finite, non-zero, \|span\| ≤ 360, otherwise `invalid-arc-span` on `spanDegrees`. Angle 0 is +X and increasing angle goes toward +Z in the XZ plane about +Y; negative spans sweep the other way. \|span\| = 360 is a complete loop. |
| `arcSegments` | Required arc intervals: a safe integer from 1 to 256, otherwise `invalid-segments` on `arcSegments`. |
| `tubeSegments` | Required cross-section sides: a safe integer from 3 (triangle) to 64, otherwise `invalid-segments` on `tubeSegments`. Index 0 is the outermost (radial) point. |
| `caps` | Optional fan caps at each open end of a partial arc: a centre vertex on the centreline plus one triangle per cross-section edge. Defaults to `true`; `false` leaves open ends (holes). Ignored for a complete ±360 loop (no open ends, no cap vertices/faces). Non-boolean is `invalid-arc-caps` on `caps`. |
| `smoothShading` | Optional: when true, side quads are tagged smooth and cap fans stay flat (the cylinder convention, stored per face as the authored smooth flag). Defaults to flat. Non-boolean is `invalid-smooth-shading` on `smoothShading`. |

**Geometry.** Ring `i` sits at angle `spanDegrees * i / arcSegments`
with centre on `radius` (`radius * (cos θ, 0, sin θ)`); a partial arc
has `arcSegments + 1` rings including both endpoints (270° ends at
`(0, 0, -radius)`). Cross-section vertex `j` sits at
`centre + tubeRadius * (cos φj * radial + sin φj * +Y)`,
`φj = 2πj / tubeSegments`, `radial = (cos θ, 0, sin θ)` — the
cross-section lies in the radial/+Y plane, `j = 0` is the outermost
point at distance `radius + tubeRadius` from the axis, and the
innermost point is `radius - tubeRadius`. A complete ±360 arc welds
the seam: `arcSegments` rings (no duplicated seam ring), wrap quads
from the last ring back to the first, and no caps. Faces wind outward
for both sweep directions (a capped arc has positive signed volume);
side faces are single quads.

**Counts (exact).** Side faces: `arcSegments * tubeSegments`. Capped
partial arcs add `2 * tubeSegments` cap triangles and 2 cap-centre
vertices: faces `arcSegments * tubeSegments + 2 * tubeSegments`,
vertices `(arcSegments + 1) * tubeSegments + 2`. Open partial arcs:
faces `arcSegments * tubeSegments`, vertices
`(arcSegments + 1) * tubeSegments`. Complete arcs:
`arcSegments * tubeSegments` faces and vertices regardless of `caps`.

**Tori are `create-arc`, not a separate command.** A complete torus is
a full 360° arc: the seam welds by index with no duplicated seam ring
and no caps, whatever `arcSegments`/`tubeSegments`/`caps` say. A
partial torus is the same command with a smaller span and fan-capped
open ends (the 270° example above). There is deliberately no torus
command or `create-shape` variant for this: pitch belongs to the
`helix` variant of `create-shape`, while a flat closed ring is just
`spanDegrees: 360` here.

```json
{
  "type": "create-arc",
  "partId": "torus",
  "position": { "x": 0, "y": 0, "z": 0 },
  "radius": 3,
  "tubeRadius": 0.5,
  "spanDegrees": 360,
  "arcSegments": 12,
  "tubeSegments": 6
}
```

The torus above has 72 vertices and 72 faces (`12 * 6`, seam welded);
the capped 270° example with `arcSegments: 6, tubeSegments: 8` has
`7 * 8 + 2 = 58` vertices and `6 * 8 + 2 * 8 = 64` faces.

**Budgets.** Generation is preflighted before anything is created
against the shared expansion budgets: this command's faces against
the per-command cap (4,096), and generated parts (512), faces (8,192)
and work (32,768), summed with every earlier command in the batch,
against the per-batch caps. Over-budget input rejects with
`expansion-budget-exceeded` on `arcSegments` and publishes nothing —
document, revision and undo history untouched. The arc commits as
one undo step. Its faces are ordinary editable faces: allocate paint
with `make-face-paintable` and paint with `fill-face` /
`draw-face-shape` in later commands, exactly like primitive faces.

### `create-shape`

Create one editable parametric solid through the strict `shape`
discriminator (D03, D04, D05, D06, D07, D08) — the extensible creation path for new primitive
families, kept out of the Add menu and `add-part`. The v1 variants are
`superellipsoid` (a signed-power surface about local +Y whose horizontal
and vertical roundness vary independently, which a stock `sphere` cannot
express), `rounded-box` (a variable-radius panel extruded along Z),
`corner-wedge` (a footprint rising to four corner heights), the D04
axial lathe solids `capsule`, `dome`, `ogive` and `frustum` (profiles
revolved about +Y, centred on the origin), `airfoil` (a cambered
section lofted along +Z with a tapered tip), `helix` (a circular
tube swept along a signed-pitch centreline), and `annular-sector` (a
concentric ring sector about +Y whose partial spans close both radial
ends, whose 360° span welds with no caps, and whose optional contour
replaces the rectangular cross-section). Placement
follows `add-part` exactly: `position` is required and `rotation`
(identity), `scale` (unit), `name` (`Superellipsoid`, `Rounded Box`,
`Corner Wedge`, `Capsule`, `Dome`, `Ogive`, `Frustum`, `Airfoil`, `Helix` or `Annular Sector` per variant), `baseColor` and `parentGroupId` are
optional, and the part id is deterministic
(`part-shape-r{baseRevision}-{index}`, collision-suffixed
deterministically) unless an optional caller-chosen `partId` is
supplied (D01, see `add-mesh`). Element ids derive from the part id
through the generated-mesh builder (`${partId}-vN` / `${partId}-fN`).

```json
{
  "type": "create-shape",
  "shape": "superellipsoid",
  "position": { "x": 0, "y": 0, "z": 0 },
  "width": 4,
  "height": 2,
  "depth": 6,
  "latitudeExponent": 0.5,
  "longitudeExponent": 0.5,
  "segments": 16,
  "rings": 8,
  "smoothShading": true
}
```

| Field | Contract |
| --- | --- |
| `position` | Required parent-local pivot, a strict finite `{ x, y, z }` vec3 (as `add-part`). |
| `rotation` / `scale` / `name` / `baseColor` / `parentGroupId` | Optional, exactly as `add-part` (rotation defaults to identity, scale to unit, name defaults per variant; a non-null parent must name an existing group). |
| `partId` | Optional caller-supplied stable id (D01, see `add-mesh`); later commands in the batch may target the new part by it. |
| `shape` | Required strict discriminator: `"superellipsoid"`, `"rounded-box"`, `"corner-wedge"`, `"capsule"`, `"dome"`, `"ogive"`, `"frustum"`, `"airfoil"`, `"helix"` or `"annular-sector"`; any other value (or a non-string) is `invalid-shape` on `shape`. Fields are validated against the selected variant only — a field belonging to another variant (including `height` on `corner-wedge` and `width`/`depth` on the axial variants, on `airfoil`, on `helix` and on `annular-sector`) is `unknown-field`. The published schema is a flat field union, so only fields every variant requires (`type`, `position`, `shape`) are schema-required; per-variant presence below is enforced at runtime. |
| `width` / `depth` | Required full extents along X / Z for `superellipsoid`, `rounded-box` and `corner-wedge`: finite and > 0, otherwise `invalid-dimensions` on the field; forbidden (`unknown-field`) for the axial variants, whose cross-section is circular about +Y, for `airfoil`, which uses `chord` / `span` instead, for `helix`, which uses `radius` instead, and for `annular-sector`, which uses radii. |
| `height` | Superellipsoid pole-to-pole Y extent / rounded-box XY outline height / axial and annular-sector centred height (`y` in `[−height/2, height/2]`): required (finite and > 0, otherwise `invalid-dimensions`) for every variant except `corner-wedge`, `airfoil` and `helix` (forbidden there). For `capsule` it must also exceed `bottomRadius + topRadius` (positive residual straight body), otherwise `invalid-dimensions` on `height`. |
| `latitudeExponent` | Optional vertical signed-power roundness in [0.25, 4], otherwise `invalid-exponent`. Defaults to 1. Below 1 squares the vertical silhouette off; above 1 pinches it. (`superellipsoid` only.) |
| `longitudeExponent` | Optional horizontal signed-power roundness in [0.25, 4], independent of `latitudeExponent`, otherwise `invalid-exponent`. Defaults to 1. (`superellipsoid` only.) |
| `segments` | Required for `superellipsoid` and the axial variants: longitude intervals around +Y, a safe integer from 3 to 32, otherwise `invalid-segments` on `segments`. For `airfoil` it is instead the chord sampling interval count per surface, a safe integer from 4 to 15 at runtime, otherwise `invalid-segments`. For `helix` it is the circular section point count, a safe integer from 3 to 32, otherwise `invalid-segments`. For `annular-sector` it is the angular interval count, a safe integer from 1 to 256 with each interval `spanDegrees/segments` strictly below 180° at runtime, otherwise `invalid-segments` (the published schema range is therefore the shared 1–256 union). |
| `radius` | Required for `dome` / `ogive`: base (maximum) radius, finite and > 0, otherwise `invalid-dimensions` on `radius`. For `helix` it is the centreline radius from the +Y axis, finite and > 0, otherwise `invalid-dimensions` on `radius`. |
| `bottomRadius` / `topRadius` | Required for `capsule` / `frustum`: bottom / top end radii, finite and > 0, each checked independently, otherwise `invalid-dimensions` on the field. |
| `steps` | Required for `capsule` / `dome` / `ogive`: arc intervals per curved profile (capsule: per hemispherical end), a safe integer from 2 to 24, otherwise `invalid-segments` on `steps`. Forbidden for `frustum` (straight sides). For `helix` it is the centreline sampling interval count, a safe integer from 3 to 63 with at least four intervals per turn, otherwise `invalid-segments` on `steps` (the published schema range is therefore the shared 2–63 union). |
| `rings` | Required for `superellipsoid`: latitude intervals pole-to-pole, a safe integer from 2 to 64, otherwise `invalid-segments` on `rings`. |
| `cornerRadii` | Required for `rounded-box`: exactly four finite numbers ≥ 0, counter-clockwise from the bottom-left corner (BL, BR, TR, TL) in the XY plane. Radius 0 emits one sharp corner. Wrong length / non-finite / negative entries are `invalid-corner-radius` on `cornerRadii` (per entry on `cornerRadii[i]`), as are adjacent radii overlapping their shared edge (sum beyond `width` for BL–BR and TR–TL, beyond `height` for BR–TR and TL–BL); a sum exactly equal to the edge length merges the shared tangent point once. |
| `cornerSteps` | Required for `rounded-box`: arc intervals per rounded corner, a safe integer from 1 to 6, otherwise `invalid-segments` on `cornerSteps`. |
| `cornerHeights` | Required for `corner-wedge`: exactly four finite numbers > 0, the heights above the base plane (local `y = 0`) counter-clockwise in the XZ plane from `(−width/2, −depth/2)`: (−,−), (+,−), (+,+), (−,+). Wrong length / non-finite / non-positive entries are `invalid-corner-height` on `cornerHeights` (per entry on `cornerHeights[i]`). |
| `chord` | Required for `airfoil`: chord length along +X from the leading edge (`x = 0`) to the trailing edge (`x = chord`), finite and > 0, otherwise `invalid-dimensions` on `chord`. |
| `thickness` | Required for `airfoil`: maximum (centre) thickness — the full upper-to-lower distance at mid-chord — finite and > 0, otherwise `invalid-dimensions` on `thickness`. |
| `camber` | Required for `airfoil`: signed camber, the centre-line height at mid-chord. Finite, any sign: `0` is a symmetric section, positive bows toward +Y, negative toward −Y. Non-finite is `invalid-dimensions` on `camber`. |
| `span` | Required for `airfoil`: span along +Z, centred on the origin (root ring `z = −span/2`, tip ring `z = +span/2`), finite and > 0, otherwise `invalid-dimensions` on `span`. |
| `tipScale` | Required for `airfoil`: tip section scale about the local chord midpoint `(chord/2, 0)`, applied in x and y so tip chord, thickness and camber scale together. Finite and > 0 — `0` rejects as `invalid-dimensions` on `tipScale`. |
| `pitch` | Required for `helix`: signed height gain per turn along +Y. Finite and nonzero — `0` rejects as `invalid-dimensions` on `pitch`. The sign alone sets the handedness (positive rises toward +Y, negative descends) and never reverses the angular order. |
| `turns` | Required for `helix`: turns along the centreline, finite and > 0 (fractional turns allowed), otherwise `invalid-dimensions` on `turns`. |
| `tubeRadius` | Required for `helix`: circular section radius, finite and > 0, otherwise `invalid-dimensions` on `tubeRadius`. |
| `innerRadius` | Required for `annular-sector`: bore radius from the +Y axis, finite and > 0 and strictly less than `outerRadius`, otherwise `invalid-dimensions` on `innerRadius` (a non-smaller `innerRadius` rejects on `outerRadius`). |
| `outerRadius` | Required for `annular-sector`: outer radius from the +Y axis, finite and > 0, otherwise `invalid-dimensions` on `outerRadius`; must exceed `innerRadius`. |
| `spanDegrees` | Required for `annular-sector`: angular span in degrees, finite with `0 < spanDegrees ≤ 360`, otherwise `invalid-dimensions` on `spanDegrees`. Angle 0 is +X increasing toward +Z; `360` is a complete welded ring. |
| `contour` | Optional for `annular-sector`: 3–32 `{radial, axial}` points of a simple closed radial/axial cross-section, normalized to the existing radii and height (`radial` 0 = `innerRadius`, 1 = `outerRadius`; `axial` 0 = `−height/2`, 1 = `+height/2`), each finite and in 0–1. Omitted keeps the rectangular cross-section byte-identical. Wrong shape/count/keys are `invalid-contour` on `contour`; non-finite or out-of-range coordinates are `invalid-contour-radial` / `invalid-contour-axial` on `contour[i].radial` / `contour[i].axial`; duplicate consecutive points or zero signed area are `degenerate-contour`, zero radial extent is `degenerate-bore`, and self-intersection (including collinear overlap) is `self-intersecting-contour`. Clockwise input is reversed to canonical counter-clockwise order. |
| `recipe` | Optional opt-in for `annular-sector` only (VUB.4): when `true`, the generated part is recorded as a version-24 project recipe with its generator dimensions, owned vertex/face ids and resolved geometry signature. Defaults to `false`, so ordinary geometry stays byte-identical below format version 24. A non-boolean is `invalid-recipe`; any other variant rejects the field as `unknown-field`. Regenerate with `update-annular-recipe`, drop ownership with `bake-recipe`. |
| `smoothShading` | Optional: when true, every face is tagged smooth for `superellipsoid` and `corner-wedge`; for `rounded-box`, the axial variants, `airfoil`, `helix` and `annular-sector` only the side/band faces (including lathe pole fans; caps stay flat — for `annular-sector` the top/bottom/walls only, radial caps flat). Defaults to flat. Non-boolean is `invalid-smooth-shading`. |

**Geometry (superellipsoid).** Latitude φ runs over `rings` intervals
from −90° to 90°; longitude θ wraps over `segments` intervals about +Y
(θ = 0 at +Z, `x = sin θ`, `z = cos θ`, as the stock sphere). With
half-dimensions `a = width/2`, `b = depth/2`, `c = height/2` and signed
powers `sp(v, e) = sign(v)·|v|^e` over snapped trig values:
`x = a·sp(cos φ, latitudeExponent)·sp(sin θ, longitudeExponent)`,
`z = b·sp(cos φ, latitudeExponent)·sp(cos θ, longitudeExponent)`,
`y = c·sp(sin φ, latitudeExponent)`. Both exponents at 1 yield a plain
ellipsoid. Topology: one shared vertex at each pole (+Y/−Y),
`rings − 1` intermediate rings, triangle pole fans and quad bands, and
a modular wrapped seam — never a duplicated seam ring. Faces wind
outward (positive signed volume); inspect pole incidence with
`part-topology` (each pole vertex sits in exactly `segments` fan
faces).

**Counts (superellipsoid, exact).** Vertices `2 + (rings − 1) * segments`;
faces `rings * segments`; corners `segments * (4 * rings − 2)`.

**Geometry (rounded-box, D05).** A `width × height` outline in the XY
plane, centred on the origin, whose four corners carry the independent
`cornerRadii` (counter-clockwise from the bottom-left corner). Each
rounded corner is sampled in `cornerSteps` arc intervals between its
two tangent points on the neighbouring edges; a radius of 0 emits the
single sharp corner, and a tangent point shared by neighbouring corners
(adjacent radii summing exactly to an edge length) is emitted once — the
contour never duplicates an endpoint. The outline is extruded along Z
by `depth` (centred): two contour rings, one side quad per contour edge
and one ngon cap per end (at most 28 loop points — 4 × (6 + 1) at
`cornerSteps` 6 — under the 32-corner native face cap). All-zero radii
give a plain box. Faces wind outward. Example (one intentionally square
corner):

```json
{
  "type": "create-shape",
  "shape": "rounded-box",
  "position": { "x": 0, "y": 0, "z": 0 },
  "width": 6,
  "height": 4,
  "depth": 2,
  "cornerRadii": [0, 1, 1.5, 0.5],
  "cornerSteps": 3
}
```

**Counts (rounded-box, exact).** With `L` contour points (each rounded
corner contributes `cornerSteps + 1`, each sharp corner 1, minus one per
edge whose end radii sum exactly to the edge): vertices `2L`; faces
`L + 2`; corners `6L`.

**Geometry (corner-wedge, D05).** A `width × depth` footprint centred
on the origin on the base plane `y = 0`; each footprint corner rises
to its `cornerHeights` entry (counter-clockwise in the XZ plane from
`(−width/2, −depth/2)`). Sides are planar trapezoid quads and the
bottom is one quad. The top is one quad when all four heights are
equal (planar); when they differ it is warped and splits
deterministically along the first-to-third diagonal (corners 0–2)
into two triangles. Faces wind outward. Example (four distinct
heights):

```json
{
  "type": "create-shape",
  "shape": "corner-wedge",
  "position": { "x": 0, "y": 0, "z": 0 },
  "width": 6,
  "depth": 4,
  "cornerHeights": [1, 2, 4, 3]
}
```

**Counts (corner-wedge, exact).** Vertices 8; faces 6 with equal heights
(bottom quad + 4 sides + top quad) or 7 with unequal heights (two top
triangles); corners 24 or 26. The existing `wedge` primitive preset
(and `chamfered-box`) are unchanged — `corner-wedge` is a distinct
variant, not a replacement.

**Geometry (axial variants, D04).** `capsule`, `dome`, `ogive` and
`frustum` compile their dimensions to a bounded `(radius, height)`
lathe profile centred on the origin (`y` in `[−height/2, height/2]`)
and reuse the lathe core (`countLatheGeometry` for counts,
`createLatheMesh` closed for the surface; the legacy `lathe-profile`
command is unchanged). `capsule`: hemispherical ends of independent
`bottomRadius` / `topRadius`, each sampled in `steps` arc intervals
from pole to tangency point, joined by a straight section between the
two tangency points — the residual body `height − bottomRadius −
topRadius` must be positive. Tangency samples shared between an end
and the straight section are emitted once, so no duplicate ring
appears. Topology: one pole vertex at each end (inspect via
`part-topology`: exactly one vertex at the minimum and one at the
maximum `y`), triangle pole fans and quad bands, no caps. `dome`: a
half ellipse `r = radius·cos(a)`, `y = −height/2 + height·sin(a)`,
sampled in `steps` intervals from base to pole — one top pole vertex
(never a zero-area closing ring) and a flat bottom cap fan (normal
−Y). `ogive`: `r(t) = radius·(1 − t²)` at `y = −height/2 + t·height`
over `steps` intervals — one top pole and a flat bottom cap.
`frustum`: the straight two-point profile
`(bottomRadius, −height/2) → (topRadius, height/2)` — no poles, side
quads and flat cap fans at both ends with distinct −Y (bottom) and +Y
(top) normals; it takes no `steps`. Faces wind outward; with
`smoothShading` the band/pole-fan faces are smooth and caps stay flat,
so cap normals remain distinct (−Y/+Y) even on smooth solids.

```json
{
  "type": "create-shape",
  "shape": "capsule",
  "position": { "x": 0, "y": 0, "z": 0 },
  "bottomRadius": 1,
  "topRadius": 2,
  "height": 8,
  "segments": 6,
  "steps": 4
}
```

**Counts (axial variants, exact).** The lathe-core counts on the
compiled profile: vertices = one ring of `segments` per non-pole
profile point, plus one vertex per pole, plus one centre vertex per
capped end; faces = `segments` per band (quads, or triangles at a pole
fan) plus `segments` per cap fan; corners = 4 per quad corner-loop,
3 per triangle. In detail: capsule has `2 + 2·steps` profile points
(`steps` bands per end plus the straight body band),
`(2·steps + 1)·segments` faces and no caps; dome/ogive have `steps + 1`
profile points, `steps·segments` band faces and one `segments`-triangle
bottom cap; frustum has two profile points, `segments` side quads and
two `segments`-triangle caps.

**Geometry (airfoil, D06).** The section is sampled in `segments`
intervals (4–15) at `x = t·chord` with camber centre
`4·camber·t·(1−t)` and half-thickness `0.5·thickness·sin(πt)` — so the
full thickness at mid-chord is exactly `thickness` and the centre-line
height there is exactly `camber` (signed: `0` is symmetric). The lower
and upper surface runs share exactly one leading-edge vertex `(0, 0)`
and one trailing-edge vertex `(chord, 0)` (both endpoints snapped onto
the chord line, never duplicated), giving one counter-clockwise loop of
`2·segments` points: lower surface leading-to-trailing, then upper
surface back. That loop is lofted through the shared capped loft core
along +Z: the root ring sits at `z = −span/2` and the tip ring at
`z = +span/2` (span centred on the origin), the tip section scaled by
`tipScale` (> 0) about the chord midpoint `(chord/2, 0)` in x and y, so
tip chord, thickness and camber all scale by `tipScale` while the
midpoint stays fixed. Topology: two corresponding rings, one quad band
per loop edge and one ngon cap per end (start cap normal −Z, end cap
+Z); faces wind outward. The legacy `loft-profile` command is
unchanged. Example (cambered, tapered):

```json
{
  "type": "create-shape",
  "shape": "airfoil",
  "position": { "x": 0, "y": 0, "z": 0 },
  "chord": 4,
  "thickness": 0.5,
  "camber": 0.1,
  "span": 6,
  "tipScale": 0.5,
  "segments": 8
}
```

**Counts (airfoil, exact).** With loop length `L = 2·segments`:
vertices `2L = 4·segments`; faces `L + 2 = 2·segments + 2` (quad bands
plus two caps); corners `6L = 12·segments`. At `segments` 15 the loop
has 30 points, inside the 32-corner native face cap.

**Geometry (helix, D07).** The centreline
`[radius·cos a, pitch·a/(2π), radius·sin a]` is sampled for `a` from
`0` to `2π·turns` in `steps` equal angular intervals, giving
`steps + 1` rings at independent heights — the nonzero pitch a flat
`create-arc` cannot express. Angular order always increases with
`a` (`turns` > 0); the signed nonzero `pitch` alone sets the
handedness: positive pitch rises toward +Y (right-handed coil),
negative pitch descends with the same x/z sequence, and faces wind
outward (positive signed volume) for either sign. `steps` must be
3–63 (the sampled path stays inside the shared 64-point sweep-path
cap) with at least four intervals per turn, which also keeps every
bend clear of the sweep reversal limit; the sampled path and the
circular section are re-validated with the shared sweep rules
(degenerate sections and reversals reject in the builder). The
section is a counter-clockwise circle of `tubeRadius` with
`segments` points (3–32, index 0 at `(tubeRadius, 0)`), swept
through the shared parallel-transport sweep core, so frames are
deterministic and twist-free. The tube is open: even at integer
turns the first and last rings are distinct vertices at the same
x/z and heights `0` / `pitch·turns` (repeated-endpoint behaviour —
never welded), with one ngon cap per end. A flat 360° arc already
works through `create-arc` and stays there: a complete torus is
`create-arc` with `spanDegrees: 360` (seam welded, no caps) and a
partial torus is a capped partial span — no torus command or
helix setting is involved. Example (two-turn conduit):

```json
{
  "type": "create-shape",
  "shape": "helix",
  "position": { "x": 0, "y": 0, "z": 0 },
  "radius": 3,
  "pitch": 2,
  "turns": 2,
  "tubeRadius": 0.5,
  "steps": 16,
  "segments": 6
}
```

**Counts (helix, exact).** Vertices `(steps + 1) · segments`; faces
`2 · steps · segments + 2`; corners `segments · (6·steps + 2)`.
Each sweep band quad is warped on the curved centreline, so every
band splits deterministically along its first-to-third diagonal
(corners 0–2) into two triangles; the two cap ngons are planar and
stay whole. The example above has 102 vertices and 194 faces. With
`smoothShading` the sweep bands are smooth and the caps stay flat.

**Geometry (annular-sector, D08).** Concentric stations about +Y:
angle 0 is +X increasing toward +Z, station `i` at
`spanDegrees · i / segments` with corners at `(innerRadius·cos θ, ±height/2, innerRadius·sin θ)` and
`(outerRadius·cos θ, ±height/2, outerRadius·sin θ)` — the height is
centred on the origin. Four shared corners per station serve the
top, bottom, inner-wall and outer-wall quads of both neighbouring
intervals (no duplicated corner vertices). Requires
`0 < innerRadius < outerRadius` (equal or inverted radii reject as
`invalid-dimensions` on `outerRadius`) and `0 < spanDegrees ≤ 360`;
`width`/`depth` are forbidden. `segments` is 1–256 with each
interval strictly below 180° (`spanDegrees/segments ≥ 180` rejects as
`invalid-segments` on `segments` — so a full ring needs at least 3).
A partial span keeps `segments + 1` stations and closes both radial
ends with one quad each; a `360°` span welds by index — `segments`
stations, the last interval wraps to station 0, no duplicated seam
ring and no coincident end caps. Faces wind outward: top `+Y`,
bottom `−Y`, outer wall radially out, inner wall toward the axis
(into the bore cavity), radial caps along their outward tangential
directions. With `smoothShading` the top/bottom/wall quads are
smooth and the radial caps stay flat. Example (quarter-annulus):

```json
{
  "type": "create-shape",
  "shape": "annular-sector",
  "position": { "x": 0, "y": 0, "z": 0 },
  "innerRadius": 1,
  "outerRadius": 3,
  "height": 2,
  "spanDegrees": 90,
  "segments": 8
}
```

A full ring is the same command with `"spanDegrees": 360` (and at
least 3 segments). A flat torus-like ring here is an annular plate,
not a tube — a torus remains `create-arc` with `spanDegrees: 360`.

**Contour (annular-sector, VUB.3).** `contour` replaces the four
rectangular corners with a simple closed polygon in normalized
`(radial, axial)` space, so a stepped pressure deck or beveled docking
arc is one part instead of overlapping forms. Each contour edge sweeps
one band per angular interval: an edge whose radial or axial coordinate
is constant stays a planar quad (the rectangular default is exactly
this four-edge case), while an edge changing both coordinates sweeps a
non-planar quad and splits deterministically along its first-to-third
diagonal into two triangles. Partial spans cap each radial end with one
flat ngon over the whole contour; a `360°` span welds the seam and has
no caps. Outward is the right of each directed edge, so a
counter-clockwise contour (after normalization) winds every band and cap
outward. Contours stay inside the `innerRadius`–`outerRadius` and
`±height/2` envelope, which keeps the authored dimensions exact.

**Counts (annular-sector, exact).** With `P` contour points (4 when
the contour is omitted), stations `segments + 1` (partial) or
`segments` (full): vertices `P · stations`; faces
`segments · Σ(edge faces) + 2` (partial, both radial caps included) or
`segments · Σ(edge faces)` (full, no caps), where a planar edge
contributes 1 face and 4 corners and a split edge 2 faces and 6
corners; cap corners add `2P` for a partial span. For the rectangular
default that is the D08 shape: `4 · segments + 2` faces
(`4 · segments` full), corners `16 · segments + 8` (`16 · segments`).
The example above has 36 vertices and 34 faces; a 12-segment full ring
has 48 vertices and 48 faces.

**Budgets.** Counts are arithmetic-only and preflighted before any
vertex or face array is allocated, against the shared expansion
budgets: this command's faces against the per-command cap (4,096),
and generated parts (512), faces (8,192) and work (32,768), summed
with every earlier command in the batch. Over-budget input rejects
with `expansion-budget-exceeded` on the variant resolution field
(`segments` / `cornerSteps` / `cornerHeights` / `steps`, or `contour`
when an annular contour is present) and publishes nothing
— document, revision and undo history untouched. The shape is built
through the generated-mesh validation gate, commits as one undo step,
and is previewable via `previewBatch` on the same terms as the profile
creators. Its faces are ordinary editable faces: allocate paint with
`make-face-paintable` and paint with `fill-face` / `draw-face-shape`
in later commands, exactly like primitive faces.

**Recipes (annular-sector, longitudinal-loft, paired-control-surfaces
and radial-assembly).**
`"recipe": true` on `create-shape`/`annular-sector` or parametric
`loft-profile` stores a versioned declarative record beside the ordinary
resolved mesh: normalized dimensions/stations, a canonical contour when
present, owned vertex/face ids and an FNV-1a 64-bit geometry signature.
`radial-group-array` with `recipe: true` stores radial-assembly slot
ownership in the same array. `create-paired-control-surfaces` stores a
paired-control-surfaces record owning a static root, two mirrored mount
groups and their child surfaces (see its section above).
`update-longitudinal-loft` also recomputes the owned mount transforms of
paired recipes bound to that hull, keeping tracks below the mounts intact.
The resolved geometry remains the only source
for display, paint, render and export. `update-annular-recipe` and
`update-longitudinal-loft` merge parameter overrides, verify the stored
ownership and signature first (an authored mesh edit or topology change
rejects `recipe-stale` without rewriting), then regenerate the same part
id, parent, transform, pivot, extras and authored keys. Faces whose
corner vertex ids survive keep their texture/material/UV/colour
appearance; a mapped or material-bearing face the new topology would drop
rejects `recipe-conflict`. `bake-recipe` detaches only the recipe
ownership and leaves the resolved geometry and appearance exact (for
paired recipes, `sourceGroupId` names the pair root). Both
commands are one undo step; a failed update publishes nothing. Archive
manifests write `formatVersion: 24` only when at least one recipe exists,
and old archives without the field remain readable.

**Primitive gallery (D09).** Every variant above — and the existing
torus — is published as a named offline modeling example, fetchable with
`get_modeling_reference { "topic": "examples", ... }` (list the registry
with no `name`, or fetch one batch by name; there is no gallery tool and
no new command): `gallery-superellipsoid`, `gallery-capsule`,
`gallery-dome`, `gallery-ogive`, `gallery-frustum`, `gallery-rounded-box`,
`gallery-corner-wedge`, `gallery-airfoil`, `gallery-helix`,
`gallery-annular-sector`, and `gallery-torus` (a complete torus through
`create-arc` with `spanDegrees: 360` — seam welded, no caps; there is no
torus command and no `shape` field on it). Each fixture is a single
command at a stable caller `partId` (`gallery-<variant>`), spaced along
+X so the eleven commands also batch together verbatim as one gallery.
Replace the returned `baseRevision` (0 in the fixture) with the inspected
revision, preview with `render_scene` `previewBatch` (`create-shape` and
`create-arc` are audited previewable paths planned through the same
copy-on-write planner as apply), apply the identical batch with the
returned `previewDigest`, inspect the named parts with `part-topology`,
and undo once to remove the whole construction. A changed batch under an
old digest rejects with `digest-mismatch` and commits nothing.

Chaining and defaults the gallery demonstrates: a later command in the
same batch targets a just-created part by its stable `partId` (for
example an appended `transform-part` on `gallery-dome` resolves against
the working document; an unknown id rejects the whole batch with
`unknown-part` and publishes nothing). Omitting the optional creation
fields follows `add-part` exactly — `rotation` identity, `scale` unit,
`name` per variant (`Superellipsoid`, `Capsule`, `Dome`, `Ogive`,
`Frustum`, `Rounded Box`, `Corner Wedge`, `Airfoil`, `Helix`,
`Annular Sector`; `Arc` for the torus), `smoothShading` flat, and for
`superellipsoid` omitted exponents defaulting to 1 (a plain ellipsoid);
omitting `partId` generates `part-shape-r{baseRevision}-{index}`
(`part-arc-…` for `create-arc`).

Rejection boundaries: the published schema is the established flat field
union for `create-shape`, so only `type`/`position`/`shape` are
schema-required and a `shape` value outside the published enum is
rejected by schema validation; per-variant presence, ranges and
cross-variant fields are then rejected at runtime with the structured
codes in the table above (`unknown-field`, `missing-field`,
`invalid-dimensions`, `invalid-segments`, `invalid-shape`,
`invalid-exponent`, `invalid-corner-radius`, `invalid-corner-height`),
and over-budget input rejects with `expansion-budget-exceeded` on the
variant resolution field (per-command faces 4,096; batch parts 512,
faces 8,192, work 32,768). Every rejection is atomic: document,
revision and undo history are untouched and no affected ids are
reported. Legacy paths are unchanged: stock primitives still go through
`add-part`, tori through `create-arc`, and the older modeling examples
remain in the registry alongside the gallery.

### `create-surface`

Create one editable parametric surface part by sampling a rectangular
control net (S01) rows then columns with the D02 profile helpers.
Placement follows `add-part` exactly: `position` is required and
`rotation` (identity), `scale` (unit), `name` (`Surface`), `baseColor`
and `parentGroupId` are optional, and the part id is deterministic
(`part-surface-r{baseRevision}-{index}`, collision-suffixed
deterministically) unless an optional caller-chosen `partId` is supplied
(D01, see `add-mesh`). Element ids derive from the part id through the
generated-mesh builder (`${partId}-vN` / `${partId}-fN`).

```json
{
  "type": "create-surface",
  "position": { "x": 0, "y": 0, "z": 0 },
  "points": [
    [[1, 0, 0], [0, 0, 1], [-1, 0, 0], [0, 0, -1]],
    [[1, 2, 0], [0, 2, 1], [-1, 2, 0], [0, 2, -1]]
  ],
  "uSegments": 1,
  "vSegments": 8,
  "wrapV": true,
  "interpolation": "linear",
  "smoothShading": true
}
```

| Field | Contract |
| --- | --- |
| `position` | Required parent-local pivot, a strict finite `{ x, y, z }` vec3 (as `add-part`). |
| `rotation` / `scale` / `name` / `baseColor` / `parentGroupId` | Optional, exactly as `add-part` (rotation defaults to identity, scale to unit, name defaults to `Surface`; a non-null parent must name an existing group). |
| `partId` | Optional caller-supplied stable id (D01, see `add-mesh`); later commands in the batch may target the new part by it. |
| `points` | Required rectangular control net `points[u][v]` of finite `[x, y, z]` triples in part-local space: 2–32 rows (u controls) and 2–32 columns (v controls), every row the same length. Ragged nets, wrong axis counts, malformed triples and non-finite coordinates are `invalid-surface-points` on `points` (per entry on `points[u][v]` / `points[u][v][k]`). |
| `uSegments` / `vSegments` | Required sample intervals along U / V: safe integers from 1 to 256, otherwise `invalid-segments` on the field. |
| `wrapU` / `wrapV` | Optional booleans (default open): when true, that axis joins by index modulo the sample count — the repeated endpoint is omitted and the seam is welded (one seam, no duplicated seam ring). A wrapped axis needs at least 3 controls and 3 samples, otherwise `invalid-surface-wrap` on the field; a non-boolean is also `invalid-surface-wrap`. |
| `interpolation` | Optional: `"linear"` (piecewise bilinear, the default) or `"catmull-rom"` (tensor-product cubic Hermite with centered-secant tangents, periodic on wrapped axes). Any other value — including `"smooth"` and `"bezier"` — is `invalid-surface-interpolation`. |
| `smoothShading` | Optional: when true, every face is tagged smooth. Defaults to flat. Non-boolean is `invalid-smooth-shading`. |

**Geometry.** Each row (fixed u control, varying v) is sampled at
`vSegments` intervals, then each resulting column at `uSegments`
intervals, using the D02 profile evaluators. Open axes include both
endpoints (segments + 1 samples, so an open sheet retains both boundary
rows and columns); wrapped axes omit the repeated endpoint (segments
samples) and join cell indices modulo the sample counts. Cells wind in
increasing U then V order. A planar cell stays one native quad; a
nonplanar cell splits deterministically along the first-to-third
diagonal (corners 0–2) into two triangles. Collapsed cells
(zero-length edge or near-zero area) reject with
`collapsed-surface-cell` on `points`, and reversed bow-tie cells with
`reversed-surface-cell` on `points`; nothing is published on rejection.

**Counts (preflighted before interpolation, worst-case splits).**
Samples `(wrapU ? uSegments : uSegments + 1) * (wrapV ? vSegments : vSegments + 1)`
(for 4×8 intervals: 45 open, 40 wrapped-V, 32 doubly wrapped); cells
`uSegments * vSegments`; faces `2 * cells`; corners `6 * cells`. The
counts are charged against the shared expansion budgets before anything
is allocated: this command's worst-case faces against the per-command
cap (4,096), and generated parts (512), faces (8,192) and work (32,768),
summed with every earlier command in the batch. Over-budget input
rejects with `expansion-budget-exceeded` on `uSegments` and publishes
nothing. The surface is built through the generated-mesh validation
gate, commits as one undo step, and is previewable via `previewBatch`
on the same terms as the profile creators. Its faces are ordinary
editable faces.

### `lathe-profile`

Create one editable lathed part — a `(radius, height)` profile polyline
revolved about local +Y — as a single part, for stepped tubular
silhouettes (housings, cups) that would otherwise take many aligned
primitives. Placement follows `add-part` exactly: `position` is
required and `rotation` (identity), `scale` (unit), `name` (`Lathe`),
`baseColor` and `parentGroupId` are optional, and the part id is the
deterministic add-part id for kind `lathe`
(`part-lathe-r{baseRevision}-{index}`, collision-suffixed
deterministically) unless an optional caller-chosen `partId` is supplied
(D01, see `add-mesh`). Vertex ids are
`${partId}-vertex-ring-{point}-{j}` for ring points, plus poles
`${partId}-vertex-pole-start` / `-vertex-pole-end` and closure centres
`${partId}-vertex-cap-start` / `-vertex-cap-end`; face ids are
`${partId}-face-band-{band}-{j}` plus closure fans
`${partId}-face-cap-start-{j}` / `-face-cap-end-{j}`.

```json
{
  "type": "lathe-profile",
  "position": { "x": 0, "y": 0, "z": 0 },
  "profile": [
    { "radius": 0, "height": -1 },
    { "radius": 2, "height": -1 },
    { "radius": 2, "height": 0 },
    { "radius": 1, "height": 0 },
    { "radius": 1, "height": 1 },
    { "radius": 0, "height": 1 }
  ],
  "segments": 8
}
```

| Field | Contract |
| --- | --- |
| `position` | Required parent-local pivot, a strict finite `{ x, y, z }` vec3 (as `add-part`). The lathe axis is local +Y through this origin. |
| `rotation` / `scale` / `name` / `baseColor` / `parentGroupId` | Optional, exactly as `add-part` (rotation defaults to identity, scale to unit, name to `Lathe`; a non-null parent must name an existing group). |
| `profile` | Required flat list of 2–64 exact `{ radius, height }` points (finite numbers) in the (radius, height) half-plane. Validity rules below. |
| `segments` | Required angular intervals around +Y: a safe integer from 3 to 256, otherwise `invalid-segments` on `segments`. The seam is welded (exactly `segments` vertices per ring, no duplicated seam ring). |
| `closed` | Optional: when true, each open end at radius > 0 is fan-capped to an axis centre vertex at `(0, height, 0)`. Defaults to `false` (annular holes left open). Ends at a pole ignore closure. Non-boolean is `invalid-lathe-closure` on `closed`. |
| `smoothShading` | Optional: when true, band faces (including pole fans) are tagged smooth and closure caps stay flat. Defaults to flat. Non-boolean is `invalid-smooth-shading` on `smoothShading`. |

**Geometry.** Ring vertex `j` of a profile point sits at angle
`θj = 2πj / segments`, 0 = +X increasing toward +Z (the arc
convention): `(r·cos θj, height, r·sin θj)`. Each consecutive profile
pair is a band of `segments` faces sharing the ring ids at both ends.
**Orientation rule:** one consistent winding follows the profile
direction — band quad `[ring_i[j], ring_{i+1}[j], ring_{i+1}[next],
ring_i[next]]` — so an upward outer wall (constant r, increasing
height) faces radially outward, a top rim traversed inward faces +Y,
and a downward inner wall of a hollow cup faces toward the
axis/cavity. Reversing the profile order reverses all facing
(the signed volume flips sign); order is **not** normalized, so author
profiles bottom-outside-inward in the intended outward direction.
**Axis poles:** `radius == 0` is allowed only as the first and/or last
profile point; such a point collapses to ONE pole vertex at
`(0, height, 0)` and its adjacent band is a `segments`-triangle fan —
never degenerate quads repeating the pole vertex. **Closure:** open
ends at radius > 0 with `closed: true` get a fan cap to the axis
centre at that end's height (start fan wound opposite the first band's
ring edge, end fan likewise), keeping a consistently oriented closed
surface; pole ends are already closed and get no centre.

**Profile validity.** Heights may be non-monotonic and decrease
(hollow cups: up the outer wall, across the rim, down the inner
wall); height-equal shoulders are legal; collinear adjacent segments
continuing in the same direction are legal. Rejected, each with its
own code and path: fewer than 2 / more than 64 points, a non-array, a
malformed point, or non-finite components (`invalid-lathe-profile` on
`profile`, `invalid-lathe-height` on `profile[i].height`);
`radius < 0` or non-finite (`invalid-lathe-radius` on
`profile[i].radius`); an interior `radius == 0`
(`invalid-lathe-pole` on `profile[i].radius` — an interior axis point
would pinch the surface); duplicate consecutive points or a
both-poles band (`degenerate-lathe-segment`); and a self-intersecting
polyline in the (r, h) plane (`self-intersecting-lathe-profile` on
`profile`): proper crossings of non-adjacent segments, non-adjacent
segments touching at endpoints or collinearly overlapping, and
adjacent collinear backtracking over the previous segment all reject.
Adjacent segments sharing only their common endpoint are legal.

**Counts (exact).** Vertices: `segments` per non-pole profile point,
plus one per pole end, plus one per closure cap centre. Faces: per
band, `segments` quads — or `segments` triangles for a pole-adjacent
band — plus `segments` triangles per closure cap fan. E.g. the
stepped housing above at `segments: 8` has 34 vertices and 40 faces
(8 + 24·2 + 8 = 64 triangles when triangulated for export).

**Budgets.** Generation is preflighted before anything is created
against the shared expansion budgets: this command's faces against
the per-command cap (4,096), and generated parts (512), faces (8,192)
and work (32,768), summed with every earlier command in the batch,
against the per-batch caps. Over-budget input rejects with
`expansion-budget-exceeded` on `segments` and publishes nothing —
document, revision and undo history untouched. The lathe commits as
one undo step. Its faces are ordinary editable faces: allocate paint
with `make-face-paintable` and paint with `fill-face` /
`draw-face-shape` in later commands (paint a whole band by painting
its `segments` band faces), exactly like primitive faces.

### `sweep-profile`

Create one editable swept part — a 2D cross-section polygon swept along
a bounded 3D polyline path (or, with the S04 spline fields below, an
arc-length-resampled Catmull-Rom path) — as a single part, for curved trim and
irregular tubing from a reusable profile. Placement follows `add-part`
exactly: `position` is required and `rotation` (identity), `scale`
(unit), `name` (`Sweep`), `baseColor` and `parentGroupId` are optional,
and the part id is the deterministic add-part id for kind `sweep`
(`part-sweep-r{baseRevision}-{index}`, collision-suffixed
deterministically) unless an optional caller-chosen `partId` is supplied
(D01, see `add-mesh`). `path` and `section` coordinates are part-local
(builder space); the part transform applies like other primitives.
Vertex ids are `${partId}-vertex-ring-{point}-{j}`; face ids are
`${partId}-face-band-{segment}-{j}` plus the cap ngons
`${partId}-face-cap-start` / `${partId}-face-cap-end`.

```json
{
  "type": "sweep-profile",
  "position": { "x": 0, "y": 0, "z": 0 },
  "path": [
    { "x": 0, "y": 0, "z": 0 },
    { "x": 2, "y": 0, "z": 0 },
    { "x": 2, "y": 0, "z": 2 }
  ],
  "section": [
    { "x": -0.5, "y": -0.5 },
    { "x": 0.5, "y": -0.5 },
    { "x": 0.5, "y": 0.5 },
    { "x": -0.5, "y": 0.5 }
  ]
}
```

| Field | Contract |
| --- | --- |
| `position` | Required parent-local pivot, a strict finite `{ x, y, z }` vec3 (as `add-part`). |
| `rotation` / `scale` / `name` / `baseColor` / `parentGroupId` | Optional, exactly as `add-part` (rotation defaults to identity, scale to unit, name to `Sweep`; a non-null parent must name an existing group). |
| `path` | Required flat list of 2–64 exact `{ x, y, z }` points (3–64 when `closed`), finite. Without the spline fields one ring sits at each path point; with them the points are Catmull-Rom control points (below). Validity rules below. |
| `pathInterpolation` | Optional spline mode (S04): only `"catmull-rom"` is accepted. Must be paired with `steps`; neither field may combine with `closed: true` in v1. Any other value is `invalid-sweep-path-interpolation` on `pathInterpolation`. |
| `steps` | Optional spline intervals (S04): a safe integer 1–63 of arc-spaced intervals along the Catmull-Rom path (`steps`+1 rings). Must be paired with `pathInterpolation`; outside the range is `invalid-sweep-path-steps` on `steps`. |
| `section` | Required flat list of 3–32 exact `{ x, y }` points (finite) forming a simple polygon in (frame normal, frame binormal) coordinates. Its signed-area sign defines facing. Validity rules below. |
| `closed` | Optional: when true, the band wraps from the last ring back to the first (seam welded, no duplicated ring) and caps are ignored. Defaults to `false` (open path). Non-boolean is `invalid-sweep-closure` on `closed`. |
| `caps` | Optional: when true (the default), each open end of an open path gets one planar ngon cap face using the ring loop (no centre vertex). Ignored when `closed`. Non-boolean is `invalid-sweep-caps` on `caps`. |
| `smoothShading` | Optional: when true, band faces are tagged smooth and cap ngons stay flat. Defaults to flat. Non-boolean is `invalid-smooth-shading` on `smoothShading`. |

**Spline paths (S04).** With `pathInterpolation: "catmull-rom"` and
`steps`, the authored points are control points of an open uniform
Catmull-Rom curve (the D02 centred-secant form), resampled by **arc
length** into `steps` equal intervals — `steps`+1 rings with both
authored endpoints reproduced exactly — and the resampled points are
re-validated before sweeping (zero-length segments, zero tangents and
≥175° reversals reject; duplicate authored points reject as before).
The resampled polyline then feeds the unchanged parallel-transport
frames, counts and caps below, so a straight authored path stays
straight with equally spaced rings, and curved paths get continuous
frames (adjacent band normals never flip). `steps` 63 is the maximum
(64 rings, inside the 64-point path cap); 64 rejects. Closed sweeps
stay on the legacy polyline in v1: combining `closed: true` with
either spline field rejects. E.g. the acceptance conduit — four
authored points, `steps: 24`, a six-point section — yields 25 rings ×
6 = **150 vertices** and 146 faces (24×6 bands + 2 caps):

```json
{ "type": "sweep-profile", "partId": "conduit", "position": { "x": 0, "y": 7, "z": 0 },
  "path": [ { "x": 0, "y": 0, "z": -18 }, { "x": 0, "y": 1, "z": -6 }, { "x": 1, "y": 1, "z": 6 }, { "x": 1, "y": 0, "z": 18 } ],
  "pathInterpolation": "catmull-rom", "steps": 24,
  "section": [ { "x": 0.5, "y": 0 }, { "x": 0.25, "y": 0.43 }, { "x": -0.25, "y": 0.43 }, { "x": -0.5, "y": 0 }, { "x": -0.25, "y": -0.43 }, { "x": 0.25, "y": -0.43 } ] }
```

**Frames (deterministic parallel transport, no Frenet frames).** One
ring per (resampled) path point, shared between adjacent bands. A ring tangent is
its single segment direction at open ends, or the normalized bisector
of the adjacent incoming/outgoing segment directions at interior points
(wrapping when closed). The initial normal comes from the world axis in
X, Y, Z order with the smallest |dot| against the first tangent
(ties keep the earliest axis), projected perpendicular to that tangent
and normalized. Handedness is `binormal = normal × tangent`, so
`(normal, binormal, tangent)` is left-handed. Each later frame is the
previous normal rotated by the shortest arc taking the previous tangent
to the new tangent, re-orthonormalized against the new tangent
(project + normalize), binormal recomputed as `normal × tangent`. A
ring vertex is `path[i] + section[j].x · N_i + section[j].y · B_i`.
**Closed-path closure twist:** transporting the last frame back to the
first tangent generally mismatches the initial frame by a signed twist
angle θ about the first tangent (`atan2` in the (N₀, B₀) basis). Frame
`i` is additionally rotated about its own tangent by `(i/n)·θ`
(right-hand rule), distributing the correction linearly so the wrap
band connects continuously; planar loops have θ = 0.

**Orientation and caps.** Band quads use the lathe winding
`[ring_i[j], ring_{i+1}[j], ring_{i+1}[next], ring_i[next]]`, which
under the `B = N × T` handedness faces **outward for a CCW section**
(positive signed area in `(x, y)`) and flips every facing for a CW
section (signed volume flips sign; orientation is not normalized).
Open capped ends are ONE ngon face each, no centre vertex: the start
cap uses its ring order (normal `−T_start` for CCW), the end cap the
reversed ring order (normal `+T_end`). Cap ring vertices are coplanar
by construction (the section plane), so the single ngon is exact even
for concave sections; the GLB exporter triangulates non-convex planar
faces with ShapeUtils.

**Validity.** Path: duplicate consecutive points reject, and in closed
mode so does repeating the first point at the end
(`degenerate-sweep-path`; the wrap segment would be zero-length — the
seam is welded, so omit the repeated point). Collinear continuing
points and near-parallel tiny bends are legal, but any direction change
of 175° or more at a path point (unit tangents with
`dot < cos(175°)`) rejects with `reversed-sweep-path` on that point:
transport is ambiguous there and an exact 180° reversal always rejects.
Malformed/non-finite points reject with `invalid-sweep-path` (on
`path[i].<axis>` when a coordinate is at fault). Section: duplicate
consecutive points including the wrap pair (last ≠ first), or a zero
signed area (all-collinear) section, reject with
`degenerate-sweep-section`; a self-intersecting polygon — edges that
properly cross, touch at endpoints, collinearly overlap, or spike back
over an adjacent edge — rejects with
`self-intersecting-sweep-section`; malformed/non-finite points reject
with `invalid-sweep-section`. Collinear points continuing along a
straight section edge are legal.

**Counts (exact).** Vertices: (resampled) path points × section points
— `steps`+1 rings for a spline path. Faces:
one band quad per (path segment, section edge) — path segments when
open, path points when closed (wrap band included) — plus 2 cap ngons
for an open capped sweep. E.g. the bend demo above has 12 vertices and
10 faces (2 bands × 4 edges + 2 caps).

**Budgets.** Preflighted before anything is created against the shared
expansion budgets (per-command faces 4,096; per-batch parts 512, faces
8,192, work 32,768, summed with earlier commands). Over-budget rejects
with `expansion-budget-exceeded` on `path` and publishes nothing. (The
hard caps bound one sweep to 2,050 faces, so only the batch caps bind.)
The sweep commits as one undo step; its band and cap faces are ordinary
editable faces for `make-face-paintable` + `fill-face` painting.

### `loft-profile`

Create one editable lofted part — a tapered body through corresponding
profile rings at strictly increasing local `z` — as a single part.
Placement follows `add-part` exactly (`position` required; `rotation`,
`scale`, `name` (`Loft`), `baseColor`, `parentGroupId` optional; part id
`part-loft-r{baseRevision}-{index}` unless an optional caller-chosen
`partId` is supplied (D01, see `add-mesh`)). Vertex ids are
`${partId}-vertex-ring-{station}-{j}`; face ids are
`${partId}-face-band-{segment}-{j}` plus
`${partId}-face-cap-start` / `${partId}-face-cap-end`. Ring vertex `j`
at station `i` is `(points[j].x, points[j].y, z_i)` in part-local space.

```json
{
  "type": "loft-profile",
  "position": { "x": 0, "y": 0, "z": 0 },
  "stations": [
    { "z": 0, "points": [ { "x": -2, "y": -1.5 }, { "x": 2, "y": -1.5 }, { "x": 2, "y": 1.5 }, { "x": -2, "y": 1.5 } ] },
    { "z": 2, "points": [ { "x": -1.5, "y": -1 }, { "x": 1.5, "y": -1 }, { "x": 1.5, "y": 1 }, { "x": -1.5, "y": 1 } ] }
  ]
}
```

| Field | Contract |
| --- | --- |
| `position` / `rotation` / `scale` / `name` / `baseColor` / `parentGroupId` | Exactly as `add-part` / `sweep-profile` (name defaults to `Loft`). |
| `stations` | Required list of 2–32 exact `{ z, points }` records. `z` finite and strictly increasing (`invalid-loft-stations` / `degenerate-loft-stations` on `stations[i].z`). Each `points` list is a simple polygon of 3–32 finite `{ x, y }` points (`invalid-loft-section` family on the offending point/edge), every station carries the **same** point count (`mismatched-loft-points`; **no resampling** is ever performed), and every station is counter-clockwise with positive signed area (`clockwise-loft-section`). |
| `caps` | Optional: when true (the default), each end station gets one planar ngon cap face using the ring loop (no centre vertex; start reversed, end in ring order). Non-boolean is `invalid-loft-caps` on `caps`. |
| `smoothShading` | Optional: when true, band faces are tagged smooth and cap ngons stay flat. Defaults to flat. Non-boolean is `invalid-smooth-shading`. |

**Winding and split.** Band quads use the loop
`[ring_i[j], ring_i[next], ring_{i+1}[next], ring_{i+1}[j]]`, facing
outward for CCW stations under increasing `z` (signed volume is
positive for a capped loft). Bands are stored as quad records; a
nonplanar quad splits along the `(i,j)`–`(i+1,j+1)` diagonal — the
fan diagonal the GLB exporter triangulates convex faces along
(verified by decoding exported triangles). Counts: `stations × points`
vertices, `(stations−1) × points` band quads plus 2 cap ngons.

> **LIMIT — cross-station self-intersection is NOT detected.** Only
> each station polygon itself is validated (simple, CCW, equal counts).
> Twisted or otherwise incoherent correspondences between stations can
> self-intersect bands or fold the shell through itself, and
> `loft-profile` will happily emit that geometry. Author stations that
> correspond sanely (same start corner, same winding, gradual change).

**Parametric variant (S02).** With `"profileMode": "parametric"` the
same command lofts authored ellipse/superellipse sections instead of
explicit rings — five authored sections can yield 49 sampled rings
without raising the legacy 32-station explicit limit. The legacy form
above is byte-for-byte the default when `profileMode` is absent;
parametric-only fields without it, and mixed legacy/parametric station
records, reject (`invalid-loft-profile-mode` /
`invalid-parametric-station`). Section coordinates `(u, v, at)` map to
part space as `(u, v, at)` on `axis: "z"` (the default), `(at, u, v)` on
`"x"` and `(v, at, u)` on `"y"`.

```json
{
  "type": "loft-profile",
  "partId": "hull",
  "position": { "x": 0, "y": 0, "z": 0 },
  "profileMode": "parametric",
  "axis": "z",
  "segments": 24,
  "interpolation": "catmull-rom",
  "subdivisions": 12,
  "smoothShading": true,
  "stations": [
    { "at": -90, "shape": "superellipse", "width": 24, "upperHeight": 6, "lowerHeight": 6, "offsetY": 0, "exponent": 0.75 },
    { "at": -45, "shape": "superellipse", "width": 36, "upperHeight": 5, "lowerHeight": 10, "offsetY": 0, "exponent": 0.75 },
    { "at": 0, "shape": "superellipse", "width": 32, "upperHeight": 5, "lowerHeight": 9, "offsetY": 0.5, "exponent": 0.75 },
    { "at": 45, "shape": "superellipse", "width": 20, "upperHeight": 4, "lowerHeight": 6, "offsetY": 2, "exponent": 0.75 },
    { "at": 90, "shape": "superellipse", "width": 4, "upperHeight": 2, "lowerHeight": 2, "offsetY": 4, "exponent": 0.75 }
  ]
}
```

| Field | Contract |
| --- | --- |
| `profileMode` | Optional: `"parametric"` (S02) or `"outline"` (S03, below). Any other value is `invalid-loft-profile-mode` on `profileMode`. |
| `axis` | Optional (parametric only): `"x"`, `"y"` or `"z"` (default `"z"`), the loft direction. Other values are `invalid-loft-axis`. |
| `segments` | Required in parametric mode: ring points per sampled ring, a safe integer 3–32 (`invalid-segments` otherwise, `missing-field` when absent). |
| `interpolation` | Optional (parametric only): `"linear"` (default), `"smooth"`, `"catmull-rom"` or `"bezier"` — D02 interpolation of corresponding section points across stations. Other values are `invalid-loft-interpolation`. |
| `subdivisions` | Optional (parametric only): sampled intervals per station gap — one positive integer for every gap, or one positive integer per gap (unequal counts allowed; a list must have `stations.length − 1` entries). Defaults to 1; total intervals must be 1–256 (`invalid-loft-subdivisions` on `subdivisions` / `subdivisions[i]`). |
| `stations[i]` (parametric) | Required list of 2–32 exact `{ at, width, … }` records. `at` finite and strictly increasing. `width` is the full width and the height is either full `height` or distinct `upperHeight` + `lowerHeight` (finite, > 0; both forms together, or only one half-height, reject). Optional `shape` is `"ellipse"` (exponent 1) or `"superellipse"` (default); `exponent` is a signed-power roundness in [0.25, 4] (default 1, `invalid-exponent` outside, and non-1 on an ellipse rejects). Optional `offsetX` / `offsetY` and `rotationDegrees` (degrees, counter-clockwise) act in the section plane after the loop is sampled. Optional `in` / `out` are Bézier control sections with the same cross-section fields excluding `at` and nested handles; bézier interpolation requires `out` on the left station and `in` on the right station of every gap. Nonpositive authored dimensions are `invalid-loft-dimension`; all fields must already be finite numbers — expressions are never interpreted. |
| `recipe` | Optional (parametric mode only, default `false`): when `true`, persist a `longitudinal-loft` recipe beside the resolved part — normalized stations/parameters, owned vertex/face ids and the FNV geometry signature. Non-parametric modes reject the field as `unknown-field`; a non-boolean is `invalid-recipe`. Regenerate with `update-longitudinal-loft`; detach ownership with `bake-recipe`. |

**Sampling and winding.** Ring point `j` of a section is the
signed-power loop point at angle `2πj/segments` (near-axis trig values
snap to zero), rotated and offset in the section plane; increasing
angle is counter-clockwise. Unlike sections (ellipse vs superellipse,
different exponents or heights) interpolate by corresponding point
index, snapped exactly onto every authored knot. Dimensions are
checked **after** interpolation: a sampled ring whose width or height
goes nonpositive, or vanishes, rejects as `invalid-loft-dimension` on
`stations` even when every authored dimension is positive. Side cells
use the legacy band loop (outward winding on every axis, signed volume
positive), planar cells stay native quads and nonplanar cells split
along the first-to-third diagonal (the S01 joiner). `caps` (default
true) adds one flat ngon per end — start reversed, end forward — and
`smoothShading` tags side faces only. Counts: `(intervals + 1) ×
segments` vertices and `intervals × segments` side cells (the hull
above: 49 × 24 = 1,176 vertices, 1,152 side cells, at most 2,306 faces
with splits). Parametric parts use generated-mesh element ids
(`${partId}-vN` / `${partId}-fN`); the legacy explicit form keeps its
`-vertex-ring-` / `-face-band-` ids. Worst-case counts are charged
before any sampling, so a grid over the generated-mesh caps (8,192
vertices / 4,096 faces / 16,384 corners) rejects
`expansion-budget-exceeded` on `stations` and publishes nothing.

**Longitudinal loft recipes (editable hull stations).** Parametric
`loft-profile` with `"recipe": true` stores a `longitudinal-loft` record
in the same version-24 `recipes` array as annular and radial-assembly
recipes: normalized stations (resolved shape, width, upper/lower heights,
offsets, rotation, exponent and optional Bézier `in`/`out` sections),
`segments`, `axis`, `interpolation`, expanded per-gap `subdivisions`,
`caps`, `smoothShading`, plus owned vertex/face ids and an FNV-1a 64-bit
geometry signature. The resolved mesh remains the authoritative editable
geometry. `update-longitudinal-loft` regenerates the part in place for
matching topology and stable ids only: the same part id, parent,
transform, pivot, extras, authored keys and compatible face paint are
preserved (painted faces survive when their corner vertex ids are
unchanged). Station count, `segments`, `caps` and total interval changes
are unsupported topology changes and reject with `invalid-recipe-update`
plus corrective guidance; a regenerated mesh whose vertex/face ids or
face corner order differs rejects `recipe-conflict`. Manual geometry
edits or ownership drift reject `recipe-stale` with guidance to detach
and rebuild. `bake-recipe` detaches the record while leaving the
resolved mesh, paint and keys exact. One undo restores both update and
detach. Paired-control-surface recipes bound to this hull
(`create-paired-control-surfaces`) are refreshed in the same transaction:
only their owned mount group transforms are recomputed from the updated
station section, while descendant transforms and local slide/pitch tracks
below the mounts stay byte-identical; keyed mounts, drift, missing
children or cyclic/duplicate ownership reject the whole update atomically.

**Outline variant (S03).** With `"profileMode": "outline"` the same
command blends authored custom outlines and rounded rectangles
through a fixed seam with a matching segment count, and ends are
explicit (`capStart` / `capEnd` instead of the legacy `caps` boolean,
which outline mode rejects; legacy/parametric modes reject
`capStart`/`capEnd`). Section coordinates map to part space exactly
as in the parametric variant (`axis` default `"z"`).

```json
{
  "type": "loft-profile",
  "partId": "body",
  "position": { "x": 0, "y": 0, "z": 0 },
  "profileMode": "outline",
  "axis": "z",
  "segments": 16,
  "interpolation": "linear",
  "subdivisions": 2,
  "smoothShading": true,
  "capStart": { "type": "point", "depth": 3 },
  "capEnd": { "type": "round", "depth": 4, "steps": 3 },
  "stations": [
    { "at": -10, "shape": "custom", "points": [ { "x": -3, "y": -2 }, { "x": 3.5, "y": -1.5 }, { "x": 2, "y": 1 }, { "x": 0.5, "y": 3 }, { "x": -2.5, "y": 1.5 } ] },
    { "at": 0, "shape": "rounded-rectangle", "width": 7, "height": 5, "cornerRadii": [1.5, 1.5, 1, 1] },
    { "at": 10, "shape": "rounded-rectangle", "width": 6, "height": 4.4, "cornerRadii": [2, 0.5, 0.5, 2] }
  ]
}
```

| Field | Contract |
| --- | --- |
| `stations[i]` (outline) | Required list of 2–32 exact `{ at, shape, … }` records, `at` finite and strictly increasing. `shape: "custom"` carries `points`: a simple counter-clockwise polygon of 3–32 finite `{ x, y }` points (clockwise or non-simple outlines reject — never auto-reversed; the sweep-section polygon rules apply). `shape: "rounded-rectangle"` carries `width` / `height` (finite, > 0) and exactly four `cornerRadii` ≥ 0 CCW from the bottom-left corner (BL, BR, TR, TL; radius 0 is one sharp corner; adjacent radii summing beyond their shared edge reject `invalid-corner-radius`), plus optional `offsetX` / `offsetY` / `rotationDegrees` (degrees, after sampling). Cross-shape fields reject (`invalid-outline-station`). |
| `segments` (outline) | Required when `profileMode` is `"outline"`: matching ring points per sampled ring, 3–32. Custom outlines are perimeter-resampled to this count by arc length starting at authored point 0 (preserved verbatim as the seam); rounded rectangles distribute it equally per corner, so with any rounded station `segments` must be divisible by 4 (`invalid-segments` otherwise). |
| `interpolation` (outline) | Optional: `"linear"` (default), `"smooth"` or `"catmull-rom"` applied to corresponding ring points. `"bezier"` rejects in outline mode (no bézier handle outlines in v1). |
| `capStart` / `capEnd` | Optional (outline only), each defaulting to `"flat"`: `"flat"` is a centre-vertex fan in the end plane (start reversed, end in ring order); `"open"` adds no cap; `{ "type": "point", "depth": D }` adds one pole vertex at the end ring's centroid, `depth` **outward** along the end axis (start pole at `at0 − D`, end pole at `atLast + D`, on every axis); `{ "type": "round", "depth": D, "steps": S }` adds `S − 1` rings scaled about the centroid along a quarter ellipse (ring `k` at axial offset `D·sin(kπ/2S)`, radial scale `cos(kπ/2S)`) terminating in **one shared pole** — never duplicate pole vertices. `depth` is finite and > 0; `steps` is an integer 2–8. Malformed values (bare `"round"`/`"point"` strings, nonpositive depth, wrong/extra fields) reject `invalid-loft-cap` on the cap field or its sub-field. The legacy boolean `caps` rejects in outline mode, and `capStart`/`capEnd` reject in legacy/parametric modes. |
| `smoothShading` (outline) | When true, side bands and round-cap bands are tagged smooth; flat fans, point fans and round pole fans stay flat. |

**Sampling, winding and counts.** Every station resolves to exactly
`segments` counter-clockwise points with a stable seam (custom point
0; the bottom-left corner's tangent-in, or the sharp corner itself,
for rounded rectangles), then corresponding points interpolate along
`axis` at the same per-gap `subdivisions` schedule as the parametric
variant (total intervals 1–256), snapped exactly onto authored knots.
Dimensions are checked after interpolation (`invalid-loft-dimension`
on `stations`). Side cells and round-cap bands use the S01 joiner
(planar quads kept, nonplanar cells split along corners 0–2); signed
volume is positive for closed caps. Counts charge **all** cap rings
and worst-case splits before sampling: `(intervals + 1) × segments`
side vertices plus, per end, flat 1 vertex / `segments` faces, point
1 pole / `segments` faces, round `(steps − 1) × segments + 1`
vertices / `(2·steps − 1) × segments` faces, open nothing. Over-cap
grids (8,192 vertices / 4,096 faces / 16,384 corners) reject
`expansion-budget-exceeded` on `stations`. Outline parts use
generated-mesh element ids (`${partId}-vN` / `${partId}-fN`) like the
parametric variant.

**Budgets.** Preflighted like `sweep-profile` against the shared
expansion budgets; over-budget rejects with
`expansion-budget-exceeded` on `stations` and publishes nothing. (Hard
caps bound one legacy loft to 994 faces, so only the batch caps bind;
parametric lofts additionally charge their worst-case split faces;
outline lofts additionally charge every cap ring, pole and cap face.)
The loft commits as one undo step; its faces are ordinary editable faces.

**Compact native hull + conduit workflow (S07).** The modeling example
`native-hull-conduit` (fetch with
`{ "topic": "examples", "name": "native-hull-conduit" }`) pairs the
parametric hull above with the S04 spline conduit and an S05
`twist-part` on the conduit's stable id, in a single 1,185-byte
minified batch (well under the 2 KiB target) with **no expanded mesh
arrays**: the hull expands locally to 49 rings × 24 segments = **1,176
vertices** (1,152 side cells, two flat caps, at most 2,306 faces; knot
widths 24 → 36 → 32 → 20 → 4 and `offsetY` 0 → 4 give the visible
taper and asymmetric rise), and the conduit to 25 rings × 6 section
points = **150 vertices** / 146 faces, twisted 8° about `z` so the
first ring stays essentially pinned while the last ring carries the
full twist. All three command types are previewable, so the paired
forms preview in `render_scene` `previewBatch` (front, side and
three-quarter views) through the same planner that applies them:
change a station, re-preview for a fresh digest (the old digest
rejects the changed batch as `digest-mismatch`), then commit the
revised batch once with `apply_edits`. Opt in with
`includeCompactResult: true` for bounded created-part/face counts
instead of element lists; discover stored element ids with paged
`part-topology` queries. The whole construction is one undo step. For
cost comparison only (reported separately from visual fidelity), the
equal-sampling control from the geometry research — 25 legacy stations
× 16 authored ring points, 400 vertices / 386 faces — needs a
19,813-byte expanded batch, about 16.7× the compact fixture's bytes.

### `add-mesh`

Create one editable part from an externally authored indexed mesh —
part-local `vertices` (finite triples, `|component| <= 1000000`) plus
`faces`, each one ordered loop of 3–32 distinct zero-based indices stored
as a single native face with its corners preserved in order. Placement
follows `add-part` exactly (`position` required; `rotation`, `scale`,
`name` (default `Mesh`), `baseColor`, `parentGroupId` optional). The
generated part id is `part-mesh-r{baseRevision}-{index}`; vertex ids are
`${partId}-v{inputIndex}` and face ids `${partId}-f{inputIndex}`, with the
whole prefix suffix-shifted deterministically when any candidate id is
already occupied document-wide. Discover the stored ids through a
`part-topology` query; they are never guessed.

**Caller-chosen `partId` (D01).** `add-mesh`, `create-arc`,
`lathe-profile`, `extrude-profile`, `sweep-profile` and `loft-profile`
accept an optional `partId` with the `add-part` stable-id grammar
(1–128 characters, starting alphanumeric, then letters, digits, `.`, `_`
or `-`; malformed is `invalid-id` on `partId`). A supplied id must be unused
across parts and groups in the working document — duplicates (including
a group created earlier in the same batch, or a named part created
earlier in the batch) reject with `duplicate-id` on `partId` before any
element id is created, and the whole batch rolls back. Later commands in
the same batch may address the new part by that id (for example a named
`loft-profile` followed by `transform-part` on it); a forward reference
rejects `unknown-part` at the referencing index. A non-null
`parentGroupId` resolves on the working document too (unknown is
`unknown-group`, a part id is `invalid-parent`). Omitting `partId` keeps
the legacy generated id (`part-<kind>-r{baseRevision}-{index}`,
collision-suffixed deterministically) byte-identically, and vertex/face
ids always derive from the resolved part id.

```json
{
  "type": "add-mesh",
  "name": "Example shell panel",
  "position": { "x": 0, "y": 0, "z": 0 },
  "vertices": [[0, 0, 0], [2, 0, 0], [2, 1, 0], [0, 1, 0]],
  "faces": [
    { "indices": [0, 1, 2], "baseColor": [112, 128, 144, 255] },
    { "indices": [0, 2, 3], "baseColor": [200, 90, 60, 255] }
  ]
}
```

| Field | Contract |
| --- | --- |
| `vertices` | Required list of at most 8192 finite triples. Every vertex must be referenced by at least one face. |
| `faces[i].indices` | Required loop of 3–32 distinct indices forming one simple planar polygon (concave loops and collinear boundary corners included when triangulable). |
| `faces[i].baseColor` | Optional solid RGBA overriding the mesh `baseColor` for that face. |
| `faces[i].smoothShading` | Optional: stored only when `true`. |
| `faces[i].materialId` | Optional existing named material, resolved on the working document in batch order (same-batch creations count, forward references reject `unknown-material`). |
| `faces[i].mapping` | Optional `{ textureId, slot, uvs }` into an existing texture slot: unknown texture rejects `missing-texture`, a slot outside that texture rejects `invalid-mesh`, and `uvs` holds exactly one finite upper-left `{ u, v }` per corner (values outside 0–1 tile). No texture or material is ever created implicitly. |

**Topology.** No automatic welding and no global orientation reversal:
winding is preserved as authored. Zero-length or degenerate loops,
nonplanar loops, folded/backtracking corners, self-intersecting
(crossing or touching non-adjacent) edges, duplicate loops (even rotated
or reversed), triangulation that does not yield `n-2` non-degenerate
triangles, edges with over two incident faces, same-direction shared
edges and disconnected vertex fans reject with `invalid-topology`.
Boundary edges and disconnected components with disjoint indices are
allowed; watertightness and global self-intersection are **not**
promised. At most 4096 faces and 16384 corners per mesh, count-first
preflight (`expansion-budget-exceeded` before anything is built); the
shared batch expansion budgets also apply.

**Preview.** `add-mesh` is previewable through `render_scene`
`previewBatch` (G05): it plans on the same copy-on-write working copy as
apply, draws in that render only, and leaves the committed document,
revision, history, selection, dirty state and change journal untouched
on success and failure. Pass the returned `previewDigest` to
`apply_edits` with the identical batch to commit exactly what was
previewed (one undo step); a changed batch rejects `digest-mismatch`.
The profile creators (`create-arc`, `create-shape`, `create-surface`, `lathe-profile`,
`extrude-profile`, `sweep-profile`, `loft-profile`) are previewable on
the same terms
(D01): each only counts its geometry against the expansion budgets and
builds one fresh solid part on the working copy, so a named loft plus a
same-batch `transform-part` previews, applies with its digest, and
undoes as one step. Other generation commands reject by
`commands[i].type` index. `weld-parts` is previewable through the
asynchronous desktop worker path: it renders the verified disposable
candidate and binds generation, revision, commands and the worker-result
fingerprint into `previewDigest`, with commit recomputing/verifying the
result and rejecting drift (see
[desktop-mcp.md](./desktop-mcp.md#previewing-an-uncommitted-batch-previewbatch)).

### `set-metadata`

Replace a part's or group's entire extras record (bounded source-contract
JSON, B3/B5); `extras: null` clears the field entirely (absent, not
null-valued). Read it back with the `node-metadata` inspection query.
Limits: plain-object record, depth ≤ 8 (root = 1), ≤ 16 KiB serialized
UTF-8 per record (project total ≤ 256 KiB across records), finite JSON
values only, unsafe keys (`__proto__`/`constructor`/`prototype`)
rejected at any depth — all `invalid-metadata`. **Reserved rule:**
top-level keys starting with `_` are reserved for internal
attachment/source-contract namespaces and also reject with
`invalid-metadata` (nested `_` keys are unrestricted beyond the unsafe
three; imported extras may carry top-level `_` keys, only
command-authored writes are restricted). `nodeId` must name an existing
part or group (`unknown-node`); locked parts, locked groups and groups
with locked descendants reject with `part-locked`. An identical record
is a no-op. One undo step; only the node is reported.

```json
{ "type": "set-metadata", "nodeId": "wheel-0", "extras": { "steering": true, "position": [1, 2, 3] } }
```

### `set-asset-profile`

Attach an explicit spatial contract to one existing **top-level** group
(asset root), stored as `extras.assetProfile` (version 1) through the same
bounded extras machinery — other extras keys on the group are preserved,
and group transforms/children are never touched (no auto-rotation; read
it back with `node-metadata`, and it publishes unchanged as the root
node's GLB extras). `assetId` follows the stable-id grammar and must be
unique document-wide across profiles (`duplicate-id`). `family` is a
nonblank name of at most 120 code points. `units` must be exactly
`"meters"` and `up` exactly `"+Y"` (the only supported values).
`forward`/`right` are signed horizontal axes (`+X`/`-X`/`+Z`/`-Z`) that
must be distinct and not opposite — collinear pairs reject with
`invalid-asset-profile`; no handedness rule beyond distinctness.
`origin.position` is a finite `[x, y, z]` in **root-group local space**
with a nonblank `origin.label` (≤120 code points). A part id or nested
group as `rootGroupId` rejects with `invalid-root-group`; an unknown id
with `unknown-group`; locked self/descendants with `part-locked`. An
identical profile is a no-op. One undo step; only the group is reported.

```json
{
  "type": "set-asset-profile",
  "rootGroupId": "g-vehicle",
  "assetId": "vehicle.camper",
  "family": "vehicle",
  "units": "meters",
  "up": "+Y",
  "forward": "+X",
  "right": "+Z",
  "origin": { "position": [0, 0, 0], "label": "ground-center" }
}
```

### `create-socket`

Create one empty socket/placement-marker group under an existing parent
group: stable `groupId` (unused across parts and groups,
`duplicate-id`), nonblank `name` (also the group display name; unique
among sockets within the same top-level root subtree —
`duplicate-socket-name` — the same name under a different root is fine),
`role` one of `mount`/`ground-contact`/`hitch`/`placement`, finite
parent-local `position`, a finite-norm `rotation` (normalized before
storage), and optional `spanM` (finite, `> 0`) sizing the editor guide.
The group starts at unit scale with zero pivot and
`extras.socket = {version: 1, name, role, spanM?}`; later edits are
ordinary group transforms. `parentGroupId` must name an existing group
(`unknown-group`; a part id rejects with `invalid-parent`), and locked
parents — self, ancestors, or locked descendants — reject with
`part-locked`. Sockets draw editor-only axes/name guides (never in GLB
or renders; the empty group itself exports as a transform-only node
carrying the socket extras) and are excluded from Shared Rig recapture.
One undo step; reports the new group and its parent.

```json
{
  "type": "create-socket",
  "parentGroupId": "g-axle",
  "groupId": "g-socket-wheel-fl",
  "name": "wheel-fl",
  "role": "ground-contact",
  "position": { "x": 1, "y": 0, "z": 0.2 },
  "rotation": { "x": 0, "y": 0, "z": 0, "w": 1 },
  "spanM": 1.2
}
```

### `snap-sockets`

Mate two authored socket groups by moving one explicit assembly root.
Resolve `movingRootId` (part or group), `movingSocketId` and
`targetSocketId` against validated `extras.socket` groups, then place the
moving root so its socket frame mates with the target. The documented
convention: a socket's local **+Y is the mating axis**; the two socket
frames mate anti-parallel (a proper 180° flip about the socket's local X);
`rollDegrees` (finite, default 0) then turns about the moving socket's own
+Y with 0 aligning the moving +X to the target +X; `offset` (finite vec3,
default zero) clears in the **target socket's local axes**. The moving root
is translated and rotated rigidly in its parent frame, preserving its
authored scale, pivot, descendants and unrelated keys. `fitRevision` must
equal the batch `baseRevision` and comes from a `socket-fit` query.

Refusals: `unknown-moving-root`, `unknown-socket`,
`moving-socket-outside-root` (the moving socket must sit inside the moving
root), `target-in-moving-subtree` (a target inside the moving subtree would
move with the fit), `role-mismatch` (only `mount`/`hitch` pair, or
same-role `placement`/`ground-contact`), `animated-target` (keyed moving
root, socket or target frames), `transform-not-representable` (mirrored,
sheared or singular frames, or a pose the authored scale cannot reproduce
in the parent frame) and `part-locked` for locked moving assemblies.
`fitRevision` older than `baseRevision` rejects `stale-preview`; ahead
rejects `invalid-preview-revision`. One undo step; reports the moved root.

```json
{
  "type": "snap-sockets",
  "movingRootId": "group-shuttle",
  "movingSocketId": "socket-shuttle-hitch",
  "targetSocketId": "socket-dock-mount",
  "fitRevision": 8,
  "rollDegrees": 90,
  "offset": { "x": 0, "y": 0.05, "z": 0 }
}
```

### `recolor-faces`

Recolour many faces atomically through one reusable bounded
`FaceSelector`. The command applies exactly the existing per-face paint
semantics to every matched face, in stable match order: an unmapped
(solid) face takes `color` as its `baseColor` exactly as `set-part`
recolours unmapped faces (it stays unmapped), and a mapped face is
filled exactly as `fill-face` fills it — texel centres inside the
face's UV polygon, clipped to its atlas slot, `baseColor` untouched,
and never a new paint allocation (`make-face-paintable` first if a
solid face needs a slot). One command is one undo step through both
`execute` and `executeAsync`; `paint-gradient` and `paint-stripes`
below reuse the same selector type and per-face semantics.

```json
{
  "type": "recolor-faces",
  "selector": {
    "groupId": "g-band",
    "includeDescendants": true,
    "faceIndexRange": { "start": 0, "end": 3 },
    "orientation": { "axis": "y", "sign": "positive" }
  },
  "color": [200, 100, 50, 255]
}
```

| Field | Contract |
| --- | --- |
| `selector` | Required exact-record `FaceSelector` (below). Unknown fields at any level are `unknown-field`; shape problems are `invalid-face-selector` (or `missing-field` / `invalid-id` where noted). |
| `color` | `[r, g, b, a]` paint colour, each channel an integer in `0`–`255`. |

**Selector forms (exactly one).** Either `faceIds` alone, or any subset
of the scope/filter fields; mixing them rejects with
`invalid-face-selector` on `selector.faceIds`. All provided scoped
criteria AND-intersect.

| Selector field | Contract |
| --- | --- |
| `faceIds` | Explicit form: 1–4,096 exact stored face ids, duplicate-free (duplicates, empty lists and over-cap lists are `invalid-face-selector`; blank/non-string entries are `invalid-id`). Resolution keeps list order. An unknown id at apply time rejects the whole batch with `unknown-face` on `selector.faceIds[i]`. |
| `groupId` / `partId` | Scope form: at most one may be present (both is `invalid-face-selector` on `selector.partId`). Unknown scopes reject with `unknown-group` / `unknown-part` on the selector field (a part id as `groupId` is `unknown-group` and vice versa). Scoped matches walk document part order, then mesh face order. |
| `includeDescendants` | Group scopes only (presence without `groupId` is `invalid-face-selector`, mirroring scoped inspection queries); default `false` (direct children only). |
| `faceIndexRange` | Exact `{ start, end? }` record of nonnegative safe-integer per-part mesh-order indices, inclusive, with `end >= start` when present. Missing `start` is `missing-field`. Ranges clamp to existing faces, so a range past the last face simply matches nothing. |
| `orientation` | Exact `{ axis, sign }` record: `axis` is `x`/`y`/`z`, `sign` is `positive`/`negative` (bad values are `invalid-face-selector`; missing members are `missing-field`). Matches faces whose LOCAL (part-space, pre-transform) Newell normal has `axis` as its dominant component — the largest absolute component, ties keeping the earliest x/y/z axis — with that component's sign. Degenerate faces (no normal) never match an orientation criterion. |

An empty selector object `{}` selects every face in the document. At
most 4,096 faces may match one command (`MAX_RECOLORED_FACES_PER_COMMAND`,
preflighted before any paint): over-cap rejects with
`face-selector-too-large` on `selector` and publishes nothing. If any
matched face sits on a locked part (the owning part's lock, per the
shared edit policy), the whole command rejects with `part-locked` on
`selector`. A malformed mapped face (missing texture/invalid region)
rejects on `selector` with the same codes `fill-face` uses. An empty
scope match — and faces already carrying the target colour — are
successful no-ops: no affected face ids, no revision bump when nothing
else changed. Affected ids record every actually recolored face (in
match order) plus each mutated texture id. Recoloring never changes a
neighbouring face beyond `fill-face`'s own slot clipping: texels
outside a matched face's UV polygon/slot keep their exact bytes, and
unmatched faces keep their records.

The `color-consolidation-proposal` inspection query returns one such
`recolor-faces` command per changed representative as one apply-ready batch
with a preview digest; applying that exact batch through `apply_edits` keeps
one undo step and rejects stale or changed proposals atomically. The proposal
never selects locked, mapped/shared-UV, transparent/alpha, material-bound or
emissive faces.

### `paint-gradient`

Paint a per-face faceted gradient over the faces matched by a
`FaceSelector` (same selector forms, resolution order, 4,096-face cap
and atomic preflight as `recolor-faces`), in one command and one undo
step. Each matched face receives exactly one flat colour — the gradient
is faceted per face, never ramped per texel inside an atlas slot —
applied with exact `recolor-faces` per-face semantics: solid faces take
the computed colour as `baseColor` (staying unmapped, no allocation) and
mapped faces are filled through the shared `fill-face` core (texel
centres inside the face UV polygon, clipped to its slot, `baseColor`
untouched, never an allocation).

```json
{
  "type": "paint-gradient",
  "selector": { "partId": "part-planet" },
  "direction": { "x": 0, "y": 1, "z": 0 },
  "stops": [
    { "offset": 0, "color": [10, 10, 40, 255] },
    { "offset": 1, "color": [255, 200, 80, 255] }
  ]
}
```

| Field | Contract |
| --- | --- |
| `selector` | Required `FaceSelector`, exactly as for `recolor-faces`. |
| `direction` | Required strict finite `{x, y, z}` part-local axis, normalized in code. Non-finite components are `invalid-transform`; a zero direction (or a non-finite norm) is `invalid-gradient-direction` on `direction`. |
| `stops` | Required list of 2–32 exact `{offset, color}` records. `offset` is a finite number in `[0, 1]`, strictly increasing across the list; `color` is `[r, g, b, a]` with each channel an integer in `0`–`255`. |

#### Parameter space (part-local, per part)

For every matched face, in stable match order:

1. **Centroid** — the arithmetic mean of the face's corner vertex
   positions in **part-local mesh space** (the authored corner list,
   duplicates counted as listed). A face with no corners, or one
   referencing a missing vertex, has no centroid and rejects the whole
   batch with `unknown-vertex` on `selector` before anything is painted.
2. **Projection** — `proj = centroid · normalize(direction)`.
3. **Normalization (per part)** — within each part separately,
   `u = (proj − min) / (max − min)` over that part's matched faces only,
   so `u ∈ [0, 1]` per part. **Zero extent** (`max == min`, including a
   single matched face) gives **`u = 0.5`** for every matched face of
   that part (reversing `direction` does not change it). Because
   normalization is per part, adjacent parts seam at their boundary:
   each part's own extremes hit the exact end stops regardless of the
   other parts' extents. This seam is the defined behaviour.
4. **Colour** — piecewise-linear between stops in straight (non-
   premultiplied) RGBA channels, each channel rounded with
   `Math.round`; `u` below the first offset or above the last offset
   **clamps** to the first/last stop colour; `u` exactly at a stop
   offset returns that stop's colour exactly. Reversing `direction`
   maps `u → 1 − u` exactly, mirroring every face's colour.

All colours, locks and mapped-face validity are preflighted before any
paint is planned: any failure (unknown faces/scopes, `part-locked`,
`missing-texture`, `unknown-vertex`, the 4,096 cap) rejects the whole
batch and leaves the committed document untouched — no partial paint.
An empty match, and faces already carrying their computed colour, are
successful no-ops (no affected ids, no revision bump when nothing else
changed). Affected ids record changed faces in match order plus each
mutated texture id.

### `paint-stripes`

Paint repeating flat stripes over the selected faces, in the same
per-part part-local parameter space as `paint-gradient` (part-local
centroid projected onto the normalized `direction`, normalized per
part to `u ∈ [0, 1]`, zero extent `u = 0.5`), with the same selector,
cap, preflight/no-partial-paint, per-face application and no-op rules.
One flat colour per face, one undo step.

```json
{
  "type": "paint-stripes",
  "selector": { "partId": "part-ring" },
  "direction": { "x": 1, "y": 0, "z": 0 },
  "colors": [[255, 0, 0, 255], [0, 0, 255, 255]],
  "period": 0.25,
  "phase": 0.125
}
```

| Field | Contract |
| --- | --- |
| `selector` | Required `FaceSelector`, exactly as for `recolor-faces`. |
| `direction` | Required strict finite part-local axis, normalized in code; zero/non-finite-norm is `invalid-gradient-direction`. |
| `colors` | Required palette of 2–32 RGBA colours (`invalid-stripe-palette` on `colors` for shape/count problems; `invalid-color` per bad entry). |
| `period` | Required finite stripe width in `u` units, in `(0, 1]`; `0`, negative, over-1 and non-finite values are `invalid-stripe-period`. |
| `phase` | Optional finite offset in `[0, 1)`, default `0`; out-of-range values are `invalid-stripe-phase`. |

The stripe for a face is
`stripeIndex = floor((u + phase) / period) mod colors.length`:
`u + phase` landing exactly on a multiple of `period` takes the
**higher** stripe (floor semantics). The degenerate `period = 1` with
`phase = 0` is a single band spanning the whole closed range, so every
face — including the `u = 1` endpoint — takes `colors[0]` (the one
documented exception to the floor advance at the range endpoint).

### Named materials: `create-material`, `update-material`, `delete-material`, `assign-material`, `detach-material`

A named material is one stable palette entry (`{id, name, color}`) shared
by every face assigned to it. Assign the material once across many
assemblies, then change its colour in one `update-material` and every
assigned solid face follows — no repainting. Assignments persist in
native archives (format version 6; older documents load with no
materials and unassigned faces) and resolve for both the editor viewport
and GLB export through the single shared resolver
`resolveFaceAppearanceColor(document, face)`.

```json
{ "type": "create-material", "materialId": "mat-crimson", "name": "Crimson", "color": [190, 20, 80, 255] }
{ "type": "assign-material", "selector": { "partId": "part-sign" }, "materialId": "mat-crimson" }
{ "type": "update-material", "materialId": "mat-crimson", "color": [210, 40, 90, 255] }
{ "type": "detach-material", "selector": { "partId": "part-sign" } }
{ "type": "delete-material", "materialId": "mat-crimson" }
```

| Command | Contract |
| --- | --- |
| `create-material` | Required caller-stable `materialId`, nonblank `name` (≤120 code points) and RGBA `color`, plus optional appearance fields. A duplicate id is `duplicate-material`. |
| `update-material` | Existing `materialId` plus at least one patchable field (`invalid-material-update` when neither). Unknown is `unknown-material`. An identical update is a no-op. |

**Appearance fields (M1–M5)** on both commands: `unlit` (boolean|null),
`emissive`/`mapTint` (linear `[r,g,b]` triples, finite in [0,1], or null),
`alphaMode` (`OPAQUE`/`MASK`/`BLEND`|null) and `alphaCutoff` (finite ≥0,
or null). Patch semantics: omitted = preserved; explicit `null` resets
that field to absent/default (`unlit`→lit, emissive/mapTint→none,
alphaMode→unspecified, alphaCutoff→absent with MASK resolution default
0.5). Black emissive and identity mapTint also store as absent.
Unsupported combinations reject with `invalid-material-appearance`:
resulting record unlit + non-black emissive, or a cutoff while the
resulting mode is not MASK. `update-material` also rejects when any
referencing face sits on a locked part (`part-locked`); the id never
changes. Read effective values (with usage counts) via the paged
`materials` inspection query.
| `delete-material` | Existing `materialId`; unknown is `unknown-material`. Rejects with `material-in-use` while any face references it — detach first. |
| `assign-material` | Required `FaceSelector` (exactly as `recolor-faces`) plus an existing `materialId` (`unknown-material`). Sets the assignment on every matched solid or mapped face, atomically, under the same 4,096-face cap (`face-selector-too-large`), lock (`part-locked`) and resolution rules. Empty matches are no-ops. |
| `detach-material` | Required `FaceSelector`, with the same cap/lock/resolution rules. Clears assignments on matched faces; unassigned faces are unchanged. |

**Appearance precedence** (the shared resolver):

| Rank | Source | Rule |
| --- | --- | --- |
| 1 | Mapped texture | Highest. An assignment is invisible on a mapped face; the texture renders (and exports) exactly as before. |
| 2 | Assigned material colour | On solid (unmapped) faces, overrides the face `baseColor`. |
| 3 | `baseColor` | Fallback. A dangling `materialId` (no such material) is treated as unassigned and also resolves here. |

**Paint interaction.** Painting is a local override: `recolor-faces`,
`paint-gradient` and `paint-stripes` on a material-assigned **solid**
face clear its `materialId` (the painted colour becomes its `baseColor`).
The same commands — and single-face `fill-face` — on a mapped assigned
face paint texels through the existing cores and **keep** the assignment
(texture precedence makes it invisible, but it is still there if the face
is ever unmapped). `set-part` `baseColor` does **not** clear
assignments: it rewrites the fallback `baseColor` underneath, and the
material colour still wins on assigned solid faces.

**Duplicates.** `duplicate-part`, the array/scatter copies and
`mirror-group` copies carry `materialId` **by reference**: the copy
shares the same named material (one update recolours original and
copies), while every texture/atlas region stays independent as before.
Painting a solid face of a copy detaches only that copy face.

**Inspection.** Face rows carry `materialId` (`string | null`) — in full
inspection and as an allowlisted field (`'materialId'`) for scoped faces
queries. Summary and compact-result totals carry `materialCount`.
Assignment changes appear in the changes journal as modified faces.
Create/update/delete record the material id in `affected.materialIds`.

### `simplify-parts` (preview, then apply)

Run the editor Simplify Model seam merge over one scoped part set,
pinned to a prior read-only `simplify-preview` query. The merge removes
redundant seams inside each part: two faces merge only when they are
coplanar with the same outward facing and meet along one full clean
two-face edge (split seam endpoint ids are welded inside the candidate
faces and orphaned vertices pruned). A merged region needs one safe
appearance strategy — exactly equal solid colours, one shared affine
UV map on one texture, or uniform legacy slot paint that Join Faces
can bake; mixed solid/mapped components, mismatched textures, detailed
(non-uniform) mapped paint and differing solid colours stay separate.
The earliest face in a region keeps its id. Part ids, names, parents,
transforms, pivots and animation membership are preserved, and no part
is ever deleted — `enclosed-part` hints from the geometry query are
reported separately and are never acted on by simplification.

```json
{ "type": "simplify-parts", "groupId": "group-building", "includeDescendants": true, "previewRevision": 7 }
```

| Field | Contract |
| --- | --- |
| `groupId` / `partId` | Optional scope exactly as the scoped reads (omit both for the whole scene). Mutually exclusive (`invalid-simplify-scope`); unknown ids are `unknown-group` / `unknown-part`. |
| `includeDescendants` | Group scopes only (otherwise `invalid-simplify-scope`); defaults to false. |
| `previewRevision` | Required nonnegative safe integer (`missing-field` / `invalid-preview-revision`). Must equal the batch `baseRevision`: an older value rejects with `stale-preview`, a value ahead of `baseRevision` with `invalid-preview-revision` (both on `previewRevision`). A stale envelope `baseRevision` stays the pre-existing `stale-revision` result. |

| Skip reason | Meaning | Apply effect |
| --- | --- | --- |
| `locked` | Part is locked in the host `PartViewState`. | Strict reject (below). |
| `hidden` | Part is hidden in the host `PartViewState`. | Strict reject. |
| `nonuniform-material` | Faces one merged region would consume carry conflicting `materialId` assignments; the merge survivor would drop one side. A uniform assignment across the region is restored onto the survivor instead. | Strict reject. |
| `unsupported` | The mesh cannot be analysed (e.g. a face references a missing vertex). | Strict reject. |

**Strict apply rule.** Classification is re-derived deterministically
against the working document (the apply never consumes preview pages).
If any scoped part classifies as `skipped`, the whole batch rejects
untouched with `simplify-part-skipped`, naming the first skipped part
and its reason — narrow the scope (or fix/unlock/show the part) and
re-preview. This preview-first workflow is deliberate: a batch never
silently simplifies only part of the named scope. Unchanged parts are
left untouched and never fail the command; an all-unchanged or empty
scope is a successful no-op (same revision, empty affected lists).
More than 512 scoped parts rejects with `simplify-scope-too-large`.
Component-level refusals inside the merge (nonmanifold seams, split
shells without a clean seam, holes, point contacts, differing paint)
are not skips: those faces stay separate while other clean seams in
the same part still merge.

Changed parts are recorded in `affected.partIds`, with their surviving
faces/vertices (and any texture records the merge allocated or
repainted) in the face/vertex/texture lists; the compact result's
negative `faceDelta` reconciles with the preview's polygon savings.
The whole command is one undo step: one Undo restores the
pre-simplify meshes exactly, and Redo reapplies them. See
[live-editor-api.md](./live-editor-api.md#simplify-preview) for the
preview result shape and totals semantics.

**Reviewing a candidate render first.** `simplify-parts` is previewable
through `render_scene.previewBatch` with the same planner, strict skip
and material/appearance-conflict refusal rules, `previewRevision` pin
checks and host lock/hidden state as apply. A successful preview returns
the rendered candidate with `previewDigest` and a `previewImpacts` entry
carrying the same totals as `simplify-preview`; commit the identical
command with the digest to get matching pixels and counts. Skipped scoped
parts, stale/future `previewRevision` values and late batch failures
return the apply issue path/message and draw nothing; see
[desktop-mcp.md](./desktop-mcp.md#previewing-an-uncommitted-batch-previewbatch).

### `set-primitive-segments` (preview, then apply)

Change the tessellation resolution of eligible round primitives
(cylinder, tube, sphere) **in place**, pinned to a prior read-only
`primitive-segments-preview` query. The mesh is replaced with fresh
builder output at the target count; the part record is preserved
verbatim apart from `mesh` — part id, name, parent, position,
rotation, scale and pivot all survive, so animation keys (keyed by
node id) and shared-rig membership are untouched. Face and vertex
ids are regenerated deterministically from the part id by the
builder and are **not** preserved (node identity is; mesh-element
identity is not). Shading comes from the recognized builder
`smoothShading` parameter (cylinder/tube sides smooth, caps/rims
flat; whole sphere smooth). A uniform `materialId` is reapplied to
every rebuilt face; a uniform base colour is passed to the builder
as its `baseColor` parameter.

```json
{ "type": "set-primitive-segments", "groupId": "group-building", "includeDescendants": true, "segments": 8, "previewRevision": 7 }
```

| Field | Contract |
| --- | --- |
| `groupId` / `partId` | Optional scope exactly as the scoped reads (omit both for the whole scene). Mutually exclusive (`invalid-primitive-segments-scope`); unknown ids are `unknown-group` / `unknown-part`. |
| `includeDescendants` | Group scopes only (otherwise `invalid-primitive-segments-scope`); defaults to false. |
| `segments` | Required; must be 8, 16 or 32 (`missing-field` / `invalid-segments`). This is the builder's supported set for every round kind, so no per-kind range check reaches planning: cylinder radial (caps stay single ngons), tube radial on both walls together, sphere width with latitude rings derived as `segments/2−1`. |
| `previewRevision` | Required nonnegative safe integer (`missing-field` / `invalid-preview-revision`). Must equal the batch `baseRevision`: an older value rejects with `stale-preview`, a value ahead of `baseRevision` with `invalid-preview-revision` (both on `previewRevision`), exactly as `simplify-parts`. |

Parts store no primitive descriptor, so eligibility is
**rebuild-recognition**: (vertex, face) counts identify at most one
round candidate `{cylinder, tube, sphere} × {8, 16, 32}`, then the
mesh must deep-equal builder output for its current parameters
(exact vertex positions in order, face loops as index sequences,
smooth/two-sided flags per face) with uniform solid paint and one
uniform material assignment. The preview reports the recognized
`primitiveKind`/`currentSegments` even for skipped round parts.

| Skip reason | Meaning | Apply effect |
| --- | --- | --- |
| `hidden` | Part is hidden in the host `PartViewState`. | Strict reject (below). |
| `locked` | Part is locked in the host `PartViewState`. | Strict reject. |
| `mapped-paint` | Any face carries a texture mapping; paint cannot remap to new topology. | Strict reject. |
| `nonuniform-material` | More than one distinct `materialId` (null counts). A uniform assignment is reapplied to every rebuilt face instead. | Strict reject. |
| `painted-mesh` | More than one distinct solid base colour. (A single uniform colour is a builder parameter and is preserved.) | Strict reject. |
| `unsupported-kind` | Mesh matches no round-primitive topology by count (a mesh deep-equal to a non-round builder, e.g. box, names that kind in `primitiveKind`). | Strict reject. |
| `edited-mesh` | Round-primitive counts match a builder but content differs (moved vertices, changed topology or shading flags). | Strict reject. |
| `segments-out-of-range` | Target outside the kind's builder-supported range. Unreachable while all round kinds share {8, 16, 32} and the validator enforces that set. | Strict reject. |

**Strict apply rule.** Classification is re-derived deterministically
against the working document (the apply never consumes preview
pages). If any scoped part classifies as `skipped`, the whole batch
rejects untouched with `primitive-segments-part-skipped`, naming the
first skipped part and its reason — narrow the scope to the eligible
subgroup and re-preview. Parts already at the target count are
`unchanged`: left untouched and never failing the command; an
all-unchanged or empty scope is a successful no-op (same revision,
empty affected lists). More than 512 scoped parts rejects with
`primitive-segments-scope-too-large`.

Changed parts are recorded in `affected.partIds` with their new
face/vertex ids (and parent groups); the compact result's `faceDelta`
(after − before face totals) reconciles with the preview totals, and
the journal reports the part as modified with the dropped face ids
removed (builder ids overlap across resolutions — e.g. `side-0..7`
persist from 32 → 8 while `side-8..31` are removed). The whole
command is one undo step: one Undo restores the pre-edit document
deep-equal, and Redo reapplies. See
[live-editor-api.md](./live-editor-api.md#primitive-segments-preview)
for the preview result shape, totals semantics and the
geometry → simplify-preview → primitive-segments-preview → apply
route.

### `bulk-edit-parts` (preview, then apply)

Apply one transactional property patch to every part matched by a
filtered, bounded scope. Resolve matches first with a
`bulk-edit-preview` inspection query, then echo its `revision` as the
command's required `previewRevision`:

```json
{
  "type": "bulk-edit-parts",
  "scope": {
    "groupId": "group-district",
    "includeDescendants": true,
    "nameFilter": { "kind": "contains", "value": "Vent" }
  },
  "previewRevision": 8,
  "baseColor": [32, 40, 48, 255],
  "materialId": "material-vent",
  "translation": { "x": 0, "y": 0.25, "z": 0 }
}
```

`scope` is an exact record holding exactly one of `partIds` (1–256
unique stored ids) or `groupId`. `includeDescendants` requires
`groupId`; `nameFilter` is a case-sensitive `{ kind, value }` record
where kind is `exact`, `prefix`, `suffix` or `contains`. Matches are
resolved in document order (explicit ids are reordered), then the
filter intersects the set. At most 256 matches
(`part-scope-too-large`); unknown explicit ids reject
`unknown-part`, unknown group scopes `unknown-group`, and an empty
match is a successful no-op.

The patch takes at least one of `name`, `baseColor`, `materialId`,
`translation`, `rotation` or `scale`. Semantics reuse the single
commands: `name`/`baseColor` follow `set-part` (unmapped faces change;
mapped faces keep their texture, UVs and base colour), `materialId`
follows `assign-material` on every face of every matched part, and the
transform fields apply one `transform-parts` world delta about the
resolved set's combined world-bounds centre. `previewRevision` must
equal `baseRevision` (`stale-preview` / `invalid-preview-revision`).

Every matched part must be unlocked (`part-locked`); a transform patch
also requires every matched part visible in host view state
(`part-hidden`). Linked-instance copy descendants reject
`linked-instance` unless the patch is material-only (the permitted
per-instance override). Nothing is applied on any failure. The whole
bulk edit is one undo step.

Editor view visibility stays separate: Hide/Restore controls change
only the session `PartViewState`, never the project, revision, undo
history or export visibility. Hidden parts remain saved and exported.

**Reviewing a candidate render first.** `bulk-edit-parts` is previewable
through `render_scene.previewBatch` with the same planner, previewRevision
pins, filtered scope, material/unknown-target, lock, hidden-transform and
linked-instance rules as apply. A successful preview returns the rendered
candidate with `previewDigest` and a `previewImpacts` entry carrying the
bulk-edit-preview counts (`partCount`, `faceCount`, `mappedFaceCount`,
`hiddenPartCount`, `lockedPartCount`) measured on the working document
before the command applies; changing the filter or scope changes both the
counts and the digest. Rendered pixels and impacted geometry match the
committed result after applying the identical command with the digest,
and one Undo restores prior transforms, names, colours and materials;
see
[desktop-mcp.md](./desktop-mcp.md#previewing-an-uncommitted-batch-previewbatch).

### `create-paint-sheet`

Create a fresh arbitrary-UV paint sheet and map one solid face onto it
as its first face — the alternative to `make-face-paintable`'s shared
32×32 atlas slot when a face needs a continuous custom layout. The
sheet is a new texture record with imported-image semantics (`kind:
imported`, source `{name, uri: null, mimeType: "image/png", width,
height, wrap: "clamp"}`, the part as sole owner) filled with
`background`. The face loop is projected with the atlas planar basis
(first-edge tangent, Newell normal) and fitted inside the sheet
preserving aspect, centred in the leftover space, with UVs at pixel
centres in upper-left-origin coordinates (`u = (px + 0.5) / width`).
The face keeps its `baseColor` and takes `slot: 0` on the sheet (the
imported-face convention); every existing slot page is untouched.

```json
{
  "type": "create-paint-sheet",
  "textureId": "sheet-cabinet",
  "name": "Cabinet Sheet",
  "partId": "part-wall",
  "faceId": "face-wall-front",
  "width": 1024,
  "height": 512,
  "background": [32, 64, 128, 255]
}
```

| Field | Contract |
| --- | --- |
| `textureId` | Stable id for the new sheet; must be unoccupied (`duplicate-id` on `textureId`). |
| `name` | Nonblank sheet name (≤120 code points), carried as the texture's source/image name, including in GLB export. |
| `partId` / `faceId` | Existing part (group ids are `unknown-part`) and a face on it (`unknown-face`, distinct foreign message). Locked part is `part-locked`; a mapped face is `already-mapped`. |
| `width` / `height` | Integers 1–4096, with `width × height ≤ 8,388,608` pixels, checked in the validator before allocation (`invalid-sheet-size`). |
| `background` | Solid RGBA fill for every sheet texel. |

A face whose planar projection has zero area rejects with
`zero-projection-area` on `faceId` before anything is allocated. The
result reports the part, the face and the new texture. Subsequent
`fill-face`/`draw-face-shape` painting on the face writes the fitted
polygon over the whole sheet (imported faces are not slot-clipped).

### `project-uv`

Project 1–256 distinct faces of one part into one continuous UV
rectangle on an existing non-atlas sheet texture, using one shared
projected AABB over all selected faces' corner positions on a chosen
part-local plane. Faces must be solid or already arbitrarily mapped
onto that same sheet; pixels are never touched and corner ordering is
preserved. This is the layout primitive behind multi-panel stripes:
shared-edge corners land on identical UVs, so paint flows across seams.

```json
{
  "type": "project-uv",
  "partId": "part-wall",
  "faceIds": ["face-wall-front", "face-wall-back"],
  "textureId": "sheet-cabinet",
  "plane": "XY",
  "rect": { "x": 0, "y": 0, "width": 512, "height": 256 }
}
```

| Field | Contract |
| --- | --- |
| `partId` | Existing part (group ids are `unknown-part`); locked is `part-locked`. |
| `faceIds` | 1–256 distinct stored ids on the part, each solid or same-sheet arbitrary (`unknown-face` unknown/foreign; `mismatched-sheet` for other-texture or atlas-slot faces). |
| `textureId` | Existing texture (`unknown-texture`); a shared atlas page rejects with `atlas-texture-target`. |
| `plane` | `XY` (u=x, v=y), `XZ` (u=x, v=z) or `ZY` (u=z, v=y); anything else is `invalid-plane`. |
| `rect` | Exact integer `{x, y, width, height}` with x, y ≥ 0 and width, height ≥ 1, fully inside the texture (`invalid-paint-region`). |
| `flipU` / `flipV` | Optional booleans (default false; non-boolean is `invalid-flip`). |

**Mapping (pinned).** Per corner, `norm = (p − min) / extent` on each
plane axis over the shared AABB; `flipU` mirrors `normU`. Then
`px = rect.x + normU × (rect.width − 1) + 0.5` and
`py = rect.y + (flipV ? normV : 1 − normV) × (rect.height − 1) + 0.5`
— the positive second axis points up (toward smaller pixel rows)
unless `flipV` inverts it — and `uv = (px / textureWidth, py /
textureHeight)` at pixel centres in upper-left-origin coordinates. A
face with zero projected extent on either axis rejects with
`collapsed-face` naming the face. Selected faces take the sheet with
`slot: 0` and replaced UV loops; `baseColor` is unchanged. Locking
applies to the selected faces' part only — locked sharer faces on
other parts referencing the sheet are untouched. A changed projection
reports the part, the face ids in selection order, and the texture id
only when a solid face newly referenced it. Because a projection
changes the sheet's UV signature, a live external link to that sheet
ends through the coordinator's existing observe/invalidate protocol
after commit; a rejected batch leaves the signature (and link)
untouched.

### `transform-uv`

Numerically transform the UV loops of 1–256 faces that are already
arbitrarily mapped onto one same sheet: scale about a pivot, rotate by
clockwise quarter turns, then translate by integer pixels — all in
continuous pixel coordinates. Geometry, pixels and corner order never
change; only the selected faces' UV loops move. Overlapping results
are allowed (islands may cover each other or unselected faces).

```json
{
  "type": "transform-uv",
  "partId": "part-wall",
  "faceIds": ["face-wall-front"],
  "pivotPx": { "x": 256, "y": 128 },
  "scale": { "x": 1.5, "y": 0.5 },
  "quarterTurns": 1,
  "offsetPx": { "x": 2, "y": -3 }
}
```

| Field | Contract |
| --- | --- |
| `partId` / `faceIds` | Existing part (group ids are `unknown-part`; locked is `part-locked`) and 1–256 distinct face ids on it. Every face must already be arbitrarily mapped onto one same sheet: solid faces, atlas-slot faces, other-texture faces and mixed sheets reject with `mismatched-sheet`; a face whose texture record is gone rejects with `missing-texture`. |
| `pivotPx` | Exact finite `{x, y}` pixel pivot (upper-left origin); scale and rotation act about it. |
| `scale` | Exact `{x, y}` factors, each finite and in `(0, 1000]`; otherwise `invalid-transform`. Applied first. |
| `quarterTurns` | Safe integer, normalized mod 4 (negative values allowed, `-1 ≡ 3`). One clockwise turn in screen coords maps `(dx, dy) → (−dy, dx)`. |
| `offsetPx` | Exact `{x, y}` safe-integer translation, applied last. |

**Formula (pinned).** Per corner, with texel-centre continuous pixel
coords `p = (u·texW − 0.5, v·texH − 0.5)`: `p1 = pivot + scale ⊙ (p −
pivot)`; `p2 = pivot + CW^turns(p1 − pivot)`; `p3 = p2 + offsetPx`;
`uv' = ((p3.x + 0.5) / texW, (p3.y + 0.5) / texH)`. The transform is
applied once per loop from each corner's own UVs, so shared corners
with agreed UVs stay agreed exactly. If any resulting UV falls outside
`[0, 1]`, the batch rejects with `uv-out-of-bounds` naming every
offending face id (pre-existing out-of-bounds UVs on selected faces
must be brought back inside by the transform; out-of-bounds UVs on
unselected faces are untouched and remain readable). The result
reports the part and transformed face ids — never the texture, whose
record and pixels are unchanged. A linked sheet's live link ends via
the coordinator's observe/invalidate protocol after a successful
commit; rejected batches leave it intact.

### `set-sheet-layout`

Replace one texture's named paint layout — up to 64 uniquely named
integer pixel rectangles plus a lock flag — protecting it afterwards
from geometry/UV/topology changes until explicitly unlocked. Pixel
edits (`fill-face`, strokes, drawing) always stay allowed; only layout
geometry is protected.

```json
{
  "type": "set-sheet-layout",
  "textureId": "sheet-cabinet",
  "regions": [
    { "name": "front", "x": 0, "y": 0, "width": 100, "height": 80 },
    { "name": "back", "x": 120, "y": 0, "width": 100, "height": 80 }
  ],
  "locked": true
}
```

| Field | Contract |
| --- | --- |
| `textureId` | Existing texture (`missing-texture`). |
| `regions` | At most 64 exact `{name, x, y, width, height}` records: unique nonblank names (≤120 chars), integer x, y ≥ 0 and width, height ≥ 1, fully inside the texture. Overlaps are allowed. Violations are `invalid-sheet-layout` (names/count) or `invalid-paint-region` (rect geometry). Empty with `locked: false` clears the layout. |
| `locked` | Boolean lock flag. `locked: true` requires at least one region. |

While a layout is locked, only a **pure unlock** is accepted —
identical regions with `locked: false`; bundling region changes with
an unlock (or re-locking with different regions) rejects with
`layout-locked`. Re-applying the identical layout is a no-op. After
locking, the shared before/after guard rejects any batch (or GUI
commit) that changes the texture's dimensions, layout, referencing
faces, or UVs — including `project-uv`/`transform-uv` (also rejected
upfront by the sheet ops), part deletion, simplify, weld and repack
paths — with `layout-locked`, while pixel-only edits pass freely.
Undo/redo are exempt (trusted history states). Reports only the
texture id. Read the current layout and its geometry digest back with
the `sheet-layout` inspection query.

### `make-face-paintable`

Allocate the shared atlas slot for one globally unique face using its owning
part and base colour.

```json
{ "type": "make-face-paintable", "faceId": "part-box-r0-0-face-front" }
```

| Field | Contract |
| --- | --- |
| `faceId` | Exact stored id of a globally unique face. Unknown is `unknown-face`. |

The allocator uses the project's current page size, normal first-free-slot and
page-overflow behaviour, and initializes the slot with the face's base colour.
An already mapped face is a no-op. Allocation failure is
`paint-allocation-failed`. A following `fill-face` or `draw-face-shape` can use
the assignment in the same batch because planning runs against the candidate.

### `fill-face`

Paint the existing mapped texture pixels covered by one face. The write is
clipped to the face's UV polygon within its texture slot. The face's
`baseColor` and texels outside the polygon are left untouched.

```json
{
  "type": "fill-face",
  "faceId": "part-box-b3d25cde-7422-40cf-bf00-fa82660ba1cb-face-front",
  "color": [12, 34, 56, 255]
}
```

| Field | Contract |
| --- | --- |
| `faceId` | Exact stored id of a globally unique face. |
| `color` | `[r, g, b, a]` paint colour. Each channel is an integer in `0`-`255`. |

This keeps its original command and result shape. It reports the painted face.
The texture is reachable through that face. A fill that changes no texel is a
no-op.

### `draw-face-shape`

Rasterize a line, a one-texel rectangle outline, a filled rectangle or a
filled ellipse into one face's paint window.

```json
{
  "type": "draw-face-shape",
  "faceId": "part-box-b3d25cde-7422-40cf-bf00-fa82660ba1cb-face-front",
  "kind": "line",
  "space": "face",
  "start": { "x": 0, "y": 0 },
  "end": { "x": 1, "y": 1 },
  "color": [231, 111, 81, 255]
}
```

| Field | Contract |
| --- | --- |
| `faceId` | Exact stored id of a globally unique face. |
| `kind` | `line`, `rectangle`, `filled-rectangle` or `filled-ellipse`. `rectangle` means a one-texel outline; the filled kinds paint every covered texel in the inclusive endpoint bounds. Any other value is `invalid-shape`. |
| `start`, `end` | Exact `{ x, y }` points. |
| `color` | Integer RGBA channels in `0..255`. |
| `space` | `image` or `face`. Defaults to `image`. Any other value is `invalid-coordinate-space`. |

Image space: both endpoints are nonnegative safe-integer texel indices inside
the mapped texture. A component outside the texture is
`invalid-pixel-coordinate` on `start.x`, `start.y`, `end.x` or `end.y`.

Face space: both points have finite `x`/`y` in inclusive `0..1`. Each axis maps
to `origin + round(value * (size - 1))` inside the resolved `paintBounds`, so a
batch can allocate a face and draw with `space: "face"` without knowing the
atlas page or slot.

### Surface relief commands (7t3.8)

Bounded relief authoring on an existing paint page, with no raw PNG
transfer. Discover pages first with the `relief-pages` inspection query
(`{query:{kind:"relief-pages"}}`, revision-pinned cursor), which reports
per page: `textureId`, display `name`, dimensions, `sourceKind`
(`none|height|png`), `enabled`/`strength` (null when flat), referenced
part/face counts, `authoredBytes` (stored source length),
`runtimeNormalBytes` (decoded RGBA normals; 0 when flat, disabled, or
strength 0) and `colorBytes`. Every page-level relief edit rejects with
`part-locked` when any part mapped into the page is locked or hidden.

`generate-height-from-paint` seeds editable height from the page colour
(deterministic Rec. 601 luminance; `invert` seeds `255-luminance`;
alpha-0 and out-of-scope texels keep existing height). Fields:
`textureId` (required), `scope` (`page|face|rect`, required), `faceId`
(required for `face`, forbidden otherwise), `rect` (integer
`{x,y,width,height}` required for `rect`, clipped to the page), and
optional `invert` plus `strength` (finite `0..4`, applied after
seeding). A prior imported PNG layer is replaced entirely. Scopes
covering over 1,048,576 texels reject `relief-edit-too-large`.

`draw-height-shape` rasterizes one height shape (`kind`, image-space by
default or `space:"face"`) with an integer grayscale `value` (`0..255`,
128 neutral) onto a mapped face's height layer — the height analogue of
`draw-face-shape`, clipping to the face UV coverage. A page with no
surface layer gains a neutral height layer; a page carrying an imported
PNG layer rejects `missing-relief` (send `remove-relief` or
`generate-height-from-paint` first). Candidate texel visits over the
same 1,048,576 bound reject `relief-edit-too-large` before any texel is
written. Colour texels are never touched.

`set-relief-strength` (`textureId`, finite `strength` in `0..4`),
`set-relief-enabled` (`textureId`, boolean `enabled`) and
`remove-relief` (`textureId`) edit one page's layer metadata/presence
without touching its source bytes (removal drops the layer; removing an
absent layer is a no-op). Strength/enable edits on a flat page reject
`missing-relief`. Each command is one undo step; a rejected batch
leaves document, revision and history unchanged.

## Paint regions and clipping

`paintBounds` is the integer half-open bounding rectangle of the upper-left
image-space UV loop: floor the per-axis minimum, ceil the per-axis maximum,
intersect with the image and the relevant paint window, and use `null` when
empty. It bounds eligible pixels, but the UV polygon is the coverage mask, so a
texel is painted only when its centre lies inside that polygon.

- Both coordinate spaces include their endpoints. UV/texel-centre clipping
  applies to coverage, not to the endpoint values.
- Atlas faces clip against the assigned slot as well as the image.
- Legacy per-part pages and imported images use the image as the window.
- Imported images may be shared. Overlapping UVs may therefore show the same
  changed texels through more than one face.
- Repeated adjacent UV corners count as coverage. A zero-length boundary
  segment cannot mark the whole window as covered.
- Filled rectangles paint every texel in the inclusive endpoint bounds. Filled
  ellipses paint texels whose centres fall inside the ellipse inscribed in
  those bounds; collapsed bounds resolve to a point or a line.
- The common fill and shape masks agree.
- A valid mapping with empty bounds or no covered texels is a no-op.
- A shared texture buffer is replaced immutably.

## Full executable example

Open `test/desktop/fixtures/example-project.lowpoly`, call inspection, and use
its returned `revision` as `baseRevision`. The checked-in fixture contains
these real ids:

- hinge part: `part-box-b3d25cde-7422-40cf-bf00-fa82660ba1cb` (`HingeBase`)
- mapped front face: `part-box-b3d25cde-7422-40cf-bf00-fa82660ba1cb-face-front`
- framework atlas: `project-atlas`

The following batch creates a clip, keys the hinge part at three frames, fills
the already-mapped front face, and draws a face-relative diagonal:

```json
{
  "dslVersion": 1,
  "baseRevision": 3,
  "label": "Paint and animate the hinge",
  "commands": [
    {
      "type": "create-clip",
      "clipId": "clip-hinge-smoke",
      "name": "Hinge Smoke",
      "endFrame": 24,
      "loop": false
    },
    {
      "type": "set-key",
      "clipId": "clip-hinge-smoke",
      "nodeId": "part-box-b3d25cde-7422-40cf-bf00-fa82660ba1cb",
      "frame": 0,
      "position": { "x": -1.8, "y": 0.5, "z": 0 },
      "rotation": { "x": 0, "y": 0, "z": 0, "w": 1 }
    },
    {
      "type": "set-key",
      "clipId": "clip-hinge-smoke",
      "nodeId": "part-box-b3d25cde-7422-40cf-bf00-fa82660ba1cb",
      "frame": 12,
      "position": { "x": -1.05, "y": 0.5, "z": 0 },
      "rotation": { "x": 0, "y": 0.7071067811865476, "z": 0, "w": 0.7071067811865476 }
    },
    {
      "type": "set-key",
      "clipId": "clip-hinge-smoke",
      "nodeId": "part-box-b3d25cde-7422-40cf-bf00-fa82660ba1cb",
      "frame": 24,
      "position": { "x": -1.8, "y": 0.5, "z": 0 },
      "rotation": { "x": 0, "y": 0, "z": 0, "w": 1 }
    },
    {
      "type": "fill-face",
      "faceId": "part-box-b3d25cde-7422-40cf-bf00-fa82660ba1cb-face-front",
      "color": [18, 52, 86, 255]
    },
    {
      "type": "draw-face-shape",
      "faceId": "part-box-b3d25cde-7422-40cf-bf00-fa82660ba1cb-face-front",
      "kind": "line",
      "space": "face",
      "start": { "x": 0, "y": 0 },
      "end": { "x": 1, "y": 1 },
      "color": [231, 111, 81, 255]
    }
  ]
}
```

Replaying the exact batch against the old revision is `stale-revision` because
the first commit advanced the revision. Refreshing the revision and replaying
the same clip id is `duplicate-clip` because `clip-hinge-smoke` already exists.
Use a fresh clip id or delete the earlier clip before rerunning.

To paint a new primitive, split allocation from the mixed batch:

1. Submit `add-part` and read `affected.partIds[0]` or the next inspection.
2. Find that part's face ids in `inspect().faces`.
3. Submit `make-face-paintable`, `fill-face`, and `draw-face-shape` for the
   discovered face id, using the current revision.

## Exact limits

| Limit | Value | Rejection code |
| --- | --- | --- |
| DSL version | `1` only | `unsupported-version` |
| Commands per batch | 1-64 | `empty-batch`, `batch-too-large` |
| Batch label length | 1-120 characters, non-blank | `invalid-label` |
| New stable id length | 1-128 characters | `invalid-id` |
| New stable id grammar | `/^[A-Za-z0-9][A-Za-z0-9._-]*$/` | `invalid-id` |
| Resize factor | `0.001`-`1000`, finite | `invalid-factor` |
| Colour channels | integers `0`-`255` | `invalid-color` |
| Base revision | non-negative safe integer | `invalid-revision` |
| Primitive kind | one of the nine `PRIMITIVE_KINDS` | `unknown-primitive` |
| Position components | finite numbers | `invalid-transform` |
| Rotation quaternion | finite components, norm greater than `1e-8` | `invalid-transform` |
| Placement scale | finite positive components | `invalid-transform` |
| Transform fields | at least one of position, rotation, scale | `invalid-transform` |
| Clip name | nonblank, at most 120 Unicode code points | `invalid-name` |
| `endFrame` | positive safe integer | `invalid-frame` |
| Key frame | nonnegative safe integer | `invalid-frame` |
| Pose scale | optional exact `{ x, y, z }` with finite components | `invalid-transform` |
| `loop` | JSON boolean | `invalid-loop` |
| Update metadata | at least one of name, endFrame, loop | `invalid-clip-update` |
| Part update | at least one of name, baseColor | `invalid-part-update` |
| New group id | unique across parts and groups | `duplicate-id` |
| Duplicate part id | new stable id, unique across parts and groups | `duplicate-id` |
| Mirror axis | `x`, `y` or `z` | `invalid-axis` |
| Parent group | exact stored group id or `null` | `unknown-group`, `invalid-parent` |
| Group transform | at least one of position, rotation, scale | `invalid-transform` |
| Pivot vector | exact `{ x, y, z }` with finite components | `invalid-transform` |
| Rig root group | existing top-level group | `unknown-group`, `invalid-rig-root` |
| Rig export namespace | `/^[a-z][a-z0-9_]*$/` | `invalid-rig-namespace` |
| Rig replacement flag | JSON boolean when present | `invalid-replace` |
| Shape kind | `line`, `rectangle`, `filled-rectangle` or `filled-ellipse` | `invalid-shape` |
| Shape space | `image` or `face` | `invalid-coordinate-space` |
| Image endpoint | nonnegative safe integer inside the texture | `invalid-pixel-coordinate` |
| Face endpoint | finite number in inclusive `0..1` | `invalid-pixel-coordinate` |
| Vertex pair | exactly two distinct stored vertex ids | `invalid-vertex-pair` |
| Edge length | finite positive number | `invalid-edge-length` |
| Bevel width | finite positive number | `invalid-bevel-width` |
| Bevel segments | `1`, `2` or `3` | `invalid-segments` |
| Shading face list | nonempty, unique stored face ids when present | `invalid-face-ids` |
| Cut direction | `0` or `1` | `invalid-cut-direction` |
| Cut fraction | finite number in inclusive `0.05`-`0.95` | `invalid-cut-fraction` |
| Shared part list | unique stored part ids, at least two members | `invalid-part-ids` |
| Shared scale | finite positive world multipliers | `invalid-transform` |
| Shared delta result | representable without shear for every member | `transform-not-representable` |
| Group siblings | one shared parent for every member | `not-siblings` |
| Linear array steps | safe integer `1`-`256` total steps | `invalid-count` |
| Linear array source | JSON boolean when present, `true` by default | `invalid-source-inclusion` |
| Radial array axis | `"x"`, `"y"` or `"z"` | `invalid-axis` |
| Radial sweep | finite number with absolute value at most `360` degrees | `invalid-sweep` |
| Radial phase | finite number when present | `invalid-phase` |
| Radial rotation alignment | JSON boolean when present, `true` by default | `invalid-rotation-alignment` |
| Expansion faces per command | at most `4096` generated faces | `expansion-budget-exceeded` |
| Expansion generated parts per batch | at most `512`, summed across all commands | `expansion-budget-exceeded` |
| Expansion generated faces per batch | at most `8192`, summed across all commands | `expansion-budget-exceeded` |
| Expansion work per batch | at most `32768` generated parts+faces+vertices | `expansion-budget-exceeded` |

An oversized batch is rejected before its commands are examined, so
validation work stays bounded for untrusted input.

## Structured errors

Schema issues are reported for the whole batch before planning. Planning then
returns the first failed command as `invalid-batch`.

Each `EditDslIssue` carries:

- `code`: stable machine-readable category.
- `path`: full request path, for example `commands[2].partId` or
  `commands[4].start.x`.
- `commandIndex`: zero-based command index, or `null` for the envelope.
- `field`: offending envelope or top-level command property, for example
  `partId`, `start` or `endFrame`.
- `message`: human-readable detail.

Example: the second command has an unknown field `speed`.

```json
{
  "code": "unknown-field",
  "path": "commands[1].speed",
  "commandIndex": 1,
  "field": "speed",
  "message": "unknown field \"speed\""
}
```

### Schema codes

`missing-field`, `unknown-field`, `invalid-id`, `invalid-name`, `invalid-frame`,
`invalid-loop`, `invalid-clip-update`, `invalid-part-update`,
`invalid-transform`, `invalid-color`, `invalid-shape`,
`invalid-coordinate-space`, `invalid-pixel-coordinate`, `invalid-rig-namespace`,
`invalid-replace`, `invalid-vertex-pair`, `invalid-edge-length`,
`invalid-bevel-width`, `invalid-face-ids`, `invalid-cut-direction`,
`invalid-cut-fraction`, `invalid-part-ids`, `invalid-count`,
`invalid-source-inclusion`, `invalid-sweep`, `invalid-phase`,
`invalid-rotation-alignment`, `invalid-face-selector`, plus the envelope
and legacy command codes above.

### Part planning codes

- `unknown-part` on `partId` for `set-part`, `set-pivot`, `delete-part`,
  `duplicate-part` and the transform commands.
- `keyed-target` on `partId` for `set-pivot` when the part already has authored
  keys, and on `groupId` for `set-group-pivot` when the group already has
  authored keys.
- `pivot-not-representable` on `pivot` when the compensated transform is
  non-finite.
- `duplicate-id` on `newPartId` when a duplicate reuses an existing part or
  group id.
- `paint-allocation-failed` or `copy-failed` on `newPartId` when the copy's
  atlas region or pixels cannot be produced.

### Group planning codes

- `duplicate-id` on `groupId` for `create-group`.
- `unknown-group` on `groupId` or `parentGroupId`.
- `invalid-parent` when a parent id names a part.
- `reparent-cycle` on `parentGroupId`.
- `singular-parent` on `parentGroupId`.
- `reparent-shear` on `parentGroupId`.
- `keyed-subtree` on `nodeId`.

### Rig planning codes

- `invalid-rig-root` on `rootGroupId` when `capture-shared-rig` names a part
  or a group that is not top-level; `unknown-group` when the id is absent.
- `shared-rig-exists` on `replace` when a differing declaration already exists
  and `replace: true` was not supplied.
- `invalid-rig-namespace` on `exportNamespace` when replacement reuses the
  existing namespace (the schema-level grammar check uses the same code).

### Animation planning codes

- `duplicate-clip` on `clipId` for `create-clip`.
- `unknown-clip` on `clipId`.
- `clip-not-looping` on `clipId` for `close-loop` on a clip with loop disabled.
- `unknown-node` on `nodeId`.
- `frame-out-of-range` on `frame`, `fromFrame`, `toFrame` or
  `animate-rotation`'s `endFrame`.
- `animate-rotation-conflict` on `startFrame` when `animate-rotation`
  overlaps existing in-range keys under the default `reject` policy (the
  message carries the count and first conflicting frame);
  `animate-rotation-range-too-short` on `endFrame` when the frame range
  cannot hold one sample per 90-degree step; `animate-rotation-key-cap` on
  `turns` when the bake would exceed 2048 keys.
- `animate-orbit-conflict` / `animate-oscillate-conflict` /
  `animate-pulse-conflict` on `startFrame` when any target overlaps
  in-range keys under the default `reject` policy (message names the node,
  count and first frame; the whole batch is untouched);
  `animate-*-range-too-short` on `endFrame` when the range offers fewer
  frames than required steps; `animate-*-key-cap` on `cycles` when a target
  would exceed 2048 keys; `animate-total-key-cap` on `nodeIds` when the
  command would exceed 8192 keys across all targets.
- `missing-key` on `frame` or `fromFrame`.
- `key-collision` on `toFrame`.
- `clip-truncates-keys` on `endFrame`.

### Paint planning codes

- `unknown-face` on `faceId`.
- `unmapped-face` on `faceId` when a fill or shape target has no texture.
  Remediate with `make-face-paintable` for that exact `faceId`, then retry the
  fill or draw.
- `missing-texture` on `faceId` when the mapped texture record is absent.
- `invalid-paint-region` on `faceId` for an invalid paint region.
- `paint-allocation-failed` on `faceId`.
- `invalid-pixel-coordinate` on `start`/`end` when an image-space component is
  outside the texture.
- `invalid-face-selector` on `selector...` for malformed `recolor-faces`
  selector shapes (explicit+scope combos, both group and part scopes,
  `includeDescendants` without a group, empty/duplicate/over-cap explicit
  lists, bad ranges and bad orientation axis/sign values).
- `face-selector-too-large` on `selector` when a `recolor-faces` selector
  matches more than 4,096 faces.
- `unknown-face` / `unknown-group` / `unknown-part` on `selector...` when a
  `recolor-faces` selector names ids that do not exist in the working
  document, and `part-locked` on `selector` when any matched face's owning
  part is locked. The same selector codes apply to `paint-gradient` and
  `paint-stripes`.
- `invalid-gradient-direction` on `direction` when a bulk-paint direction
  is zero or has a non-finite norm.
- `invalid-gradient-stop` on `stops` / `stops[i]` / `stops[i].offset` for
  malformed `paint-gradient` stops: wrong shape or count (not 2–32),
  a malformed entry, a non-finite or out-of-`[0,1]` offset, or offsets
  that are not strictly increasing. Missing `offset`/`color` members are
  `missing-field`; unknown entry fields are `unknown-field`; bad stop
  colours are `invalid-color` on `stops[i].color`.
- `invalid-stripe-palette` on `colors` for a `paint-stripes` palette that
  is not an array of 2–32 colours (`invalid-color` per bad entry);
  `invalid-stripe-period` on `period` when it is not finite or outside
  `(0, 1]`; `invalid-stripe-phase` on `phase` when present and not finite
  or outside `[0, 1)`.
- `unknown-vertex` on `selector` when a `paint-gradient`/`paint-stripes`
  matched face has no corners or references a missing vertex (no
  centroid).
- `duplicate-material` on `materialId` when `create-material` reuses an
  existing material id; `unknown-material` on `materialId` when
  `update-material` / `delete-material` / `assign-material` name a
  missing material; `material-in-use` on `materialId` when
  `delete-material` targets a material still assigned to faces;
  `invalid-material-update` on `type` when `update-material` supplies
  neither `name` nor `color`. The `assign-material` / `detach-material`
  selector codes (resolution, cap, locks) are exactly `recolor-faces`.

### Modeling planning codes

- `unknown-part` on `partId` when a discrete modeling command names a missing
  part or a group.
- `part-locked` on `partId` when the part is locked; `part-hidden` when it is
  hidden. Both mirror the editor Edge Length, Face Shading, Cut Face and
  Bevel Edge actions and are checked before geometry runs.
- `unknown-vertex` on `vertexIds[i]` when an endpoint is not on the part.
- `unknown-edge` on `vertexIds` when both endpoints exist but form no edge.
- `unknown-face` on `faceId` (cut) or `faceIds[i]` (shading) when the face is
  missing or belongs to another part.
- `invalid-edge-length` on `length` when the requested length collapses or
  flips a neighbouring face.
- `invalid-face-ids` on `faceIds` when shading a part with no faces.
- `ineligible-cut` on `faceId` when the quad, component or cut geometry does
  not qualify.
- `ineligible-bevel` on `vertexIds` (or on `width` when the requested width
  does not fit) when the edge, junctions or width do not qualify.
- `unsupported-paint-mapping` on `faceId` / `vertexIds` when a retained loop's
  UV mapping is non-affine or otherwise cannot be preserved.
- `paint-allocation-failed` on `vertexIds` when bevel strip paint cannot be
  allocated; the candidate is discarded whole.

### Shared transform and grouping planning codes

- `unknown-part` on `partIds[i]` when a shared member is missing or names a
  group; `part-locked` / `part-hidden` on `partIds[i]` mirror the shared
  gizmo for `transform-parts` (locked only for `group-parts`).
- `transform-not-representable` on `partIds` (or the offending
  `partIds[i]`) when the shared delta is singular or would need shear for
  some member; the whole batch is discarded.
- `duplicate-id` on `groupId` when `group-parts` reuses a part or group id.
- `not-siblings` on the first mismatching `partIds[i]` when grouped parts
  do not share one parent.

### Bulk property planning codes

- `unknown-part` on `scope.partIds[i]` when an explicit id is missing or
  names a group; `unknown-group` on `scope.groupId` for an unknown or
  wrong-kind group; `part-scope-too-large` on `scope` above 256 matches.
- `part-locked` on `scope` when any matched part is locked; `part-hidden`
  on `scope` when a transform patch matches a hidden part.
- `unknown-material` on `materialId` before scope resolution.
- `stale-preview` / `invalid-preview-revision` on `previewRevision` when it
  is older or ahead of `baseRevision`; `linked-instance` on `scope` for a
  linked copy descendant unless the patch is material-only.
- `transform-not-representable` on `scope` when the shared delta is
  singular or would need shear for some matched member.

### Weld planning codes

- `invalid-destination` on `destinationId` when the Weld destination is not
  one of `partIds`; `unknown-part` on the offending `partIds[i]` otherwise.
- `part-locked` / `part-hidden` on `partIds[i]` mirroring the editor Weld
  action, including a lock or hide that lands while the worker runs;
  `keyed-target` on `partIds[i]` for a directly keyed member.
- `ineligible-weld` on `partIds` for unsupported solids, disconnected or
  contact-only results and surface-mapping failures.
- `paint-allocation-failed` on `destinationId` when baked paint cannot be
  allocated; `weld-failed` on the command when the worker or kernel fails.
- `weld-cancelled` / `weld-timeout` on the command when the request is aborted
  or its deadline (or the worker timeout) expires; nothing is applied.
- `weld-async-required` on `type` when a Weld batch reaches the synchronous
  API or browser bridge, which have no cancellable worker path.

### Expansion planning codes

- `unknown-part` on `partId` when a `linear-array` or `radial-array` source
  is missing, names a group, or was deleted by an earlier command in the
  batch; a source created earlier in the batch is valid.
- `part-locked` on `partId` when the array source or an ancestor
  group is locked.
- `duplicate-id` on `idPrefix` when a generated `${idPrefix}-${step}` id is
  already used by a part or group in the working document.
- `invalid-transform` on `offset` when a stepped position overflows to a
  non-finite value; on `pivot` when a radial computed position or rotation
  overflows.
- `expansion-budget-exceeded` on `count` when the command's generated
  faces exceed 4,096, or when the batch-wide generated parts (512), faces
  (8,192) or work (32,768) caps — summed with ordinary commands — would be
  exceeded. Detected before any copy is created; nothing is published.
- `paint-allocation-failed` or `copy-failed` on `idPrefix` when a copy's
  atlas region or pixels cannot be produced; the whole batch rolls back.
- `unknown-group` on `groupId` when a `mirror-group` source is missing or
  names a part; `part-locked` on `groupId` when any subtree node or a locked
  ancestor of the source root is locked; `keyed-subtree` on `groupId` when
  any subtree part or group has authored keys in a clip;
  `mirror-group-rig-member` on `groupId` when any subtree group is a Shared
  Rig control; `invalid-transform` on `groupId` for non-finite subtree
  transforms or a zero part scale; `invalid-id` / `duplicate-id` on
  `idPrefix` for over-length or colliding `${idPrefix}-${sourceId}` ids;
  `expansion-budget-exceeded` on `groupId` for over-budget subtrees. All are
  preflighted before any copy is created; nothing is published.
- `unknown-part` on `partId` when a `scatter-parts` source is missing or
  names a group, and `part-locked` on `partId` for a locked source or
  ancestor; `invalid-seed` on `seed`, `invalid-bounds` on `bounds` /
  `exclusions[i]`, `invalid-rotation-range` on `rotationDegrees` and
  `invalid-scale-range` on `scaleRange` for malformed or out-of-range
  scatter parameters; `invalid-transform` on `bounds` / `rotationDegrees` /
  `scaleRange` when a computed placement overflows to non-finite;
  `scatter-placement-failed` on `count` when the per-copy (100) or
  per-command (4,096) attempt caps are exhausted before `count` copies
  can be placed outside the exclusions. All placements and budgets are
  preflighted before any copy is created; nothing is published.

An unexpected planner or commit failure on the new command path reports a
generic `edit-failed` at `$` and does not leak an internal message. Legacy
error results are unchanged.

## Result and inspection types

`SceneInspection` reports the current `revision`, selected stable ids, group and
part names/transforms, and every face's stable id, owning part, base colour,
texture reference and `paintable` flag. Full `faces` rows include
`paintable: true` when the face has a texture mapping ready for fill or draw and
`paintable: false` for a solid face that needs `make-face-paintable` first.

`EditBatchResult` is discriminated by `ok`:

```json
{
  "ok": true,
  "revision": 8,
  "affected": {
    "partIds": [],
    "faceIds": ["part-box-b3d25cde-7422-40cf-bf00-fa82660ba1cb-face-front"],
    "clipIds": ["clip-hinge-smoke"],
    "textureIds": ["project-atlas"]
  },
  "label": "Paint and animate the hinge"
}
```

- Success: `{ ok: true, revision, affected, label }`, plus a `compact`
  block only when the request set `includeCompactResult: true`.
- Failure: `{ ok: false, code: "stale-revision" | "invalid-batch", revision,
  issues }`. `revision` is the currently open revision and the document is
  unchanged.

`affected` always keeps `partIds` and `faceIds`. `groupIds` is present only when
a group was created, transformed, had its pivot moved, or gained or lost a
child. `clipIds` is
present only when a clip or key changed, including tracks removed by
`delete-part` and loop seams closed by `close-loop`. `textureIds` is present only when allocation, pixels, ownership or
texture records changed through paint, `delete-part`, `duplicate-part`,
`linear-array`, a
`bevel-edge` strip allocation or a `weld-parts` bake/ownership change.
`vertexIds` is present only when a discrete
modeling command edited or allocated vertices (`set-edge-length` endpoints,
`move-vertices` moved vertices, `pull-face` cap vertices, `inset-face`
centre vertices,
`cut-face` cut vertices, `bevel-edge` profile vertices, the rebuilt
`weld-parts` exterior vertices), listed in
first-effective-command order; retired bevel endpoints are omitted because
they no longer exist, and legacy commands never emit the field.
`sharedRigChanged: true` is present only when the batch changed or removed the
stored Shared Rig declaration; it is omitted when the declaration is identical
before and after, including an identical recapture, a capture cancelled by a
later `clear-shared-rig` in the same batch, and edits that only make the
declaration stale.
Legacy `fill-face` continues to report its face, through which the texture can
be found. IDs are unique and listed in first-effective-command order. A step that is reverted
later in a committed mixed batch may still appear, because affected ids are
per-command touches, not a diff of the final document.

With `"includeCompactResult": true`, a successful result also carries
`compact`, counted from the actual before/after document diff (never
estimated from the commands), so an agent can continue from the returned
`revision` without another full read:

```json
{
  "compact": {
    "revision": 8,
    "createdPartIds": ["part-box-r7-0"],
    "createdGroupIds": [],
    "createdClipIds": [],
    "removedPartIds": [],
    "removedGroupIds": [],
    "removedClipIds": [],
    "added": { "partCount": 1, "groupCount": 0, "faceCount": 6, "clipCount": 0 },
    "removed": { "partCount": 0, "groupCount": 0, "faceCount": 0, "clipCount": 0 },
    "faceDelta": 6,
    "totals": {
      "partCount": 3,
      "groupCount": 1,
      "faceCount": 9,
      "paintableFaceCount": 1,
      "clipCount": 0
    },
    "truncated": false
  }
}
```

`added - removed` reconciles exactly with the summary totals before the
batch and `totals` equals the summary totals after it. An entity created and
deleted inside the same batch appears in neither list and contributes no
count; a no-op batch reports zero counts, `faceDelta: 0`, the unchanged
revision and the unchanged totals. Each id list holds at most 64 entries and
all six lists together stay within 4,000 UTF-8 bytes of serialized ids;
when a bound caps a list, `truncated` is `true` while the counts stay exact.
A rejected batch never carries `compact`, so there are no misleading counts;
its detailed `issues` (or empty `issues` for a stale revision) are returned
exactly as before, and the document is unchanged. Without the opt-in, the
success shape is byte-identical to the legacy `{ ok, revision, affected,
label }`.

## Revision and commit semantics

- A batch is accepted only when `baseRevision` exactly equals the revision of
  the committed snapshot.
- Validation, stale revision, busy (`editor-busy`) and planning failures leave
  history, bytes and revision unchanged.
- A successful changed batch commits the whole candidate with exactly one
  `session.apply` and advances the revision once.
- A successful no-op or fully reverted batch returns the same revision with
  empty `partIds`/`faceIds` and no optional affected arrays or
  `sharedRigChanged` flag.
- Base and detailed reads use the committed snapshot at the returned revision,
  even while a drag or stroke previews another document.

## Read queries

Detail reads use the strict query objects below. Prefer the `summary` query
first: it returns revision, selection counts, part/group/face/paintable/clip
totals and one bounded page of direct-child group counts with a cursor,
counted directly from the document with no face rows. `groups` pages stored
groups by optional parent with parent-local transforms and pivot, and `keys`
can filter one clip's authored keys by node or group subtree before paging.
Their field rules, pagination and result schemas are documented in
[live-editor-api.md](./live-editor-api.md#detail-inspection) and are forwarded
unchanged by the desktop MCP tool. A `clips` row reports `loopClosed` and
`loopMismatches` so an agent can detect an open loop seam and which track
channels differ without sampling the clip itself. A `clips` query may also set
`"includeLibraryEligibility": true` to add per-clip animation-library
eligibility (absent or `false` keeps the legacy row shape), and a `shared-rig`
query reports the declared rig's readiness, canonical carrier paths and
rest-layout diagnostics. A `part-topology` query reports one exact part's
vertices, canonical edges or ordered face loops for a chosen `element`.
Scoped `parts` and `faces` queries page projected rows in document order
for the whole scene, one part, or one group (direct children unless
`"includeDescendants": true` folds in descendant subgroups), with an
allowlisted `fields` projection whose ids are always returned; unknown
fields, combined group+part scopes and `includeDescendants` without a group
are `invalid-arguments`, an unknown group is `unknown-group` and an unknown
part is `unknown-part`.

- `{ "kind": "summary", "cursor"?: { "revision": n, "offset": m } }` — compact scene totals and one bounded page of direct-child group counts; see [live-editor-api.md](./live-editor-api.md#summary).
- `{ "kind": "groups", "parentGroupId"?: "...", "includeDescendants"?: boolean, "cursor"?: { ... } }` — read-only stored group rows in document order with parent-local `position`, `rotation`, `scale` and `pivot`; omit `parentGroupId` for every group, or scope to direct-child groups with optional descendant subgroups (`includeDescendants` requires `parentGroupId`); unknown parent ids reject `unknown-group`. See [live-editor-api.md](./live-editor-api.md#groups).
- `{ "kind": "cameras", "cameraId"?: "...", "cursor"?: { ... } }` — paged saved camera records with effective pose/lens, default/output flags, lock, shift and manual near/far; optional `cameraId` scopes to one camera (unknown ids reject `unknown-camera`). See [live-editor-api.md](./live-editor-api.md#camera-keys).
- `{ "kind": "camera-keys", "cameraId": "...", "clipId"?: "...", "frame"?: n, "cursor"?: { ... } }` — scoped read of one camera's stored binding, paged clip camera key rows (`cameraId`, `clipId`, `frame`, `coordinateSpace`, eye/rotation/focus/lens/shift/hold/easing) and optional world `sampled` pose when `frame` (requires `clipId`) is supplied; `keySelection` names the page frames. See [live-editor-api.md](./live-editor-api.md#camera-keys).
- `{ "kind": "keys", "clipId": "...", "nodeId"?: "...", "includeDescendants"?: boolean, "cursor"?: { ... } }` — authored keys in stored track/frame order; optional `nodeId` filters to one part or group before counting and paging, `includeDescendants` (with `nodeId`) includes a group subtree, unknown filter ids reject `unknown-node`, and filtered rows add `authoredScale` while unfiltered rows keep the legacy shape. See [live-editor-api.md](./live-editor-api.md#keys).
- `{ "kind": "motion-analysis", "clipId": "...", "targetIds": ["..."], "relativeTo"?: "...", "frameRange": { "start": n, "end": n, "step": n }, "pairs"?: [{ "partIds": ["a", "b"], "tolerance"?: n, "clearance"?: n }], "tolerance"?: n, "clearance"?: n }` — bounded sampled motion evidence for 1–16 target part/group nodes over one committed clip's inclusive integer range, optionally measured in a moving `relativeTo` node's frame, plus 1–16 independent explicit stored-part pairs. The endpoint is sampled exactly once (including a final short step); invalid ranges, unknown ids/pair ids, invalid pair specs/tolerances and singular references reject. Returns per-target sampled union bounds, axis extrema with attaining frames, first/last endpoint closure bounds/positions, world-metre `travelM` and delta distances, measured/evaluated frame counts and work counts. Explicit pairs measure exact world surface gaps per sampled frame through the shared editor distance kernel with conservative bounds pruning and report minimum gap, worst frame, separate designed contact (`gap <= tolerance`), clearance violation (`tolerance < gap < clearance`), surface intersection, AABB penetration candidate (`basis: "aabb-overlap-candidate"`, not a volume proof) and containment caveat when bounds overlap without a surface intersection; absence from a contact graph never infers a gap. Caps are 16 targets, 16 pairs, 256 poses, 250000 vertex samples, 250000 shared triangle-pair surface checks and 12288 result-row bytes; pose/vertex/work/result caps and cooperative cancellation return explicit `status: "partial"` with `unmeasuredFrames`/`unmeasuredTargetIds`/`unmeasuredPairIds`, `truncation.reason` (`pose-budget`, `vertex-budget`, `work-budget`, `result-budget`, `no-surface` or `cancelled`) and `sampling` finite-frame/containment caveats; mid-sampling revision/generation/project replacement rejects `stale-revision`. Bounds are reference-frame coordinates while distances are world metres. Read-only and never changes revision, selection, playhead, history or dirty state; finite samples never prove between-sample motion, continuous collision absence or volume containment. See [live-editor-api.md](./live-editor-api.md#motion-analysis).
- `{ "kind": "parts", "groupId"?: "...", "partId"?: "...", "includeDescendants"?: boolean, "fields"?: ["id" | "name" | "parentGroupId" | "position" | "rotation" | "scale" | "pivot" | "bounds"], "cursor"?: { ... } }`
- `{ "kind": "faces", "groupId"?: "...", "partId"?: "...", "includeDescendants"?: boolean, "fields"?: ["id" | "partId" | "baseColor" | "textureId" | "paintable"], "cursor"?: { ... } }`
- `{ "kind": "surface-analysis", "groupId"?: "...", "partId"?: "...", "includeDescendants"?: boolean, "includeSheetEvidence"?: boolean, "cursor"?: { ... } }` — rest-pose scoped surface summary with the same scope rules as `parts`/`faces`: deterministic top stored base RGBA and resolved solid colors (max 32 rows each with exact omitted counts), named/dangling material bindings, resolved appearance flags (unlit, emissive, transparency, alphaMode counts, two-sided), world-space mapped and enabled-normal-map coverage with explicit measured-area denominators, unmapped solid/missing-texture/unmapped-paintable splits, degenerate/unmeasured counts and unique referenced sheet rows sorted by `textureId` (shared sheets count once, paged by 64 rows / 4000 UTF-8 bytes with a revision-pinned cursor). Reports `units` (`square-meters`, `sRGB-bytes`), `partCount`/`faceCount`/`sheetCount`, and returns no pixel arrays, PNG bytes or base64. Optional `includeSheetEvidence:true` adds bounded per-row color/normal digests (canonical dimensions + decoded bytes), stored/effective normal enablement, stored full-sheet texel statistics and a top-level `sheetEvidence` caps/work/partial summary; 4194304 decoded bytes max per request, immutable-content+generation cache cleared on edits/undo/replacement/grant loss, omitted/false keeps the legacy response unchanged. Read-only; see [live-editor-api.md](./live-editor-api.md#surface-analysis).
- `{ "kind": "color-consolidation-proposal", "maxChannelDelta": n, "groupId"?: "...", "partId"?: "...", "includeDescendants"?: boolean }` — bounded read-only deterministic solid-color consolidation proposal over opaque, unmapped, unbound, non-emissive solid faces, using `surface-analysis` scope/ranking rules. Excludes locked, mapped/shared-UV, transparent/alpha or explicit-alphaMode, material-bound and emissive faces with exact reason counts; selects count-first representatives with fixed RGBA/distance tie breaks and no transitive drift. Reports mappings/shifts, affected scope, exclusions, a ready-to-apply atomic `recolor-faces` batch bound by `proposalDigest`/`previewDigest` (apply through `apply_edits`; stale revision/digest rejects), prospective preflight/model-budget counts, and blocked selector/batch overflow plans with no batch. Protected faces and flat/smooth shading flags stay unchanged. Read-only; see [live-editor-api.md](./live-editor-api.md#color-consolidation-proposal).
- `{ "kind": "geometry", "groupId"?: "...", "partId"?: "...", "includeDescendants"?: boolean, "rankBy"?: "triangles" | "polygons" | "vertices", "cursor"?: { ... } }` — ranked per-part/group polygon, triangle, vertex and unique-edge budgets plus bounded redundant-mesh candidates, with the same scope rules as `parts`/`faces`. Read-only; see [live-editor-api.md](./live-editor-api.md#geometry).
- `{ "kind": "simplify-preview", "groupId"?: "...", "partId"?: "...", "includeDescendants"?: boolean, "batched"?: boolean, "cursor"?: { ... } }` — read-only per-part before/after seam-merge counts with skip reasons, `skipReasonCounts`, predicted savings and full-scope totals (at most 512 scoped parts by default). With `"batched": true` any scope traverses in deterministic pages of at most 64 classified parts / 64 rows / 4,000 bytes with page-local totals, exact `scopePartCount` and a continuation cursor token pinning revision, query and project identity; aggregate page totals and narrow to scopes of at most 512 parts for apply. Echo its `revision` as `previewRevision` on `simplify-parts`; see [live-editor-api.md](./live-editor-api.md#simplify-preview), [Batched preview traversal](./live-editor-api.md#batched-preview-traversal) and [`simplify-parts`](#simplify-parts-preview-then-apply-simplify-parts).
- `{ "kind": "primitive-segments-preview", "groupId"?: "...", "partId"?: "...", "includeDescendants"?: boolean, "segments": 8 | 16 | 32, "batched"?: boolean, "cursor"?: { ... } }` — read-only per-part round-primitive before/after polygon/triangle/vertex counts with eligibility (`eligible` / `skipped` + `skipReason` / `unchanged`), recognized `primitiveKind`/`currentSegments`, `skipReasonCounts` and full-scope totals (at most 512 scoped parts by default); `"batched": true` traverses any scope with the same bounded-page, token-pinned continuation and aggregation/narrowing contract as `simplify-preview`. Echo its `revision` as `previewRevision` on `set-primitive-segments`; see [live-editor-api.md](./live-editor-api.md#primitive-segments-preview), [Batched preview traversal](./live-editor-api.md#batched-preview-traversal) and [`set-primitive-segments`](#set-primitive-segments-preview-then-apply-set-primitive-segments).
- `{ "kind": "edit-batch-preflight", "baseRevision": n, "commands": [...] }` or `{ ..., "chunks": [{ "commands": [...] }] }` — read-only dry run of one batch or bounded transaction through the real synchronous planner: validates exactly like `apply_edits` (identical issue codes and paths, 1–64 commands per batch or per chunk, 1–4 chunks), then reports before/planned scene counts, decoded texture bytes, configured limits (including `maxChunks`), generated-expansion totals, cumulative modifier work and affected-id totals. Chunk planning shares one working document and aggregate budget, so a later chunk can exceed work charged earlier; `chunkCount` is present for a transaction. A stale `baseRevision` returns `stale-revision`, a busy editor returns `editor-busy`, and worker-only `weld-parts` returns `complete: false` with an explicit `unsupported` list carrying the chunk path. Never mutates the document, revision, selection, caches, undo/redo history or dirty state; see [live-editor-api.md](./live-editor-api.md#edit-batch-preflight).
- `{ "kind": "changes", "sinceRevision": n, "generation"?: "...", "cursor"?: { ... } }` — bounded net delta (created/modified/removed part, group, clip, face and texture ids, `paintChanges`, per-target key-frame touches, exact `totals`) since the cached revision, paged by a flattened row cursor (64 rows / 4,000 bytes per page). Identity is `(generation, revision)`: a replaced project, evicted journal history (128 entries / 256 KiB, 64 KiB per entry) or a future `sinceRevision` returns `resyncRequired: true` with `reason` (`project-replaced` / `evicted-history` / `unknown-revision`) and empty lists instead of leaking ids; a stale cursor with a retained window stays `stale-revision`. See [live-editor-api.md](./live-editor-api.md#changes).
- `{ "kind": "clips", "cursor"?: { "revision": n, "offset": m }, "includeLibraryEligibility"?: boolean }`
- `{ "kind": "shot-plan", "baseRevision"?: n, "clipId": "...", "views": [{ "view" | "cameraId", "frame", "clipId"?, "animated"? }], "width"?, "height"?, "columns"?, "projection"?, "fovDegrees"?, "padding"?, "zoom"?, "targetPartIds"?, "targetGroupIds"?, "repeat"?, "frameStep"?, "fps"?, "startFrame"?, "endFrame"?, "speed"?, "direction"?, "background"?, "paletteBudget"?, "dither"?, "alphaPolicy"? }` — read-only validated bounded shot plan (FL8.16): resolves 1–9 explicit view/cameraId + frame cell pairs through the same contact-sheet parser, output clock (`gifPlan`), gate, shared shot camera resolver and GIF planner as `render_scene` without allocating WebGL/PNG pixels. Returns `revision`, `clipId`, effective cell `gate` (`{width,height}`), `sheet` (`{width,height,columns,rows}`), ordered per-cell `sourceFrames`, exact per-cell `viewMatrix`/`projectionMatrix` and camera/framing metadata, `timing` (monotone output clock, sample frames, holds, centisecond delays, duration), honest `coverage` against the schedule (compares frame and clip identity, reports mismatched-clip cells in `mismatchedClipCellIndices` and `unmatchedCellIndices`, and never infers visibility/appearance/motion for unsampled frames) and normalized dialog `settings` (dimensions, background, repeat, cadence, range, speed, direction, palette budget/colors, dither, alpha policy, frame count, duration, filename). `animated:true` with a saved `cameraId` samples that camera's clip camera lane at the cell frame; legacy static camera cells stay static. Invalid cells, stale/unknown cameras, missing clips, out-of-range frames, conflicting fit/camera fields, invalid output settings and composites above 1024 px per side reject before work; the query never writes files/media or changes revision, selection, playhead, dirty state or history. See [live-editor-api.md](./live-editor-api.md#shot-plan).
- `{ "kind": "face-paint", "faceId": "..." }`
- `{ "kind": "intersections", "nodeIds"?: ["..."], "cursor"?: { ... } }`
- `{ "kind": "shared-rig", "cursor"?: { ... } }`
- `{ "kind": "part-topology", "partId": "...", "element": "vertices" | "edges" | "faces", "cursor"?: { ... } }`

`intersections` reports unique world-space part pairs whose exact transformed
mesh-vertex AABBs overlap. The narrow phase distinguishes confirmed triangle
contacts (`intersecting`) from bounding-box-only overlap (`aabb-only`) and
reports a representative world point plus the least-penetration AABB axis and
depth candidate. Returned rows page in document pair order; dense pairs use
lazy tolerance-expanded per-triangle bounds inside the narrow phase but keep
identical row results, counts, first witness point, penetration and cursors
to exhaustive enumeration. The query is read-only and revision-pinned.

A full zero-argument inspection remains the recovery path after an ambiguous
apply result.

## Adding commands

Future commands extend the discriminated union by adding a new `type` string
and a strict field list in the same validator. Unknown names and fields stay
rejected, so a future grammar is unambiguous. Breaking envelope or command
semantics requires a new `dslVersion`.
