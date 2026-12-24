# Godot round-trip diagnostic

Reproducible headless check that a Modler model-only GLB export survives
a fresh Godot editor import with counts and solid colours intact.

```bash
npm run godot:roundtrip            # synthetic chair (default)
npm run godot:roundtrip -- --input path/to/model.glb
npm run godot:roundtrip -- --input path/to/model.gltf --out report.json
npm run godot:roundtrip -- --direct --normals --input path/to/exported.glb   # outbound diagnosis
npm run godot:roundtrip -- --lit --normals --captures captures/ --out report.json  # directional-light fixture
npm run godot:roundtrip -- --pair                                                 # R2 model/library pair verification
LOWPOLY_GODOT_PAIR_E2E=1 npx vitest run scripts/godot-roundtrip/pair.test.mjs
LOWPOLY_GODOT_ROUNDTRIP_E2E=1 npx vitest run scripts/godot-roundtrip/roundtrip.test.mjs
LOWPOLY_GODOT_LIT_E2E=1 npx vitest run scripts/godot-roundtrip/normal-report.test.mjs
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

### Direct mode (`--direct`, 7t3.9)

Stages `--input` (plus `.gltf` companions, preflighted as above)
verbatim — Modler import/re-export is bypassed so outbound GLB
defects (missing tangents, wrong normal scale/texture, unlit
bindings) cannot be masked by the reverse path. Source counts and
swatches are decoded from the file itself (`normals.mjs`
`gltfSourceCounts`); `input.mode` is `"direct"`. Requires `--input`.

### Normal reporting (`--normals` / `--normal-report`, 7t3.9)

Adds a `normals` section (also implied by `--direct`/`--lit`):
per-surface material, shading mode, normal enabled/scale/texture
size, UV presence, tangent-array presence and w-sign counts
(handedness summary), plus a summary count, the active renderer
(method/driver/display/version) and the staged importer params
(e.g. `meshes/ensure_tangents`). In direct mode the observed state
is compared against source GLB `normalTexture` bindings (scale
tolerance 1e-4, embedded PNG sizes when resolvable); Godot drops
normal mapping on unshaded materials, so unlit bindings expect
disabled. Legacy invocations without the new flags keep the exact
old report shape.

### Lit fixture (`--lit`, 7t3.9)

Renders the staged scene under four opposing directional lights
(left/right/up/down, one shadowless light, black ambient, fixed
orthographic camera) via the shipped `lit.gd`, then compares
per-zone brightness against `fixtures/normal-fixture-spec.json`:
asymmetric vertical/horizontal ridges, mirrored patches (pixel
flip plus gradient-channel negation), neutral control, fractional
strength 0.5 (same sign, smaller contrast), unshaded surface
(unchanged across lights), plain control and zero-strength ridge.
`--lit` implies `--direct` and defaults `--input` to
`fixtures/normal-lit-fixture.glb` (regenerate with
`node scripts/godot-roundtrip/generate-normal-fixture.mjs`).
`--captures <dir>` copies the PNGs out of the stage.

Rendering note: the editor import and material report run
headless, but the headless dummy RenderingServer produces no
pixels. Lit captures therefore run windowed with
`--rendering-driver opengl3` (Compatibility renderer); where no
windowed GL driver is available the run reports
`lit.status: "unverified"` with the exact failure instead of
fabricating captures, while import/material data are still
reported. A headless metadata pass alone never counts as a
lighting pass.

### Pair verification (`--pair`, R2)

Generates the production car fixtures (`createCarDocument('a'/'b')` from
`src/export/godotWorkflowFixture.ts`) via the production exporter, stages
both model-only GLBs plus one animation-library GLB (from variant `a`,
clips Drive + DoorOpen) in a clean temp Godot project, and imports with
the recorded profile (Godot 4.7.2, library `animation_library` mode via a
pre-written `.import` sidecar, models as Scene, 120 fps bake, optimizer
off, trimming off). The shipped `pair.gd` attaches the imported library
to a fresh instance of each model and reports track paths, resolution,
rest transforms, clip durations and sampled transforms at 0, 0.25, 0.5,
0.75 and 1 s; `compare.mjs` checks them against the fixture spec
(1 mm / 0.1° / 1 ms tolerances: body Y 0.1 at 0.5 s, wheel 180° at 0.5 s,
Drive door −22.5° at 0.5 s, DoorOpen door −60° at 1 s).

Scenarios in one invocation: model a, model b and a display-rename
after-capture variant must pass; two negatives built from variant b must
fail localized — (1) Driver Door renamed to Pilot Door *before* an
independent recapture under namespace `car` (library references
`driver_door_Pivot` → `missing-target`, while body/wheel tracks still
resolve), (2) same paths with the door rest shifted +0.25 x before
recapture (`rest-mismatch`, field `position`). A negative that silently
passes fails the run. Exit 0 only when positives pass and negatives are
detected as specified; a missing/unrunnable engine reports
`status: "unavailable"` with exit 2 (never a pass). The report adds
`mode`, `status`, `importerProfile`, `library`, per-scenario
`evidence` (sampled quaternions/positions, door resolution and rest).

### Skeletal demos (S5 bundled model, S6 shared library)

```bash
npm run godot:skeletal-model    # S5: bundled skin-v1 model (`profile:'skeletal'`)
npm run godot:skeletal-shared   # S6: one mesh-free skin-declared library, two model variants
node scripts/godot-roundtrip/skeletal-model-main.mjs [--godot <path>] [--out report.json] [--keep]
node scripts/godot-roundtrip/skeletal-shared-main.mjs [--godot <path>] [--out report.json] [--keep]
LOWPOLY_SKELETAL_SHARED_E2E=1 npx vitest run scripts/godot-roundtrip/skeletal-shared.test.mjs
```

S5 (`skeletal-model-main.mjs`) exports the bound arm + rigid cuff through
the production skeletal GLB path, imports in Godot 4.7.2 Headless, and
checks CPU-deformed points against analytic expectations. S6
(`skeletal-shared-main.mjs`) exports two differently shaped model-only
GLBs (arm + sleeve, same skin-v1 rig) plus one mesh-free skin-declared
library, rewrites the library sidecars to the S0-approved
`animation_library` importer profile (fps 120, trimming off,
remove-immutable on, rest-as-RESET off, optimizer off — gated in full
on the final post-rewrite sidecars, missing evidence fails), and
verifies both variants play `Bend` (`Skeleton3D:<joint>` tracks, 90°
@1 s) while renamed/stripped libraries are reported, not silently
still. Final-byte validation against the canonical plan (joint order,
rest TRS including scale, inverse binds, sampler times/track paths)
runs before Godot; a missing Godot binary exits 2 (never a pass).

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
| 2 | usage/environment (bad args, Godot not found, missing input/companion, tsx missing); `--pair` with unavailable engine (`status: "unavailable"`) |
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
drift). `normal-report.test.mjs` (7t3.9) covers the new flags,
GLB-source normal accounting, normal-state comparison, lit-capture
zone analysis on fabricated pixels, and direct/lit pipeline modes
with a fake runner (including missing-capture → `unverified`).
The real-Godot tests are opt-in:

```bash
LOWPOLY_GODOT_ROUNDTRIP_E2E=1 npx vitest run scripts/godot-roundtrip/roundtrip.test.mjs
LOWPOLY_GODOT_LIT_E2E=1 npx vitest run scripts/godot-roundtrip/normal-report.test.mjs
```

`pair.test.mjs` (R2) covers `--pair` planning, pure pair evaluation
(missing target, shifted rest, duration/sample drift), the
unavailable-engine state and pipeline pair mode with a fake runner.
They are skipped in normal CI (no Godot required there).
