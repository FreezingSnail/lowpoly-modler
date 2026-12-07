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

## Inspection

`inspect()` returns a `SceneInspection` snapshot:

- `revision`: the current project revision.
- `selection`: stable `partIds`, `groupIds` and `faceIds` from the editor.
- `groups` and `parts`: each node's stable id, name, parent group id, and
  cloned local `position`, `rotation`, `scale` and `pivot`.
- `parts[].bounds`: local-space `{ min, max }` over the part's mesh vertices.
  Groups and parts with no vertices omit `bounds`.
- `faces`: every face's stable `id`, owning `partId`, `baseColor` and
  `textureId` (or `null` for a solid face).

Because inspection clones transforms and arrays, callers may mutate the result
without affecting the open project.

## Legacy browser bridge

The installed desktop app uses the bundled stdio MCP helper described in
[desktop-mcp.md](./desktop-mcp.md). The older browser-only path below is kept
for development and is not required by the desktop app.

A browser page cannot accept inbound CLI connections, so the app can opt into
an outbound loopback WebSocket to the Node companion described in
[local-bridge.md](./local-bridge.md). The bridge forwards the same `inspect`
and `execute` semantics; without the companion, `window.lowpolyEditorApi`
remains usable directly from the browser console. Use the supported
`npm run cli -- inspect` / `apply` client for a paired live edit; see
[local-bridge.md](./local-bridge.md#cli).

## Revision semantics

`EditorSession` owns a monotonically increasing revision:

- A new session starts at `0`.
- `apply`, a changed `commit`, and an actual `undo` each advance it by one.
- Previews, cancels and no-op edits do not advance it.
- `replaceDocument` always advances it by exactly one and never resets it, so a
  project reopened in the same session receives a fresh identity. A batch based
  on the earlier project cannot match the new revision.

A batch is accepted only when `baseRevision` exactly equals `inspect().revision`
at execution time. Otherwise `execute` returns `stale-revision` with no
mutation and an empty `issues` array.

## Execution

`execute(value)` validates the request with `validateEditBatch`, then checks, in
order:

1. Schema issues → `invalid-batch` with those issues, no mutation.
2. Base revision mismatch → `stale-revision`, no mutation.
3. Active human transaction (`session.isEditing`) → `invalid-batch` with an
   `editor-busy` issue, no mutation.
4. Plans the whole resulting document against the current snapshot. Every
   referenced part, face, paint mapping and texture must resolve before
   anything changes.
5. Commits the planned document once through `session.apply`, then returns
   success with the new revision, the affected stable ids, and the optional
   label.

Any failure during planning or validation leaves the document, undo history and
revision untouched. A successful batch is one undo step regardless of how many
commands it contains. Affected `partIds` and `faceIds` are unique and listed in
first-command order; commands that change nothing contribute no id.

### `add-part`

Builds one part with the existing `createPrimitivePart` helper. The command
supplies the primitive kind and an explicit local position, with optional
rotation and scale. The part name, pivot and generated ids are deterministic:

- Part id: `part-<primitive>-r<baseRevision>-<commandIndex>`.
- If that node id already exists, append `-1`, `-2`, and so on.
- Vertex and face ids derive from the part id through the primitive builder, so
  they stay stable across a save/reopen round trip.

Any supplied rotation is normalized to a unit quaternion. The new part is
appended to `parts`. Its local-space bounds appear in the next `inspect()`
response, and its stable part id is listed in the result's affected `partIds`.
An unknown primitive is `unknown-primitive`; malformed position, rotation or
scale fields are `invalid-transform`.

### `transform-part`

Finds an existing part and replaces only the supplied local `position`,
`rotation` or `scale` fields. The mesh, pivot, name and any omitted transform
field stay unchanged. At least one transform field is required. An unknown part
is `unknown-part`; invalid values are `invalid-transform`. A transform whose
supplied values equal the current values contributes no affected id.

### `resize-part`

Multiplies the part's local `scale[axis]` by `factor`. The replacement part
preserves every other field. A non-finite result is rejected as
`invalid-factor`; an unknown part is `unknown-part`.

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
`invalid-paint-region` as appropriate.

## Result shape

Success:

```json
{
  "ok": true,
  "revision": 8,
  "affected": { "partIds": ["part-sign"], "faceIds": ["face-sign-front"] },
  "label": "Warm the storefront sign"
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
