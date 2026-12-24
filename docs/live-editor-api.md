# Live editor API

The browser editor publishes a small runtime API for agents on
`window.lowpolyEditorApi`. It pairs scene inspection with revision-checked
execution of the versioned JSON editing DSL described in
[edit-dsl.md](./edit-dsl.md).

Source: `src/scripting/liveEditorApi.ts`.

## Installation

`App` creates one API for the open `EditorSession` and installs it when the app
mounts:

```ts
const api = createLiveEditorApi({
  session,
  getSelection: () => currentSelection,
})
const cleanup = installLiveEditorApi(api) // window.lowpolyEditorApi
```

`installLiveEditorApi(api, host?)` defaults to the global object and returns a
cleanup function. The cleanup removes the property only if it still refers to
the installed API. Tests can pass a plain host object instead of `window`.

The API is scoped to the currently open document. Replacing the document keeps
the same API object but points inspection and execution at the new project.

## Full inspection

`inspect()` returns a `SceneInspection` snapshot:

- `revision`: the current project revision.
- `selection`: stable `partIds`, `groupIds` and `faceIds` from the editor.
- `groups` and `parts`: each node's stable id, name, parent group id, and
  cloned local `position`, `rotation`, `scale` and `pivot`.
- `parts[].bounds`: local-space `{ min, max }` over the part's mesh vertices.
  Groups and parts with no vertices omit `bounds`.
- `faces`: every face's stable `id`, owning `partId`, `baseColor`,
  `textureId` (or `null` for a solid face) and `paintable`. `paintable` is
  `true` only when the face has a texture mapping ready for fill or draw and
  `false` for a solid face that needs `make-face-paintable` first.

Because inspection clones transforms and arrays, callers may mutate the result
without affecting the open project.

The default read uses the committed snapshot at the returned `revision`, even
while a drag or stroke previews a different document. `selection` remains a
live UI hint and is not part of the committed snapshot.

## Detail inspection

`inspectDetails(query)` returns one committed page. The strict query
objects are:

```ts
{ kind: 'summary', cursor?: { revision: number, offset: number } }
{ kind: 'groups', parentGroupId?: string, includeDescendants?: boolean, cursor?: { revision: number, offset: number } }
{ kind: 'parts', groupId?: string, partId?: string, includeDescendants?: boolean, fields?: string[], cursor?: { revision: number, offset: number } }
{ kind: 'faces', groupId?: string, partId?: string, includeDescendants?: boolean, fields?: string[], cursor?: { revision: number, offset: number } }
{ kind: 'geometry', groupId?: string, partId?: string, includeDescendants?: boolean, rankBy?: 'triangles' | 'polygons' | 'vertices', cursor?: { revision: number, offset: number } }
{ kind: 'export-budget' }
{ kind: 'viewport-stats' }
{ kind: 'node-metadata', nodeId: string }
{ kind: 'materials', cursor?: { revision: number, offset: number } }
{ kind: 'simplify-preview', groupId?: string, partId?: string, includeDescendants?: boolean, batched?: boolean, cursor?: { revision: number, offset: number, token?: string } }
{ kind: 'primitive-segments-preview', groupId?: string, partId?: string, includeDescendants?: boolean, segments: 8 | 16 | 32, batched?: boolean, cursor?: { revision: number, offset: number, token?: string } }
{ kind: 'changes', sinceRevision: number, generation?: string, cursor?: { revision: number, offset: number } }
{ kind: 'clips', cursor?: { revision: number, offset: number }, includeLibraryEligibility?: boolean }
{ kind: 'cameras', cameraId?: string, cursor?: { revision: number, offset: number } }
{ kind: 'camera-keys', cameraId: string, clipId?: string, frame?: number, cursor?: { revision: number, offset: number } }
{ kind: 'keys', clipId: string, nodeId?: string, includeDescendants?: boolean, cursor?: { revision: number, offset: number } }
{ kind: 'motion-analysis', clipId: string, targetIds: string[], relativeTo?: string, frameRange: { start: number, end: number, step: number } }
{ kind: 'shot-plan', baseRevision?: number, clipId: string, views: Array<{ view?: string, cameraId?: string, source?: { kind: 'sequence' }, frame?: number, clipId?: string, animated?: boolean }>, width?: number, height?: number, columns?: number, projection?: string, fovDegrees?: number, cameraMode?: string, padding?: number, zoom?: number, targetPartIds?: string[], targetGroupIds?: string[], repeat?: boolean, frameStep?: number, fps?: number, startFrame?: number, endFrame?: number, speed?: number, direction?: string, background?: string | number[], paletteBudget?: string, dither?: boolean, alphaPolicy?: string }
{ kind: 'surface-analysis', groupId?: string, partId?: string, includeDescendants?: boolean, includeSheetEvidence?: boolean, cursor?: { revision: number, offset: number } }
{ kind: 'color-consolidation-proposal', maxChannelDelta: number, groupId?: string, partId?: string, includeDescendants?: boolean }
{ kind: 'face-paint', faceId: string }
{ kind: 'intersections', nodeIds?: string[], cursor?: { revision: number, offset: number } }
{ kind: 'shared-rig', cursor?: { revision: number, offset: number } }
{ kind: 'part-topology', partId: string, element: 'vertices' | 'edges' | 'faces', cursor?: { revision: number, offset: number } }
{ kind: 'edit-batch-preflight', baseRevision: number, commands?: EditCommand[], chunks?: EditBatchChunk[] }
```

`clipId`, `faceId`, `partId` and each `nodeIds` entry are exact nonblank
stored ids. They are not trimmed.

The `clips` inspection rows include `markers` when a clip has markers. Each
marker is `{ id, name, frame }`, with an integer frame in the clip range.
Markers are informational timeline metadata; playback and rendering ignore
them. Empty marker lists are omitted for compatibility.

### summary

Prefer this query first to connect and plan work without loading face
records. It counts directly from the committed document arrays — face totals
from array lengths and the paintable total from each face's `textureId` — so
no full-inspection face or node rows are constructed:

```json
{
  "kind": "summary",
  "revision": 7,
  "selection": { "partCount": 1, "groupCount": 0, "faceCount": 1 },
  "totals": {
    "partCount": 2,
    "groupCount": 1,
    "faceCount": 2,
    "paintableFaceCount": 1,
    "clipCount": 0
  },
  "groups": [
    {
      "groupId": "group-building",
      "parentGroupId": null,
      "partCount": 2,
      "groupCount": 0,
      "faceCount": 2,
      "paintableFaceCount": 1
    }
  ],
  "nextCursor": null
}
```

`totals` are global on every page and match the corresponding counts derived
from `inspect()`. Group rows are direct-child counts in document order:
`partCount`, `faceCount` and `paintableFaceCount` cover only parts parented
to that group, and `groupCount` counts immediate subgroups; root parts appear
in no row. A page holds at most 64 group rows and at most 4,000 UTF-8 bytes
of serialized group rows, keeping the first page under 5,000 bytes of
structured JSON. Reuse `nextCursor` with the same query for later pages.

### groups

```json
{ "query": { "kind": "groups", "parentGroupId": "nereid", "includeDescendants": true } }
```

Returns one page of stored group records in document order:
`{ kind: 'groups', revision, scope, items, nextCursor }`, where `scope` is
the normalized `{ parentGroupId, includeDescendants }` echo (`null` for an
unset parent id, `false` when descendants are not folded in). Omit
`parentGroupId` to page every stored group; set it to one exact stored group
id to list only its direct-child groups. `"includeDescendants": true` is
valid only with `parentGroupId` and folds in all descendant subgroups. The
parent group itself is never a row. Unknown or blank parent ids reject
`unknown-group`, and a valid parent with no child groups returns an empty
page with `nextCursor: null`.

Each row is a clone carrying `id`, `name`, `parentGroupId` and parent-local
`position`, `rotation`, `scale` and `pivot` (no mesh, face, bounds or
selection data). Rows are bounded to 64 per page and 4,000 UTF-8 bytes of
serialized rows; the cursor is revision-pinned and an offset outside the
scoped row set is `invalid-arguments`. Mutating a returned row never changes
the committed document. Prefer this query when an agent needs the child
groups of one parent without loading unrelated hierarchy or geometry.

### parts

```json
{ "query": { "kind": "parts", "groupId": "group-building", "fields": ["name", "position", "rotation", "scale", "pivot"] } }
```

Returns one page of projected part rows in document order:
`{ kind: 'parts', revision, scope, items, nextCursor }`, where `scope` is
the normalized `{ groupId, partId, includeDescendants }` echo (`null` for an
unset id, `false` when descendants are not folded in). Omit both ids to page
every part, set `partId` for one exact part, or set `groupId` for the
direct-child parts of one group. `"includeDescendants": true` is valid only
with `groupId` and folds in parts of descendant subgroups; the default is
direct children only. Setting both `groupId` and `partId` is
`invalid-arguments`.

`fields` is an allowlist drawn from `id`, `name`, `parentGroupId`,
`position`, `rotation`, `scale`, `pivot` and `bounds` — the fields of a
full-inspection part row. Omit it to return every field, or send `[]` for
ids only. Each row always carries `id`, even when unlisted, and carries no
other field unless requested. An unknown or duplicate field is
`invalid-arguments`, never silently ignored, and projected values equal the
same fields from full inspection. `bounds` is present only when requested
and the part has vertices, exactly as in full inspection; it is the only
field that inspects the mesh. An unknown group scope (including a part id)
is `unknown-group`; an unknown part scope (including a group id) is
`unknown-part`. A valid scope with no parts returns an empty page with
`nextCursor: null`. Rows are clones, like full inspection.

### faces

```json
{ "query": { "kind": "faces", "partId": "part-wall", "fields": ["baseColor"] } }
```

Returns one page of projected face rows in document order (parts in
document order, then mesh order): `{ kind: 'faces', revision, scope, items,
nextCursor }` with the same scope rules as the parts query. `fields` is an
allowlist drawn from `id`, `partId`, `baseColor`, `textureId` and
`paintable` — the fields of a full-inspection face row. Omit it for every
field, or send `[]` for ids only. Each row always carries `id` and its
owning `partId`, even when unlisted. Unknown or duplicate fields are
`invalid-arguments`; an unknown group is `unknown-group` and an unknown part
is `unknown-part`; a valid empty scope returns an empty page. Projected
values equal the same fields from full inspection, counting and paging read
only face-array lengths of scoped parts, and face fields are read only for
rows on the returned page — unrelated parts' faces are never touched. Use
the `face-paint` query for one face's texture mapping and paint bounds, and
`part-topology` for vertex loops and shading flags.

### geometry

```json
{ "query": { "kind": "geometry", "groupId": "group-building", "includeDescendants": true, "rankBy": "triangles" } }
```

Returns one page of ranked geometry budgets plus redundant-mesh
candidates for the same scope as the parts/faces queries (whole scene,
one part, or one group with direct children unless
`"includeDescendants": true` folds in descendant subgroups; unknown
group/part scopes are `unknown-group`/`unknown-part`):
`{ kind: 'geometry', revision, scope, rankBy, totals, parts, groups, candidates, totalCandidateCount, candidatesTruncated, pairChecksPerformed, searchTruncated, nextCursor }`.
Semantics are pinned by `geometryBudgets.test.ts`:

- `totals` count the scoped parts on every page: `partCount`,
  `groupCount` (groups in scope — all groups whole-scene; the scoped
  group plus descendant groups with `includeDescendants`, just the
  scoped group for a direct group scope; a part scope's parent group or
  0 for a loose part), `polygonCount` (face count), `triangleCount`
  (per-face `max(0, vertexCount - 2)`, the fan-equivalent rendered
  triangle count, verified against GLB export index counts),
  `vertexCount`, `uniqueEdgeCount` (per-part unique undirected face-loop
  edges via the shared mesh adjacency; dedupe is within a part only) and
  `hiddenPartCount`.
- Part rows rank descending by `rankBy` (`triangles` by default,
  `polygons` or `vertices`; ties keep document order) and carry only
  aggregates: `partId`, `name`, `parentGroupId`, `hidden`,
  `polygonCount`, `triangleCount`, `vertexCount`, `uniqueEdgeCount` —
  never face or vertex rows. `hidden` is the host `PartViewState`
  (`getPartViewState` captured with the committed snapshot), not a
  document field: the committed `PartRecord` has no hidden flag. Hidden
  parts still count in totals and rows.
- Group rows rank descending by triangles (document-order ties) with
  subtree-inclusive rollups over the scoped parts whose ancestor chain
  includes the group — deliberately unlike summary rows, which count
  direct children only. A direct-child group scope therefore lists just
  that group rolling up its direct scoped parts, while a whole-scene
  query folds every descendant group's parts into each ancestor.
- Paging uses one shared cursor offset applied in parallel to the ranked
  parts and groups lists: each page returns the same row count from both
  lists (the smaller of the two lists' fitting counts under the shared
  64-row and 4,000-byte per-list caps, always at least one row), so
  following `nextCursor` never skips or repeats a row in either list;
  once one list is exhausted the other pages at its full fitting count.
  `nextCursor` is non-null while either list remains. A cursor from
  another revision is `stale-revision`; an offset at or beyond both
  lists is `invalid-arguments`.
