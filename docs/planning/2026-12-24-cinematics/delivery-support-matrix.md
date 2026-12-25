# Tested engine support matrix and repeatable delivery guide

Bead `lowpoly-modler-5pss.6.8` (epic `lowpoly-modler-5pss.6`) · 24 December 2026 ·
Design basis: [delivery.md](delivery.md) (package/decision rules and I0 probe
protocol). Consolidates landed D1–D4 portable planners and D5–D7 target probes.

**Honesty rule.** `TESTED` means an actual engine host imported, replayed and
reimported a package and produced measured samples. `UNAVAILABLE` means no
host ran; contract tests, glTF validators and pure planners are **not** engine
playback. A sidecar is data until a tested adapter consumes it. No engine
binary is guessed, no `.prefab`/`.tscn`/`.uasset` is fabricated, and no
renderer-relative intensity constant is invented (`calibrationStatus:
'unverified'` in every D3 profile).

## Version pins

All values below are observed or declared in the cited evidence; candidate
pins on unavailable hosts are labelled as such and are not measured versions.

| Component | Version / pin | Status | Evidence |
| --- | --- | --- | --- |
| Godot Editor + importer (host) | `4.7.2.stable.official.ed1daf0bf`, engine hash `ed1daf0bf001b61586d9930840f2f1394092c079` | measured on host | `evidence/6.5.md` |
| Godot cinematic adapter | `godot-cinematic-adapter@1`, `contract v1` (GDScript `ADAPTER_VERSION` same) | tested with host | `evidence/6.5.md` |
| Godot render pipeline | `gl_compatibility` project setting, `--headless` `SceneTree` | partial (no GPU pixels) | `evidence/6.5.md` |
| Unity Editor (candidate) | `2022.3.67f2` LTS | candidate pin, unmeasured | `evidence/6.6.md` |
| Unity glTF importer (candidate) | `com.unity.cloud.gltfast@6.18.0` (`GLTFast.GltfImport`) | candidate pin, unmeasured | `evidence/6.6.md` |
| Unity cinematic probe | `modler-unity-probe@1` (`Assets/Editor/ModlerCinematicProbe.cs`) | implemented, uncompiled | `evidence/6.6.md` |
| Unreal probe tooling | `unreal-probe-runner@1`, `unreal-probe-detect@1`, `unreal-probe-contract@1`, `unreal-probe-fixture@1`, `ue_probe_template.py@1` | contract-only, no host | `evidence/6.7.md` |
| Unreal Editor / Interchange / Python plugin | `null` (no host observed) | unavailable | `evidence/6.7.md` |
| D1 manifest planner | `cinematic-delivery-manifest@1`, `schema v1` | pure planner | `evidence/6.1.md`, `src/export/cinematicDeliveryManifest.ts` |
| D2 runtime bake planner | `runtime-sequence-bake@1`, `schema v1` | pure planner | `evidence/6.2.md`, `src/export/runtimeSequenceBake.ts` |
| D3 shot camera/light planner | `shot-camera-light-export@1`, `schema v1` | pure planner | `evidence/6.3.md`, `src/export/shotCameraLightExport.ts` |
| D4 prefab family planner | `prefab-family-delivery@1`, `schema v1` | pure planner | `evidence/6.4.md`, `src/export/prefabFamilyDelivery.ts` |
| glTF structural validator | `2.0.0-dev.3.10` (pinned in `package-lock.json`, devDependency `^2.0.0-dev.3.10` in `package.json`) | lockfile-pinned only; no version-stamped snapshot in 6.x evidence | `package.json`, `package-lock.json` |
| Art profiles / native-only lighting | `ART_PROFILE_LIBRARY_VERSION = 1` | CPU/resolve only | `evidence/3.11.md`, `src/viewport/artProfiles.ts`, `src/export/lightingLimitations.ts` |

## Per-target engine support

| Target | Status | Version pins | Host / adapter | Evidence | Known differences |
| --- | --- | --- | --- | --- | --- |
| Godot 4.7.2 | TESTED | `4.7.2.stable.official.ed1daf0bf`, `ed1daf0bf001b61586d9930840f2f1394092c079`, `godot-cinematic-adapter@1`, `contract v1` | `/Applications/Godot.app/Contents/MacOS/Godot` (`macos-app-bundle`); `--headless --editor --import` + `--headless --script cinematic-probe.gd`; `SceneTree`, `gl_compatibility` | `evidence/6.5.md` | Headless SceneTree import/replay/reimport and D2/D3/D4 adapter reconstruction only. Imported GLB `AnimationPlayer` quantizes keyframe times relative to D2 adaptive schedule: max local position `0.0166667 m` (clean) / `0.0057735 m` (retimed), max rotation `0.8318038°`, scale `5.96e-8`; recorded tolerance `0.02 m`, `1.0°`, `1e-4` (exceeds stricter D2 `1e-4 m` / `0.1°`). `K_intensity = 1` candidate preserves source linear energy, **not** photometric equality. GPU pixels, `K` calibration, area/rectangular emitters and shader/bloom/dither/fog effects are UNAVAILABLE. Skinned rigs and Unity/Unreal hosts not probed. |
| Unity 2022.3.67f2 + glTFast 6.18.0 | UNAVAILABLE | `2022.3.67f2`, `com.unity.cloud.gltfast@6.18.0`, `modler-unity-probe@1` | none; no editor, license, or C# compiler (`dotnet`, `mcs`, `csc`, `mono` all missing) | `evidence/6.6.md` | Contract tests only (`10 passed`, plus 62 across D1–D4 suites). No clean import, no 4 s reimport, no measured editor/importer/render-pipeline version, no sample errors, no observed unsupported capability. Candidate conventions: `(x,y,z)->(x,y,-z)`, quaternion `(-x,-y,z,w)`, camera -Z -> +Z, spot full angle = 2× source half-angle. `-nographics` cannot measure rendered framing (`framingPixelErrorStatus = "UNAVAILABLE"`). `K_unity` uncalibrated. C# prober template is uncompiled; repaired structurally, not by a host compile. |
| Unreal (candidate Interchange glTF) | UNAVAILABLE | `unreal-probe-runner@1`, `unreal-probe-detect@1`, `unreal-probe-contract@1`, `unreal-probe-fixture@1`, `ue_probe_template.py@1` | none; no `UnrealEditor-Cmd`, no engine root, no Python plugin, no render pipeline | `evidence/6.7.md` | Contract-only (`28 passed`; `hostVerified: false`, `comparison.status: 'UNVERIFIED'`). No clean import, reimport, Sequencer binding readback, pose/aim/framing or timing errors, material/lighting calibration or duplicate-instance identity observed. Candidate conventions unverified: metres -> centimetres (`×100`), `(x,y,z)_gltf -> (-z,x,y)_ue`, horizontal FOV `2*atan(tan(vFOV/2)*aspect)`, `K_cd`/`K_lux` symbolic. `-NullRHI` has no viewport projection, so `framing-measurement` exclusion is mandatory and a PASS is impossible without a real editor viewport. Area lights, glow post pass and sidecar camera/events remain unconstructed until a host adapter runs. |

