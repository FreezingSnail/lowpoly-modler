# Godot round-trip diagnostic

Reproducible headless check that a Modler model-only GLB export survives
a fresh Godot editor import with counts and solid colours intact.

```bash
npm run godot:roundtrip            # synthetic chair (default)
npm run godot:roundtrip -- --input path/to/model.glb
npm run godot:roundtrip -- --input path/to/model.gltf --out report.json
LOWPOLY_GODOT_ROUNDTRIP_E2E=1 npx vitest run scripts/godot-roundtrip/roundtrip.test.mjs
```

## Modes

- **Default (synthetic chair):** builds a 7-box document in-process
  (3 solid colours, first swatch sRGB `#9a6d48`), round-trips it through
  the production native archive encode/decode, exports model-only GLB.
- **`--input <path.glb|.gltf>`:** reads the original only (never writes
  to it), preflights `.gltf` companions (missing companion fails before
  Godot runs, naming the file), then imports via `importModelFiles`,
  appends to a fresh document, and takes the same archive +
  model-only export path. Companions are matched by basename.

The GLB is staged in a fresh temp directory with a minimal
`project.godot` and the shipped `report.gd`. Godot runs
`--headless --editor --import` first, then
`--headless --path <stage> --script report.gd -- model.glb`, which
instantiates the scene and reports mesh/surface/triangle counts, the
scene AABB, and distinct solid surface base colours. The stage is
deleted afterwards on success and failure, unless `--keep` is passed
(the kept path prints to stderr only; the JSON report never contains
absolute paths).

## Expectations (`--expect`, B4)

`--expect <path.json>` checks semantic bindings against the observed
Godot scene and adds an `expectations: { pass, failures: [{kind, path,
message}] }` section to the report (exit 1 on any drift; validated
before Godot runs, malformed files exit 2). Without `--expect` the
report shape and behaviour are unchanged. Schema (bounded: ≤512 nodes,
≤256 materials):

```json
{
  "nodes": [
    { "name": "AxleFL", "position": [-1.2, 0, 0.9], "extras": { "steering": true } }
  ],
  "materials": [
    { "name": "Roadliner_BodyPaint", "surfaces": 1 }
  ]
}
```

Matching rules (whole-tree search, wrappers ignored):

- **Nodes** match by exact declared semantic name. Zero matches →
  `missing-node`; more than one exact match → `ambiguous-name`;
  Godot-uniquified `Name@2` variants present → `duplicate-name`.
  Modler import wrappers (generated import root, mesh+children group
  wrappers) and rig carriers (`<binding>_Pivot`/`_Contents` under
  `<namespace>_Rig`) are ordinary observed nodes — expected names
  refer to semantic part/group names and match wherever they sit.
- **Extras** must deep-equal the observed node extras (first differing
  key path reported as `extras-mismatch`).
- **Position** (when declared) compares rest world position with
  1e-4 per-component tolerance (`position-mismatch` with deltas).
- **Materials** count surfaces across the whole scene whose material
  name equals the expectation (`material-surfaces` on any count
  mismatch — renamed ⇒ 0, split ⇒ 2).

Godot behaviour (verified empirically, Godot 4.7.2): glTF node
`extras` survive import as metadata under the literal key `"extras"`
(`node.get_meta("extras")`); glTF material names survive as
`resource_name`; node names survive verbatim (Godot uniquifies
same-parent duplicates with `@N` suffixes at instantiation, which the
matcher detects). `asset.extras` is not reachable inside Godot and is
not part of expectations. A ready-made expectation for the synthetic
vehicle fixture ships at `examples/synthetic-expectation.json`
(Body + 4 axles, 2 steering flags, exactly one
`Roadliner_BodyPaint` surface).

## Godot discovery

`--godot <path>` > `$GODOT_BIN` > `/Applications/Godot.app/Contents/MacOS/Godot`
(macOS) > `godot` on PATH. No sibling repository is ever required.

## Exit codes

| Code | Meaning |
| ---- | ------- |
| 0 | pass (or `--help`) |
| 1 | compare mismatch (counts, chair expectations, swatch drift > 1 byte/channel, non-finite AABB) |
| 2 | usage/environment (bad args, Godot not found, missing input/companion, tsx missing) |
| 3 | import failure (Modler import refused, Godot version/import/report script failed or said nothing parseable) |

## Report schema

Machine JSON on stdout (and `--out <path>` when given):

```json
{
  "engineVersion": "4.7.2.stable.official.…",
  "input": { "kind": "synthetic-chair" },
  "source": { "meshes": 7, "primitives": 7, "triangles": 84, "materials": 3, "swatches": ["#9a6d48"] },
  "godot": { "meshes": 7, "surfaces": 7, "triangles": 84, "aabb": { "min": [], "max": [] }, "swatches": ["#9a6d48"] },
  "verdict": { "pass": true, "failures": [] }
}
```

`input.path` is a basename only. Source `swatches` are the unique
exported solid colours; Godot swatches are distinct `StandardMaterial3D`
albedo colours on textureless surfaces. Comparison sorts both lists and
allows ≤ 1 byte per channel of drift. For textured inputs the solid
subset is compared; textured surfaces contribute counts but no swatch.

## Tests

`roundtrip.test.mjs` covers planner/compare/runner/orchestration with a
fake Godot runner (success, missing exe via discovery, missing
companion, importer refusal, cleanup with/without `--keep`, swatch
drift). The real-Godot test is opt-in:

```bash
LOWPOLY_GODOT_ROUNDTRIP_E2E=1 npx vitest run scripts/godot-roundtrip/roundtrip.test.mjs
```

It is skipped in normal CI (no Godot required there).
