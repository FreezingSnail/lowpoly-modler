# D7 Unreal cinematic import probe

Disposable probe for bead `lowpoly-modler-5pss.6.7` (epic `lowpoly-modler-5pss.6`).
It pairs a pinned Unreal Editor Utility Python template with a pure Node runner
and exact host detection. **No Unreal playback is claimed without an actual
editor report.**

## Files

| File | Role |
| --- | --- |
| `detect.mjs` | Exact Unreal host detection (env pins, PATH, install roots, Spotlight, version/build file, Python plugin, Interchange/GLTFImporter pin) |
| `contract.mjs` | Pure sidecar → Unreal Sequencer binding contract: m→cm ×100, RHS→LHS reflection, cuts, events, duplicate instances, unit ledger, comparison with honest `contract-only` / `host` separation |
| `fixture.mjs` | Synthetic glTF 2.0 GLB + landed D1–D4-shaped sidecars, native reference samples and +4 s retimed variant |
| `ue_probe_template.py` | Unreal Editor Utility Python script template (disposable `/Game/UnrealProbe`, pinned Interchange/AssetImportTask path; Sequencer/actor readback only, no reference echo) |
| `runner.mjs` | Node CLI orchestrator, disposable `.uproject`, evidence writer |
| `*.test.mjs` | Focused contract, fixture, detection, runner and landed-schema parity tests |

## Run

```bash
node scripts/unreal-probe/runner.mjs \
  --out /path/to/disposable/evidence \
  [--editor /path/to/UnrealEditor-Cmd] \
  [--import-path interchange-gltf|legacy-gltf-asset-import-task] \
  [--keep]
```

The runner writes `fixture/`, `probe-spec.json` and one of
`unavailable-evidence.json`, `probe-evidence.json` or `error-evidence.json`.

Exit codes:

| Code | Meaning |
| --- | --- |
| `0` | Real Unreal host detected **and** clean import, +4 s reimport, Sequencer reconstruction, duplicate-instance identity and no source mutation all passed |
| `1` | Real host detected, measured pose/event expectation failed OR required measurements/readback incomplete (`hostVerified: false`) |
| `2` | `UNAVAILABLE` — no editor binary found; exact detection recorded, playback UNVERIFIED |
| `3` | Real host detected but probe execution / version / report incomplete |

When a host is present, the runner creates `disposable/UnrealProbe.uproject`
(PythonScriptPlugin + Interchange enabled) and invokes:

```text
<UnrealEditor-Cmd> <disposable.uproject> \
  -ExecutePythonScript=scripts/unreal-probe/ue_probe_template.py \
  -unattended -nop4 -nosplash -NullRHI -stdout -FullStdOutLogOutput \
  -AbsLog=<outDir>/unreal-editor.log
```

with `UNREAL_PROBE_SPEC`, `UNREAL_PROBE_REPORT` and `UNREAL_PROBE_KEEP` set in
the environment. The template writes only to `/Game/UnrealProbe/{Original,Retimed}`
inside the disposable project and deletes that folder at the end unless
`UNREAL_PROBE_KEEP=1`.

The template emits `source: 'host'` / `hostVerified: true` only when every
sample is observed from the editor world with position, aim and framing
actually measured, and every Sequencer cut/event key and duplicate-instance
asset/binding is confirmed by readback. `-NullRHI` has no viewport, so a
`-NullRHI` run emits a `framing-measurement` exclusion and cannot PASS; run
with a real viewport for framing evidence.

## Candidate Unreal conventions (unverified until host measurement)

- **Units**: glTF metres → Unreal centimetres (`×100`; 1 uu = 1 cm).
- **Handedness**: `(x, y, z)_gltf → (-z, x, y)_ue` (determinant `-1`, RHS→LHS).
  glTF +X right → UE +Y right; +Y up → +Z up; +Z toward viewer → -X backward;
  glTF camera forward -Z → UE camera forward +X.
- **Axis calibration**: the fixture includes a 1 m reference cube and an
  asymmetric XYZ marker at `(1, 2, 3)` m so `measureAxisConvention()` can
  replace the candidate with the importer's measured linear map on a real host.
- **FOV**: source sidecar FOV is vertical degrees; Unreal
  `CameraComponent.FieldOfView` is horizontal by default — candidate
  `hFOV = 2*atan(tan(vFOV/2)*aspect)`, unverified.
- **Lights**: cone half-angles in degrees, range in cm (`×100`), renderer-relative
  intensity `×K_cd`/`K_lux` left `calibrationStatus: 'unverified'`.
- **Cuts and events**: D3 `cameraSelection.spans` → `MovieSceneCameraCutTrack`
  sections; D2 `events[]` → ordered event keys by `(outputFrame, boundaryOrder,
  eventId)` with half-open ownership and one terminal hold.
- **Exclusions**: rectangular area emitters are never downgraded to point
  lights; orthographic cameras are never converted to perspective; omitted
  effects are reported explicitly; runtime game handlers own event payloads.

## Tests

```bash
npx vitest run scripts/unreal-probe
python3 -m py_compile scripts/unreal-probe/ue_probe_template.py
```

Host availability cannot be inferred from these tests. On this machine the
detector reports `UNAVAILABLE` (exit 2); see
`docs/planning/2026-12-24-cinematics/evidence/6.7.md`.
