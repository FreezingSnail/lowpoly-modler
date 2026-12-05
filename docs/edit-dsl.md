# Versioned JSON editing DSL (v1)

The editing DSL lets an external agent inspect an open project and submit one
validated batch of document edits. This schema is pure TypeScript: it imports
only plain document types, never React, Three.js objects, or browser globals.
Applying a batch to the live session is a separate layer; see
[live-editor-api.md](./live-editor-api.md) for the browser-side inspection and
execution API published as `window.lowpolyEditorApi`.

Source: `src/scripting/editDsl.ts`.

## Request envelope

Every request is a JSON object with exactly these fields:

| Field | Required | Contract |
| --- | --- | --- |
| `dslVersion` | yes | Literal `1`. Any other value is `unsupported-version`. |
| `baseRevision` | yes | Non-negative safe integer returned by inspection. |
| `label` | no | Non-empty string of at most 120 characters. |
| `commands` | yes | Array of 1-64 commands. |

Unknown envelope or command fields are rejected. A request is valid only when
`validateEditBatch` returns an empty issue list; `parseEditBatch` returns a
typed request or throws `EditBatchValidationError`.

## Commands

`type` is the required discriminant. V1 accepts exactly two command names.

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

### `fill-face`

Paint the existing mapped texture pixels covered by one face. The write is
clipped to the face's UV polygon within its texture slot; the face's
`baseColor` and texels outside the polygon are left untouched.

```json
{
  "type": "fill-face",
  "faceId": "part-wall-face-front",
  "color": [12, 34, 56, 255]
}
```

| Field | Contract |
| --- | --- |
| `faceId` | Stable id string, 1-128 characters, unique across the project. |
| `color` | `[r, g, b, a]` paint colour; each channel an integer in `0`-`255`. |

Stable ids start with an ASCII letter or digit and contain only letters,
digits, `.`, `_` and `-`. IDs are not checked for existence by this schema
layer; the applying layer resolves them against the open document.

## Representative valid batch

```json
{
  "dslVersion": 1,
  "baseRevision": 7,
  "label": "Warm the storefront sign",
  "commands": [
    {
      "type": "resize-part",
      "partId": "part-sign",
      "axis": "y",
      "factor": 1.25
    },
    {
      "type": "fill-face",
      "faceId": "part-sign-face-front",
      "color": [235, 180, 60, 255]
    }
  ]
}
```

## Exact limits

| Limit | Value | Rejection code |
| --- | --- | --- |
| DSL version | `1` only | `unsupported-version` |
| Commands per batch | 1-64 | `empty-batch`, `batch-too-large` |
| Batch label length | 1-120 characters, non-blank | `invalid-label` |
| Stable id length | 1-128 characters | `invalid-id` |
| Stable id grammar | `/^[A-Za-z0-9][A-Za-z0-9._-]*$/` | `invalid-id` |
| Resize factor | `0.001`-`1000`, finite | `invalid-factor` |
| Color channels | integers `0`-`255` | `invalid-color` |
| Base revision | non-negative safe integer | `invalid-revision` |

An oversized batch is rejected before its commands are examined, so
validation work stays bounded for untrusted input.

## Structured errors

Each `EditDslIssue` carries:

- `code`: stable machine-readable category.
- `path`: full request path, for example `commands[2].partId`.
- `commandIndex`: zero-based command index, or `null` for the envelope.
- `field`: offending envelope or command field, for example `partId`.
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

## Result and inspection types

`SceneInspection` reports the current `revision`, selected stable ids, group and
part names/transforms, and every face's stable id, owning part, base colour and
texture reference.

`EditBatchResult` is discriminated by `ok`:

- Success: `{ ok: true, revision, affected: { partIds, faceIds }, label }`.
  `revision` is the new revision; affected ids are the stable ids changed by
  the batch.
- Failure: `{ ok: false, code: "stale-revision" | "invalid-batch", revision,
  issues }`. `revision` is the currently open revision and the document is
  unchanged.

## Adding commands

Future commands extend the discriminated union by adding a new `type` string
and a strict field list in the same validator. Unknown names and fields stay
rejected, so a future grammar is unambiguous; breaking envelope or command
semantics requires a new `dslVersion`.