**Status promotion rules.** Godot is `TESTED` for the scope in `evidence/6.5.md`
only. Unity stays `UNAVAILABLE` until `node scripts/unity-probe/unity-probe-runner.mjs
--out <report.json>` produces actual editor/importer/render-pipeline versions,
observed imported transforms/materials/lights, clean + 4 s reimport sample errors
and explicit unsupported capabilities (`evidence/6.6.md`). Unreal stays
`UNAVAILABLE` until a `status: PASS`, `hostVerified: true`, `exitCode: 0`
`probe-evidence.json` has non-null `measured.editorVersion` and
`measured.importerPath`, passing Original and Retimed comparisons, confirmed
duplicate-instance sharing and `sourceUnchanged: true` (`evidence/6.7.md`).

## Portable and contract-only evidence (not playback)

| Evidence kind | Scope | Version pins | Evidence | What it proves / does not prove |
| --- | --- | --- | --- | --- |
| glTF structural validator | `gltf-validator@2.0.0-dev.3.10` (version pinned in `package-lock.json`/`package.json`; no version-stamped validator snapshot exists in 6.x evidence — 6.1–6.7 record planner/parse-back checks, not a validator run version), plus D1/D3/D4 parse-back and canonical JSON checks | `2.0.0-dev.3.10`, `schema v1` | `package.json`, `package-lock.json`, `evidence/6.1.md`, `evidence/6.3.md`, `evidence/6.4.md` | Proves file structure, units, references, cone/range conversions, `-Z` camera direction and sidecar schema validity. Proves **nothing** about engine import, playback, framing pixels or shader output. |
| D1 manifest + preflight | `planCinematicDelivery`, `assertCinematicDeliveryReady`, 24-feature ledger, source fingerprint, `losses[]` | `cinematic-delivery-manifest@1`, `schema v1` | `evidence/6.1.md`, `src/export/cinematicDeliveryManifest.ts` | Required omissions block before writes; repeated editor/MCP plans agree; legacy exports byte-identical. `playbackVerified: false`. |
| D2 TRS/event bake | `planRuntimeSequenceBake`, `replayRuntimeBakeEvents`, adaptive error-bounded TRS, half-open events/cuts | `runtime-sequence-bake@1` | `evidence/6.2.md`, `src/export/runtimeSequenceBake.ts` | Pure native-vs-bake parity (parented rigid <= `1e-6 m` / `0.000039°`, skinned `0 m`, 24/60 fps, reverse/repeat/terminal hold). Not an engine sample. |
| D3 shot camera/light sidecars | `planShotCameraLightExport`, `validateShotCameraLightExport`, `lightingLimitations.ts` verbatim pairing | `shot-camera-light-export@1`, `schema v1` | `evidence/6.3.md`, `src/export/shotCameraLightExport.ts`, `src/export/lightingLimitations.ts` | Parse-back aim/FOV/eye/focus/emissive/opacity/light parity (`0` measured error at rounded precision), explicit `unsupportedLights` with `downgradedToPoint: false`, no silent loss. Not host playback. |
| D4 prefab family + budgets | `planPrefabFamilyDelivery`, shared asset, sockets/clips, LOD qualification, estimated vs measured split | `prefab-family-delivery@1`, `schema v1` | `evidence/6.4.md`, `src/export/prefabFamilyDelivery.ts` | Two instances share `prefab:<familyId>` with clip/socket identity; unqualified LOD excluded; `sourcesMutated: false`, `previousOutputsIntact: true`, cancellation safe. No `.prefab`/`.tscn`/`.uasset` emitted; runtime draw calls `null` without a host map. |
| R11 art profiles / native-only lighting | `ART_PROFILE_LIBRARY_VERSION=1`, `summarizeNativeOnlyLightingEffects`, CPU/headless cost harness | `ART_PROFILE_LIBRARY_VERSION = 1` | `evidence/3.11.md`, `evidence/3.23.md`, `evidence/3.26.md`, `evidence/3.29.md`, `src/viewport/artProfiles.ts`, `src/export/lightingLimitations.ts` | Resolve-level diagnostics and CPU mirror percentiles. Code-side half-res particle depth FBO (`3.23`), AO depth/normal targets (`3.26`) and sky background pass (`3.29`) landed with headless/synthetic parity, but no named desktop/WebGL GPU host ran; GPU shader compile, GPU 720p frame time, particle/AO/sky GPU pixel parity are UNAVAILABLE (`7.7`); `16.7 ms` is target-not-claim. |

## Feature matrix

Result vocabulary (D1 `CinematicFeatureResult`): `exact` (native exporter channel),
`baked` (sampled into TRS/keys), `sidecar` (data needing adapter consumption),
`omitted` (declared visible loss), `error` (required feature unsupported; blocks
before writes). Rows for Unity and Unreal describe **contract expectations**,
not measured host behavior, because both hosts are `UNAVAILABLE`.

