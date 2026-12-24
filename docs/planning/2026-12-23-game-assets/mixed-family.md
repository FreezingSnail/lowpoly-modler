# Publishing a verified mixed family (V2)

One planner (`src/export/familyDelivery.ts`) drives both the editor
panel ("Mixed family…" in `src/App.tsx` → `src/ui/FamilyDeliveryPanel.tsx`)
and the headless CLI. Old modes are unchanged: model-only receipt v1
and `--family` rigid receipt v2 keep their defaults.

## CLI recipe

```bash
node scripts/stage-model/main.mjs --mixed mixed-family.json --out package-dir \
  --godot /Applications/Godot.app/Contents/MacOS/Godot --require-verified
```

Config JSON:

```json
{
  "familyId": "car-mixed",
  "sources": { "car-a": "car-a.lowpoly", "car-b": "car-b.lowpoly" },
  "models": [
    { "id": "car-a", "profile": "rigid", "sourceId": "car-a" },
    { "id": "car-b", "profile": "rigid", "sourceId": "car-b" }
  ],
  "libraries": [{ "id": "drive", "profile": "rigid", "sourceId": "car-a" }],
  "modules": [{ "id": "wheel", "kind": "rigid", "sourceId": "car-a",
                "rootGroupId": "g-wheel", "slotId": "wheel", "anchorBinding": "front_left_wheel_Pivot",
                "replacement": { "sourceId": "car-b", "rootGroupId": "g-wheel-b", "kind": "rigid" } }],
  "consolidateRigid": false,
  "lod": [{ "id": "cheap", "sourceId": "car-a", "qualified": false, "reason": "unmeasured" }]
}
```

Output (atomic staging + rename; failure publishes nothing):
`models/*.glb`, `animations/*.glb`, `modules/*.glb`, optional
`lod/*.glb` (qualified only), `source/<id>.lowpoly`,
`manifest.json`, `validation.json`, `report.json`, `receipt.json`
(mode `mixed-family`, version 3).

`verified` requires every required check to pass on the final bytes:
plan (incl. stale-source against config `sources`), importer
(executable + `--version` probe; a nonexistent `--godot` is missing,
never available-by-string), final-byte GLB profile decode
(rigid/skeletal × model/library), library target bindings in every
model (n/a, non-required for no-library prop packages), and engine
play in a clean Godot fixture. Missing engine/importer → `unverified`
(never pass); unsupported GPU host → explicit `unsupported` check;
corrupt bytes name the artifact in `failedArtifacts`. Package bytes
(manifest/validation/report/receipt) are deterministic — double
builds are byte-identical; timing/host evidence is ephemeral CLI
output only, never inside hashed bytes. Re-verify any published
package with full sha256/byteLength/final-byte recompute:
`node scripts/stage-model/main.mjs --verify <dir>` (exit 6 naming the
corrupt artifact). Exit codes:
0 ok (verified or unverified without `--require-verified`), 1 io,
2 usage, 3 malformed config, 4 destination, 6 validation / verify
failure, 7 `--require-verified` unsatisfied.

## Editor entry

Open "Mixed family…": it builds the same config from the open
document (`mixedFamilyConfigFromDocument`, the parity surface the
CLI tests exercise), previews destinations/issues, and downloads the
CLI config JSON. Browsers cannot write multi-file package
directories, so the panel honestly hands off to the CLI command
instead of fabricating a write; engine verification happens in the
CLI's clean Godot fixture.

## Examples

Runnable example configs live in `scripts/stage-model/examples/`:

- **Prop** (`prop.json`): one rigid model, no library — model-only mixed package (library-binding check n/a).
- **Shared vehicle** (`shared-vehicle.json`): two rigid variants + one `drive` library +
  rigid wheel module with `replacement` candidate (the demo:
  `scripts/stage-model/mixed-demo.mjs`, runnable end-to-end with the
  demo-fixtures car sources).
- **Flexible chain** (`flexible-chain.json`): one skeletal model + skeletal library.
- **Mixed actor** (`mixed-actor.json`): skeletal body + skeletal library + weighted
  sleeve module + rigid tool module. Engine hot-swap requires a real
  `anchorBinding` node name present in the model and a staged
  `replacement` candidate; missing anchor/replacement fails
  `hot_swap.ok` and blocks verification (probe attaches old module,
  removes it, attaches replacement under the same anchor, verifies
  old gone/new present — no node-path repair).

Second-author demo (clean project → variant → verify → hot-swap →
corrupt-library negative):

```bash
node scripts/stage-model/mixed-demo.mjs
LOWPOLY_MIXED_E2E=1 npx vitest run scripts/stage-model/mixed.test.mjs
```

## Limitations, fallbacks, migration

- Skeletal modules export as standalone skeletal model-only GLBs;
  weighted-module slot contracts ride in the manifest (`slotId` /
  `anchorBinding`), engine attachment is by stable anchor **name**.
- O1 consolidation is opt-in (`consolidateRigid`) and refused for
  skeletal artifacts. O2 LOD is included only when an entry is
  explicitly `qualified:true`; otherwise it is listed in
  `report.excluded` and never alters defaults.
- GPU probed only via optional `gpuHost` config; headless engine
  pass is the stronger evidence and is recorded as such.
- Fallback when shared-library pairing is unverified: ship the
  bundled skeletal model (`model-with-animations`) per artifact.
- Migration: rigid-only users stay on `--family` (receipt v2);
  mixed packages are additive (`mixed-family` receipt v3 shape).
