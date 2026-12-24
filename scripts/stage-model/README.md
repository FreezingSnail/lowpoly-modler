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

## Family mode (`--family`, R7)

Opt-in rigid family package. Default model-only behavior and receipt v1
above are unchanged.

```sh
npm run stage:model -- <base.lowpoly> --out <dir> --family \
  [--variant <input.lowpoly>]... \
  [--module <input.lowpoly>[@<rootGroupId>]]... \
  [--family-id <id>] [--godot <bin>] [--require-engine]
npm run stage:model:family:demo   # shared-car demo, real Godot when available
```

Layout under `<out>` (fresh/empty destination only; staged in a temp
sibling, validated from disk, then renamed into place):

```text
source/base.lowpoly, source/variant-*.lowpoly, source/module-*.lowpoly
models/base.glb, models/variant-*.glb        model-only per variant
animations/library.glb                       one shared rigid library
modules/module-*.glb                         standalone projections
manifest.json  validation.json  receipt.json (v2)
```

- Every variant must declare a Shared Rig compatible with the base
  (R3 `compareRigFamilies`); mismatch fails before publication.
- Module projections subtree-project `@<rootGroupId>` (or the whole
  module document), remap owned ids, re-root keeping the authored
  local transform as the mount, strip clips/rig, and carry
  self-contained materials/textures. Slot contracts come from the
  canonical rig (or the source root's slot occupancy).
- `manifest.json` names family version, layout/required-slots digests,
  canonical controls/rests, slot contracts, units/profile, stable clip
  records (fps 24, end frame, duration seconds, loop, root binding,
  displacement, markers as frame+seconds, runtime names, unsupported
  lanes, excluded clips) and per-artifact sha256/byteLength/decoded
  counts. `receipt.json` v2 lists every file except itself (sorted
  relative paths; no timestamps or absolute paths).
- `validation.json` records R3 compares, final-byte library decode and
  binding resolution, the R6 game-delivery verdict, and the engine
  pair result. The R2 pair check runs headless Godot (`pair.gd`) on
  the final staged files when a binary is found (`--godot`,
  `$GODOT_BIN`, `/Applications/Godot.app/...`, or `godot` on PATH)
  and applies full R2 parity (`evaluatePairReport` in
  `scripts/godot-roundtrip/compare.mjs` against `pairExpectedSpec()`
  from `scripts/godot-roundtrip/pipeline.ts`): expected tracks for
  both clips, rests, sampled transforms at the pair times, and
  durations within 1ms. A changed library — altered keys, a dropped
  track/channel, a shifted rest — fails even when clip names,
  durations and target resolution still look right; clips outside
  the expected spec never fall back to a presence-only check.
  Missing engine => status `unverified`, never a fabricated pass
  (`--require-engine` refuses instead). A failed pairing is named in
  stderr/`failedPairing`, exits 7, and publishes nothing.
  Family validation failures exit 6; write failures exit 1 and clean
  the staging directory. Existing nonempty destinations exit 4.

## Mixed family mode (V2, additive)

`--mixed <config.json> --out <dir>` publishes rigid + skeletal
models, shared libraries, rigid/weighted modules and qualified-only
LOD through the shared `src/export/familyDelivery.ts` planner (same
planner as the editor panel). See
`docs/planning/2026-12-23-game-assets/mixed-family.md`. Demo:
`node scripts/stage-model/mixed-demo.mjs`.

Tests: `npx vitest run scripts/stage-model`; real-Godot family e2e:
`LOWPOLY_STAGE_FAMILY_E2E=1 npx vitest run scripts/stage-model/family.test.mjs`.

## Development

`planner.mjs` is the pure argument parser; `pipeline.ts` is the
injectable orchestration (decode → classify → export → count → write),
bootstrapped under the repo's `tsx` by `main.mjs` (same pattern as
`scripts/godot-roundtrip`, whose DOM stubs are reused for the node-side
GLTFExporter). Tests: `npx vitest run scripts/stage-model/stageModel.test.mjs`.