| Feature | Profile | Result | Loss / reconstruction | Evidence | Version pins |
| --- | --- | --- | --- | --- | --- |
| Named clips (bundled / library) | `portable-glb` | exact | `models/model.glb` (`model-with-animations`) and eligible `animations/library.glb`; empty clips `omitted-empty`; ineligible library clip blocks `ineligible-library-clip`. | `evidence/6.1.md`, `evidence/6.2.md`, `src/export/cinematicDeliveryManifest.ts` | `cinematic-delivery-manifest@1`, `schema v1` |
| Named clips (bundled / library) | `plain-import-glb` | omitted | Geometry/materials only; named animation not delivered by the plain-import profile. | `evidence/6.1.md`, `src/export/cinematicDeliveryManifest.ts` | `cinematic-delivery-manifest@1`, `schema v1` |
| Named clips (GLB `AnimationPlayer`) | `godot-cinematic-adapter@1` | exact | Clip `Sequence` imported and sought in Godot 4.7.2; GLB keyframe-time quantization deviation `0.0166667 m` / `0.8318038°` vs D2 bake (recorded tolerance `0.02 m`, `1.0°`, `1e-4` scale). | `evidence/6.5.md`, `evidence/6.2.md` | `4.7.2.stable.official.ed1daf0bf`, `godot-cinematic-adapter@1` |
| Named clips / Timeline | `candidate-unity-cinematic` (contract-only) | baked | Expected glTFast `Load` + Timeline/AnimationClip; C# uncompiled, no host import observed; `contractClaim: NONE`. | `evidence/6.6.md` | `2022.3.67f2`, `com.unity.cloud.gltfast@6.18.0`, `modler-unity-probe@1` |
| Named clips / Level Sequence | `candidate-unreal-cinematic` (contract-only) | baked | Expected Interchange glTF + Sequencer possession; `hostVerified: false`, readback unmeasured. | `evidence/6.7.md` | `unreal-probe-runner@1`, `unreal-probe-contract@1` |
| Rigid TRS animation | `portable-glb` | exact | Native rigid GLB pose tracks; `exportGlb` legacy bytes unchanged. | `evidence/6.1.md`, `evidence/6.2.md`, `src/export/cinematicDeliveryManifest.ts`, `src/export/runtimeSequenceBake.ts` | `cinematic-delivery-manifest@1`, `runtime-sequence-bake@1` |
| Rigid TRS animation | `godot-cinematic-adapter@1` | baked | Baked D2 world/local TRS + GLB `AnimationPlayer`; quantized vs adaptive D2 schedule (see named clips). | `evidence/6.5.md`, `evidence/6.2.md` | `4.7.2.stable.official.ed1daf0bf`, `godot-cinematic-adapter@1` |
| Skinned / skeletal rigs | `portable-glb` | exact | Legacy skeletal GLB and `skin-v1` path preserved; D2 vertex parity `0 m` in pure evaluation. | `evidence/6.2.md`, `evidence/6.1.md`, `src/export/runtimeSequenceBake.ts`, `src/export/cinematicDeliveryManifest.ts` | `runtime-sequence-bake@1`, `schema v1` |
| Skinned / skeletal rigs | `godot-cinematic-adapter@1` | omitted | Legacy GLB skeletal path exists but D5 `project-d5-cinematic` fixture is rigid; skinned playback in the cinematic adapter is UNAVAILABLE. | `evidence/6.5.md` | `4.7.2.stable.official.ed1daf0bf`, `godot-cinematic-adapter@1` |
| Camera pose (world TRS) | `portable-glb` | baked | Baked from `sampleShotCameraRig` through parent transforms; local -Z forward, XYZW quaternion. | `evidence/6.2.md`, `evidence/6.3.md`, `src/export/runtimeSequenceBake.ts`, `src/export/shotCameraLightExport.ts` | `runtime-sequence-bake@1`, `shot-camera-light-export@1` |
| Camera pose (world TRS) | `plain-import-glb` | omitted | No camera animation channel in plain GLB import. | `evidence/6.3.md`, `src/export/shotCameraLightExport.ts` | `shot-camera-light-export@1`, `schema v1` |
| Camera pose (world TRS) | `godot-cinematic-adapter@1` | baked | Live `Camera3D` position error <= `2.360e-7 m`, rotation <= `2.415e-6°`, scale `0` (8 clean / 12 retimed checks). | `evidence/6.5.md` | `4.7.2.stable.official.ed1daf0bf`, `godot-cinematic-adapter@1` |
| Camera cuts (half-open spans) | `portable-glb` | sidecar | Explicit `${clipId}:cut:${frame}` IDs and spans in `cinematic/camera-cuts.json`; no GLB cut channel. | `evidence/6.1.md`, `evidence/6.3.md`, `src/export/cinematicDeliveryManifest.ts` | `cinematic-delivery-manifest@1`, `schema v1` |
| Camera cuts (half-open spans) | `plain-import-glb` | omitted | No selection channel; plain import cannot switch shots. | `evidence/6.1.md`, `evidence/6.3.md`, `src/export/cinematicDeliveryManifest.ts` | `cinematic-delivery-manifest@1`, `schema v1` |
| Camera cuts (half-open spans) | `godot-cinematic-adapter@1` | sidecar | `cameraSelection.spans` consumed by adapter; `0` cut-selection failures in 8 clean / 12 retimed samples; retime cut IDs legitimately change (`:cut:12` -> `:cut:108`). | `evidence/6.5.md` | `4.7.2.stable.official.ed1daf0bf`, `godot-cinematic-adapter@1` |
| Camera cuts (half-open spans) | `candidate-unity-cinematic` (contract-only) | sidecar | Expected half-open `ControlPlayableAsset` spans + `SignalEmitter` markers; frame 12 owned by next camera. No host readback. | `evidence/6.6.md` | `2022.3.67f2`, `modler-unity-probe@1` |
| Camera cuts (half-open spans) | `candidate-unreal-cinematic` (contract-only) | sidecar | Expected `MovieSceneCameraCutTrack` sections with possessable `unreal:camera:<id>` bindings. `hostVerified: false`. | `evidence/6.7.md` | `unreal-probe-runner@1`, `unreal-probe-contract@1` |
| Camera lens (FOV / shift / ortho) | `portable-glb` | sidecar | `lens.keys` sidecar; orthographic shots kept verbatim in `orthographicCameras` with `notConvertedToPerspective: true`. | `evidence/6.3.md`, `src/export/shotCameraLightExport.ts` | `shot-camera-light-export@1`, `schema v1` |
| Camera lens (FOV / shift / ortho) | `plain-import-glb` | omitted | No lens animation channel. | `evidence/6.3.md`, `src/export/shotCameraLightExport.ts` | `shot-camera-light-export@1`, `schema v1` |
| Camera lens (FOV / shift / ortho) | `godot-cinematic-adapter@1` | sidecar | `Camera3D.fov` vertical degrees, shift -> `h_offset`/`v_offset`; max FOV error `1.526e-6°` clean / `1.865e-6°` retimed; framing `1.947e-5 px` / `1.441e-5 px`, aim `1.207e-6°`. | `evidence/6.5.md` | `4.7.2.stable.official.ed1daf0bf`, `godot-cinematic-adapter@1` |
| Camera lens (FOV / shift / ortho) | `candidate-punctual-channel` (unverified) | exact | glTF lens channel documented without host verification; orthographic cameras never converted. | `evidence/6.3.md`, `src/export/shotCameraLightExport.ts` | `shot-camera-light-export@1`, `schema v1` |
| Punctual lights (point / spot / directional) | `portable-glb`, `plain-import-glb` | omitted | `lightingLimitations.ts` lines: custom ambient/directional, camera-space directional space, N point light(s) are native-only and not exported; recreate in runtime (`KHR_lights_punctual` or engine lights). Required ⇒ `error`. | `evidence/6.1.md`, `evidence/6.3.md`, `src/export/lightingLimitations.ts`, `src/export/cinematicDeliveryManifest.ts`, `src/export/shotCameraLightExport.ts` | `cinematic-delivery-manifest@1`, `shot-camera-light-export@1` |
| Punctual lights (point / spot / directional) | `godot-cinematic-adapter@1` | sidecar | `SpotLight3D.spot_angle = rad_to_deg(outerConeAngleTarget)`, `spot_angle_attenuation = 1 - innerDeg/outerDeg`; `K_intensity = 1` candidate, `calibrationStatus: 'unverified'`; cone error `7.023e-7°`, light aim `5.663e-6°`, range `0 m`, energy `4.768e-8`. No photometric equality claim. | `evidence/6.5.md`, `evidence/6.3.md` | `4.7.2.stable.official.ed1daf0bf`, `godot-cinematic-adapter@1` |
| Punctual lights (point / spot / directional) | `candidate-unity-cinematic` (contract-only) | sidecar | Expected source half-angle `28°` -> Unity full `spotAngleDegrees=56`, metres preserved, observed Unity `Light.range`/`intensity`; `K_unity` uncalibrated; no host measurement. | `evidence/6.6.md` | `2022.3.67f2`, `com.unity.cloud.gltfast@6.18.0`, `modler-unity-probe@1` |
| Punctual lights (point / spot / directional) | `candidate-unreal-cinematic` (contract-only) | sidecar | Expected range `×100` cm, cone degrees, `K_cd`/`K_lux` symbolic; no host measurement or calibration. | `evidence/6.7.md` | `unreal-probe-runner@1`, `unreal-probe-contract@1` |
| Area lights (rectangular emitter) | all profiles incl. `godot-cinematic-adapter@1` | omitted | Always `unsupportedLights` with `downgradedToPoint: false`; never silently reduced to a point. D5 negative control `area-panel` reported in `unsupportedAreaLights`; D3/D1 required area light ⇒ `error` and blocked plan. | `evidence/6.3.md`, `evidence/6.5.md`, `evidence/6.1.md`, `src/export/shotCameraLightExport.ts` | `godot-cinematic-adapter@1`, `shot-camera-light-export@1` |
| Animated emissive / opacity / tint | `portable-glb` | sidecar | `asset.extras.animationPropertyLimitations` records lanes not representable in glTF pose tracks; GLB consumers must recreate them. | `evidence/6.3.md`, `src/export/lightingLimitations.ts`, `src/export/shotCameraLightExport.ts` | `shot-camera-light-export@1`, `schema v1` |
| Animated emissive / opacity / tint | `plain-import-glb` | omitted | Property lanes lost on plain import. | `evidence/6.3.md`, `src/export/shotCameraLightExport.ts` | `shot-camera-light-export@1`, `schema v1` |
| Animated emissive / opacity / tint | `godot-cinematic-adapter@1` | sidecar | `StandardMaterial3D.emission = emissive × emissiveStrength` (linear RGB), `TRANSPARENCY_ALPHA` when `opacity < 1`; emission error `5.888e-8` clean / `1.161e-7` retimed, opacity `2.736e-8`, transparency mode `0` failures. | `evidence/6.5.md`, `evidence/6.3.md` | `4.7.2.stable.official.ed1daf0bf`, `godot-cinematic-adapter@1` |
| Animated emissive / opacity / tint | `candidate-punctual-channel` (unverified) | baked | Material emissive/opacity baked into sidecar channel candidate; unverified on any host. | `evidence/6.3.md`, `src/export/shotCameraLightExport.ts` | `shot-camera-light-export@1`, `schema v1` |
| Fog / dither / glow / tone / particles / contact AO | `portable-glb`, `plain-import-glb` | omitted | Verbatim `lightingLimitations.ts` lines (dithered banding, grain profile, cinematic tone, ordered distance/height fog, local fog volumes/shafts, seeded particles, contact AO, glow bloom, art-profile preset). Required ⇒ `error`. | `evidence/6.1.md`, `evidence/6.3.md`, `src/export/lightingLimitations.ts`, `evidence/3.11.md`, `src/export/cinematicDeliveryManifest.ts`, `src/viewport/artProfiles.ts` | `cinematic-delivery-manifest@1`, `ART_PROFILE_LIBRARY_VERSION = 1` |
| Fog / dither / glow / tone / particles / contact AO | `godot-cinematic-adapter@1` | sidecar | Ordered coverage parameters consumed verbatim in D3 order (`dithered-lighting` -> `cinematic/lighting.json`, `glow-post-pass` -> `cinematic/lighting.json`, `ordered-fog` -> `cinematic/atmosphere.json`, `density: 0.06`, `levels: 4`, `orderedStrength: 0.9`). **GPU shader/bloom/dither/fog rendering is UNAVAILABLE**; data consumption only. | `evidence/6.5.md`, `evidence/6.3.md`, `evidence/3.11.md`, `src/viewport/artProfiles.ts` | `godot-cinematic-adapter@1`, `ART_PROFILE_LIBRARY_VERSION = 1` |
| Fog / dither / glow / tone / particles / contact AO | `candidate-unity-cinematic`, `candidate-unreal-cinematic` (contract-only) | omitted | Declared losses include `glow-post-pass`, ordered fog and renderer dither; no runtime effect reconstruction in probes; sidecar destinations documented only. | `evidence/6.6.md`, `evidence/6.7.md`, `src/export/lightingLimitations.ts` | `modler-unity-probe@1`, `unreal-probe-contract@1` |
| Prefab families / sockets / clip bindings | `portable-glb`, `plain-import-glb` | sidecar | D4 `prefabs/prefab-families.json` and `prefabs/<familyId>.json` are portable manifests, not engine prefabs; `sourcesMutated: false`. | `evidence/6.4.md`, `src/export/prefabFamilyDelivery.ts` | `prefab-family-delivery@1`, `schema v1` |
| Prefab families / sockets / clip bindings | `godot-cinematic-adapter@1` | sidecar | Two `WidgetA`/`WidgetB` instances load ONE `PackedScene` per phase (clean and retimed), 3/3 node maps, 1 socket + 1 clip binding each; reimport changes `PackedScene` id while both roots share it. | `evidence/6.5.md`, `evidence/6.4.md` | `4.7.2.stable.official.ed1daf0bf`, `godot-cinematic-adapter@1` |
| Prefab families / sockets / clip bindings | `candidate-unity-cinematic`, `candidate-unreal-cinematic` (contract-only) | sidecar | Contract checks require `sharedUnityPrefabAsset` / one shared imported static mesh asset with distinct possessable bindings; no host observation. | `evidence/6.6.md`, `evidence/6.7.md` | `modler-unity-probe@1`, `unreal-probe-contract@1` |
| Prefab LOD / draw budgets | all profiles | sidecar | D4 `lod-variant` capability `unsupported` in D1 built-ins; a variant qualifies only with a verified variant document (`lod-breaks-targets` otherwise), unqualified LOD excluded. Estimated triangles/primitives/texture memory are separate from measured counts; measured runtime draw calls `null` without host map; missing measurement on a measured-only budget blocks `budget-unmeasured`. | `evidence/6.4.md`, `evidence/6.1.md`, `src/export/prefabFamilyDelivery.ts`, `src/export/cinematicDeliveryManifest.ts` | `prefab-family-delivery@1`, `cinematic-delivery-manifest@1` |
| Events / markers (half-open, terminal hold) | `portable-glb` | sidecar | Stable `${clipId}:${markerId}` IDs, `(outputFrame, boundaryOrder, eventId)` order, one explicit `terminalHold` at `endFrame`; written to `cinematic/events.json` / `runtime-bake.json`. | `evidence/6.1.md`, `evidence/6.2.md`, `src/export/cinematicDeliveryManifest.ts`, `src/export/runtimeSequenceBake.ts` | `cinematic-delivery-manifest@1`, `runtime-sequence-bake@1` |
| Events / markers (half-open, terminal hold) | `plain-import-glb` | omitted | Plain import carries no marker channel. | `evidence/6.1.md`, `src/export/cinematicDeliveryManifest.ts` | `cinematic-delivery-manifest@1`, `schema v1` |
| Events / markers (half-open, terminal hold) | `godot-cinematic-adapter@1` | sidecar | Half-open event replay and cue order exact: `0` timing/order error in 11 clean / 15 retimed checks; 25 clean / 121 retimed sequential cue dispatches; 8 random seeks each phase. | `evidence/6.5.md`, `evidence/6.2.md`, `src/export/runtimeSequenceBake.ts` | `godot-cinematic-adapter@1`, `runtime-sequence-bake@1` |
| Events / markers (half-open, terminal hold) | `candidate-unity-cinematic` (contract-only) | sidecar | Expected `SignalEmitter` markers in native order with exactly-once boundary ownership; +96-frame retime shift; no host dispatch observed. | `evidence/6.6.md` | `2022.3.67f2`, `modler-unity-probe@1` |
| Events / markers (half-open, terminal hold) | `candidate-unreal-cinematic` (contract-only) | sidecar | Expected `event_track.get_keys()` readback, `readbackOk` and non-null `keyHandle`; unreadable keys fail closed; no host observation. | `evidence/6.7.md` | `unreal-probe-runner@1`, `unreal-probe-contract@1` |

