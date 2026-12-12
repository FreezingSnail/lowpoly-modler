# stage-model — native source + deterministic GLB staging (W2)

Local CLI (no MCP surface, no editor required) that stages one saved
native project as three fixed siblings for downstream asset publishing:

```text
<out>/
  source.lowpoly   exact bytes of the input archive (copied verbatim)
  model.glb        model-only glTF export (existing serializer)
  receipt.json     receipt v1 (see below)
```

## Usage

```sh
npm run stage:model -- <input.lowpoly> --out <dir>
# or directly:
node scripts/stage-model/main.mjs <input.lowpoly> --out <dir>
```

- `<input.lowpoly>` (required, positional): a saved native project
  archive. It is only read, never modified. It is decoded with the
  production validation path (`decodeProjectArchive`); malformed or
  truncated archives fail before anything is written.
- `--out <dir>` (required): output directory. It must not exist, or
  exist empty; a non-empty existing destination is rejected before any
  write and its contents are left untouched. Missing parents of the
  output path are created (`mkdir -p` semantics).
- `--help` prints usage.

The model is exported with the exact existing serializer in
`model-only` mode (`exportProjectGlb(document, { mode: 'model-only' })`
from `src/export/exportGlb.ts`) — there is no second exporter.

## Receipt v1

`receipt.json` is UTF-8 JSON (2-space indent, trailing newline,
deterministic key order) with exactly these fields:

```json
{
  "version": 1,
  "mode": "model-only",
  "exporterVersion": "0.1.0",
  "source": { "sha256": "…", "byteLength": 1234 },
  "model": { "sha256": "…", "byteLength": 5678 },
  "counts": { "meshes": 7, "primitives": 7, "triangles": 84, "materials": 3, "textures": 0 }
}
```

- `exporterVersion` is the repository `package.json` version.
- `sha256` values are lowercase-hex SHA-256 of the exact staged bytes;
  `byteLength` is the exact byte count.
- `counts` are counted from the **decoded GLB** (the staged
  `model.glb` itself): GLB meshes length, Σ mesh primitives,
  Σ index/position counts ÷ 3, GLB materials length, and unique glTF
  texture entries length.
- No timestamps, absolute paths, filenames or gameplay ids ever appear
  in the receipt. A digest check (`sha256sum` over the siblings)
  verifies integrity independently; rebuilding from `source.lowpoly`
  must reproduce `model.glb` and this receipt byte-for-byte.

## Writing and cleanup

All validation (decode, destination classification, export, GLB count)
happens before writing. Files are written via temp-then-rename inside
the destination directory, `receipt.json` last. On any failure after
the directory was created, the staged trio is removed and the output
directory is removed iff this run created it and it is empty again.

Determinism: repeated runs on the same input produce byte-identical
artifacts (verified by the test suite on a textured fixture).

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | staged successfully |
| 1 | I/O error (unreadable input, write failure) |
| 2 | usage error (missing/extra arguments, unknown flag) |
| 3 | malformed archive (production decode rejected the input) |
| 4 | destination exists and is not empty |
| 5 | model-only export (or decoded-GLB counting) failed |

## Development

`planner.mjs` is the pure argument parser; `pipeline.ts` is the
injectable orchestration (decode → classify → export → count → write),
bootstrapped under the repo's `tsx` by `main.mjs` (same pattern as
`scripts/godot-roundtrip`, whose DOM stubs are reused for the node-side
GLTFExporter). Tests: `npx vitest run scripts/stage-model/stageModel.test.mjs`.