- `candidates` is the same bounded list on every page (at most 64 rows;
  `totalCandidateCount` exact before the cap, `candidatesTruncated`
  flags the cap), ordered duplicate sets (by first part), then hidden
  parts, then enclosed parts, each in document order. Kinds never merge:
  one part may appear in several kinds. The query never mutates, deletes
  or simplifies anything. Duplicate-mesh sets share a local signature of
  exact vertex positions in mesh order, face loops as vertex-index
  sequences, and authored smooth-shading/two-sided flags; base colour,
  texture mapping (id/slot/UVs), material, ids, names and transforms are
  excluded, so repainted or differently placed copies still group. Only
  a short FNV-1a `signatureHash` is returned (parts are grouped by the
  full signature internally), with per-part counts and
  `potentialSavingsTriangles = (count - 1) * triangleCount`.
  Hidden-part rows name each hidden scoped part with its counts.
  Enclosed-part rows use rest-pose world AABBs (parent chain composed
  via the canonical world matrix; animation keys ignored, with
  `underAnimatedAncestor` flagging a keyed part or ancestor group). The
  container is the smallest-volume containing scoped part (document
  order breaks ties). `containment` is `sphere-in-aabb` when the part's
  bounding sphere (AABB-centre sphere through its farthest world vertex)
  also fits inside the container AABB, else `aabb`. Confidence is
  `likely` only for sphere containment with no intersecting scoped
  neighbour (excluding self and container); any intersecting neighbour
  or an AABB-only containment is `possible` with
  `possiblyVisibleRisk: true` (`risk = intersecting non-empty OR
  confidence possible`). Partial AABB overlap without containment is not
  enclosure and produces no candidate. Evidence carries both AABBs as
  min/max arrays, `intersectingPartIds` in document order (other
  containing parts are not excluded), `volumeRatio`,
  `potentialSavingsTriangles` (the part's triangle count) and
  `underAnimatedAncestor`. The pair search performs at most 100,000
  document-order AABB comparisons over scoped vertex-bearing parts;
  `pairChecksPerformed` counts them and `searchTruncated` flags an
  exhausted budget — candidates found earlier are still returned, but
  intersecting-part evidence may then be partial. Only scoped parts'
  meshes are read; unscoped parts' faces and vertices are never touched.

### export-budget

```json
{ "query": { "kind": "export-budget" } }
```

Returns the committed model-only export cost, counted from the document
derivation without building export meshes/materials or encoding images
or GLB: `{ kind: 'export-budget', revision, mode: 'model-only', meshes,
primitives, triangles, materials, textures, textureBytes }`. The query
is an exact `{ kind: 'export-budget' }` record only — any other field
(including `cursor`) is `invalid-arguments`. Every count equals the
decoded model-only GLB: `meshes` are emitted meshes (a part with no
buckets, such as a vertex-less part, emits none), `primitives` sum the
per-mesh batched compatible surfaces, `triangles` sum their triangles,
`materials` counts unique cache keys across the whole export (resolved
appearance + texture identity + sidedness + authored material binding,
so distinct named materials with equal colours stay distinct). Exported
materials bound to a named material carry its authored name (solid or
textured); anonymous surfaces keep the derived-key name, and distinct
keys colliding on one base name are allocated `#2`, `#3`, … in
first-use order. And
`textures`/`textureBytes` cover only referenced texture ids with a
document record (`width*height*4` summed once per used texture;
unreferenced pages excluded). Animation clips are ignored, as in
model-only mode, and host-hidden parts still count, exactly as they
export. `primitives` is a surface/cost proxy, not a measured draw-call
count. Semantics are pinned by `exportBudget.test.ts` against decoded
model-only GLBs. Read-only: revision, document, selection and undo
history are unchanged, and no face rows are returned.

### viewport-stats

```json
{ "query": { "kind": "viewport-stats" } }
```

Reports the **last completed live viewport frame** as a bounded immutable
receipt, or an explicit non-observed state — never a fabricated count.
The exact query `{ kind: 'viewport-stats' }` is accepted (any other field
including `cursor` is `invalid-arguments`). Read-only: it never changes
revision, selection, playhead, history or dirty state, never forces a
redraw and never reads a test global. The desktop host supplies the
last receipt only after a real `renderer.render` completes; a headless
API (or a host without the hook) reports `unavailable`.

Result:
`{ kind: 'viewport-stats', revision, generation, status, reason, receipt, stale, context, scope }`
where `revision`/`generation` are the current committed session revision
and host lifecycle generation at read time. `status` is one of:

- `observed` — `receipt` matches the current revision and generation.
- `stale` — the committed revision or project generation advanced after
  the last completed render; `receipt` is the previous immutable frame
  and `stale` records `receiptRevision`, `receiptGeneration`,
  `currentRevision`, `currentGeneration`, `revisionMismatch` and
  `generationMismatch`; `reason` is `revision-changed`,
  `generation-changed` or `revision-and-generation-changed`.
- `transient` — no completed frame has been observed yet
  (`reason: 'no-completed-render'`, `receipt: null`).
- `context-lost` — the WebGL context is lost (`reason:
  'webgl-context-lost'`); `context.lost` is true and `receipt` is the
  last completed frame before loss (or null). A context restore increments
  `context.restoredCount` and the next completed render publishes a fresh
  receipt.
- `unavailable` — no live renderer or host hook (`host-hook-omitted`,
  `viewport-unavailable`, `renderer-unavailable`); `receipt: null`.

A completed `receipt` contains: `frame` (completed live render sequence),
`timestamp` (epoch milliseconds), `revision`, `generation`, `viewport`
(`cssWidth`, `cssHeight`, `pixelRatio`, `bufferWidth`, `bufferHeight`),
`camera` (`identity`, `view`, and `pose` with `position`, `target`,
`aspect`, `fovDegrees`, `projection`, `orthoHeight`), `animation`
(`clipId` + sampled `frame`, or `null` when no clip sample was shown),
`pass` (`scope: 'viewport-scene'`, `coverage: 'full-viewport'`, `passes`,
`includes`, `excludes`) and actual `renderer.info.render` counts:
`calls`, `triangles`, `lines`, `points`.

`scope` documents the observation layer (`live-viewport-webgl`,
`renderer.info.render after completed renderer.render`, units, included
and excluded passes, `queryReadOnly: true`, `forcedRedraw: false` and
fixed limitations). These are live WebGL draw submissions for one
viewport scene pass — not FPS, and distinct from `export-budget`: the
export estimate counts decoded model-only GLB meshes/primitives/triangles
without live viewport submissions, overlays, helpers or culling.

### Scoped static-group export

`exportScene({baseRevision, mode: 'model-only', rootGroupId})` exports
one group's subtree as a standalone GLB: descendant meshes plus its
ancestor groups as transform-only nodes (world placement preserved),
only referenced materials/textures (shared pages kept by referencing
faces, regardless of the owning part), extras preserved, clips and any
Shared Rig declaration dropped. `rootGroupId` requires explicit
`mode: 'model-only'` (omitted mode is the legacy bundled export).
Rejections: `unknown-group`, `invalid-root-group` (a part id),
`empty-scene` (no descendant geometry), and
`incompatible-shared-rig` when the declared rig's root or any recorded
control group intersects the scope or its ancestor chain (a disjoint
rig does not block the export). The scoped document is a derived copy;
the committed document, revision, selection and history are unchanged,
and omitting `rootGroupId` keeps whole-scene bytes identical.

### Oversized native delivery

Payloads at or below the 8,388,608-byte inline cap keep the legacy
`{ok:true, revision, filename, mediaType, byteLength, glb}` shape. With a
host `exportGlbFile` hook, a larger payload returns
`{ok:true, outcome:'pending', revision, generation, filename, mediaType,
byteLength, requestId}`; poll with exactly `{baseRevision, requestId}` for
one terminal `delivered`, `canceled`, `failed` or `stale` outcome. A start
while any native picker holds the slot returns `{ok:true,outcome:'busy',
requestId,kind}`. The hook receives `{filename, bytes}` and returns the
saved display name or `null`; no path is accepted or returned. The active
project destination, saved baseline, revision, selection and Undo history
are never changed, and a failed or canceled write leaves no partial
destination.

### extras

Documents may carry bounded JSON source-contract extras (B3), preserved
from imported glTF and inert in the editor (no rendering, grouping or
inspection behaviour reads them yet):

- `assetExtras` on the document: the imported glTF `asset.extras`
  record, published on model exports as GLB root `asset.extras`.
- `extras` on each part/group record: the corresponding glTF
  `nodes[].extras` record. Generated wrapper/body children carry none.

Limits (validated at document, manifest and import boundaries):
plain-object records only; nesting depth ≤ 8 (root = 1, containers
count, scalars are leaves); ≤ 16 KiB serialized UTF-8 per record;
≤ 256 KiB summed over the project. Unsafe keys (`__proto__`,
`constructor`, `prototype`) at any depth, non-finite numbers,
non-JSON values and circular references are rejected. Absence means
none — extras-free documents are unchanged.

Archives: extras fields emit formatVersion 7 only when present
(mirroring the conditional version 6 materials rule); version 1–6
files load with extras absent, and extras fields in a <7 file are
rejected. On GLB export, node extras emit exactly once on the
semantic node (part body mesh in animated/rig paths, pivot carrier
for rig control groups) and `assetExtras` publish at the GLB root.
The meshless animation-library export carries no asset/node extras.

Semantics are pinned by `src/editor/extras.test.ts`,
`src/storage/projectExtras.test.ts` and
`src/import/importExtras.test.ts`.

Unlit surfaces (M1) are carried dual-carrier: `MaterialRecord.unlit`
(optional, true-only) for named bindings, and a per-face `unlit` flag
for anonymous imported faces. `resolveUnlit(face, document)` is the
single resolver — `record.unlit ?? face.unlit ?? false` — used by the
viewport derivation, preview materials and GLB export bucketing/cache
keys (unlit infos gain a `:unlit` key discriminator; lit keys are
unchanged). Archives emit formatVersion 8 only when any unlit flag is
present; version 1–7 files load lit and reject unlit fields. Export
emits `MeshBasicMaterial` surfaces, which GLTFExporter publishes with
the `KHR_materials_unlit` extension only on those materials. No
command or query surface changes in M1.

Emissive factors (M2) ride the same dual carrier: `MaterialRecord.emissive`
and per-face `emissive`, each an optional linear RGB triple with finite
components in [0,1]; black/absent means no emission and is normalized
away at import and archive boundaries. `resolveEmissive` mirrors
`resolveUnlit` precedence (`record.emissive ?? face.emissive ?? null`).
Archives emit formatVersion 9 only when a non-black emissive is
present; version 1–8 files load with emissive absent and reject
emissive fields. Import diagnostics (warnings, never whole-import
failures): invalid `emissiveFactor` ignored, emissive maps unsupported,
`KHR_materials_emissive_strength` unsupported (factor unscaled), and
unlit+emissive sources retain the factor but ignore it on unlit
surfaces. Preview adds emissive after dithered shading (no light
source added); export writes it as linear `emissiveFactor` on lit
standard materials only.

Map tints (M3) ride the same dual carrier (`MaterialRecord.mapTint` /
per-face `mapTint`, linear RGB triples in [0,1], identity normalized
absent) resolved by `resolveMapTint`, replacing the old destructive
tint baking: imported image bytes stay pristine and shared across
tints, preview multiplies the sampled map once in linear space, and
export writes the tint as baseColorFactor RGB on textured materials
(lit and unlit). Archives emit formatVersion 10 only when a
non-identity tint is present; pre-M3 archives with baked pixels load
at identity tint unchanged. `update-material` colour edits do not
clear `mapTint`.

Alpha modes (M4) ride the same dual carrier: `MaterialRecord.alphaMode`/
`alphaCutoff` and per-face equivalents, stored verbatim only when the
source declared them (`resolveAlphaMode`/`resolveAlphaCutoff`; cutoff
defaults to 0.5 for MASK at resolution, stored cutoffs apply to MASK
only). Unspecified remains distinguishable from explicit `OPAQUE`:
unspecified keeps the legacy alpha<1 transparency behaviour, explicit
OPAQUE forces opaque, MASK discards below cutoff, BLEND blends without
depth write. Archives emit formatVersion 11 only when an alpha field
is present.

The `materials` query (`{ kind: 'materials', cursor? }`) returns one
page of named materials sorted by id ascending:
`{ kind: 'materials', revision, items, nextCursor }` with rows
`{ id, name, color, unlit, emissive, mapTint, alphaMode, alphaCutoff,
faceCount, partCount }` — effective flags (`emissive`/`mapTint` null
at black/identity, `alphaCutoff` = stored ?? 0.5 for MASK else stored
?? null) and usage counts, at most 64 rows / 4,000 bytes per page,
revision-pinned cursor; zero-user materials are included.

The `node-metadata` query (`{ kind: 'node-metadata', nodeId }`, exact
record) returns `{ kind: 'node-metadata', revision, nodeId, nodeKind:
'part' | 'group', name, extras }` for one node by stable id, with the
extras record deep-cloned (`null` when absent) and an `unknown-node`
error for missing ids. Replies stay bounded by the per-record cap and
never include other nodes' records. Pair it with the `set-metadata`
command (see Discrete modeling commands) to edit extras by node id;
note the command additionally reserves top-level `_`-prefixed keys,
which imported extras may carry.

### simplify-preview

```json
{ "query": { "kind": "simplify-preview", "groupId": "group-building", "includeDescendants": true } }
```

Returns one page of a read-only simplify forecast for the same scope as
the parts/faces/geometry queries (whole scene, one part, or one group
with direct children unless `"includeDescendants": true`; unknown
group/part scopes are `unknown-group`/`unknown-part`):
`{ kind: 'simplify-preview', revision, scope, rows, totals, nextCursor }`.
Semantics are pinned by `simplifyPreview.test.ts`:

- Each scoped part is classified by running the editor `simplifyModel`
  seam merge on a copy of that part only (parts are independent in the
  merge, so a single-part run is exact). The document, revision,
  selection and undo history never move — previewing is not an edit. At
  most 512 scoped parts (`MAX_SIMPLIFY_PREVIEW_PARTS`) are classified;
  over the cap the query fails with the typed `simplify-scope-too-large`
  inspection error.
- Rows are in document order (never ranked), one per scoped part:
  `partId`, `name`, `status`, optional `skipReason`, `before`,
  `after` (absent only for skipped parts) and `savedTriangles`. Counts
  are `{ polygons, triangles, vertices, uniqueEdges }` with the same
  counting as the geometry query (per-face `max(0, vertexCount - 2)`
  triangles; per-part unique undirected edges). `savedTriangles` is
  `before.triangles - after.triangles` (0 for skipped/unchanged rows,
  and possibly 0 for a simplifiable row that only removes polygons).
- `status` is `simplifiable` when the merge changes the part,
  `unchanged` when the output mesh is identical, and `skipped` when the
  part must not be attempted, with `skipReason` one of: `locked`
  (host `PartViewState` lock), `hidden` (host hidden flag; hidden is
  reported before locked when both apply, mirroring
  `editableBlockReason`), `nonuniform-material` (faces one merged
  region would consume carry conflicting `materialId` assignments —
  the join helpers rebuild the survivor without `materialId`, so a
  uniform assignment is restored onto the survivor and a mixed one
  skips the part rather than dropping an assignment), or `unsupported`
  (the mesh cannot be analysed at all, e.g. a face references a missing
  vertex). Component-level exclusions inside `simplifyModel` are not
  part-level skips: nonmanifold seams (an edge used by three or more
  faces), split shells with no clean coplanar seam, holes, point-only
  contacts, differing solid colours, detailed mapped paint, mixed
  solid/mapped components and disagreeing authored shading flags stay
  separate at component level, so such a part is `simplifiable` when
  another clean seam merges and `unchanged` when none does, with the
  blocked faces untouched.
- `totals` cover the full scope on every page and sum triangles over
  the non-skipped parts only: `beforeTriangles`, `afterTriangles`,
  `savedTriangles` (their difference), `simplifiableCount`,
  `skippedCount`, `unchangedCount`. When `skippedCount > 0`,
  `skipReasonCounts` aggregates skipped geometry by reason in canonical
  reason order; skipped parts are never counted as predicted savings.
  When nothing is skipped — the only case a `simplify-parts` apply
  accepts — `totals.afterTriangles` equals the scoped geometry query's
  `triangleCount` after the apply.
- Rows page in document order (64 rows / 4,000 UTF-8 bytes,
  `MAX_SIMPLIFY_PAGE_BYTES`) with a revision-pinned cursor, like the
  other paged queries; totals stay full-scope on every page. A cursor
  from another revision is `stale-revision`; an out-of-range offset is
  `invalid-arguments`.
- With `batched: true` the same query traverses scopes of any size in
  deterministic batches: each call classifies at most
  `MAX_PREVIEW_BATCH_PARTS` (64) parts starting at the cursor offset and
  returns at most 64 rows / 4,000 UTF-8 bytes. `batched` is echoed as
  `true`, `scopePartCount` is the exact full-scope part count, and
  `totals` cover only the returned page rows (aggregate numbers and
  `skipReasonCounts` across pages; see
  [Batched preview traversal](#batched-preview-traversal)). The
  continuation cursor is `{ revision, offset, token }`; `token` pins
  query identity (kind, normalized scope, segments) and project identity,
  and revision pins the committed revision. A mismatched query token is
  `invalid-arguments`; a foreign project or stale revision is
  `stale-revision`. Batched previews never raise the `simplify-parts`
  apply cap (512 scoped parts): narrow to a group or part scope of at
  most 512 parts before applying.
- To explain a zero-savings result, `skipReasonCounts` accounts for
  skipped geometry separately from `unchangedCount` (analysed parts with
  no merge); the two sum to the scoped part count when no part is
  simplifiable. Narrow actionable scopes by inspecting rows or group
  scopes with the same rules.
- Enclosure is separate: `enclosed-part` candidates from the geometry
  query are hints only. A preview (and the matching apply) never deletes
  a part, enclosed or not; simplification only merges redundant
  coplanar seams inside a part.

The intended route is geometry (find the budget) → simplify-preview
(forecast the savings) → `simplify-parts` with
`previewRevision` set to this result's `revision` (apply, one undo
step). The apply re-derives the classification and does not consume
preview pages. To review the candidate at a camera before committing,
send `simplify-parts` in `render_scene.previewBatch`: it uses the same
strict planner/classifier (skipped parts and material/appearance
conflicts reject with the apply issue at the indexed path and draw
nothing), returns `previewDigest` plus a `previewImpacts` entry carrying
these totals on the working document before that command, and commits
with matching pixels/counts when the identical batch is passed to
`apply_edits` with the digest; see
[desktop-mcp.md](./desktop-mcp.md#previewing-an-uncommitted-batch-previewbatch).

### edit-batch-preflight

```json
{ "query": { "kind": "edit-batch-preflight", "baseRevision": 7, "commands": [{ "type": "resize-part", "partId": "part-wall", "axis": "y", "factor": 1.5 }] } }
```

```json
{ "query": { "kind": "edit-batch-preflight", "baseRevision": 7, "chunks": [{ "commands": [{ "type": "create-group", "groupId": "relay-bank", "name": "Relay Bank" }] }, { "commands": [{ "type": "transform-group", "groupId": "relay-bank", "position": { "x": 2, "y": 0, "z": 0 } }] }] } }
```

Supply exactly one of `commands` (legacy single batch) or `chunks`
(1–4 ordered chunks of 1–64 commands). Runs the same
`validateEditBatch`/`validateEditBatchTransaction` envelope checks and
`planBatch`/`planAddressedBatch` planner as `execute`, on a discarded
working document. A rejected batch returns the exact apply issue
objects and paths (`batch-too-large`, `expansion-budget-exceeded`,
`invalid-loft-caps`, …); a transaction reports `chunks[c].commands[j]`
paths with the global `commandIndex`. A stale `baseRevision` returns
`stale-revision` with the current `revision`, a busy editor returns the
`editor-busy` issue, and `weld-parts` (which needs the asynchronous
worker) returns `complete: false` with an `unsupported` list.
Chunks share one working document and the same aggregate expansion and
modifier-work budgets, so earlier chunks charge later ones; a later
chunk can reject a transaction that each chunk alone would pass.
Success reports:

- `commandCount`, the configured `limits` (commands, `maxChunks`,
  expansion and modifier-work caps) and `chunkCount` for a transaction.
- `before` and `planned` counts: parts, groups, faces, vertices, clips,
  textures, materials and decoded RGBA `textureBytes`.
- `expansion` (`generatedParts`, `generatedFaces`, `generatedVertices`,
  `work`) and cumulative `modifierWork`.
- `affected` totals (`partCount`, `faceCount`, groups, clips, textures,
  materials, cameras, vertices, `sharedRigChanged`) and, when a batch edits
  camera keys or bindings, `cameraEdits` receipts naming `cameraId`, `clipId`,
  `keySelection` frames and `coordinateSpace`.

The document, revision, selection, caches, undo/redo history and dirty
state never move. Use it to diagnose an oversized request before
splitting or committing it. `weld-preview` and `render_scene.previewBatch`
with `weld-parts` are the asynchronous exception: they use the cancellable
desktop worker path and return bounded impact/render evidence without
mutating committed state (see the worker-backed Weld section).

### primitive-segments-preview

```json
{ "query": { "kind": "primitive-segments-preview", "groupId": "group-building", "includeDescendants": true, "segments": 8 } }
```

Returns one page of a read-only forecast for changing round-primitive
resolution in place, for the same scope as the parts/faces/geometry/
simplify-preview queries (unknown group/part scopes are
`unknown-group`/`unknown-part`): `{ kind: 'primitive-segments-preview',
revision, scope, rows, totals, nextCursor }`. `segments` is REQUIRED
and must be 8, 16 or 32 — the builder-supported set shared by
cylinder, tube and sphere (missing/invalid values are
`invalid-arguments` at query validation). Semantics are pinned by
`primitiveSegments.test.ts`:

- Parts store no primitive descriptor (`PartRecord` is node fields
  plus `mesh` only), so eligibility is **rebuild-recognition**: the
  mesh's (vertex, face) counts identify at most one round candidate —
  cylinder: `2·S` vertices / `S+2` faces at `S` radial segments; tube:
  `4·S` / `4·S`; sphere: `2 + S·(S/2−1)` / `2·S + (S/2−2)·S` — and the
  structural signature (exact vertex positions in order, face loops
  as index sequences, smooth/two-sided flags per face; ids, colour,
  texture and material excluded) must deep-equal builder output at
  that candidate for some `segments`/`smoothShading`. Results are
  cached by signature; nothing is mutated (classification builds
  candidate meshes on copies only). At most 512 scoped parts
  (`MAX_PRIMITIVE_SEGMENTS_PREVIEW_PARTS`); over the cap the query
  fails with the typed `primitive-segments-scope-too-large` error.
- Segment mapping is the builder's single `segments` parameter per
  kind: cylinder radial segments (caps stay single ngons), tube
  radial segments on both walls together, sphere width segments with
  latitude rings derived as `segments/2−1`. There are no separate
  height/tubular parameters on these builders, so nothing else is
  preserved-or-scaled.
- Rows are in document order: `partId`, `name`, `status`
  (`eligible` / `skipped` / `unchanged`), optional `skipReason`,
  `primitiveKind` and `currentSegments` when a primitive topology was
  recognized, `before`, `after` (absent only for skipped parts) and
  `savedTriangles`. Counts are `{ polygons, triangles, vertices }`
  with the same per-face `max(0, vertexCount − 2)` triangle counting
  as the geometry query (matching GLB triangulation of these convex
  faces). `savedTriangles` is `before.triangles − after.triangles` —
  negative when increasing resolution (e.g. 8 → 32). `unchanged`
  means the target equals the recognized current segments.
- Skip reasons, in precedence order: `hidden` (host view state),
  `locked` (host view state), `mapped-paint` (any face carries a
  texture mapping), `nonuniform-material` (more than one distinct
  `materialId`, null included — a uniform assignment, even one id on
  every face, is eligible and is reapplied to every rebuilt face),
  `painted-mesh` (more than one distinct solid base colour — a
  *uniform* base colour is a builder parameter and is preserved
  through the rebuild), `unsupported-kind` (no round topology matches
  by count; a mesh deep-equal to a non-round builder such as box
  names that kind), `edited-mesh` (round counts match a builder but
  content differs — moved vertices, changed topology or shading
  flags), and `segments-out-of-range` (defined for enum closure;
  unreachable while every round kind shares {8, 16, 32} and the
  validator enforces that set globally).
- `totals` cover the full scope on every page over the non-skipped
  parts: `beforeTriangles`, `afterTriangles`, `savedTriangles`,
  `eligibleCount`, `skippedCount`, `unchangedCount`; when
  `skippedCount > 0`, `skipReasonCounts` aggregates skipped geometry by
  reason (canonical reason order) separately from predicted savings.
  Rows page in document order (64 rows / 4,000 UTF-8 bytes,
  `MAX_PRIMITIVE_SEGMENTS_PAGE_BYTES`) with a revision-pinned cursor;
  stale cursors are `stale-revision`, out-of-range offsets
  `invalid-arguments`.
- `batched: true` traverses any scope size with the same bounded page,
  page-local totals, `scopePartCount` and continuation-token contract as
  `simplify-preview` (`MAX_PREVIEW_BATCH_PARTS` = 64 parts classified per
  call; `skipReasonCounts` aggregates skipped geometry such as
  `unsupported-kind`, `edited-mesh` and `mapped-paint` so zero savings is
  explained by reasons plus `unchangedCount`). Aggregate numeric totals
  and `skipReasonCounts` across pages, and narrow to group/part scopes of
  at most 512 parts for `set-primitive-segments` (its apply cap is
  unchanged).
- On the 1,592-part Meridian fixture in memory at 8 segments, batched
  traversal totals 1,341 `unsupported-kind`, 31 `edited-mesh`, 118
  `mapped-paint`, 102 `unchanged`, zero eligible and zero predicted
  savings; batched `simplify-preview` reports all 1,592 unchanged.

The intended route is geometry (find the budget) → simplify-preview
(seam-merge savings) → primitive-segments-preview (resolution
savings) → `set-primitive-segments` with `previewRevision` set to
this result's `revision`. The apply re-derives recognition, is
strict (any skipped scoped part rejects the whole batch), preserves
part ids, names, parents, transforms, pivots, shading, animation keys
(same node id) and shared-rig membership, and regenerates
face/vertex ids from the part id — node identity is preserved,
mesh-element identity is not. One undo step.

### Batched preview traversal

Both `simplify-preview` and `primitive-segments-preview` accept
`"batched": true` for bounded read-only traversal of scopes larger than
the 512-part apply cap (including 512, 513 and 1,592-part scopes):

- **Bounds:** each call classifies at most `MAX_PREVIEW_BATCH_PARTS` (64)
  scoped parts in document order starting at the cursor offset and
  returns at most 64 rows / 4,000 UTF-8 bytes. Pages never reclassify
  the whole scene; every scoped part appears in exactly one page row.
- **Continuation:** `nextCursor` is `{ revision, offset, token }` (null
  on the final page). `token` is an opaque deterministic digest of the
  query identity (kind, normalized scope and `segments` when applicable)
  and project identity; `revision` pins the committed revision. Reusing
  a cursor from another revision or project is `stale-revision`; a
  changed query or malformed token is `invalid-arguments`; an
  out-of-range offset is `invalid-arguments`. Previewing never mutates
  the document, revision, selection or undo history.
- **Aggregation:** in batched mode `scopePartCount` is exact and each
  page's `totals` cover only that page's rows. Sum `beforeTriangles`,
  `afterTriangles`, `savedTriangles`, the status counts and per-reason
  `skipReasonCounts` across pages to get full-scope totals identical to
  individual part inspection. Follow `nextCursor` until null.
- **Zero-savings reasons:** skipped geometry is excluded from triangle
  sums and reported under `skipReasonCounts`; `unchangedCount` reports
  analysed parts with no predicted saving. Together they explain
  `savedTriangles === 0` without confusing skipped geometry with
  predicted savings.
- **Applying:** batched previews do not change apply bounds. Use the
  returned revision as `previewRevision`, narrow to a group or part
  scope of at most 512 parts, and apply with `simplify-parts` or
  `set-primitive-segments` (which re-derive classification).

### changes

```json
{ "query": { "kind": "changes", "sinceRevision": 3, "generation": "project#p1.0.session.0" } }
```

Returns the bounded net delta between the caller's cached
`sinceRevision` and the committed `revision`: created, modified and
removed ids for parts, groups, clips, faces and textures, `paintChanges`
(pre-existing faces whose pixels, mapping or base colour changed, with
their owning `partId`), `keyChanges` (per clip/node the frames created,
modified or deleted in the window), `sharedRigChanged`, exact `totals`
counts on every page, and the opaque `generation` token to echo on the
next call. Refresh the cached rows named here through the scoped
`parts`/`faces` reads (and `keys` for key frames); the delta plus those
projected reads reconstructs a fresh inspection without a full read.

Semantics are pinned by `sceneChanges.test.ts`:

- Identity is `(generation, revision)`, never revision alone. Echoing a
  generation token from another project — including a fresh project that
  reuses the same revision number — returns `resyncRequired: true` with
  `reason: 'project-replaced'`, every list empty and `totals` zero, so no
  prior-project id can leak. Resync carries the current
  `revision`/`generation` to resync from, which is why it is a result
  rather than a typed error; malformed shapes stay `invalid-arguments`.
- Evicted journal history (the journal keeps at most 128 entries and
  256 KiB, evicting oldest first; a single commit over the 64 KiB
  per-entry cap invalidates all retained history) returns
  `reason: 'evicted-history'`. The journal is never silently truncated:
  a delta that cannot be expressed in full always resyncs. A
  `sinceRevision` ahead of the current revision returns
  `reason: 'unknown-revision'`.
- Otherwise `resyncRequired: false` and `reason: null`. At
  `sinceRevision === revision` for the same generation the delta is
  empty. The lists are net across the window: created then removed
  inside the window appears in neither list, removed then recreated with
  the same id is modified, and Undo/Redo steps are journal entries like
  any other commit. No-op batches record no entry (the revision does not
  move).
- Pages slice one flattened row sequence (parts, groups, clips, faces,
  textures, then paint and key rows; created, modified, removed within
  each kind) at most 64 rows and 4,000 UTF-8 bytes per page, always at
  least one row. `totals` count the full delta on every page, so page
  lists are partial exactly while `nextCursor` is non-null. A cursor
  from another revision is `stale-revision` while its window is still
  retained; once that window is evicted the cursor answers
  `evicted-history` resync instead. The query is read-only: it never
  mutates the journal or the session.

### clips

```json
{
  "kind": "clips",
  "revision": 7,
  "fps": 24,
  "items": [
    {
      "clipId": "clip-a",
      "name": "Wave",
      "endFrame": 24,
      "loop": true,
      "trackCount": 2,
      "loopClosed": false,
      "loopMismatches": [
        { "nodeId": "part-sign", "nodeName": "Sign", "position": true, "rotation": false, "scale": false }
      ]
    }
  ],
  "nextCursor": null
}
```

Rows use stored document order. `fps` is always the animation frame base,
`24`. For a looping clip, `loopClosed` compares every resolved track's
frame-zero pose with its end-frame pose. `loopMismatches` names each open track
and which of position, rotation or scale differs. A missing frame-zero key uses
the node rest pose and a missing end key holds the final authored pose. Both
fields are inert for non-loop clips: `loopClosed` is `null` and
`loopMismatches` is empty. Repair by setting a matching end key, using the
editor's Close Loop action, or sending a `close-loop` edit command; inspection
and export never rewrite the clip.

Set `includeLibraryEligibility: true` to add a per-clip `libraryEligibility`
field, computed with the same checks as animation-library export:
`{ eligible: true }`, or `{ eligible: false, reason, nodeId? }` where `reason`
is `empty-clip`, `shared-rig-required`, `shared-rig-changed` or
`unregistered-target` in that precedence and `nodeId` names the first target
that is not a registered Shared Rig control. When the flag is absent or
`false`, clip rows keep the legacy shape above with no eligibility field.

### keys

```json
{
  "kind": "keys",
  "revision": 7,
  "clipId": "clip-a",
  "items": [
    {
      "nodeId": "part-sign",
      "frame": 0,
      "position": { "x": 0, "y": 0, "z": 0 },
      "rotation": { "x": 0, "y": 0, "z": 0, "w": 1 },
      "scale": { "x": 1, "y": 1, "z": 1 }
    }
  ],
  "nextCursor": null
}
```

Rows use stored track order, then ascending frame. No synthesized boundary
keys are included. Only keys authored on disk are returned. `scale` is the
effective absolute local pose scale: a key authored without scale reports the
target node's rest scale. This pose scale is distinct from the `scale` on a
full node inspection row, which is the node's rest transform.

Optional `nodeId` filters rows to one exact stored part or group before
counting and cursor offsets, so paging covers only matching keys; unknown
filtered node ids reject `unknown-node`. `"includeDescendants": true` (valid
only with `nodeId`) folds a group's descendant groups and parts into the
filter, including keys on the group itself; a part subtree filter matches the
part. Filtered responses keep the same envelope shape but each row also
carries `authoredScale`: `true` when the stored key authored `scale`, `false`
when `scale` was resolved from the target node's rest scale. Omitting `nodeId`
preserves the legacy unfiltered response and row shape exactly (no
`authoredScale` property on rows). Filtering and paging are revision-pinned;
a missing filter node rejects `unknown-node`, an unknown clip rejects
`unknown-clip`, and a cursor from another revision rejects `stale-revision`.

### camera-keys

```json
{
  "kind": "camera-keys",
  "revision": 7,
  "cameraId": "escort-cam",
  "clipId": "clip-walk",
  "coordinateSpace": "world",
  "binding": null,
  "keySelection": { "cameraId": "escort-cam", "clipId": "clip-walk", "frames": [0, 24] },
  "items": [
    {
      "cameraId": "escort-cam",
      "clipId": "clip-walk",
      "frame": 0,
      "coordinateSpace": "world",
      "eye": { "x": 0, "y": 2, "z": 12 },
      "rotation": { "x": 0, "y": 0, "z": 0, "w": 1 },
      "focus": 12,
      "fovDegrees": 50,
      "orthoHeight": null,
      "shift": null,
      "hold": 0,
      "easing": "linear"
    }
  ],
  "sampled": {
    "cameraId": "escort-cam",
    "clipId": "clip-walk",
    "frame": 12,
    "coordinateSpace": "world",
    "source": "keys",
    "eye": { "x": 3, "y": 2, "z": 12 },
    "rotation": { "x": 0, "y": 0, "z": 0, "w": 1 },
    "target": { "x": 3, "y": 2, "z": 0 },
    "up": { "x": 0, "y": 1, "z": 0 },
    "focus": 12,
    "projection": "perspective",
    "fovDegrees": 50,
    "orthoHeight": null,
    "shift": { "x": 0, "y": 0 }
  },
  "nextCursor": null
}
```

Scoped camera detail (FL8.15): `cameraId` must name an existing saved camera
(`unknown-camera`). Optional `clipId` selects a committed clip (`unknown-clip`)
and pages that clip's `cameraTracks` lane for the camera at the shared 64-row
revision-pinned cursor; omitted `clipId` returns `items: []`. Each row names
`cameraId`, `clipId`, `frame` and `coordinateSpace` (`binding` when the camera
has an attachment binding, otherwise `world`) plus stored eye, rotation, focus,
lens, shift, hold and easing. `binding` clones the stored attachment/aim nodes,
offsets and spaces (`null` when unbound), `keySelection` names the page
camera/clip/frames, and optional `frame` (requires `clipId`, inside the clip's
`endFrame`) adds `sampled`: the resolved world pose with `source` `keys` or
`record`, `coordinateSpace: "world"`, eye, rotation, target, up, focus, lens and
shift. Stale cursors reject `stale-revision`; out-of-range frames reject
`invalid-arguments`. Read-only.

### cameras

`{ kind: "cameras", cameraId?, cursor? }` pages saved camera records with
effective pose/lens, `isDefault`, `isOutput`, `locked`, `shift` and `near`/`far`.
Optional `cameraId` scopes the page to one saved camera (unknown ids reject
`unknown-camera`); legacy rows are unchanged.

### shot-plan

```json
{
  "kind": "shot-plan",
  "clipId": "clip-escort",
  "views": [
    { "cameraId": "garden-view", "frame": 0 },
    { "cameraId": "escort-cam", "frame": 0, "animated": true },
    { "cameraId": "garden-view", "frame": 12 },
    { "cameraId": "escort-cam", "frame": 12, "animated": true }
  ],
  "width": 96,
  "height": 96,
  "columns": 2,
  "fps": 12,
  "repeat": true,
  "paletteBudget": "low",
  "dither": true
}
```

Read-only bounded shot plan (FL8.16). Validates the same contact-sheet request
shape as `render_scene` (extended `views` cells with optional per-cell
`clipId`/`frame`, `animated:true` for a saved camera lane, or
`source:{kind:"sequence"}` to resolve the clip `cameraCuts` last cut at or
before the cell frame), resolves every cell's camera/frame pair through the
shared shot resolver and output clock
(`planGifExport`, fl8.7/fl8.8 controls), and returns the exact plan without
allocating WebGL or PNG pixels:

- `revision`, `clipId`, `gate` (`{width,height}` cell/output rectangle) and
  `sheet` (`{width,height,columns,rows}` composite layout; sides ≤1024).
- `sourceFrames` in cell order (null for rest-pose cells) plus `cells[]` with
  index/column/row/rect, `view`, `cameraId` or `source` descriptor (`view`,
  `camera`, or `sequence` with the selected camera id), `clipId`, `frame`,
  `animated`, `framing`, optional `camera`/`fixedCamera`, render
  heading/raster projection and column-major 16-number view/projection
  matrices. Matrices match the rendered sheet cells for the same request.
- `timing`: rational output clock (`sourceTicksPerSecond`, speed
  numerator/denominator/value, `ticksPerSecond`, `totalTicks`, exact and
  GIF-quantized `durationSeconds`), `totalDelayCs`, cadence
  (`frameStep`/`fps`/`effectiveFps`), range, direction/repeat, sample count,
  `sampleFrames`, `holdsTicks` and `delaysCs`.
- `coverage`: scheduled sample counts versus rendered cell frames and clip
  identity (`plannedSampleCount`, `uniquePlannedFrameCount`,
  `sampledCellCount`, `matchedCellCount`, `unmatchedCellIndices`,
  `mismatchedClipCellIndices`, `restCellIndices`, `coveredUniqueFrames`,
  `coveredSampleCount`, `unsampledSampleCount`, `unsampledUniqueFrames` capped
  at 64 with `unsampledUniqueFramesTruncated`, `complete` and a caveat). Cells
  sampled from another clip at a matching frame are unmatched and never cover
  the top-level plan clip; coverage never infers visibility, appearance or
  motion for unsampled frames.
- `settings`: normalized dialog settings (clipId, width/height, background,
  repeat, frameStep/fps/effectiveFps, start/end, speed, direction,
  paletteBudget/paletteColors, dither, alphaPolicy, frameCount,
  durationSeconds, totalDelayCs, filename).

Optional `baseRevision` rejects `stale-revision`. Missing/unknown cameras,
missing/empty/invalid camera cuts (non-zero first cut, duplicates, unsorted,
out-of-range or unknown cut camera), missing clips, out-of-range frames,
invalid cell combinations, invalid output settings (fps divisor, speed range, conflicting step/fps, range, background/
alpha policy, unrepresentable delays) and oversized composites reject before
any work. The query is read-only: it never writes files or media and leaves
revision, selection, viewport, playhead, dirty state and Undo history
unchanged. Rendered previews use the same cell shape through `render_scene`
(full) or the compact `render_preview` tool (`cells` + clock fields); both
return the same plan metadata and per-cell matrices, with compact legacy
`views` calls unchanged.

### motion-analysis

```json
{
  "kind": "motion-analysis",
  "clipId": "clip-rig",
  "targetIds": ["part-target"],
  "relativeTo": "g-reference",
  "frameRange": { "start": 0, "end": 15, "step": 4 },
  "tolerance": 0.01,
  "clearance": 0.05,
  "pairs": [
    { "partIds": ["part-a", "part-b"], "tolerance": 0.02, "clearance": 0.1 }
  ]
}
```

Samples one committed clip over an inclusive integer `frameRange` for 1–16
distinct stored `targetIds` (part or group; group targets measure descendant
parts), optionally relative to one stored `relativeTo` node. `start`, `end`
and `step` must be safe integers with `start <= end`, `step > 0` and bounds
inside the clip; the endpoint is sampled exactly once, including a final short
step (for example `start: 0, end: 15, step: 4` samples `0, 4, 8, 12, 15`).
Unknown clips reject `unknown-clip`, unknown/ambiguous targets or reference
ids reject `unknown-node`, invalid ranges reject `invalid-arguments` and a
singular reference world transform rejects `invalid-arguments`.

Optional `pairs` names 1–16 explicit moving surface pairs, independently capped
from `targetIds`. Each pair is `{ partIds: [a, b], tolerance?, clearance? }`
with exactly two distinct stored part ids (groups, self-pairs and duplicate
pairs reject `invalid-arguments`; missing pair ids reject `unknown-node`).
Request-level `tolerance` and `clearance` defaults (world metres, default `0`,
nonnegative finite; per-pair overrides win) configure the designed-contact
tolerance and required non-contact clearance. Surface distance is always
resolved exactly through the shared editor distance kernel at each sampled
pose (with conservative AABB and triangle bounds pruning); absence from a
contact graph never infers a distance. A surface intersection is reported
separately from intended/mounting contact (`gap <= tolerance`), from a
clearance violation (`tolerance < gap < clearance` on a non-intersecting pair)
and from an AABB penetration candidate. `penetration` reuses the intersections
inspection least-axis overlap candidate (`basis: "aabb-overlap-candidate"`) and
is not a mesh-volume penetration proof; when AABBs overlap without a surface
intersection `containmentCaveat` states that one mesh lying inside another is
not excluded. Sampled integer frames are finite evidence only: `sampling`
reports `integerFramesOnly: true`, `betweenSamplesMeasured: false` and
`volumeContainmentMeasured: false`, and no result proves between-sample motion,
continuous collision absence or volume containment. A collision shown at an
interpolated (off-key) integer frame is detected only when that frame is
sampled.

Each sampled pose resolves the clip's tracks once through the shared
`src/editor/animationPose.ts` evaluation and `spatialPoseOverrides` sampling
rules, composes parent and pivot transforms through `sceneMath`, reuses pose
transforms across targets and pairs, and converts target mesh vertices into the
requested frame per sample using `inverse(referenceWorld) * targetWorld`.
Bounds, axis extrema and closure coordinates report reference-frame coordinates
(`boundsFrame.space` is `world` when `relativeTo` is omitted); `travelM`,
`positionDeltaM`, `maxCornerDeltaM` and all pair gaps/thresholds are world
metres. `bounds` is the sampled union box; `extrema` carries per-axis min/max
values with the first attaining `frame`; `endpointClosure` reports first/last
sampled frames, bounds and positions plus per-axis bounds/position deltas;
`travelM` is the maximum world-metre displacement of the relative target pivot
from the first evaluated pose. Per-target rows carry `vertexCount`,
`measuredFrameCount`, `unmeasuredFrameCount`, `vertexSamples` and `measured`.
Each returned pair row carries `pairId`, `partIds`, resolved `toleranceM` and
`clearanceM`, `minGapM`, `worstFrame`, `worstFrameFindings`, separate
`surfaceIntersection`, `designedContact`, `clearanceViolation`, `penetration`
and `boundsOverlap` findings, `containmentCaveat`, `prunedFrameCount`,
measured/unmeasured frame counts and `measured`.

Work is bounded across the request: `MAX_MOTION_ANALYSIS_TARGETS = 16`,
`MAX_MOTION_ANALYSIS_PAIRS = 16`, `MAX_MOTION_ANALYSIS_POSES = 256`,
`MAX_MOTION_ANALYSIS_VERTEX_SAMPLES = 250000` (sum of target vertices per
evaluated pose), `MAX_MOTION_ANALYSIS_SURFACE_CHECKS = 250000` (shared
triangle-pair surface checks across all pairs and frames) and
`MAX_MOTION_ANALYSIS_RESULT_BYTES = 12288` serialized target/pair-row bytes.
`work` reports `poseBudget`, `posesRequested`, `posesEvaluated`,
`vertexSampleBudget`, `vertexSamples`, `resultByteBudget`, `resultRowBytes`,
`pairBudget`, `pairCount`, `surfaceCheckBudget`, `surfaceChecks`,
`pairFramesEvaluated`, `pairFramesPruned`, `targetCount` and
`transformEvaluations`. Hitting any cap or cooperative cancellation (the
optional `inspectDetails(query, { signal, deadlineAt, isCurrent })` execution
binding, also honored by `inspectDetailsAsync`) stops deterministically and
returns `status: 'partial'`, `measured: false`, `truncation.reason`
(`pose-budget`, `vertex-budget`, `work-budget`, `result-budget`, `no-surface`
or `cancelled`) with the applicable `budget` for caps, `unmeasuredFrames:
{ firstFrame, lastFrame, count }` for unevaluated frames and/or
`unmeasuredTargetIds` / `unmeasuredPairIds` for rows omitted by the result-byte
cap. A change of session revision/document/generation or host project
generation during sampling rejects `stale-revision`; cancellation preserves
the measured prefix. Partial measurements never imply the remainder passed.

The query is read-only: it never mutates the committed document, revision,
selection, playhead, undo/redo history or dirty state.

### surface-analysis

```json
{ "query": { "kind": "surface-analysis", "groupId": "nereid", "includeDescendants": true } }
```

Summarizes scoped paint, materials and normal-map coverage without extracting
texture files. Scope uses the exact `parts`/`faces` conventions: omit
`groupId` and `partId` for the whole scene, set `partId` for one part, or set
`groupId` for direct-child parts (`"includeDescendants": true` folds in
descendant subgroups and requires `groupId`). Both scope ids together,
`includeDescendants` without `groupId`, unknown/blank ids and invalid cursors
reject (`invalid-arguments`, `unknown-part`, `unknown-group`,
`stale-revision`); out-of-range cursor offsets reject `invalid-arguments`.
The result is
`{ kind: 'surface-analysis', revision, scope, units, partCount, faceCount,
sheetCount, baseColors, solidColors, materials, appearance, coverage, sheets,
sheetEvidence?, nextCursor }`. `sheetEvidence` and each row's optional
`evidence` appear only when `includeSheetEvidence: true`; omitted or false
keeps the 4m0.4 response unchanged.

World-space area accounting is shared with render/review baselines
(`src/scripting/worldSurfaceArea.ts`, factored from `sceneRender.ts`):
faces are transformed through their composed node world matrix at the rest
pose and summed as fan triangles. Mapped, normal-mapped and unmapped states
keep distinct meanings: `paintable` requires a face `textureId` that resolves
to a stored texture; mapped requires a paintable face with UVs; normal-mapped
requires a mapped face whose texture has an effective normal layer (`enabled`
and `strength > 0`). Geometry coplanarity in `surfaceEvidence.ts` stays a
separate responsibility.

- `baseColors` ranks stored `face.baseColor` RGBA values over every scoped
  face by face count descending, then RGBA ascending, returning at most
  `MAX_SURFACE_ANALYSIS_TOP_ROWS = 32` rows of `{ color, faceCount, area,
  partCount }` with exact `distinctCount`, `returnedCount`, `omittedCount`
  and `omittedFaceCount`.
- `solidColors` uses the same bounded ranking over stored-solid faces
  (`textureId === null`) with their resolved visible color after a named
  material override, keeping stored base appearance distinct from visible
  solid appearance.
- `materials` separates assignment identity from color: `assignedFaceCount`,
  `unassignedFaceCount`, `danglingBindingFaceCount`, `distinctBindingCount`
  and a count-ranked, id-tie-broken top list of `{ materialId, name,
  resolved, faceCount, solidFaceCount, mappedFaceCount, partCount, color }`
  (same 32-row cap and omitted counts; dangling ids resolve `resolved: false`
  with `name`/`color` null).
- `appearance` reports resolved flags using the shared document resolvers:
  `unlitFaceCount`, `emissiveFaceCount` (non-black resolved triple; strength
  is not evaluated), `transparentFaceCount` (resolved `alphaMode` `MASK` or
  `BLEND`, or unspecified legacy alpha below 255; explicit `OPAQUE` stays
  opaque), `twoSidedFaceCount` (material `doubleSided` when explicit, else
  face/legacy one-face rule) and `alphaModeFaceCounts` (`unspecified`,
  `opaque`, `mask`, `blend`). Mapped texture alpha pixels are never read, so
  transparency is a stored-attribute summary, not an image inspection.
- `coverage` reports `unit: 'square-meters'`, `measuredArea`, `faceCount`,
  `measuredFaceCount`, `unmeasuredFaceCount`, `degenerateFaceCount`,
  `unmeasuredReason`, nested `mapped` (`faceCount`, `paintableFaceCount`,
  `area`, `fraction`, `denominator`), nested `normalMapped` (`faceCount`,
  `area`, `fraction`, `denominator`) and nested `unmapped` (`faceCount`,
  `area`, plus `solidFaceCount`/`solidArea`, `missingTextureFaceCount`/
  `missingTextureArea`, and `unmappedPaintableFaceCount`/
  `unmappedPaintableArea`). `denominator` is the measured world area used for
  the fraction; measured faces with non-positive world area count as
  degenerate, while incomplete faces (missing vertices or fewer than three
  corners) are excluded from the area denominator and counted as unmeasured.
  Area fractions are `null` when no measurable area exists.
- `sheets` pages unique referenced sheet rows sorted by `textureId`
  ascending, at most 64 rows and `MAX_SURFACE_ANALYSIS_SHEETS_PAGE_BYTES =
  4000` serialized UTF-8 bytes including array punctuation, always at least
  one row. `sheetCount`, totals, rankings, bindings, appearance and coverage
  are global across the scope on every page. Each row is `{ textureId,
  ownerPartId, width, height, kind, faceCount, mappedFaceCount, mappedArea,
  normalMappedFaceCount, normalMappedArea, normalMap }` where `normalMap` is
  `null` or stored layer metadata `{ kind, enabled, strength, width, height,
  effective }`. Shared sheets referenced by multiple scoped parts count once
  (one row with summed face/area coverage). Reuse `nextCursor` verbatim with
  the same scope; cursors are revision-pinned.
- `includeSheetEvidence: true` (4m0.5) adds `evidence` to each returned sheet
  row and a top-level `sheetEvidence` summary. Each row `evidence` is
  `{ status: 'measured' | 'unmeasured', reason, cached, color, normal }`:
  - `color` is `{ digest, width, height, texels }` over canonical
    `surface-sheet-color:v1\0<width>x<height>\0` bytes followed by the decoded
    stored RGBA bytes (`texture.pixels`). The digest is lowercase hex SHA-256;
    raw bytes never leave the measurement.
  - `normal` reports enablement as `{ stored, kind, enabled, effective }`
    (`enabled` is the stored flag; `effective` requires stored, enabled and
    `strength > 0`) plus `digest`, `width`, `height` and `texels` over
    canonical `surface-sheet-normal:v1\0<width>x<height>\0` bytes followed by
    decoded stored normal bytes. PNG normal layers decode through the shared
    normal-map decoder (RGB/RGBA canonicalized to opaque RGBA), so equal
    decoded images with different source encodings/hashes yield equal
    digests; height layers hash decoded single-channel grayscale bytes (not
    derived normals). Enablement/strength changes keep the stored-data digest
    and statistics stable. Color-only edits change only the color digest;
    normal-only edits change only the normal digest.
  - `texels` reports exact stored full-sheet statistics:
    `{ texelCount, channelCount, channelMin, channelMax, channelMean,
    nonzeroTexelCount, fullAlphaTexelCount, transparentAlphaTexelCount }`.
    Min/max/mean are per-channel byte ranges 0..255 (mean rounded to 1e-6);
    alpha counts are present for 4-channel data and `null` otherwise. These
    statistics cover the whole stored sheet and stay distinct from mapped
    face coverage and UV regions.
  - `unmeasured` rows carry `reason` (`decode-budget`, `cancelled`,
    `result-budget`, `normal-decode-failed` or `invalid-color-bytes`) and
    null digest/texel fields; they never imply unchanged contents.
- `sheetEvidence` is `{ status: 'complete' | 'partial', partial, reason,
  caps: { decodedBytes, pageBytes, pageRows }, work: { decodedBytes,
  colorBytes, normalBytes, decodedSheetCount, cachedSheetCount,
  unmeasuredSheetCount, cacheEntries } }`. Decoded color + normal work on one
  request is capped at `MAX_SURFACE_ANALYSIS_EVIDENCE_DECODED_BYTES = 4194304`
  bytes; pages still hold at most 64 rows / 4000 UTF-8 bytes. A budget,
  decode failure, result-size fallback or cancellation stops deterministically
  with `status: 'partial'`, `partial: true` and `reason` (`decode-budget`,
  `decode-failed`, `result-budget` or `cancelled`). Values are measured only
  for the returned page; rows already decoded in the same project generation
  are reused from a bounded cache keyed on immutable content identity +
  generation, storing only digests/statistics. The cache is cleared after
  edits, undo/redo, project replacement and grant loss, and cooperative
  execution cancellation/grant loss/stale revision/document/generation follow
  the shared `inspectDetails` execution binding (`stale-revision` rejects).

No pixel arrays, PNG bytes, base64 or texture contents are read into or
returned by the result. The query is read-only: it never mutates the
committed document, revision, selection, playhead, undo/redo history or dirty
state. Limits: rest-pose world areas only (no animation-scaled sampling),
transparency/emissive flags reflect stored attributes rather than sampled
texels, unbounded distinct colors or materials are summarized by exact
omitted counts rather than full lists, and evidence statistics cover stored
sheets rather than only visible UV-mapped regions. Digest inputs are
documented canonical byte layouts (not loaded PNG file bytes), and height
digests cover stored grayscale heights rather than derived tangent normals.

### color-consolidation-proposal

```json
{ "query": { "kind": "color-consolidation-proposal", "maxChannelDelta": 2, "groupId": "grotto", "includeDescendants": true } }
```

Bounded, deterministic, read-only proposal for consolidating near-identical
solid colors (4m0.11). Scope follows the `surface-analysis`/`parts`/`faces`
conventions: omit scope ids for the whole scene, set `partId` for one part,
or set `groupId` for direct-child parts (`"includeDescendants": true` folds
descendant subgroups and requires `groupId`). `maxChannelDelta` is required
and must be an integer 0..255: the inclusive maximum sRGB channel distance
`max(|R1-R2|, |G1-G2|, |B1-B2|)`. There is no cursor. Invalid scope,
`includeDescendants` without `groupId`, missing/fractional/out-of-range
thresholds, unknown scopes and extra fields reject (`invalid-arguments`,
`unknown-part`, `unknown-group`).

Eligible faces are **opaque, unmapped, unbound, non-emissive solid faces**.
Protected faces are excluded and counted under mutually exclusive reasons in
`exclusions.reasons` with precedence: `locked` (part locked in host view
state), `mapped` (any stored `textureId`, including shared UV sheets),
`materialBound` (any `materialId`, including dangling bindings), `emissive`
(non-black resolved triple), `transparent` (stored baseColor alpha < 255) and
`alphaMode` (explicit or resolved alpha mode). `exclusions.faceCount` equals
the sum of reasons; `candidateFaceCount` plus `exclusions.faceCount` equals
`faceCount`.

Candidate distinct RGBA colors rank by face count descending, then RGBA
ascending. Representatives are selected in that order: a candidate becomes a
new representative unless it lies within `maxChannelDelta` of an existing
original representative, in which case it maps to the nearest such
representative (distance ascending, then representative face count
descending, then RGBA ascending). Merged colors never become representatives,
so there is no transitive drift: every original color resolves against
original chosen representatives only.

The result is
`{ kind: 'color-consolidation-proposal', revision, scope, units: { color:
'sRGB-bytes', distance: 'max-sRGB-channel-delta' }, maxChannelDelta, status,
partCount, faceCount, candidateFaceCount, candidateColorCount,
changedFaceCount, changedColorCount, changedPartCount, changedPartIds,
changedPartIdsTruncated, excludedFaceCount, exclusions, mappings,
mappingCount, returnedMappingCount, omittedMappingCount,
omittedMappingFaceCount, maxColorShift, proposalDigest, batch, prospective,
blockers }`.

- `status` is `ready`, `noop` (no eligible face changes) or `blocked`
  (selector/batch/schema/planner overflow). `noop` and `blocked` return
  `batch: null`, `proposalDigest: null` and `prospective: null`.
- `mappings` returns at most `MAX_COLOR_CONSOLIDATION_MAPPING_ROWS = 64`
  ranked rows `{ color, target, faceCount, changedFaceCount, channelDelta,
  representative }`; `channelDelta` is the inclusive RGB max diff to
  `target` (the per-face shift for every face in that row, since all faces of
  one color shift identically), and `mappingCount`/`omittedMappingCount`/
  `omittedMappingFaceCount` remain exact. `maxColorShift` is the maximum
  `channelDelta` across changed faces. `changedPartIds` is bounded by
  `MAX_COLOR_CONSOLIDATION_PART_IDS = 64` with exact `changedPartCount` and
  `changedPartIdsTruncated`.
- `batch` (when ready) is the apply-ready atomic edit envelope
  `{ dslVersion: 1, baseRevision: revision, previewDigest, commands }` using
  one `recolor-faces` command per changed representative in representative
  order, with `faceIds` in document order and `color` set to the
  representative. `proposalDigest` equals `batch.previewDigest`: SHA-256 over
  session generation, base revision and exact commands. Apply that exact
  batch through `apply_edits` (with `previewDigest`); a stale `baseRevision`,
  an edited/generation-changed document, or changed commands reject unchanged
  (`stale-revision` or `digest-mismatch`). Re-run the proposal after any edit,
  undo/redo or history movement. One successful apply is one revision and one
  undo step; redo reapplies it.
- `prospective` (when ready) reuses the real planner and edit-batch preflight
  accounting (`commandCount`, `preflight: { before, planned, expansion,
  modifierWork, affected }`) plus model-only export cost `modelCost: { before,
  after }` with `{ meshes, primitives, triangles, materials, textures,
  textureBytes }`. `primitives` is the export cost proxy, not draw calls.
- Selector overflow (a representative needing more than
  `MAX_RECOLORED_FACES_PER_COMMAND`/`MAX_FACE_SELECTOR_IDS = 4096` face ids) or
  more than `MAX_BATCH_COMMANDS = 64` commands rejects the plan atomically
  with `status: 'blocked'`, a `blockers` issue (`face-selector-too-large` on
  `commands[i].selector` or `batch-too-large` on `commands`) and no partial
  batch.

Protected faces—including flat versus smooth shading flags, mapped/shared-UV
faces, material-bound/emissive/alpha surfaces and locked parts—are never
selected or silently quantized; only eligible solid candidate faces are
recolored. Scope beyond the bounded `mappings`/`changedPartIds` presentation
lists still has an exact `batch` when it fits the edit caps. The query is
read-only: it never mutates the committed document, revision, selection,
history or dirty state.

### face-paint

```json
{
  "kind": "face-paint",
  "revision": 7,
  "faceId": "part-box-r0-0-face-front",
  "partId": "part-box-r0-0",
  "texture": {
    "textureId": "project-atlas",
    "width": 256,
    "height": 265,
    "kind": "atlas",
    "slot": 25
  },
  "paintBounds": { "x": 32, "y": 128, "width": 31, "height": 31 }
}
```

`texture` is `null` for an unmapped face. Otherwise `kind` is `atlas`,
`legacy-slot`, or `imported`. `slot` is the stored atlas slot for atlas
textures and `null` otherwise. `paintBounds` is the integer half-open
bounding rectangle or `null` when the mapping has no paint region. Texture
bytes and per-corner UV arrays stay out of this response.

### intersections

```json
{
  "kind": "intersections",
  "revision": 7,
  "items": [
    {
      "pairId": "part-wheel::part-fork",
      "partIds": ["part-wheel", "part-fork"],
      "status": "intersecting",
      "aabbOverlap": true,
      "triangleIntersections": 4,
      "point": { "x": 0.12, "y": 0.5, "z": -0.03 },
      "penetration": { "axis": "x", "depth": 0.04 }
    }
  ],
  "nextCursor": null
}
```

`nodeIds` scopes the query: every listed stored part is checked against the
whole scene, including the other listed parts, and duplicate pairs are
reported once. Omit it to check every part against every other part. Pairs
are ordered by document part order and identified as `partA::partB` in that
order. A part is never paired with itself.

The broad phase overlaps exact world-space AABBs computed from every
transformed mesh vertex. Only overlapping pairs become rows, so
`aabbOverlap` is always `true` for a returned item. The narrow phase tests the
triangles of each overlapping pair:

- `status` is `intersecting` when at least one triangle pair intersects and
  `aabb-only` when the AABBs overlap but no triangles do.
- `triangleIntersections` is the confirmed triangle-pair count.
- `point` is one representative world-space point inside a confirmed triangle
  intersection, or `null` for `aabb-only`.
- `penetration` is the least-penetration AABB axis and its positive depth.
  It is a candidate, not a minimum-translation-vector result.

Narrow-phase comparisons use an absolute epsilon. Very large or very small
scenes may need a scale-relative tolerance in a later revision. The query is
read-only and never changes revision, selection, viewport or Undo history.

For dense returned pair rows, the narrow phase lazily builds conservative
per-triangle bounds for the two parts and rejects triangle pairs whose
bounds cannot overlap before running the exact test. Bounds are expanded for
the same tolerances used by the exact predicate (including unnormalized
plane-distance tolerance and large-coordinate rounding), and exact tests
still run in stable triangle source order. Results — row order, `status`,
`triangleIntersections`, first `point` witness and `penetration` — are
identical to exhaustive triangle pair enumeration, and the bounds live only
for the current query (never cached across queries or project generations).
Small or unpruned pairs still take the direct exhaustive path. Diagnostic
narrow-phase test and bounds counters are available to internal TypeScript
callers via `IntersectionInspectionStats` and are not part of the MCP
response.

### shared-rig

```json
{
  "kind": "shared-rig",
  "revision": 7,
  "rig": {
    "rootGroupId": "group-body",
    "exportNamespace": "car",
    "controlCount": 2,
    "status": "compatible"
  },
  "items": [
    {
      "groupId": "group-body",
      "parentGroupId": null,
      "bindingName": "body",
      "path": "car_Rig/body_Pivot",
      "rest": {
        "position": { "x": 1, "y": 0, "z": 0 },
        "rotation": { "x": 0, "y": 0, "z": 0, "w": 1 },
        "scale": { "x": 1, "y": 1, "z": 1 },
        "pivot": { "x": 0, "y": 0, "z": 0 }
      },
      "diagnostics": []
    }
  ],
  "nextCursor": null
}
```

When the project declares no Shared Rig, `rig` is `null` with an empty item
list and a `null` cursor. Otherwise `rig.status` is `compatible` when every
recorded control still matches the live pivot hierarchy, or `changed` when
one does not. Controls are returned in captured tree order, up to 64 per
page. Each row carries the stored `groupId`, `parentGroupId` and
`bindingName`, the canonical GLB carrier `path` (for example
`car_Rig/body_Pivot/body_Contents/arm_Pivot`, resolved by importers against
their mixer root), the recorded rest transform and `pivot`, and per-control
`diagnostics`: `missing-control`, `changed-parent`, or `changed-rest` with
the differing `field` and expected/actual values. Paths and diagnostics are
derived from the same helpers as export, so model variants that only change
mesh attachments or display labels report the same paths and bindings. The
query is read-only.

### part-topology

```json
{ "query": { "kind": "part-topology", "partId": "part-wall", "element": "edges" } }
```

Returns one page of one exact part's topology at the committed revision.
`element` selects the row family; reuse the same `partId` and `element`
with each returned cursor. An unknown part id (including a group id) is
`unknown-part`.

- `vertices`: `{ vertexId, position }` rows in mesh order. `position` is
  part-local.
- `edges`: `{ vertexIds, faceIds, length }` rows in the editor's shared
  mesh-adjacency order (`getMeshAdjacency`). `vertexIds` is the canonical
  endpoint pair sorted lexicographically, `faceIds` lists every incident
  face in occurrence order, and `length` is the current part-local distance
  between the endpoints.
- `faces`: `{ faceId, vertexIds, smoothShading, twoSided,
  effectivelyTwoSided }` rows in mesh order. `vertexIds` is the ordered
  face loop. `smoothShading` and `twoSided` are the authored flags
  (`false` when the face omits them); `effectivelyTwoSided` also applies
  the legacy one-face-part rule. Use the `face-paint` query for texture
  mapping details.

Returned rows are clones: mutating a page cannot change the committed
mesh. The query is read-only.

### Pagination

Clip, key, group, intersection pair, shared-rig control, part-topology, scoped
parts/faces, changes and summary group pages contain at most 64 rows (summary
group rows, group items, scoped parts/faces items and changes rows are
additionally byte-bounded — at most 4,000 UTF-8 bytes of serialized rows per
page, always at least one row; see above). Omit `cursor` to start at offset
zero. A cursor is exactly:

```json
{ "revision": 7, "offset": 64 }
```

Both fields are safe integers. `offset` is positive. The cursor is a
stateless offset, so the caller must reuse the same query selector,
`parentGroupId` and `includeDescendants` (groups), `clipId`, `nodeId` and
`includeDescendants` (keys), `partId` and `element` (part-topology), or scope
and `fields` (parts/faces) that produced the earlier page. Return
`nextCursor` for the next offset, or `null` at the end. A valid empty clip,
group scope or project returns an empty page with `nextCursor: null`.

- A cursor from another revision is `stale-revision` (for `changes`, an
  evicted window answers `evicted-history` resync instead; see above).
- An offset outside the current result set is `invalid-arguments`.
- Keys are sliced or iterated per page. The whole key list is not copied.
- Filtered keys only filter by explicit node ids (or a group subtree); there
  is no name pattern, frame-range or channel filter. `authoredScale` reports
  whether the stored key carries scale, while `scale` is always the resolved
  effective scale. Keys pages are row-capped but have no byte-budget cap.

### Detail errors

Invalid arguments and lookup failures are typed direct-API failures:
`invalid-arguments`, `unknown-clip`, `unknown-face`, `unknown-group`,
`unknown-node`, `unknown-part`, `missing-texture`, and `stale-revision`. They throw
`InspectionError` with a
stable `code`. Over the
desktop MCP bridge they become `isError` results with a `{ code, message }`
object. Detail replies never echo the raw query or an internal exception.

## Camera framing and the desktop view action

`renderScene` is the revision-pinned PNG render described in
[desktop-mcp.md](./desktop-mcp.md) (targets, padding, zoom, named views and
frame sampling included). `animated: true` with a saved `cameraId`, `clipId`
and `frame` resolves the clip camera lane through the shared shot resolver and
returns `animatedCamera`, resolved matrices and bounded `seam` evidence;
`deliberateCropTargets` declares clipped targets intentional (subset of
`visiblePixelTargets`). It also accepts an optional execution binding
(`signal`, `deadlineAt`, `isCurrent`) that bounds and cancels async
`previewBatch` `weld-parts` worker candidates; ordinary renders ignore it.
Its structured `framing` block and the separate
view action below share one pure helper, `computeCameraFraming` in
`src/scripting/sceneRender.ts`:

- Input: plain `{min, max}` bounds, `aspect`, editor-camera `yawDegrees`
  (default 0) / `tiltDegrees` (default -20), `padding` (0-10, default 0),
  `zoom` (>0-1000, default 1) and `fovDegrees` (default 45, the editor
  perspective field of view).
- Fit: the bounds' bounding sphere must fit both frustum axes, so
  `distance = max(radiusEff / tan(vHalf), radiusEff / (tan(vHalf) * aspect)) / zoom`
  with `radiusEff = rawRadius * (1 + padding)` (`rawRadius` is half the bounds
  diagonal, falling back to 0.5 for a degenerate point).
- Depth: `near = 0.02 * distance` and `far = distance + 2 * radiusEff + near`,
  so `0 < near < distance < far` and `far > distance + radiusEff` hold at every
  accepted padding/zoom extreme.
- Position: `center + distance * (cos(tilt)*sin(yaw), -sin(tilt), cos(tilt)*cos(yaw))`
  (tilt -90 is directly overhead). Named presets live in the one exported
  `SCENE_RENDER_VIEW_PRESETS` table (camera-convention yaw/tilt); explicit
  angles override a preset per axis.

Two desktop-local methods apply that framing to the editor viewport without
editing the model:

- `frameNodes({targetPartIds?, targetGroupIds?, padding?, zoom?, view?, yawDegrees?, tiltDegrees?, aspect?})`
  resolves rest-pose bounds for the targets (or the whole scene), computes
  framing, saves the current camera (when the host exposes one) and applies
  `position`/`target` through the host. Unknown targets fail with
  `unknown-part`/`unknown-group`; geometry-less targets with `empty-scene`.
  Without a host camera setter it returns `{ok:false, code:'unsupported-host'}`
  with the computed `framing` attached.
- `restoreView()` reapplies the camera saved by the last successful
  `frameNodes` (the slot is kept, so restoring twice is idempotent), or fails
  with `no-saved-view` when nothing was saved.
- `cameraView({baseRevision, cameraId})` recalls a saved camera in the desktop
  viewport without editing the project. `baseRevision` must equal the current
  revision; `cameraId` is an exact saved camera id. The first successful
  recall saves the current viewport state for one-level restore. Pass
  `cameraId: null` to restore it; a successful restore clears that saved view.
  A stale project generation, missing saved view, unknown camera, active edit,
  or host without camera get/set hooks returns a typed failure.

Hosts inject the camera through the same optional-hook precedent as
`getSelection`/`getPartViewState`: `getCameraState()` (position, target and
aspect) and `setCameraState({position, target})` in `LiveEditorApiOptions`.
The desktop `App` wires both to the viewport rig (`ViewportCamera` in
`src/viewport/cameraControls.ts`, exposed through `ViewportHandle`).
`frameNodes` angles are editor-camera yaw (unlike the render heading), and
bounds are rest-pose only. These view actions do not touch the document,
revision, Undo history, selection or playhead. `cameraView` is also exposed as
the desktop MCP `camera_view` tool; `frameNodes` and `restoreView` remain local
host methods.

## Example: rotating isolated module through a saved camera

Save a named camera, make it the startup camera, then render one module at
several clip frames while hiding the rest of the scene. The saved camera
locks framing across every cell, and `isolateNodeIds` filters drawing only,
so the surrounding assembly never occludes the subject.

```json
{ "dslVersion": 1, "baseRevision": 0, "commands": [
  { "type": "save-camera", "cameraId": "camera-hero", "name": "Hero",
    "position": { "x": 0, "y": 0, "z": 10 }, "target": { "x": 0, "y": 0, "z": 0 },
    "projection": "perspective", "fovDegrees": 40,
    "locked": true, "shift": { "x": 0.1, "y": -0.05 },
    "near": 0.5, "far": 80 },
  { "type": "set-presentation", "defaultCameraId": "camera-hero",
    "outputCameraId": "camera-hero" } ] }
```

Saved cameras (FL8.4, archive formatVersion 27) carry optional `locked`,
normalized `shift` (x/y in full frame widths/heights; positive moves the
subject right/up), and manual `near`/`far` depth planes (`0 < near < far`,
both supplied together). Orientation is stored once through `target`/`up`;
rotation, signed roll and the 24 mm reference focal length shown by the
inspector are derived from that pose and the vertical FOV. Locked records
reject replacement, removal and shot-parameter edits with `camera-locked`
until an explicit replace carries `locked: false`. `presentation.outputCameraId`
selects the explicit output camera independently from the startup camera;
removing either referenced record clears that reference in the same undoable
step. Clip camera lanes (`cameraTracks`, formatVersion 28) and hard-cut lanes
(`cameraCuts`, formatVersion 30) hold a stronger reference: `save-camera`
rejects removing a camera referenced by any clip camera track or camera cut
with `camera-in-use` and `affectedClipIds`, and rejects replacing
a camera with a different projection that would make existing clip camera keys
incompatible with `camera-projection-incompatible` and `affectedClipIds`;
same-projection replacement is allowed. Both rejections are atomic and leave
the document and clip lanes untouched. Save-camera and set-presentation remain
one undoable transaction each.

Clip camera cuts (`cameraCuts`, formatVersion 30) hold the sorted hard-cut
lane for sequence shots: first cut at frame 0, distinct ascending integer
frames within `[0, endFrame]`, existing saved camera ids. Timeline insert,
retime and remove controls commit each lane edit as one session undo step
without mutating camera records or state beyond the clip; locked cameras stay
valid cut selections. `render_scene.source = { "kind": "sequence" }` (and
per-cell views/cells `source`) resolve the last cut at or before the source
frame, validating cuts before allocation; explicit `cameraId`/`animated`
overrides ignore cuts. `gifPlan` validates cut lanes and sequence sources early,
and the dialog exposes the stable `sequence` source value/identity only when
the selected clip has cuts.

Saved camera bindings (FL8.11, archive formatVersion 29) use eight optional
`save-camera` fields: `attachmentNodeId`, `attachmentOffset`,
`attachmentSpace`, `attachmentRotation`, `aimNodeId`, `aimOffset`, `aimSpace`
and `aimRollDegrees`. Node ids must name existing parts or groups in the
working document (`unknown-node` otherwise); node and offset pairs must be
supplied together; spaces are `"local"` (default, transformed by the posed
node matrix including scale) or `"world"`. The editor inspector exposes
separate **Ride node** (attachment) and **Aim node** controls with editable
offsets, offset space and aim roll plus **Apply binding** and **Detach
binding** actions. Applying preserves the current world pose when offsets are
blank, converts clip camera keys into binding space, and is one undo step;
detaching at the current frame bakes world record/key poses without a jump and
inserts a current-frame key when detaching between existing keys. Resolution
runs after node pose sampling (keys, attachment, aim/roll, projection), keeps
inherited scale out of the lens, rejects singular node matrices/missing nodes/
zero aim direction, and uses a deterministic reference-up fallback at poles.
Deleting a bound node clears its binding reference in the same undo step so no
orphan survives deletion; remapping node ids rewrites matching references.

Native camera key and binding operations (FL8.15) expose the same editor data
and validators through the edit DSL without touching model tracks or scene
objects: `set-camera-key` (single typed key), `replace-camera-keys` (explicit
1–256 key batch replacing an inclusive range independent of presets),
`move-camera-key`, `delete-camera-key`, `bind-camera` and `detach-camera`.
Key commands accept `coordinateSpace: "world"` (default; converted through the
shared binding encoder into stored camera-key space) or `"binding"` (stored
directly). Each command shares the editor locks (`camera-locked` on locked
cameras), lens rules (`invalid-lens` on projection mismatch), reference checks
(`unknown-camera`, `unknown-clip`, `unknown-node`, missing/colliding keys,
frame bounds) and one-step undo; mixed batches roll back atomically. Applied
replies carry `affected.cameraEdits` receipts with `cameraId`, `clipId`,
`keySelection` and `coordinateSpace` (plus `attachmentSpace`/`aimSpace` for
bindings); preflight returns the same receipts for dry runs.

`inspect_scene` with `{ "kind": "cameras" }` now reports `isDefault: true` on
exactly the `camera-hero` row and `isOutput: true` on the explicit output row
(zero rows when the ids are missing or dangling), plus `locked`, `shift`, `near`
and `far`. Render the module group on the named clip:

```json
{ "baseRevision": 1, "width": 256, "height": 256,
  "clipId": "clip-turn", "frames": [0, 360, 720],
  "cameraId": "camera-hero", "isolateNodeIds": ["g-module"] }
```

Each `cells[]` entry carries identical `fixedCamera`, `framing`,
`viewMatrix` and `projectionMatrix` (one locked camera), its sampled `frame`,
and `isolatedNodeIds: ["g-module"]`; only module parts reach the renderer.
An unknown isolate id fails with `unknown-node` before anything renders.
Renders never change the revision, Undo history, selection or part
visibility.

## ID-mask composition evidence

`renderScene` with `visiblePixelMasks: true` (and optional
`visiblePixelTargets`) returns `visiblePixels.composition` alongside the
bit-packed masks and `baselineMetrics`. Evidence is computed in
`src/scripting/sceneRender.ts` from the same sampled ID buffers and rendered
frame RGBA:

- `sampleWidth`/`sampleHeight` are the native capped sample dimensions
  (longest side at most 256); coordinates are normalized 0..1 frame edges with
  origin top-left (`x` right, `y` down). `occupiedBounds` spans
  `[minPixel/width, (maxPixel+1)/width]` over each target's isolated
  silhouette; `edgeMargins` are normalized distances from those bounds to each
  frame edge plus `min`.
- `visibleFraction` is `visiblePixels/silhouettePixels` (null for zero
  silhouette); `occupiedFrameFraction` and `visibleFrameFraction` are ratios
  of total sample pixels.
- Contrast is a documented local measurement, not an artistic score:
  `L = (0.2126*R + 0.7152*G + 0.0722*B)/255`, and
  `meanAbsoluteDelta` is the mean `|L(inside) - L(outside)|` over
  4-neighbour pixel pairs crossing from a visible silhouette pixel to a
  non-silhouette pixel inside the frame at the sample resolution (with min,
  max, edge sample count and unknown-background edge count). Transparent or
  missing frame pixels outside the silhouette mark contrast
  `unmeasured` with reason `unknown-background` instead of guessing.
- Flags are separate: `unmeasurable` (zero silhouette), `occluded` (zero
  visible with positive silhouette), `clipped` (silhouette touches a frame
  edge, with `clipping.edges`), `deliberate-crop` (declared through
  `deliberateCropTargets`/`visibilityChecks.deliberateCrop`; `clipping.deliberateCrop`
  echoes the declaration), `transparent` (alpha/masked target material),
  `transparent-foreground` (an alpha/masked non-target part covers silhouette
  pixels, counted in `transparentForegroundPixels`), `subpixel-mask` (1–3
  silhouette pixels) and `unknown-background`.
  `silhouetteMaskDigest`/`visibleMaskDigest` are FNV-1a 64-bit lowercase hex
  over decoded mask bytes.
- `render_scene.animated: true` with a saved `cameraId`, `clipId` and `frame`
  resolves that camera's clip camera lane through the shared shot resolver,
  returns `animatedCamera` and the per-frame resolved matrices, and adds
  bounded `seam` evidence from the shared `planShotSeamReport` semantics
  (seam kind, boundary/displayed sample ids, issues, tolerances, advisory
  caveat) plus coverage metadata; unsampled frames are never inferred. Stored
  baseline comparisons reuse resolved animated-camera matrices and require
  exact matrix match, skipping `camera-matrices-mismatch` otherwise.
- `compareSceneCompositionEvidence(base, current, context)` compares two
  sampled frames only when `cameraMatched`, `resolutionMatched` and
  `poseMatched` are true; otherwise it returns `status: "skipped"` with null
  deltas. `lightingChanged`/`lightingUnmeasured` set contrast status
  `confounded-lighting`/`lighting-unmeasured` and null contrast delta rather
  than claiming a contrast change. Unmatched/unsampled poses are never
  inferred. The compact `review_model` helper applies the same rules to
  multi-frame/moving-camera visibility checks and fixed-framing baseline
  comparisons (`worstSampledFrames` lists weakest measured margins/contrast
  with sample ids and digests; visibility checks also aggregate
  clipped/occluded/deliberate-crop/transparent-foreground/missing-masks/
  missing-composition categories with exact ids and omitted counts, incomplete
  schedule coverage, and shared seam evidence; unsampled frames and full
  coverage are never inferred).

## Native save and snapshot

Two methods persist the pinned committed document without ever exposing a
filesystem path:

- `saveProject({baseRevision})` pins the committed document, revision and
  generation token at entry (a mismatched `baseRevision` is
  `stale-revision`; anything but exactly `{baseRevision}` is
  `invalid-arguments`) and delegates the write to the optional host hook
  `saveActiveProject(pinned)` in `LiveEditorApiOptions`. The hook owns the
  destination and baseline — the desktop `App` wires it to the project
  lifecycle's one pending save (pinned document + revision) writing through
  the native active-destination command, with no dialog — and answers a
  `SaveHostOutcome` (`saved`, `unsaved`, `canceled`, `busy`, `stale`,
  `failed`, `unsupported-host`). Without the hook the outcome is
  `unsupported-host`. A second concurrent call returns `busy` immediately
  and is never queued. The result is
  `{ok:true,outcome,revision,generation,dirty,savedRevision?,error?}` with
  the *current* revision; `dirty`/`savedRevision` come fresh from the
  optional `getSaveBaseline()` host hook (desktop: the lifecycle
  `isDirty`/`savedRevision`). Because the lifecycle baseline advances only
  to the pinned snapshot, an edit committed during the write reports
  `saved` with `dirty:true` at the pinned `savedRevision`, and a project
  replacement during the write reports `stale` (overriding the hook) with
  the new project's baseline untouched. Host error text is never forwarded:
  `failed` carries the fixed message `The project could not be written.`
- `snapshotProject({baseRevision})` serializes the pinned committed
  document with `encodeProjectArchive` (textures, paint, clips, keys and
  materials included) and returns
  `{ok:true,revision,generation,filename,mediaType:'application/zip',byteLength,bytes}`
  with base64 bytes and the editor's sanitized `.lowpoly` filename. It
  writes nothing, moves no baseline/revision/selection/history, works on
  never-saved projects, and may run concurrently with an in-flight save
  (pure serialize of the pinned immutable document, so no busy guard).
  Failures are `{ok:false,code,message}` with `stale-revision`,
  `invalid-arguments` or `snapshot-failed`.

- `newProject({baseRevision, template})` replaces the open project with a
  built-in template (`blank` — the UI New default document — or
  `prop-starter`, a deterministic stool assembled by
  `createTemplateDocument` in `src/editor/projectTemplates.ts`) through
  the optional host hook `replaceActiveProject(template)` in
  `LiveEditorApiOptions`. The hook receives only the validated template
  id — never a path, document bytes or a force flag. The desktop `App`
  wires the hook to the project lifecycle's guarded replacement
  (`replaceWithTemplate`): pending save → `busy`, active edit gesture →
  `busy`, dirty → `confirmation-required` with no mutation (document,
  history, selection and destination all untouched, the gate confirmation
  withdrawn immediately). On success it commits through the same boundary
  as UI New/Open (generation advance, saved baseline reset to the new
  document, session publish last), and only then forgets the prior active
  destination, exactly like the UI's fresh-project commit. Malformed
  arguments (anything but exactly `{baseRevision, template}` with a
  built-in template) are `invalid-arguments` and a mismatched pin is
  `stale-revision`, both before the hook runs; without the hook the
  outcome is `unsupported-host` (an active gesture still reports `busy`
  first). The result is
  `{ok:true,outcome,revision,generation,template,dirty,savedRevision?,error?}`
  with the *new* revision/generation after `created`; host error text is
  never forwarded (`failed` carries a fixed path-free message).
  Pre-replacement page cursors go stale and changes queries under the old
  generation token resync as `project-replaced`.

- `openProject({baseRevision, requestId?})` is a bounded two-phase
  native-open request. Start (no `requestId`) pins the current revision
  and launches the host picker hook `openProjectFile(requestId)`; polls
  (`{baseRevision, requestId}`, any pin accepted) return `pending` until
  the terminal outcome is delivered exactly once. The state machine
  (single live request, delivered-once terminal) lives in the api; the
  picker promise resolves in the background and is re-guarded at settle:
  generation moved → `stale`, bytes undecodable → `failed` (fixed
  path-free message), gesture active → `busy`, dirty now →
  `confirmation-required` — every discard of read bytes asks the host to
  `restoreProjectDestination()` (the desktop restores the Rust depth-1
  destination stack). A clean resolve decodes first, then calls the
  synchronous `commitOpenedProject(document)` host hook, which commits
  through the lifecycle open path (prepare → gate → commit; the picked
  file stays the active destination, nothing is cleared) and reports
  `opened` with the new revision/generation and a clean baseline.
  Guard order at start: malformed → `invalid-arguments`; live or
  undelivered request → `busy` with its `requestId`; stale pin →
  `stale-revision`; active gesture or `isSavePending()` →
  `busy`; missing hooks → `unsupported-host`; dirty →
  `confirmation-required` with no picker. The result is
  `{ok:true,outcome,revision,generation,dirty,savedRevision?,requestId?,error?}`
  and never contains a path or filename.

- `importModel({baseRevision, requestId?})` shares the single picker
  slot with `openProject` (same pending/poll state machine generalized
  by `kind`): starting either tool while the other is live or
  undelivered returns `busy` with the active `requestId` and `kind`, and
  a poll by requestId via either tool delivers that request's outcome.
  The picker hook `importModelFile(requestId)` returns the picked main
  glTF/GLB file plus companions as raw bytes (or `null` on cancel); the
  desktop app wires it to the manual importer's file input, so dialog,
  companion selection and traversal guards are the manual path's. There
  is no dirty gate: at settle the generation token is rechecked
  (`stale` discards the fragment), the files run through
  `importModelFiles` with a fresh per-import id prefix, and a clean
  result appends via `appendImportedModel` + one `session.apply` onto
  the *latest* document — exactly one revision advance, one Undo step.
  Failures are sanitized: a fixed path-free message, missing companions
  by basename only, warnings capped at 8×200 chars (any directory
  portions stripped) with an exact `totalWarnings`. `imported` reports
  `rootId` and exact fragment `counts` (parts/groups/faces/textures/
  materials, named glTF materials included as records). The destination
  and saved baseline are never touched.

- `insertComponent({baseRevision, requestId?, animated?, parentGroupId?})`
  shares the same picker slot (kind `component`). The hook
  `insertComponentFile(requestId)` returns the picked archive's raw bytes
  (desktop: the native project dialog invoke). Poll using only
  `{baseRevision, requestId}`. By default, clips and a declared Shared Rig
  are rejected (`has-clips`, `has-shared-rig`). Set `animated: true` to copy
  node animation tracks, texture variant keys, clip markers, and compatible
  nested rig bindings with remapped ids. Camera tracks and camera cuts remain
  unsupported, as do locked texture layouts (`locked-layout`). Optional
  `parentGroupId` attaches the fresh wrapper group under an existing target
  group; it must be an exact stored id. The archive is decoded with
  production validation, then every group, part, vertex, face, texture,
  material and clip id is remapped behind a fresh prefix (pixels cloned, all
  textures/materials copied, intra-component sharing preserved). Fragment-root
  assetProfiles are stripped under the wrapper (bounded
  `asset-profile-stripped` warnings), and the insert appends through
  `appendImportedModel` + one `session.apply` onto the latest document. The
  destination and saved baseline never change.

All six are exposed over the scene socket/MCP transport as the
`saveProject`, `snapshotProject`, `newProject`, `openProject`,
`importModel` and `insertComponent` actions behind `save_project`/
`snapshot_project`/`new_project`/`open_project`/`import_model`/
`insert_component` (see [desktop-mcp.md](./desktop-mcp.md)).

## Session checkpoints

Named checkpoints let a long build return to a construction stage without a
save or archive round trip. They are **session-only** state owned by
`EditorSession`: a checkpoint stores one committed document snapshot and the
generation-scoped id, name and revision that captured it. Checkpoints never
enter the project document, `.lowpoly` archive, GLB export or the saved
baseline, and `replaceDocument`/Open/New clear the ring before publishing the
new project.

```ts
createCheckpoint({ name })                  // { name }
listCheckpoints()                           // no arguments
restoreCheckpoint({ checkpointId, baseRevision })
removeCheckpoint({ checkpointId })          // { checkpointId }
```

Each mutating result is either
`{ok:true, revision, generation, checkpoint, capacity, applied?}` or
`{ok:false, code, message, revision, generation, capacity}`. `capacity` is
`{used, max}` with `max = 16`; listing returns `{ok:true, revision,
generation, checkpoints, capacity}` in creation order. The installed live API
exposes these methods directly; the editor's Checkpoints panel uses the same
session methods.

- **Bounded retention is explicit.** A full ring reports `capacity` with the
  exact `used`/`max` counts. It never silently evicts an older checkpoint.
- **Names are explicit.** Names are trimmed and unique per generation
  (case-sensitive); a repeat reports `duplicate-name`, and a blank or
  over-120-code-point name reports `invalid-name`.
- **Ids are generation-scoped.** Restore or remove of an id captured before a
  project replacement reports `stale-checkpoint`; ids never alias a reopened
  project that reuses revision numbers. An id never issued in the current
  generation reports `unknown-checkpoint`.
- **Restores are revision-pinned.** `baseRevision` must equal the open
  revision or the request reports `stale-revision` without mutation. A
  repeated restore with the old pin is likewise stale and never applies
  twice.
- **Busy edits change nothing.** Creating or restoring while a gesture or
  edit transaction is active reports `busy`; listing remains read-only.
- **Restore is one ordinary edit.** A differing snapshot publishes normally:
  revision advances once, the previous document becomes exactly one Undo
  step, Redo is invalidated, and the usual edit guard/publish hooks run. The
  active save baseline stays authoritative, so restoring the exact snapshot
  that is currently saved is clean again, while any other restore is dirty.
  A never-saved project works identically against its initial clean baseline.
- **Removal is metadata-only.** Dropping a checkpoint never changes the
  document, revision, Undo history or saved baseline. A repeated removal
  reports `unknown-checkpoint`. Checkpoint retention is independent of
  document Undo/Redo: undoing an ordinary edit does not discard checkpoints.

## Revision semantics

`EditorSession` owns a monotonically increasing revision:

- A new session starts at `0`.
- `apply`, a changed `commit`, and an actual `undo` each advance it by one.
- Previews, cancels and no-op edits do not advance it.
- `replaceDocument` always advances it by exactly one and never resets it, so a
  project reopened in the same session receives a fresh identity. A batch based
  on the earlier project cannot match the new revision. The session also
  carries a separate generation counter that advances only on replacement;
  together with the host project generation it keys the changes journal, so
  a cache from the replaced project resyncs instead of aliasing on revision.

A batch is accepted only when `baseRevision` exactly equals the committed
revision at execution time. Otherwise `execute` returns `stale-revision` with
no mutation and an empty `issues` array.

## Execution

`execute(value)` validates the request with `validateEditBatch`, then checks, in
order:

1. Schema issues → `invalid-batch` with those issues, no mutation.
2. Base revision mismatch → `stale-revision`, no mutation.
3. Active human transaction (`session.isEditing`) → `invalid-batch` with an
   `editor-busy` issue, no mutation.
4. Plans the whole resulting document against the preceding candidate. Schema
   validation can report several issues. Planning returns the first failed
   command. Every referenced part, face, paint mapping, texture, clip, node and
   key must resolve before anything changes.
5. Commits the planned document once through `session.apply`, then returns
   success with the new revision, the affected stable ids, and the optional
   label. When the request set `includeCompactResult: true`, the success also
   carries a `compact` block counted from the before/after document diff
   (see [Result shape](#result-shape)); failures never carry it.

Any expected failure during planning or validation leaves the document, undo
history and revision untouched. An unexpected planner or commit failure on the
new animation/paint command path reports a generic `edit-failed` at `$` and
does not leak an internal message. Legacy error results are unchanged.

A successful batch is one undo step regardless of how many commands it
contains. A successful no-op or fully reverted batch returns the same revision
with empty `partIds`/`faceIds` and no optional affected arrays or
`sharedRigChanged` flag.

### Multi-chunk transactions

A request carrying `chunks` instead of `commands` is a bounded transaction:
`validateEditBatchTransaction` checks 1–4 chunks of 1–64 commands, then
`planAddressedBatch` plans every chunk in order on one detached working
document with one revision pin and the same aggregate expansion and
modifier-work ledgers. Generated ids use the global command index and earlier
ids are visible later, so cross-chunk references and deterministic ids both
work. Issues keep `chunks[c].commands[j]` paths with the global
`commandIndex`. `weld-parts` is rejected before planning with
`weld-async-required`. On success the whole transaction publishes once through
`session.apply`: one revision, one undo step, one compact diff when requested.
A failure in any chunk leaves the session, revision and history untouched.

## Commands

The four original commands keep their contracts.

### `add-part`

Builds one part with the existing `createPrimitivePart` helper. The command
supplies the primitive kind and an explicit local position, with optional
rotation and scale. Optional `segments` (8, 16 or 32, default 8) refines
`cylinder`, `tube` and `sphere` only, and optional `smoothShading: true`
tags those primitives' curved faces smooth (caps and rims flat). Optional `name`, `baseColor` and `parentGroupId` use the
same rules as `set-part` and `create-group`: a supplied name replaces the
primitive title, one solid RGBA base colour initializes every new unmapped
face without allocating a texture, and an existing parent group receives the
part. Omitted or `null` parent means the scene root. Position, rotation and
scale are parent-local. The part name, pivot and generated ids are
deterministic when those optional fields are omitted:

- Part id: `part-<primitive>-r<baseRevision>-<commandIndex>`.
- If that node id already exists, append `-1`, `-2`, and so on.
- Vertex and face ids derive from the part id through the primitive builder, so
  they stay stable across a save/reopen round trip.

Any supplied rotation is normalized to a unit quaternion. The new part is
appended to `parts`. New faces are solid and unmapped until allocated, and
`baseColor` does not create a texture record. A group created earlier in the
same batch may be the parent. Its local-space bounds appear in the next
`inspect()` response, and its stable part id is listed in the result's affected
`partIds`; an existing parent is also listed in `groupIds`. An unknown primitive
is `unknown-primitive`, malformed position, rotation or scale fields are
`invalid-transform`, and an unknown or wrong-kind parent fails at
`parentGroupId` as `unknown-group` or `invalid-parent` with the batch rolled
back. An unsupported `segments` value, or `segments` on a non-round primitive,
is `invalid-segments` with the batch rolled back. A non-boolean
`smoothShading`, or `smoothShading` on a non-round primitive, is
`invalid-smooth-shading` with the batch rolled back.

### `transform-part`

Finds an existing part and replaces only the supplied local `position`,
`rotation` or `scale` fields. The mesh, pivot, name and any omitted transform
field stay unchanged. At least one transform field is required. An unknown part
is `unknown-part`. Invalid values are `invalid-transform`. A transform whose
supplied values equal the current values contributes no affected id.

### `create-group`

Appends a group with the caller-supplied stable `groupId` and `name`. An
optional `parentGroupId` attaches it under an existing group; `null` or an
omitted field creates a root group. Unknown parents are `unknown-group`, and a
part id used as a parent is `invalid-parent`. A colliding part or group id is
`duplicate-id`. Omitted transforms default to a zero pivot and identity
position, rotation and scale. The new group is available to later commands in
the same batch, so a nested rig can be created and populated in one apply. The
result lists the new group and any existing parent in `groupIds`.

### `reparent-node`

Attaches an existing part or group to `parentGroupId`, or detaches it to the
root with `null`. The local transform is recomputed from the world transform so
the resting placement stays fixed under representable parents. Cycles, singular
parents, keyed subtrees and transforms that would need shear are rejected as
`reparent-cycle`, `singular-parent`, `keyed-subtree` and `reparent-shear`.
Unknown nodes are `unknown-node`; unknown or wrong-kind parents are
`unknown-group` or `invalid-parent`. Reattaching to the current parent is a
no-op. The result lists the moved node and its old and new parent groups.

`preserveMotion: true` opts into a keyed hierarchy move. The moved root's rest
transform and every one of its own keys are rewritten from the old parent frame
into the new one, so its world motion survives under a static frame change:
old and new ancestor chains must carry no authored keys (`animated-parent`),
the new parent must be invertible (`singular-parent`) and the frame conversion
must be a static positive uniform scale without shear (`reparent-shear`) or
non-uniform/mirroring scale (`motion-conversion-unsupported`). Descendant-local
tracks, pivots and every clip/track id stay untouched; interpolation is exact
under that conversion. `preserveMotion` must be a boolean
(`invalid-preserve-motion`), and omitting it or sending `false` keeps the
strict legacy behaviour byte-identical.

### `transform-group`

Finds an existing group and replaces only the supplied local `position`,
`rotation` or `scale` fields. Nested parts and groups move through the existing
hierarchy. Validation, normalization, no-op behaviour and `invalid-transform`
errors match `transform-part`; an unknown group is `unknown-group`. The result
lists the group in `groupIds`.

### `resize-part`

Multiplies the part's local `scale[axis]` by `factor`. The replacement part
preserves every other field. A non-finite result is rejected as
`invalid-factor`. An unknown part is `unknown-part`.

### `set-part`

Renames one existing part and/or recolours its unmapped faces. The stable part
id and animation references stay valid. Mapped faces, their UVs, slot, texture
record and texture bytes are preserved, so no texture is allocated or changed.
At least one of `name` or `baseColor` is required. Identical values are a no-op.
The result reports the part and every face whose colour changed. Put
`set-part` before `make-face-paintable` in a batch to allocate a slot from the
new base colour.

### `set-pivot`

Moves one part's saved pivot in its local space. The runtime delegates the
parent-local position compensation to `setNodePivot` in
`src/editor/rigEdits.ts`, preserving the resting local matrix, geometry,
rotation and scale. A rotated, scaled part nested under transformed groups
keeps its world-space vertices and its descendants stay in place.

Send `set-pivot` before the first `set-key` for that part in a mixed batch. A
part that already owns authored keys is rejected as `keyed-target` on
`partId`; the same keys would otherwise describe motion around a different
hinge. An identical pivot is a no-op and contributes no affected id. A
compensation that would become non-finite is `pivot-not-representable` on
`pivot`. An unknown part is `unknown-part`. The result lists the part in
`partIds`.

### `set-group-pivot`

Moves one group's saved pivot in its local space, through the same
`setNodePivot` compensation as `set-pivot`, preserving the resting placement
of the group and every descendant. Send it before the first `set-key` for that
group in a mixed batch: a group that already owns authored keys is rejected as
`keyed-target` on `groupId`. The group lock policy applies through any locked
descendant part (`part-locked` on `groupId`), exactly as for
`transform-group`. An unknown group, or a part id used as the group, is
`unknown-group`. A non-finite compensation is `pivot-not-representable` on
`pivot`; an identical pivot is a no-op. The result lists the group in
`groupIds`.

### `capture-shared-rig`

Captures an existing top-level group and its current nested groups as the
project's Shared Rig, through the editor's `captureSharedRig` operation in
`src/editor/sharedRig.ts`: binding names derive from display labels, rest
transforms and pivots are recorded per control, and mesh parts below the
groups stay attachments rather than controls. The group may have been created
earlier in the same batch — nested groups, a group pivot, the capture, clip
authoring and loop closure can all commit as one revision and one undo step.

An identical recapture (same root and namespace over an unchanged layout) is a
no-op. Changing a live control afterwards only makes the stored declaration
stale; it does not change it. Replacing a differing declaration requires
explicit `replace: true` plus a distinct `exportNamespace`: without the flag
the command fails as `shared-rig-exists` on `replace`, and reusing the
existing namespace fails as `invalid-rig-namespace` on `exportNamespace`. The
namespace itself is validated with the editor's shared-rig name grammar
(`invalid-rig-namespace`, and `invalid-replace` for a non-boolean flag). A
nested group or a part as the root is `invalid-rig-root` on `rootGroupId`; an
absent id is `unknown-group`.

### `clear-shared-rig`

Removes the Shared Rig declaration through the editor's `clearSharedRig`
operation. Pivot groups, meshes and clips stay in the editable project, and
clearing an absent declaration is a no-op.

### `fill-face`

Finds the mapped face across all parts, requires its texture and slot mapping,
and replaces only that texture record with a copy. The face's `baseColor`, its
geometry and every other texture record stay untouched.

Painting uses nearest-neighbour texel coverage:

- Candidate texels are the intersection of the face slot rectangle
  (`slotPixelRect` / `paintSlotLocation`) and the image bounds.
- A texel is painted when its centre `(x + 0.5, y + 0.5)` lies inside the
  face's UV polygon, including polygon boundaries.
- Texels outside the UV polygon, outside the slot, or outside the image are
  byte-identical after the batch.
- A fill that changes no texel is a no-op and contributes no affected face id.

Errors are `unknown-face`, `unmapped-face`, `missing-texture` or
`invalid-paint-region` as appropriate. An `unmapped-face` target is solid;
remediate with `make-face-paintable` for that exact `faceId`, then retry the
fill or draw.

### Animation commands

`create-clip`, `update-clip`, `delete-clip`, `set-key`, `move-key`,
`delete-key` and `animate-rotation` run through the same `animationEdits`
helpers as the timeline (the bake merges keys with `setKey`'s track shape
and sorted-frame invariant).
They create empty clips, retime or delete clips, and upsert, move or delete
authored pose keys. The planner resolves clip, node and frame bounds before
source and destination occupancy.

- `set-key` stores an absolute parent-space pivot position, an absolute
  parent-local normalized quaternion, and an optional absolute local scale.
  Omitted scale keeps the target node's rest scale under the absolute-pose
  rule; rest transforms and pivot stay unchanged. Insertion stays in ascending
  frame order.
- An exact repeat pose, or the normalized equivalent up to quaternion sign, is
  a no-op that preserves the stored quaternion. Repeated effective scale,
  including an omitted key matching the rest scale, is also a no-op.
- `move-key` keeps the existing pose and rejects an occupied destination.
- `delete-key` removes the track when it was the last key and retains the clip.
- `animate-rotation` bakes a signed spin about a local `axis` into ordinary
  pose keys against the node's working-document rest pose (rest position
  verbatim on every key, premultiplied `axisQuat * restRotation`, no key
  scale, so rest scale is preserved). Steps are capped at 90 degrees so
  shortest-arc interpolation preserves signed full turns; a too-short range
  is `animate-rotation-range-too-short`, a bake over 2048 keys is
  `animate-rotation-key-cap`, and existing in-range keys reject by default
  with `animate-rotation-conflict` unless `onConflict: "overwrite"` replaces
  only the in-range slice. Integer turns close the loop as rotations
  (endpoint equals the start rotation up to quaternion sign); fractional
  turns end elsewhere. It bypasses the part lock policy exactly like
  `set-key`, and a re-bake of the identical pose is a no-op.
- `animate-orbit`, `animate-oscillate` and `animate-pulse` share one
  multi-target baking core (`applyAnimateMotion`) with `animate-rotation`:
  preflight (clip, every target, per-target and 8192-total key caps, range
  length, per-target conflicts) runs before any track is written, so one bad
  target rolls the whole batch back. Target `i` uses phase
  `phaseCycles + i*staggerCycles` against its own working-document rest
  pose, in parent-local space. Orbit samples at the 90-degree rotation cap
  and premultiplies `axisQuat(axis, theta)` onto the rest rotation unless
  `alignRotation` is `false` (position orbits `pivot`); oscillate stores
  `rest + dirHat*amplitude*sin(...)` with the rest rotation verbatim;
  pulse stores `restScale * (1 + amplitude*sin(...))` on the key's optional
  `scale` field (`amplitude` in `[0, 1)`), position/rotation at rest. The
  document sampler (`animationPose.resolveClipTracks`/`sampleClipPose`,
  shared by editor playback) resolves a bare key's scale to the node rest
  scale and interpolates scale linearly; the GLB exporter follows the same
  rule and emits a scale channel only when a track authors scale. Integer
  cycles close the loop for any phase. All three bypass the part lock
  policy exactly like `set-key` and are one undo step.
- `close-loop` runs the editor's `closeLoop` operation: for a clip whose loop
  flag is enabled in the working document (an earlier `update-clip` in the
  batch counts), each open track's resolved frame-zero pose is copied to the
  end frame, leaving already-closed tracks intact. A one-shot clip is
  `clip-not-looping` on `clipId` and a missing clip is `unknown-clip`.
  Already-closed and empty looping clips are no-ops.
- Animation changes the clip, so it reports `clipIds` only.

The live app's existing session subscription and animation workspace sync keep
the active clip, scrub range and staged-pose preview valid after a batch.

### Discrete modeling commands

`set-edge-length`, `set-face-shading`, `cut-face`, `bevel-edge`,
`move-vertices`, `pull-face`, `inset-face`, `align-parts`,
`set-dimensions` and `loft-profile` plan
against the working candidate document with the same geometry functions the
editor actions use (`resizeEdgeLength`, `setFaceSmoothShading`, `cutFace`,
`bevelEdge`, `translateVertices`, `pullFaceWithUvs`, `insetFaceWithPaint`,
`alignPartsToAnchor`), so commands run sequentially and a later
command may name an id preserved by an earlier one. Targets are exact stored part, vertex and
face ids, intended to be discovered through the `part-topology` detail
query. Each command mirrors its editor action's gates: a locked part
rejects with `part-locked` and a hidden part with `part-hidden` on `partId`;
unknown parts, vertices, edges and faces report `unknown-part`,
`unknown-vertex`, `unknown-edge` and `unknown-face` at the offending field.
Geometry that does not qualify reports `ineligible-cut` or
`ineligible-bevel`, a non-affine retained paint mapping reports
`unsupported-paint-mapping`, and bevel strip allocation failure reports
`paint-allocation-failed` — in every case the candidate batch is discarded
whole, including earlier commands and any atlas allocation, and commits as
exactly one undo step when it succeeds.

- `set-edge-length` moves both endpoints symmetrically about the saved
  midpoint, keeping loops and UVs; a resize to the current length is a
  no-op. It reports the part, incident faces and endpoint `vertexIds`.
- `move-vertices` adds one part-local delta to 1-256 distinct vertices of
  one part through `translateVertices`, keeping loops, UVs, shading and
  paint; shared vertices move once. Targets resolve before mutation (part,
  `transform-part`-style lock gate, every vertex on that part with a distinct
  foreign-vertex reject); a zero delta is a no-op. It reports the part, the
  moved `vertexIds` in command order and incident faces in mesh order.
- `pull-face` extrudes one face along its outward normal through
  `pullFaceWithUvs` (explicit pull only, no auto-join): the cap keeps its
  id, colour, texture, slot and UVs, the original corners stay for
  neighbours, and each new side quad gets an allocated paint region in the
  candidate. The kernel requires a positive finite distance (zero/non-finite
  is `invalid-distance` at validation, negative at planning); degenerate
  geometry is `unsupported-geometry` and a side-allocation failure is
  `paint-allocation-failed`, either discarding the whole batch. It reports
  the part, cap and side faces, new cap `vertexIds` and touched textures.
- `inset-face` shrinks one face at the fixed `INSET_FACE_SCALE` through
  `insetFaceWithPaint` (the pure helper behind the Shape HUD action, with
  no nested session transaction): the centre keeps the requested face id,
  texture, slot and paint (UVs cropped by the same factor; unmapped faces
  are remapped by allocation), borders get allocated slots sampled from
  the original mapping, and outer corners stay for neighbours.
  Non-convex/nonplanar/degenerate faces and unpreservable mappings
  (legacy or imported textures, missing texture, UVs leaving the slot)
  reject with `unsupported-geometry`; a full atlas or allocation failure
  rejects with `paint-allocation-failed`, discarding the batch. It reports
  the part, centre-then-border faces, centre `vertexIds` and touched
  textures — the centre id feeds a later `pull-face` directly.
- `align-parts` matches each listed part's world-bounds centre on `axis`
  to the explicit anchor's through `alignPartsToAnchor` (the kernel
  anchors on the last ordered part, so the planner orders the anchor
  last). Only that world coordinate moves — through each parent chain
  exactly — while other coordinates, rotations, scales, pivots and the
  anchor record are preserved. Restrictions mirror the editor align
  action and `transform-parts`: every listed part (anchor included) must
  exist and be unlocked and visible (`unknown-part`/`part-locked`/
  `part-hidden` on `partIds[i]`); keyed parts align at rest with clips
  preserved; a non-anchor part under a singular parent rejects with
  `singular-parent`. Vertex-less parts are skipped and already-aligned
  sets are no-ops, following the kernel. Only moved parts are reported.
- `set-dimensions` sets exact part-local lengths on requested axes by
  adjusting only the signed local scale: length(axis) is the local mesh
  extent on that axis times the absolute local scale, measured before
  ancestor transforms (a scaled/rotated parent does not enter the
  definition, so world lengths may differ). The factor reuses the
  resize-part protections (`MIN_RESIZE_FACTOR`..`MAX_RESIZE_FACTOR`,
  finite nonzero result); zero-extent or vertex-less requested axes
  reject with `zero-extent`. Position, rotation, pivot, mesh/UVs and
  unspecified axes are untouched, and only the part is reported.
- `loft-profile` creates a tapered body through corresponding CCW
  profile rings at strictly increasing z (`createLoftPart`, sweep-style
  placement and expansion-budget preflight on `stations`). Only
  per-station polygons are validated (simple, CCW, equal counts — no
  resampling); cross-station self-intersection from twisted
  correspondences is NOT detected and is documented as a limit. Band
  quads face outward under CCW stations and split along the
  `(i,j)`–`(i+1,j+1)` diagonal at export. It reports the new part (and
  parent group when parented), like the other creation commands.
- `set-asset-profile` stores the A1 spatial contract as
  `extras.assetProfile` (version 1) on one top-level group: unique
  stable `assetId`, nonblank `family`, `units: 'meters'`, `up: '+Y'`,
  distinct orthogonal signed horizontal `forward`/`right`, and a finite
  local-space `origin {position, label}`. Transforms/children are never
  touched; rejections mirror the extras lock semantics plus
  `unknown-group` / `invalid-root-group` (part id or nested group) /
  `duplicate-id` / `invalid-asset-profile` (collinear axes and profile
  shape). Identical re-set is a no-op. The same schema is enforced at
  archive load (see project-archive.md).
- `create-socket` creates one empty unit-scale socket group under an
  existing parent group with `extras.socket {version: 1, name, role,
  spanM?}` (name unique within the top-level root subtree;
  `duplicate-socket-name`); locked parents reject with `part-locked`.
  Sockets render editor-only guides in the viewport (never in GLB or
  `render_scene`) and are excluded from Shared Rig recapture; later
  edits are ordinary group transforms.
- `set-metadata` replaces a part's or group's whole extras record
  (`extras` required; `null` clears the field entirely). Limits mirror
  the B3 validator — depth ≤ 8, ≤ 16 KiB serialized, unsafe keys
  rejected at any depth — plus one rule: **top-level keys starting
  with `_` are reserved** for internal attachment/source-contract
  namespaces and reject with `invalid-metadata` (nested `_` keys are
  fine). Unknown nodes report `unknown-node` on `nodeId`; locked
  parts, locked groups and groups with locked descendants reject
  with `part-locked`. An identical record is a no-op. It reports only
  the node. Read it back with the `node-metadata` query (see extras).
- `set-face-shading` sets or clears the authored smooth flag, selecting
  every face on the part when `faceIds` is omitted; only faces whose flag
  changed are reported.
- `cut-face` splits the quad with conforming neighbours; the retained child
  keeps the source face id while the new face id and cut vertex ids come
  from the operation result and are reported in `faceIds` / `vertexIds`.
- `bevel-edge` trims to tangency rails, replaces end-face corners with the
  profile arc and allocates paint for the strip faces in the candidate.
  It reports retained and strip faces, changed `textureIds`, and the newly
  allocated profile vertices; retired endpoints are not reported.

`vertexIds` appears in `affected` only when a discrete modeling command
edited or allocated vertices; legacy commands keep the previous result
shape exactly.

### Shared transform and grouping commands

`transform-parts` and `group-parts` plan against the working candidate
document with the same helpers the editor uses, so commands run sequentially
and a later command may name the group a `group-parts` command just created.
Neither command changes the UI selection.

- `transform-parts` applies one world-space delta about the members'
  combined world-bounds centre — `T(c+t) * R * S * T(-c)` — through the
  shared gizmo planners (`captureMultiPartMove`/`planMultiPartMove` for a
  translation-only delta, which preserves each part's rotation and signed
  scale exactly, and `captureMultiPartTransform`/`planMultiPartTransform`
  otherwise). Members may sit under different parents; each keeps its
  parent, pivot, mesh and clips. Locked members reject with `part-locked`
  and hidden members with `part-hidden` on `partIds[i]`, as the gizmo
  blocks them; a singular delta or a shear-producing result for any member
  rejects the whole batch with `transform-not-representable` and publishes
  nothing. Keyed parts follow the `transform-part` rest rules: clips are
  preserved. An identity delta is a no-op; changed members are reported in
  `partIds`.
- `group-parts` calls the editor's `groupSiblings`: the new group has an
  identity local matrix with its pivot at the group centre, so children
  keep their local transforms, world placement, pivots and tracks. Locked
  members reject with `part-locked`; non-siblings reject with
  `not-siblings`; a reused `groupId` rejects with `duplicate-id`. The
  command reports the parts, the new group, and the previous parent when
  its child links change.

### Bulk property command and preview

`bulk-edit-parts` applies one transactional patch to a filtered, bounded
part scope. A `bulk-edit-preview` inspection query resolves the same scope
first and reports matched ids, face/mapped-face counts and bounded
hidden/locked members; echo its `revision` as the command's required
`previewRevision`. Matches resolve in document order, explicit ids are
reordered, and the name filter intersects the scoped set. The patch reuses
`set-part`, `assign-material` and `transform-parts` semantics, rejects the
whole batch on the first unknown/locked/hidden/linked target and commits one
undo step. An empty match is a no-op. The command is also previewable through
`render_scene.previewBatch` through the same planner and guards: a successful
preview returns `previewDigest` and a `previewImpacts` entry with the same
counts (`partCount`, `faceCount`, `mappedFaceCount`, `hiddenPartCount`,
`lockedPartCount`), measured against the working document before the
command applies; changing the filter changes the counts and digest, stale
`previewRevision` pins and late failures reject exactly like apply without
drawing, and stale impact/digest checks leave the document untouched. See
[edit-dsl.md](./edit-dsl.md#bulk-edit-parts-preview-then-apply) and
[desktop-mcp.md](./desktop-mcp.md#previewing-an-uncommitted-batch-previewbatch).

Editor Hide/Restore for a multi-part selection changes only session view
state; it never enters the document, revision, undo history or export.

### Worker-backed Weld command

`weld-parts` fuses closed sibling solids into the destination through the
same cancellable worker pipeline as the interactive Weld action
(`prepareWeldPartsCandidate`): operand preparation, solid union, then a
separate cancellable post-union worker job for exterior reconstruction, paint
transfer and bake against an immutable candidate. The union worker stays
unchanged; the post-union job receives minimal owned copies (used provenance,
textured source corner positions, copied pixels for referenced textures,
filtered deterministic reserved ids) and returns the candidate mesh, texture
additions and deterministic counts/phase timings. Cancelling, timing out,
crashing, overflowing or replacing the project terminates the active worker
without partial publication or detached document pixels. The destination
keeps its id, transform, pivot and parent; the rebuilt exterior
is flat and single-sided. It runs only through `executeAsync` (the desktop
`apply_edits` path, which binds the request grant, project generation and
deadline); the synchronous `execute` and the browser bridge reject it with
`weld-async-required`. Commands before and after it plan on the same
candidate, and the grant, generation, deadline, revision and lock/visibility
state are rechecked synchronously immediately before the single commit.
Locked or hidden members reject with `part-locked` / `part-hidden`, directly
keyed members with `keyed-target`, non-siblings with `not-siblings`, and
unsupported or disconnected solids with `ineligible-weld`; aborts and
deadline expiry are `weld-cancelled` / `weld-timeout`, post-union worker
crashes or kernel failures are `weld-failed`, and bake allocation/overflow
failures are `paint-allocation-failed`. The result reports destination and
consumed parts, source parent, new faces and vertices, and changed textures.

Before committing, Weld candidates can also be rendered through
`render_scene` `previewBatch` (4m0.9): the batch envelope must be pinned to
the inspected revision and may contain `weld-parts` (with other supported
preview commands planning in order on the same discarded candidate).
Unsupported mixtures reject at the indexed `commands[i].type` path before any
worker dispatch. The preview runs the same cancellable worker pipeline as
apply (`prepareWeldPartsCandidate`), verifies the reconstructed mesh, closed
outward winding, transferred/baked paint counts and texture pixels before it
is exposed, renders that disposable candidate once and discards it (never
cached). Generation, base revision, exact ordered commands and a
deterministic worker-result fingerprint (reconstructed geometry, winding,
paint transfer and baked texture bytes) are bound into `previewDigest`; pass
that digest to `executeAsync`/`apply_edits` with the identical batch to commit
exactly the previewed result. Commit recomputes the worker candidate from the
immutable snapshot and rejects `digest-mismatch` when the result drifts (even
with unchanged generation, revision and commands), alongside the usual
stale-revision, lock/visibility, cancellation (`weld-cancelled`), timeout
(`weld-timeout`) and worker-failure checks; one successful apply remains one
undo step. The live `renderScene` accepts an optional execution binding
(`signal`, `deadlineAt`, `isCurrent`): abort, deadline expiry, session
change/end, project replacement and lock/visibility drift abort and release
listeners/workers and render nothing. The standalone `weld-preview`
inspection query and synchronous `weld-parts` rejection are unchanged
(`weld-preview` still runs one pinned command and reports bounded impact
only; synchronous `execute` still rejects with `weld-async-required`).
Limitations: one revision-pinned render of the exact candidate, no saved
project state and no result cache — a fresh preview is required after any
edit, undo/redo or worker result drift.

### Linear array command

`linear-array` expands one part into a bounded row of independent copies
inside the existing planner: step `k` lands at the source position plus
`k * offset` (parent-local, since copies keep the source parent), with the
source rotation, scale and pivot, the name `${source name} ${k}`, and the
deterministic id `${idPrefix}-${k}`. `count` (1–256) is the total step
count; `includeSource` defaults to true, making step 0 the existing source
(`count: 1` is then a no-op), and false creates steps `1..count` instead.
Copies reuse `duplicatePart` unchanged — fresh part/vertex/face/texture
ids, independent atlas regions with the source pixels carried over, no
animation tracks — so they stay editable and export like hand-made
duplicates. The applier resolves the source against the working candidate
(created-earlier sources count, deleted-earlier sources are
`unknown-part`), rejects a locked source or ancestor group with
`part-locked`, rejects any generated-id collision with `duplicate-id` on
`idPrefix`, and preflights the shared expansion budgets
(`MAX_EXPANSION_STEPS_PER_COMMAND`, `MAX_EXPANSION_FACES_PER_COMMAND`,
`MAX_GENERATED_PARTS_PER_BATCH`, `MAX_GENERATED_FACES_PER_BATCH`,
`MAX_EXPANSION_WORK_PER_BATCH`) summed across the batch before creating a
single copy; the planner also accounts every command's generated
parts/faces/vertices into the same ledger, so ordinary commands count
toward the batch caps. A rejection discards the candidate whole —
document, revision and undo history untouched — and a successful array
commits as one undo step through both `execute` and `executeAsync`. The
result reports the created parts and faces in step order plus changed
textures; the compact result and the changes journal pick the row up
automatically from the committed diff.

### Radial array command

`radial-array` expands one part into a bounded circular arrangement
inside the same planner and shared expansion ledger as `linear-array`:
step `k` lands at `pivot + axisRotation(phaseDegrees + k * stepAngle) *
(source position - pivot)` in the source parent's space, named
`${source name} ${k}` with the deterministic id `${idPrefix}-${k}`.
`count` (1–256) and `includeSource` (default true) follow `linear-array`
exactly — the included source is never moved, not even by
`phaseDegrees`, and `count: 1` is then a no-op — with the endpoint
divisor using the total step count (`count`, or `count + 1` when the
source is uncounted): a complete circle (`|sweepDegrees| = 360`, the
maximum; beyond ±360 is `invalid-sweep`) divides by total steps so the
last copy stops one step short of the seam, while a partial arc divides
by total steps − 1 so both endpoints are inclusive. `alignRotation`
(default true) composes each copy rotation as
`axisRotation(stepAngle) * sourceRotation` using the planner's THREE
quaternion convention; false keeps the source rotation verbatim. Copies
reuse `duplicatePart` unchanged — fresh ids, independent atlas regions,
no animation tracks — and keep the source parent, scale and pivot. The
applier mirrors `applyLinearArray`: sequential source resolution
(unknown/locked source or ancestor, generated-id collisions, finite
computed positions and rotations — overflow is `invalid-transform` on
`pivot`), then the shared budget preflight before creating a single
copy, so a rejection discards the candidate whole and a successful ring
commits as one undo step through both `execute` and `executeAsync`. The
result reports created parts and faces in step order plus changed
textures; the compact result and changes journal pick the ring up
automatically from the committed diff.

### Mirror-group command

`mirror-group` duplicates a group subtree as an editable mirrored hierarchy
inside the same planner and shared expansion ledger as the array commands.
The mirror plane is the named axis plane through the origin of the source
root group's parent space — a point in that parent space maps to itself with
its axis coordinate negated — and the mirrored root is parented under that
same parent. The reflection is applied per node by conjugating each local
transform (`position`/`pivot` reflected, `scale` kept, rotation replaced by
`R * rotation * R⁻¹`, implemented as `mirrorGroup` in
`src/editor/copyPart.ts` on top of the same `copyMesh`/texture/atlas
machinery `mirrorPart` uses), so every descendant origin and mesh vertex
lands on the reflection of its source point in root-parent space through
nested subgroups and rotated or non-uniformly scaled ancestors; face loops
reverse with their UVs (outward winding, paint paired to corners) and every
copied part gets fresh ids and atlas regions. Ids remap as
`${idPrefix}-${sourceId}` (root first, descendant groups depth-first, then
parts in document order); the mirrored root takes the optional `name`
(default `${source name} mirror`), every other mirrored node is
`${source name} mirror`, and an empty group mirrors to one empty group. The
applier mirrors `applyRadialArray`: sequential source resolution (unknown
group or part-as-group is `unknown-group` on `groupId`), then preflighted
policy — locks on any subtree node or a locked ancestor (`part-locked`),
authored keys on any subtree part or group (`keyed-subtree`), Shared Rig
controls in the subtree (`mirror-group-rig-member`), finite transforms and
non-zero part scales (`invalid-transform`), generated-id length and
collisions (`invalid-id`/`duplicate-id` on `idPrefix`) — and the shared
budget preflight over the whole subtree, all before creating a single
record, so a rejection discards the candidate whole (one undo step on
success, through both `execute` and `executeAsync`). The result reports
created groups, parts and faces in remap order plus changed textures; the
compact result and changes journal pick the hierarchy up automatically from
the committed diff.

### Scatter-parts command

`scatter-parts` expands one part into `count` independent
seeded-scatter copies inside the same planner and shared expansion
ledger as the array commands. It is copies-only (no `includeSource`,
unlike the arrays): `count` (1–256) new copies are created at
deterministic ids `${idPrefix}-${k}` for k = 1..count, the source is
never moved or counted, and copies keep the source parent and pivot,
named `${source name} ${k}`. Placement is deterministic mulberry32
sampling (integer ops only via `Math.imul`/`>>>0`, seeded by the
command's unsigned 32-bit `seed`; never `Math.random`), implemented
in the planner as `applyScatterParts` in
`src/scripting/liveEditorApi.ts`. Each unit draw is
`nextUint32()/4294967295` in [0, 1], mapped inclusively into its range
and clamped. Per attempt the stream draws position x, y, z in the
source parent space; an origin inside any exclusion box (boundary
inclusive) is discarded after exactly those draws and resampled; an
accepted attempt then draws a normalized random axis triple
(components 2u−1; squared norm below 1e-12 redraws), the rotation
angle, and the uniform scale scalar — always, even for omitted or
degenerate ranges. Omitted `rotationDegrees` defaults to the full
0–360 turn and omitted `scaleRange` to scalar 1; copy rotation is
`axisRotation(angle) * sourceRotation` normalized (the radial
premultiply convention) and copy scale is the scalar times the source
scale. Overlaps between copies are not checked (point sampling only).
Copies reuse `duplicatePart` unchanged — fresh ids, independent atlas
regions, no animation tracks. The applier mirrors `applyRadialArray`:
sequential source resolution (unknown/locked source or ancestor,
generated-id collisions), then ALL placements are computed before any
copy exists — bounded at 100 attempts per copy and 4,096 per command,
exhaustion rejecting with `scatter-placement-failed` on `count`, and
non-finite computed transforms with `invalid-transform` on `bounds`,
`rotationDegrees` or `scaleRange` — followed by the shared budget
preflight, so a rejection discards the candidate whole (one undo step
on success, through both `execute` and `executeAsync`). The result
reports created parts and faces in copy order plus changed textures;
the compact result and changes journal pick the field up automatically
from the committed diff.

### Create-arc command

`create-arc` builds one editable tubular arc in the same planner,
reusing `createArcMesh`/`createArcPart` from
`src/editor/primitives.ts` (the shared mesh builder; the cylinder
convention of quad sides plus a fan cap avoids a single ngon cap and
keeps cap triangles axial). Placement follows `applyAddPart`
exactly — position required, rotation/scale defaults, deterministic
`part-arc-r{baseRevision}-{index}` id via the shared `generatePartId`
(`'arc'` kind), optional name (default `Arc`), baseColor and parent
group. Geometry is pinned in the builder docs: XZ plane about +Y,
angle 0 at +X increasing toward +Z, ring centres on `radius`,
cross-sections in the radial/+Y plane with index 0 outermost,
signed span with outward winding in both directions, seam welding at
±360 (no duplicated ring, no caps), fan caps with centre vertices at
partial ends, and per-face smooth shading on side quads only. The
planner preflights the shared expansion budgets from the exact count
formula (`countArcGeometry`) before building — faces per command and
parts/faces/work per batch summed with earlier commands — rejecting
with `expansion-budget-exceeded` on `arcSegments` and discarding the
candidate whole; `accountGeneratedExpansion` then post-counts the
new part's faces/vertices into the same ledger, so an arc plus
sibling commands that sum over the batch caps rejects the whole
batch. One undo step on success, through both `execute` and
`executeAsync`; the result reports the created part and its faces,
and the compact result and changes journal pick the arc up from the
committed diff automatically.

### Lathe-profile command

`lathe-profile` builds one editable solid of revolution in the same
planner, reusing `createLatheMesh`/`createLathePart` and the shared
profile validator `validateLatheProfilePoints` from
`src/editor/primitives.ts` (the DSL validator and the builder call the
same checker, so wire and direct-builder rejection agree). Placement
follows `applyAddPart` exactly — position required, deterministic
`part-lathe-r{baseRevision}-{index}` id via `generatePartId` (`'lathe'`
kind), optional name (default `Lathe`), baseColor and parent group.
Geometry: axis is local +Y through the part origin, heights along Y,
ring vertex `j` at `(r·cos θj, height, r·sin θj)` with
`θj = 2πj/segments` (0 = +X toward +Z, the arc convention), seam
welded; each consecutive profile pair is a band wound consistently
along the profile direction (upward outer walls outward, downward
inner walls toward the cavity; reversing the profile reverses facing,
with no normalization); `radius == 0` only at an open end collapses
to one pole vertex with a triangle-fan band, and `closed` fan-caps
open ends at radius > 0 to `(0, height, 0)` while pole ends ignore
closure. Profile validity (2–64 points, finite radii ≥ 0 and heights,
no interior poles, no duplicate consecutive points, no
self-intersection in the (r, h) plane including collinear overlaps
and adjacent backtracking; non-monotonic heights legal) is enforced
by the DSL layer with dedicated codes before planning and again by
the builder. The planner preflights the shared expansion budgets
from `countLatheGeometry` before building — faces per command and
parts/faces/work per batch summed with earlier commands — rejecting
with `expansion-budget-exceeded` on `segments` (also the gross
accounting field in `accountGeneratedExpansion`) and discarding the
candidate whole. One undo step on success, through both `execute`
and `executeAsync`; the compact result and changes journal pick the
lathe up from the committed diff automatically.

### Sweep-profile command

`sweep-profile` builds one swept part in the same planner, reusing
`createSweepMesh`/`createSweepPart` and the shared validators
`validateSweepPathPoints` / `validateSweepSectionPoints` from
`src/editor/primitives.ts` (the DSL validator and the builder call the
same checkers, so wire and direct-builder rejection agree). Placement
follows `applyAddPart` exactly — position required, deterministic
`part-sweep-r{baseRevision}-{index}` id via `generatePartId` (`'sweep'`
kind), optional name (default `Sweep`), baseColor and parent group;
path/section coordinates are part-local. Geometry: one welded ring per
path point (shared between adjacent bands), ring vertex
`path[i] + section[j].x·N_i + section[j].y·B_i` under deterministic
parallel-transport frames — ring tangent is the end segment direction
or the interior bisector, the initial normal comes from the
least-aligned world axis (X, Y, Z tie order) projected perpendicular to
the first tangent, `B = N × T`, and each frame is transported by the
shortest arc between successive tangents and re-orthonormalized (no
Frenet frames). Closed paths measure the transport mismatch twist θ
about the first tangent at the wrap and rotate frame `i` about its
tangent by `(i/n)·θ`, so the seam band connects continuously (planar
loops: θ = 0). Band winding is the lathe rule; under `B = N × T` a CCW
section (positive signed area) faces outward with positive capped
volume and a CW section flips all facing (no normalization). Open
capped ends are single coplanar ngon faces in ring order (start,
normal −tangent) and reversed ring order (end, +tangent); `closed`
wraps last → first and ignores caps. Validity (path 2–64 / closed
3–64 points, no duplicate consecutive points — including a closed
path repeating its first point — no 175°+ direction reversals,
section 3–32 points, simple polygon with non-zero signed area) is
enforced by the DSL layer with dedicated codes before planning and
again by the builder. The planner preflights the shared expansion
budgets from `countSweepGeometry` before building — faces per command
and parts/faces/work per batch summed with earlier commands —
rejecting with `expansion-budget-exceeded` on `path` (also the gross
accounting field in `accountGeneratedExpansion`) and discarding the
candidate whole; the hard caps bound one sweep to 2,050 faces, so in
practice the batch caps bind. One undo step on success, through both
`execute` and `executeAsync`; the compact result and changes journal
pick the sweep up from the committed diff automatically.

### Paint commands

`make-face-paintable` resolves the globally unique face and allocates one
shared-atlas slot for its owning part with the project's current page size and
normal page-overflow behaviour. The slot starts from the face base colour. An
already mapped face is a no-op. A following fill or shape in the same batch
uses the candidate mapping.

`create-paint-sheet` instead allocates a fresh arbitrary-UV sheet
(imported-image record shape, background-filled, capped at 4096 per
dimension and 8,388,608 pixels in the validator) and maps one solid
face onto it with aspect-preserved, centred, pixel-centre fitted UVs
(`projectFaceOntoSheet` in `allocateUv.ts`, sharing the atlas planar
basis). Checks run part → lock → face-on-part → solid → id-free →
size → non-zero projection before any allocation; existing slot pages
are never touched. The sheet face takes slot 0 (imported convention),
so `fill-face` paints the whole-sheet polygon. GLB export names
imported images after their source name with nearest sampler filtering
(the exporter propagates texture names onto image definitions).

### Game-asset authoring discovery (`skin-authoring`, A3)

`inspect_scene` query `{kind: "skin-authoring"}` (pure planner
`summarizeSkinAuthoring`/`discoverGameAssetOperations` in
`gameAssetAuthoring.ts`; never edits) returns the operation catalog
for a capability `profile` (`full` default, `limited`, `legacy` —
old hosts/generations get discovery and clip sampling only, limited
profiles get diagnostics/coverage/delivery-check but every mutation
operation reports unavailable with the limiting reason), document
totals, and paged per-part skin summaries: skinned flag, family stamp,
weighted-row **count**, sorted joint names, vertex/face counts,
procedural-recipe flag and capped validation diagnostics. Rows never
carry per-vertex weight rows or positions, so a smaller agent pages
parts (64-row host cap, revision-pinned `nextCursor`; stale cursors
reject `stale-revision`) without downloading every vertex. Optional
exact `partId` xor `groupId` (+`includeDescendants`) scope and an
optional `clipId`/`frame` sample (track/key counts and node ids only;
unknown ids reject `unknown-part`/`unknown-group`/`unknown-clip`).
Cancellation is cooperative: an aborted execution signal or a moved
generation returns no partial page.

The catalog names the surface each operation rides on; every mutation
is a real revision-pinned edit-batch command (one committed revision
per accepted action, duplicate applies rejected by the batch revision
pin, stale plans rejected by planner tokens):

- `rig-create` — `capture-shared-rig`; `rig-adopt`/`envelope-bind`
  base — `bind-skin` (`partId`, bounded `rows`
  `{vertexId, influences[{bindingName, weight}]}`, optional
  `adoptFamilyRevision` for adopting a differing family stamp).
- `scoped-weights`/`envelope-bind` — `set-skin-weights` (`partId`,
  `operationId`, `mode: rigid|two-joint|envelope`, per-mode binding /
  `weightA` / `radius` fields, optional `vertexIds` scope and
  `lockedVertexIds`; envelope segments derive from the document rig).
- `chain-bind` — `bind-procedural-chain` (`partId`): plans from the
  part's persisted longitudinal-loft recipe and binds in one commit.
- `weight-transfer` — `transfer-weights` (`sourcePartId`,
  `targetPartId`, explicit `maxDistance`/`minNormalDot`, optional
  vertex/face/binding scopes and `adoptFamilyRevision`).
- `rigid-swap` — `replace-component` (`slotId`, same-document
  `sourceRootId`, optional source pins/`rollDegrees`/`offset`/`prefix`).
- `weighted-swap`/`module-exchange` — `exchange-weighted-module`
  (`slotId`, same-document donor `sourceRootId`, optional
  `componentId`/source pins/`prefix`): extracts then exchanges in one
  commit, preserving source skins under fresh ids.
- `coverage` — the `motion-analysis` inspection query;
  `delivery-check` — the `asset-check` inspection query;
  `clip-sample` — the `skin-authoring` query itself.

All six commands are declared in `editBatchDeclarations.ts`, so the
generated `apply_edits` schema (full and compact catalogs), the
runtime validator, and `edit-batch-preflight` inspection all agree;
old/compact hosts that do not advertise a command reject it as
unknown. Lock and error-code semantics match the published runtime
rules exactly: a viewState-locked `partId` (bind/weights/chain), locked
slot occupant or locked `sourceRootId` (swap/exchange), and a locked
`transfer-weights` target (its source is read-only) reject
`part-locked` before any planner runs; unknown parts reject
`unknown-part`, an absent `sourceRootId` rejects `unknown-group`,
mismatched source pins reject `stale-source`, and unknown slots reject
`unknown-slot` — every other planner refusal surfaces as the command's
`invalid-*` code. In role-configured MCP catalogs the six commands
belong to the Animation specialist role only. Cancellation of a `skin-authoring` read surfaces the distinct
`cancelled` inspection code, never `invalid-arguments`. The query has
no filesystem fields: native import/open stays with the picker-only
host tools, and arbitrary paths are rejected as unknown fields.

The `asset-check` inspection query and the GLB export dialog report
share one pure checker, `analyzeAsset(document, rootGroupId, limits?)`
in `assetCheck.ts` (never mutates, never auto-repairs): ground-contact
sockets must lie within 1mm (`ASSET_GROUND_TOLERANCE`) of the
horizontal world plane through the root profile origin's world
position; descendants must be named; socket names must be unique;
socket `spanM` values must not exceed the caller-supplied
`maxSpanM` (equality passes); the subtree world AABB must be finite
with positive XZ extents (an empty subtree fails); and, only when
limits are supplied, `countModelExport` on a read-only measurement
view of the selected subtree (`measurementDocumentToGroup`, never the
file-producing `scopeDocumentToGroup`) must stay within `maxMeshes` /
`maxSurfaces` (equality passes; overages name the exceeded field). A
Shared Rig root therefore measures its delivered model-only geometry
without slicing the rig for a static subgroup export, which stays
rejected. The result carries `coverage` (`full` when the subtree
contains every document part, else `partial` with delivered counts
and a `partial-coverage` diagnostic) and a `measurement` block
(`state` measured/skipped/unavailable, `scope`, counts,
`exceededFields`); a root cutting the Shared Rig without being its
root measures read-only but reports `incomplete` with a
`partial-shared-rig` diagnostic. Legacy `pass` stays true unless a
check fails. Checks needing the profile report `skipped` with an
`absent-metadata` diagnostic when the root has no valid
`extras.assetProfile` — absent metadata is never a failure. Each
check carries capped `nodeIds` (64) plus `totalCount`; diagnostics
cap at 64. Unknown roots reject `unknown-group`, part ids
`unknown-part`. The dialog (`GlbExportDialog`) offers profiled
top-level roots (falling back to all top-level groups), optional
limit inputs and a Refresh recompute on the snapshot; normal GLB
export availability is unaffected. R6 adds an additive `delivery`
field (same `planGameDeliveryCheck` planner the dialog uses, legacy
profile here): verdict (`pass|fail|incomplete|unavailable|stale`),
scope/coverage, measured counts, typed issues with stable
node/clip ids, and per-clip displacement/unsupported-lane summaries.
Missing engine evidence is `unavailable`, never a pass; legacy `pass`
above is unchanged. Additive query fields: `limits.maxTriangles`,
`maxMaterials`, `maxTextures`; `selectedClipIds` (validated; unknown ids
fail `clip-selection`, and in `animation-library` mode only selected clips
count toward rig eligibility); and `mode`. Position/rotation/scale lanes
are supported GLB channels, not unsupported lanes.

The `uv-layout` inspection query and the Paint panel warnings share
one pure analysis, `analyzeUvLayout(document, textureId)` in
`uvLayoutAnalysis.ts` (never mutates, never reads pixels): per
referencing face in document order it reports out-of-range corners,
degeneracy (zero UV-polygon area or zero world triangle area, using
the exporter's triangulation and the part's full world matrix), and
texel density `sqrt(uvAreaPx / worldArea)` (null when world area is
zero). Overlap pairs come from triangulated UV polygons clipped
triangle-by-triangle (Sutherland–Hodgman); only positive-area
intersections count, so shared edges are excluded and mirrored faces
count. The search examines at most 200,000 pairs in document order
(`truncated` only on budget exhaustion; the ≤64 listed pairs are a
display cap, not truncation). The sheet panel shows the same counts
and face ids with warning outlines on the canvas (the highlighted id
set is exactly the analysis set), plus Lock/Unlock controls driving
the shared `setSheetLayoutDocument` pure-unlock rule.

`set-sheet-layout` replaces one texture's named regions + lock flag
through the shared op in `sheetOps.ts` (pure unlocks only while
locked). Protection is architectural and shared between GUI and MCP:
`findLayoutViolations(before, after, authorizedUnlocks?)` in
`document.ts` compares every texture locked in `before` — presence,
dimensions, layout regions/lock, and `sheetLayoutDigest` (canonical
JSON of dimensions, document-ordered face references with UVs, and
regions, FNV-1a-64 hashed; pixels and the lock flag excluded, so
repaints never drift it and brush strokes never hash pixels — the
guard only digests locked textures at commit boundaries). The planner
runs it in `finishPlannedBatch` for every batch (textures targeted by
`set-sheet-layout` are exempt only for the op-authorized pure-unlock
shape, digest still checked); violations reject the whole batch with
`layout-locked`. The GUI installs the same check as the session edit
guard (`session.setEditGuard`) in `apply`/`commit`, so direct GUI
geometry edits reject identically while undo/redo stay exempt as
trusted history. The `sheet-layout` inspection query returns layout +
digest for drift detection across sessions.

`project-uv` reprojects 1–256 solid or same-sheet faces of one part
into one continuous rectangle on a non-atlas sheet texture through a
single shared projected AABB on an explicit part-local plane
(XY/XZ/ZY). `px = rect.x + normU×(rect.width−1) + 0.5` and
`py = rect.y + (flipV ? normV : 1−normV)×(rect.height−1) + 0.5` pin the
mapping (positive second axis up by default; `flipU` mirrors normU);
pixels are never touched, corner order and `baseColor` are preserved,
and faces take slot 0. Checks run part → lock (own part only; locked
sharers on other parts are untouched) → texture exists and is not an
atlas page → rect inside the texture → faces on the part → solid or
same-sheet eligibility → per-face non-collapse. The texture id is
reported only when a solid face newly references it. A linked sheet's
UV signature change ends the external link via the coordinator's
existing observe/invalidate path after commit; rejections leave the
signature and link intact.

`transform-uv` numerically transforms UV loops of faces already
arbitrarily mapped onto one same sheet: continuous pixel coords
`p=(u·texW−0.5, v·texH−0.5)` are scaled about `pivotPx`, rotated
`quarterTurns` clockwise in screen coords (`(dx,dy)→(−dy,dx)` per
turn, normalized mod 4), then translated by integer `offsetPx`, and
converted back at pixel centres. Eligibility mirrors `project-uv`
inverted (solid faces reject): every face must exist on the unlocked
part and share one imported sheet (`mismatched-sheet` /
`missing-texture` otherwise). Resulting UVs outside [0,1] reject with
`uv-out-of-bounds` naming every offender (selected faces' pre-existing
out-of-bounds UVs must be brought back inside; unselected faces are
untouched); overlaps are allowed. Only UV loops change — texture
record/pixels and geometry are untouched and the texture is never
reported affected — and the same coordinator observe protocol ends a
live link after commit while rejections leave it intact.

`recolor-faces` resolves its reusable `FaceSelector` through the exported
pure helper `resolveFaceSelector(document, selector, commandPath, index)`
in `liveEditorApi.ts` — explicit lists keep their order, scoped matches
walk document part order then mesh face order, and unknown faces/scopes
fail with the indexed planning issue without mutating the document. The
applier preflights the 4,096-face matched cap, every matched face's lock
(`faceLockedBlock`, reported as `part-locked` on `selector`) and every
mapped face's texture validity (the shared `requireMappedFaceTexture`
checks, also reported on `selector`) before painting, then plans per
face through the same core as the single-face commands: solid faces get
the new `baseColor` in one rebuilt face list per part (the `set-part`
rule), mapped faces go through `paintMappedFaceInDocument`, the fill
core shared with `applyFillFace` (no allocation, ever). Faces already
carrying the target colour record no affected ids, so an empty match is
a whole-batch no-op. Affected face ids are recorded in match order plus
each mutated texture id; the compact result and changes journal pick
the recolor up from the committed diff. Both `execute` and
`executeAsync` plan it through the shared `applyPlannedCommand` path.

`paint-gradient` and `paint-stripes` reuse that exact path through the
shared bulk-paint core `applyBulkPaint` (recolor-faces is the same core
with one constant colour per target): targets are
`{match, color}` pairs preflighted for locks and mapped-texture
validity before any paint, mapped faces go through the same
`paintMappedFaceInDocument` fill core, solid faces rebuild once per
part, and affected ids record in match order. Before painting, the
appliers compute every face's colour from a per-part part-local
parameter: the face centroid (arithmetic mean of its part-local corner
positions; a corner-less face or missing vertex fails with
`unknown-vertex` on `selector`) projected onto the normalized
`direction`, normalized per part to `u ∈ [0, 1]` (zero extent gives
`u = 0.5`; per-part normalization seams at part boundaries by design).
`gradientColorAt(stops, u)` (exported pure helper) interpolates
piecewise-linearly in straight RGBA channels with `Math.round` per
channel, clamped outside the end offsets and exact at stop offsets;
stripes take `colors[floor((u + phase) / period) mod colors.length]`
(exact period multiples take the higher stripe; the degenerate
period 1/phase 0 band keeps `u = 1` in `colors[0]`). The result is one
flat colour per face — faceted, never a per-texel in-slot ramp — and
any failure before or during planning discards the whole candidate,
so there is no partial paint.

Named materials plan through the same `applyPlannedCommand` path:
`applyCreateMaterial` (duplicate id → `duplicate-material`),
`applyUpdateMaterial` (unknown → `unknown-material`; identical update is
a no-op), `applyDeleteMaterial` (still referenced → `material-in-use`),
and the shared `applyAssignOrDetachMaterial` core behind
`assign-material` / `detach-material`, which resolves the selector with
`resolveSelectorCapped`, preflights every matched part's lock, then sets
or clears `materialId` on the matched faces. The bulk-paint core
detaches solid faces it paints (a local override) and keeps assignments
on mapped faces it fills; `set-part` leaves assignments untouched.
Appearance resolution is the single exported pure helper
`resolveFaceAppearanceColor(document, face)` in `src/editor/document.ts`
(mapped texture wins — the resolver returns `baseColor` for mapped
faces — then assigned material colour on solid faces, then `baseColor`;
dangling assignments fall back), wired through `derivePartGeometry`
into the editor viewport (`createPartObject` / scene sync, with the
render key including the resolved colour so a material-colour update
rebuilds affected materials) and both GLB export paths. Face
inspection rows carry `materialId`, summary/compact totals carry
`materialCount`, and material create/update/delete record
`affected.materialIds`. Archive format version 6 adds `materials` and
per-face `materialId`; older manifests load normalized (empty list,
null assignments) and only material-bearing documents write v6.

`draw-face-shape` rasterizes a line, one-texel rectangle outline, filled
rectangle or filled ellipse with the same mapped-face and texture checks as
fill. Image-space endpoints must be nonnegative safe-integer texels inside the
mapped texture. Face-space endpoints are finite `0..1` and map through the
resolved `paintBounds` as `origin + round(value * (size - 1))`. Both spaces
include their endpoints. Filled rectangles cover every texel in those bounds;
filled ellipses cover texels whose centres fall inside the inscribed ellipse,
with collapsed bounds resolving to a point or line. Coverage is texel-centre
clipped to the UV polygon, the assigned atlas slot, and the image. Imported
images may be shared, so overlapping UVs may show the same changed texels
through more than one face. A valid mapping with empty bounds or no covered
texels is a no-op. The shared texture buffer is replaced immutably.

Legacy per-part pages and imported images use the image as the paint window.
The common fill and shape masks agree.

Bounded surface relief (7t3.8) reuses the same planner: the
`relief-pages` inspection query pages compact per-page summaries
(source kind, enabled/strength, referenced counts, authored vs runtime
normal bytes; no PNG payloads), and `generate-height-from-paint`,
`draw-height-shape`, `set-relief-strength`, `set-relief-enabled` and
`remove-relief` edit one page through the shared height/normal-map
document operations — page-scope luminance seeding, face-clipped height
shapes, strength/enable/remove — with a shared-page lock guard and a
1,048,576-texel per-command bound (`relief-edit-too-large`). Rejected
batches leave the committed document, revision and undo history intact;
raw PNG transfer is not part of this increment.

See [edit-dsl.md](./edit-dsl.md) for the exact command field tables, defaults,
paint-bounds definition, and every issue code.

## Result shape

Success with animation and paint:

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

Failure:

```json
{
  "ok": false,
  "code": "invalid-batch",
  "revision": 7,
  "issues": []
}
```

The open document is never changed by a failed result.

`affected` always keeps `partIds` and `faceIds`. `groupIds` appears only when a
group was created or edited (including a `set-group-pivot` or a `group-parts`
grouping, which also reports the regrouped parts and the previous parent), or
when a node's parent link changed. `transform-parts` reports each member
whose rest transform actually changed in `partIds`. `clipIds`
appears only for clip or key changes, including loop seams closed by
`close-loop`. `sharedRigChanged: true` appears only when the committed batch
changed or removed the stored Shared Rig declaration; it is omitted when the
declaration is identical before and after. `textureIds` appears only for mapping or
pixel changes by `make-face-paintable`, `draw-face-shape` or a `bevel-edge`
strip allocation. `vertexIds` appears only when a discrete modeling command
edited or allocated vertices. Legacy `fill-face`
continues to
report its face, through which the texture can be found. IDs are unique and
listed in first-effective-command order. Affected ids are per-command touches,
so a step reverted later in a committed mixed batch may still appear.

### Compact result (`includeCompactResult: true`)

Opting in with the envelope field `includeCompactResult: true` adds a
`compact` block to a successful result only; omitted or `false` keeps the
legacy `{ ok, revision, affected, label }` shape byte-identical, and a
rejected batch returns its detailed `issues` with no compact counts and the
document unchanged. The block is computed from the actual before/after
document diff, not estimated from the commands:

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
    "totals": { "partCount": 3, "groupCount": 1, "faceCount": 9, "paintableFaceCount": 1, "clipCount": 0 },
    "truncated": false
  }
}
```

`added - removed` reconciles exactly with summary totals before the batch,
`totals` equals the summary totals after it, and `faceDelta` is the signed
after-minus-before face total. An entity created and deleted inside one
batch appears in neither list and contributes no count; a no-op batch
reports zero counts with the unchanged revision and totals. Each id list is
capped at 64 entries and all six lists share a 4,000-byte serialized-id
budget; `truncated: true` flags any cap while counts stay exact. The
returned `revision` can be used directly as the next batch's
`baseRevision`.

## Ambiguous apply recovery

The desktop MCP path can lose an apply result after dispatch. That result is
reported as `edit-outcome-unknown`. It is not safe to resend the batch. Call
full `inspect_scene({})` successfully and read the revision before deciding
whether to retry. A detail query does not acknowledge an unknown edit outcome.

## Legacy browser bridge

The installed desktop app uses the bundled stdio MCP helper described in
[desktop-mcp.md](./desktop-mcp.md). The older browser-only path below is kept
for development and is not required by the desktop app.

A browser page cannot accept inbound CLI connections, so the app can opt into
an outbound loopback WebSocket to the Node companion described in
[local-bridge.md](./local-bridge.md). The bridge forwards the same `inspect`
and `execute` semantics. Its `apply` forwards the extended command batches
unchanged. Its `inspect` remains the full scene snapshot and has no detail
query. Without the companion, `window.lowpolyEditorApi` remains usable directly
from the browser console. Use the supported `npm run cli -- inspect` / `apply`
client for a paired live edit. See [local-bridge.md](./local-bridge.md#cli).