## Measured Godot 4.7.2 replay evidence and known deviations

Reference is derived from D2/D3 sidecars at the engine's exact sample frames;
engine values are read back from live Godot `Camera3D`, `Light3D`,
`StandardMaterial3D` and `AnimationPlayer` objects (`GODOT_CINEMATIC_JSON:`
marker). Framing uses `Camera3D.unproject_position(aimPoint)` at 640×360
against native perspective projection. Provenance: `evidence/6.5.md`.

| Metric | I0 tolerance | Clean max error | Retimed max error | Checks (clean / retimed) |
| --- | --- | --- | --- | --- |
| Framing (output px) | 1 px | `1.947e-5 px` | `1.441e-5 px` | 8 / 12 |
| Camera aim (degrees) | 0.1° | `1.207e-6°` | `1.207e-6°` | 8 / 12 |
| Camera position (m) | `1e-4 m` (D2) | `2.360e-7 m` | `1.726e-7 m` | 8 / 12 |
| Camera rotation (degrees) | 0.1° | `2.415e-6°` | `2.415e-6°` | 8 / 12 |
| Camera scale | `1e-4` | `0` | `0` | 8 / 12 |
| Lens FOV (degrees) | 0.1° | `1.526e-6°` | `1.865e-6°` | 8 / 12 |
| Camera cut selection | exact | `0` failures | `0` failures | 8 / 12 |
| Event timing/order (output samples) | 0.5 | `0` | `0` | 11 / 15 |
| Spot cone half-angle (degrees) | 0.1° | `7.023e-7°` | `7.023e-7°` | 8 / 12 |
| Light aim (degrees) | 0.1° | `5.663e-6°` | `5.791e-6°` | 24 / 36 |
| Light range (m) | `1e-4 m` | `0` | `0` | 16 / 24 |
| Light energy (`K_intensity = 1`) | `1e-4` | `4.768e-8` | `4.768e-8` | 24 / 36 |
| Material emission (linear RGB) | `1e-4` | `5.888e-8` | `1.161e-7` | 8 / 12 |
| Material opacity | `1e-4` | `2.736e-8` | `2.736e-8` | 8 / 12 |
| Material transparency mode | exact | `0` failures | `0` failures | 8 / 12 |
| Imported GLB node TRS vs D2 bake | recorded deviation `0.02 m`, `1.0°`, scale `1e-4` | `0.0166667 m`, `0.8318038°`, scale `5.96e-8` | `0.0057735 m`, `0.8318038°`, scale `5.96e-8` | 16 / 24 |

I0 sampling coverage (`delivery.md` probe protocol): clean `[0, 7, 11, 12,
14, 17, 22, 23]`, cut boundaries `0, 11, 12, 23`, 8 deterministic LCG random
seeks, 25-frame sequential replay (`0..24`, 25 cue dispatches); four-second
retime (+96 frames @24 fps) `[0, 2, 28, 54, 59, 74, 81, 84, 107, 108, 116,
119]`, boundaries `0, 107, 108, 119`, 8 random seeks, 121-frame replay
(`0..120`, 121 cue dispatches). `eventsMatch: true`, `cutsMatch: true` against
the pure `retimeSidecarsBySeconds` shift rule.

## Repeatable delivery recipe

All steps operate on a pinned source document and a disposable output stage.
Never edit the artist document during delivery; never replace the last
successful package after a partial failure.

### 1. Plan (read-only, no writes)

Pin `document` and compute `sourceFingerprint` via `cinematicSourceFingerprint`.
Call `planCinematicDelivery` with the target `CinematicTargetProfile`, named
`sequence` (`{ clipId }` wins; otherwise unique clip name), `requiredFeatures`,
optional `libraryClipIds`, `declaredEffects` (fog/lights not in `ProjectDocument`
yet) and `outputFrameRate`. Review `features[]`, `losses[]`, `issues[]` and
`status` (`ready` / `ready-with-losses` / `blocked`) before any write; call
`assertCinematicDeliveryReady` (throws `CinematicDeliveryBlockedError` when
required features are unsupported). Repeated editor/MCP calls with the same
pinned input return deep-equal plans and identical `planFingerprint`.

For the tested Godot target use `GODOT_CINEMATIC_SHOT_PROFILE` (`d1` =
`PROPOSED_GODOT_CINEMATIC_PROFILE`, `evidenceStatus: 'unverified'` in D1's
built-in table until this matrix binds `evidenceRef: 'evidence/6.5.md'` for the
headless SceneTree scope only).

### 2. Preflight gate (D1 + D2 + D3 + D4)

1. `planRuntimeSequenceBake({ document, sequence, profile: profile.d1,
   outputFrameRate })` → check `parity`, `features[]`, `issues[]`, and
   `replayRuntimeBakeEvents` order / `spanPartitionOk` / `cutOwnershipOk`;
   call `assertRuntimeBakeReady`.
2. `planShotCameraLightExport({ document, profile, sequence, bake,
   sourceFingerprint })` → requires `assertShotCameraLightExportReady`; the
   planner JSON-round-trips and calls `validateShotCameraLightExport` on every
   run (units, targets, cone angles, `-Z` direction, eye/focus parity,
   sampled aim/FOV/emissive/opacity/light parity, verbatim
   `summarizeNativeOnlyLightingEffects` pairing).
3. `planPrefabFamilyDelivery({ document, families, deriveShotsFromClipId })`
   → call `assertPrefabFamilyDeliveryReady`; verify `integrity.writesAttempted:
   false`, `sourcesMutated: false`, `previousOutputsIntact: true`, and that all
   selected LOD variants are `qualified`.
4. `exportProjectGlb(document, { mode: 'model-with-animations', profile:
   'rigid' })` (or `skeletal` via the legacy path) from the **same pinned
   source**, into the disposable stage.

Cancel via `signal.aborted` / `shouldCancel()` returns `status: 'cancelled'` with
no writes. Required omissions block here before any package is written.

### 3. D2/D3 sidecar emission (atomic stage write)

Write the unit only after all four gates pass. These are the **landed package
destinations** (D1 `planCinematicDelivery` artifacts, D2
`RUNTIME_BAKE_SIDECAR_DESTINATION`, D3 `SHOT_CAMERA_LIGHT_DESTINATIONS`, D4
`planPrefabFamilyDelivery` artifacts and `exportGlb`):

| Destination | Producer |
| --- | --- |
| `cinematic-manifest.json` | D1 plan header, `sequence`, `events`, `cuts`, `features`, `evidence` |
| `cinematic/runtime-bake.json` | `toRuntimeBakeSidecar(bake)` (D2) |
| `cinematic/shot-camera-light.json` | `toShotCameraLightSidecar(d3Plan)` (D3 bundle) |
| `cinematic/camera-cuts.json`, `cinematic/lighting.json`, `cinematic/atmosphere.json` | `toShotCameraLightSidecars(d3Plan)` (D3 split, when atmosphere data present) |
| `prefabs/prefab-families.json`, `prefabs/<familyId>.json` | D4 manifest (`engineBinaryGuessed: false`) |
| `models/model.glb` (and optional `animations/library.glb`) | legacy `exportGlb` / `familyDelivery` paths |

### 3a. Exact landed-package → Godot adapter stage translation

The landed package layout above is **not** the layout loaded by
`godot-cinematic-adapter@1`. `GODOT_ADAPTER_GD.load_sidecars()` reads exactly
`res://cinematic/manifest.json`, `res://cinematic/runtime-bake.json`,
`res://cinematic/shot-camera-light.json` and `res://cinematic/prefab-family.json`,
and `cinematic-probe.gd` loads `res://fixture.glb`. Translate into the adapter
stage before invoking any Godot command:

| Landed destination | Adapter stage file | Translation |
| --- | --- | --- |
| `cinematic-manifest.json` | `cinematic/manifest.json` | Project D1 plan to `{ schemaVersion: 1, kind: 'cinematic-delivery-manifest', header, sequence, events, cuts, features, evidence }` (retaining `evidence.planFingerprint`, `evidence.sourceFingerprint` and `header.source.fingerprint`). `EXPECTED_SIDECAR_CONTRACT.d1` also accepts `cinematic-delivery-plan`; GDScript `load_sidecars` checks `schemaVersion === 1` and `kind`. |
| `cinematic/runtime-bake.json` | `cinematic/runtime-bake.json` | Copy `toRuntimeBakeSidecar(bake)` verbatim (`schemaVersion: 1`, `kind: 'runtime-sequence-bake-sidecar'`, `destination`, `header`, `sequence`, `clips`, `events`, `cuts`, `features`, `parity`, `evidence`). `parseCinematicSidecars` consumes `events` and `cuts` from this file. |
| `cinematic/camera-cuts.json`, `cinematic/lighting.json`, `cinematic/atmosphere.json` | `cinematic/shot-camera-light.json` | Write `toShotCameraLightSidecar(d3Plan)` (`schemaVersion: 1`, `kind: 'shot-camera-light-sidecar'`) as the consolidated bundle. If only the three D1-aligned split payloads are staged, merge them under shared `schemaVersion`, `header` (`d1PlanFingerprint`, `d2PlanFingerprint`, `conventions`) and `evidence`, set `kind: 'shot-camera-light-sidecar'`, and concatenate `cameras`, `orthographicCameras`, `cameraSelection`, `lens`, `cuts`, `lights`, `unsupportedLights`, `materials`, `atmosphere`, `nativeOnlyLighting`, `lightingSummary` and union `effects` in canonical D3 order; split payload kinds (`shot-camera-light-camera-cuts`, `-lighting`, `-atmosphere`) are rejected by `EXPECTED_SIDECAR_CONTRACT.d3`. |
| `prefabs/prefab-families.json`, `prefabs/<familyId>.json` | `cinematic/prefab-family.json` | Stage the D4 plan projected to `{ schemaVersion: 1, ...d4Plan, kind: 'prefab-family-delivery-plan' }` so top-level `families` and `instances` arrays are present (required by `parseCinematicSidecars`). The index + per-family manifests alone do not carry the full `instances` array and are not accepted verbatim as `cinematic/prefab-family.json`. |
| `models/model.glb` | `fixture.glb` | Copy GLB bytes verbatim. `cinematic-probe.gd` calls `load("res://fixture.glb")` and `verify_instance_reuse(..., "res://fixture.glb", d4, viewport)`. |

`parseCinematicSidecars` enforces `schemaVersion: 1` and the four `kind`
contracts above, one shared `sourceFingerprint` across D1–D4,
`d3.header.d1PlanFingerprint === d1.evidence.planFingerprint`,
`d3.header.d2PlanFingerprint === d2.evidence.planFingerprint`, array presence
for `d2.events`/`d2.cuts`/`d3.cameras`/`d3.lights`/`d3.materials`/
`d3.atmosphere`/`d4.instances`, and `downgradedToPoint: false` for every
rectangular area light. Any translation mismatch fails closed before import.

`buildSyntheticFixture` in `scripts/godot-roundtrip/cinematic-adapter.mjs` is
the worked reference for this exact four-file `sidecars` shape plus `glb`,
constructed from landed planners and `exportProjectGlb`; `stageSidecars` writes
those five files into its temporary stage.

### 4. Godot adapter probe invocation (exact command)

**CLI boundary:** `scripts/godot-roundtrip/cinematic-adapter.mjs` reproduces the
**synthetic fixture** unless a stage is injected programmatically — it has
**no `--fixture` option** (only `--godot`, `--out`, `--keep`, `--help`). Its CLI
always calls `buildSyntheticFixture()` (and `buildSyntheticFixture({
retimeSeconds: 4 })` for the reimport phase) and writes its own temporary stage
via `stageSidecars`, removing it unless `--keep` is passed.

Reproduce the tested synthetic probe (`evidence/6.5.md`):

```bash
node --import tsx scripts/godot-roundtrip/cinematic-adapter.mjs --out <report.json>
# optional explicit host / keep disposable stage:
node --import tsx scripts/godot-roundtrip/cinematic-adapter.mjs \
  --godot /Applications/Godot.app/Contents/MacOS/Godot --keep --out <report.json>
# contract tests (no host needed):
npx vitest run scripts/godot-roundtrip/cinematic-adapter.test.mjs
```

To probe a **real landed package**, inject the translated stage instead of the
CLI's synthetic fixture:

1. Library injection: call `runCinematicAdapter({}, { fixture: translatedClean,
   retimedFixture: translatedRetime })` imported from
   `scripts/godot-roundtrip/cinematic-adapter.mjs`, where each fixture supplies
   `{ glb, sidecars: { d1, d2, d3, d4 } }` in the §3a shape. The adapter writes
   `project.godot`, `cinematic-adapter.gd` and `cinematic-probe.gd` into the
   stage alongside the translated files and runs all four phases with host
   comparison.
2. Manual stage injection: use a `--keep` CLI run to obtain
   `project.godot`, `cinematic-adapter.gd` and `cinematic-probe.gd`, replace the
   five synthetic stage files with the §3a translated clean package, then run
   the four Godot commands below; overwrite the same stage with the translated
   +4 s retimed package before the reimport pair.

Host discovery probes `which godot`, `which godot4`, `printenv GODOT_BIN`, then
`/Applications/Godot.app/Contents/MacOS/Godot --version`. With no binary the
report is `status: "UNAVAILABLE"`, `ok: false`, with `versionCommand` and an
explicit unavailable-item list — never a playback claim.

The adapter executes four commands, all exited 0 on Godot
`4.7.2.stable.official.ed1daf0bf` (synthetic fixture run):

```bash
<GODOT> --headless --editor --import --path <stage>
<GODOT> --headless --path <stage> --script cinematic-probe.gd
# after writing 4s-retimed sidecars AND 4s-retimed GLB into the same stage:
<GODOT> --headless --editor --import --path <stage>
<GODOT> --headless --path <stage> --script cinematic-probe.gd
```

Retiming is a +4 s lead-in hold = +96 output frames at 24 fps, with D1–D4
replanned from the retimed source and the GLB re-exported. Cut IDs encode their
source frame, so compare `(outputFrame, cameraId)` rather than raw cut ID.

### 5. Compare against native reference

`evaluatePhase` compares live engine readback against `buildNativeReference`
from D2/D3 sidecars using the I0 tolerances in the measured table above:
first/last sample of every cut, 8 deterministic random seeks, sequential replay
and event cue order, plus the +96-frame retime parity rule. Camera cut selection,
event timing/order, transparency mode and light range must match exactly / within
`1e-4`; framing target is 1 output px, aim 0.1°, quantized event timing 0.5
output samples. Imported GLB node TRS is evaluated against the **recorded**
Godot deviation (`0.02 m`, `1.0°`, scale `1e-4`), not the stricter D2 bake
bounds; if a future host tightens or widens quantization, update
`CINEMATIC_TOLERANCES` and publish a new host-version-pinned report.

### 6. Unity / Unreal probe invocation when a licensed host exists

```bash
# Unity (candidate pin 2022.3.67f2 + com.unity.cloud.gltfast@6.18.0; host UNAVAILABLE here)
node scripts/unity-probe/unity-probe-runner.mjs \
  [--unity <editor>] [--fixture <dir>] [--out <report.json>] [--stage <dir>] [--keep] [--retime-seconds 4]
# staged batch-mode argv:
# <UnityEditor> -batchmode -quit -nographics -projectPath <stage>
#   -executeMethod ModlerCinematicProbe.RunFromCommandLine
#   -modlerProbeConfig <stage>/Assets/ModlerProbe/config-clean.json
#   -modlerProbeReport <stage>/Assets/ModlerProbe/report-clean.json
#   -logFile <stage>/Assets/ModlerProbe/unity-clean.log
# reimport pass: config-reimport.json / report-reimport.json / unity-reimport.log,
# mode "reimport" and AssetDatabase.ImportAsset(..., ImportAssetOptions.ForceUpdate)

# Unreal (host UNAVAILABLE here; -NullRHI cannot PASS framing measurement)
node scripts/unreal-probe/runner.mjs --out <disposable-dir> --editor <UnrealEditor-Cmd>
# staged invocation:
# <UnrealEditor-Cmd> <disposable.uproject> -ExecutePythonScript=ue_probe_template.py
#   -unattended -nop4 -nosplash -NullRHI -stdout -FullStdOutLogOutput -AbsLog=<out>/unreal-editor.log
```

Contract-only suites (`npx vitest run scripts/unity-probe/contract.test.mjs`,
`npx vitest run scripts/unreal-probe`) run without hosts and must never be
reported as playback.

### 7. Rebuild, recover, and roll back without source mutation

- **Rebuild:** re-run steps 1–5 from the pinned source into a fresh disposable
  stage; recompute `planFingerprint` and `sourceFingerprint` and compare with
  the previous successful package. A four-second retime must be replanned D1–D4
  and re-exported as a complete GLB + sidecar unit, not patched onto old bytes.
- **Integrity:** D4 `integrity.writesAttempted: false`, `sourcesMutated: false`,
  `previousOutputIds` echoed sorted; D7 fixture keeps `model.glb` and
  `retimed/model.glb` SHA-256 identical and hashes the fixture tree before/after
  import. Keep the previous successful package until the new one passes every
  gate; on any failure discard the stage and leave the previous output intact.
- **Rollback:** disable the failing opt-in capability via host capability
  discovery; authored document fields remain untouched. `assert…Ready` throws
  before writes for required omissions, budget failures, stale pins, cycle/shear
  errors and cancelled plans.

| Unsupported combination | Recovery |
| --- | --- |
| Required area / rectangular light (`area-lights`) | No profile supports it; remove the requirement, author a punctual emitter explicitly, or accept a visible `error` block. Never enable `downgradedToPoint: true`. |
| Required fog / dither / glow / tone under `plain-import-glb` or `portable-glb` | Switch to `GODOT_CINEMATIC_SHOT_PROFILE` + `godot-cinematic-adapter@1` for sidecar-order coverage (no GPU shader claim), or relax to optional with visible `losses[]` and recreate effects in the runtime renderer. |
| Required punctual lights under plain GLB | Use `GODOT_CINEMATIC_SHOT_PROFILE` (`sidecar`, `K_intensity` candidate) or `PUNCTUAL_CHANNEL_SHOT_PROFILE` (`exact` data-only, calibration needed); calibrate `K` against native reference before claiming photometric parity. |
| `parent-shear`, `CONSTRAINT_CYCLE`, `group-parent-cycle`, `key-budget-exceeded` | D2 reports `nodeId` + `constraintId`; fix the authored constraint/parent or raise the key budget and replan. Mid-clip shear is diagnosed, not only frame 0. |
| Unqualified or target-breaking LOD variant | Supply a verified variant document (`verification.ok`, whole-document node/parent, socket, clip, camera and material parity), or exclude the LOD and select `lod0`. |
| `budget-exceeded` / `budget-unmeasured` | Reduce instances/triangles/texture memory or supply host-measured draw-call/texture-byte maps; never substitute estimates for a measured-only budget. |
| Stale `sourceFingerprint` / mismatched D1–D2–D3 plan fingerprints | Re-inspect the current revision and replan all stages from one pinned document; never replay previous IDs. |
| Missing Godot / Unity / Unreal host | Record `UNAVAILABLE` with exact detection commands; run contract tests only. Do not promote a profile to `tested` without a host report. |
| Unity `-nographics` or Unreal `-NullRHI` framing gap | Requires a real editor/render viewport for framing measurement; the probe fails closed with `framingPixelErrorStatus: "UNAVAILABLE"` / `framing-measurement` exclusion and refuses `PASS`. |

## Explicitly unavailable tests (no false claims)

- **Godot GPU pixels, shader effects, bloom, dither and ordered fog rendering:**
  `--headless` `SceneTree` measures live object properties only; rendering
  pipeline version is unpinned and no lit frame is compared to the native
  WebGL renderer (`evidence/6.5.md`).
- **Godot renderer-relative intensity calibration:** `K_intensity` symbolic in
  D3; `K_intensity = 1` is a candidate preserving source linear intensity, not
  calibrated photometric equality (`evidence/6.5.md`, `evidence/6.3.md`).
- **Godot area/rectangular emitters and cinematic skinned-rig playback:**
  `area-panel` negative control only; D5 fixture is rigid (`evidence/6.5.md`).
- **Unity import, reimport, host versions, sample errors, C# compilation and
  license:** no licensed host or C# compiler on this machine; runner exits `2`
  with `status: "UNAVAILABLE"`, `ranImport: false`, `ranReimport: false`,
  `contractClaim: "NONE (host did not run; pinned importer contract tests only)"`
  (`evidence/6.6.md`).
- **Unreal import, reimport, Sequencer binding readback, pose/timing/aim/framing
  errors, importer path, plugin versions and duplicate-instance identity:**
  no editor binary; `hostVerified: false`, `comparison.status: 'UNVERIFIED'`,
  `-NullRHI` excludes viewport framing so PASS is impossible (`evidence/6.7.md`).
- **GPU shader compile, GPU frame time @1280×720, particle depth, contact-AO
  GPU and sky pass pixels:** UNAVAILABLE. Code-side half-res particle opaque
  depth FBO (`3.23`), AO depth/normal targets (`3.26`) and `orderedFogBackground`
  sky pass (`3.29`) landed with headless/synthetic parity, but their GL targets
  and shaders were never exercised on a live desktop/WebGL host; CPU mirror
  percentiles only and `16.7 ms` is target-not-claim (`evidence/3.11.md`,
  `evidence/3.23.md`, `evidence/3.26.md`, `evidence/3.29.md`, `evidence/7.7.md`).

## Validation of this matrix

```bash
node scripts/delivery-check/check-support-matrix.mjs
npx vitest run scripts/delivery-check/check-support-matrix.test.mjs
```

The checker verifies that every engine and feature matrix row cites existing
evidence files, that every version pin appears in the cited evidence/source
files, that feature results stay in the D1 vocabulary, and that no `TESTED` row
lacks a host report while `UNAVAILABLE` rows keep honest host detection. Full
consolidated record: `evidence/6.8.md`.
