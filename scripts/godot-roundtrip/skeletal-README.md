# S0 skeletal library qualification (`lowpoly-modler-g833.6`)

Isolated diagnostic — **not** wired into `main.mjs`/`pipeline.ts` (R2 owns
the launcher; coordinator integrates after R2). No shipping-writer changes.

## Run

```bash
# fast unit tests (fake Godot runner + fake/real Khronos validator on bytes)
npx vitest run scripts/godot-roundtrip/skeletal-library.test.mjs

# real Godot 4.7.2 e2e (opt-in in vitest, or standalone CLI)
LOWPOLY_SKELETAL_E2E=1 npx vitest run scripts/godot-roundtrip/skeletal-library.test.mjs
node scripts/godot-roundtrip/skeletal-library-main.mjs --out report.json [--godot <path>] [--keep]
```

Standalone CLI exits `0` only when the skin-declared profile is approved,
`1` when qualification fails (fallback = bundled), `3` on Godot failure.
Godot discovery: `--godot` > `$GODOT_BIN` > `/Applications/Godot.app/Contents/MacOS/Godot` > PATH.

## Experiment

Two-joint bend: `arm` at origin, child `elbow` at `+1Y`; triangle
(−0.1,0,0),(0.1,0,0),(0,2,0), bottom verts bound joint0, tip bound joint1;
inverse binds identity and `(0,−1,0)`. Clip `Bend`: elbow rotation
identity → +90° about Z over 1 s. Expected tip: rest `(0,2,0)`, at 1 s `(−1,1,0)`.

Payloads are emitted with the installed Three.js `GLTFExporter`
(`binary:true, trs:true`). Mesh-free skin is added by a narrowly-scoped
exporter plugin (`meshFreeSkinPlugin`, `afterParse`): it appends
`skins[0] = { joints, skeleton, inverseBindMatrices }` via
`writer.processAccessor` using `writer.nodeMap` — no dummy render mesh,
no `node.skin` reference.

Base model imported as **Scene**; every library payload imported as
**Animation Library** (`importer="animation_library"` sidecar rewrite +
cache clear + reimport) in a fresh stage per run. Importer profile
(recorded in report + observed `.import` params): fps 120, trimming off,
immutable-track removal on, import-rest-as-RESET off, AnimationPlayer
optimizer off (project `importer_defaults`), naming_version 2.

Approval is gated (`evaluateImportGate`): recorded engine must be 4.7.2,
final **post-rewrite** sidecars must show `importer="animation_library"`
with fps 120 / trimming off / import on / immutable-removal on /
rest-as-RESET off, and optimizer must be observed off. Any mismatch →
`unsupported` + bundled fallback, even if playback passes. Report records
pre-rewrite lines separately from post-rewrite sidecar params, plus
per-payload skin evidence (skeleton target, inverse-bind accessor +
values from BIN bytes) and channel evidence (resolved node, path,
sampler accessors). Canonical compare validates those bytes against base
and analytic expected binds `[identity, T(0,-1,0)]`; mutation tests cover
corrupted inverse-bind bytes, wrong skeleton target, and wrong/unresolved
channel node/path.

Godot probe (`skeletal-probe.gd`) instances a fresh base per payload,
attaches the library, seeks 0 s/1 s, and reports actual track path,
resolution against the base, bone names/parents/rests, elbow global-pose
rotation, and the CPU skin-deformed tip
(`pose * skinBindPose * (0,2,0)` using the imported base `Skin` resource;
named-skin imports report `bind_bone=-1`, so the bind is matched to the
bone's imported global-rest inverse).

## Measured matrix (Godot 4.7.2.stable.official.ed1daf0bf, Khronos validator 0 errors all payloads)

| Payload | Track path on base | Resolved | Rotation @1s | Tip @1s | Qualified |
| --- | --- | --- | ---: | --- | --- |
| nodes+channels only | `arm/elbow` | no | 0° | (0,2,0) rest | **no** |
| nodes/channels + declared skin/inverse binds, no mesh | `Skeleton3D:elbow` | yes | 90.000002° | (−1,1,0) | **yes** |
| skin stripped from previous (optimizer/postprocessor model) | `arm/elbow` | no | 0° | (0,2,0) rest | **no** |
| + extra identity hierarchy level (`arm/extra/elbow`) | `Skeleton3D:elbow` | yes | 90° | (−1,1,0) | **no** — canonical parent mismatch |
| nonzero pivot offset (elbow rest Y 1.5) | `Skeleton3D:elbow` | yes | 90° | (−1,1,0) | **no** — canonical rest mismatch (Godot playback alone does not catch it; library rest does not move base bones) |
| bundled skinned scene (reference) | `Skeleton3D:elbow` | yes | 90° | (−1,1,0) | yes (reference) |

Notes: skin-declared carries Khronos informational `UNUSED_OBJECT` for the
unreferenced skin — expected, and exactly what an optimizer may delete.
Nodes-only carries `NODE_EMPTY` info. Neither is an error.

## Approved profile / fallback

**Approved library profile:** `mesh-free-skin-declared-library` — for
Godot 4.7.2 with the recorded importer profile, a mesh-free library GLB
must declare `skins[0]` with ordered joints `[arm, elbow]` (canonical
names, parent-first), `skeleton` = first joint, and MAT4 inverse binds,
matching the base model's joint names, parents and rest translations
byte-for-byte (canonical compare in `canonicalRig`/`canonicalCompare`).
Qualification must fail if a postprocessor strips the skin declaration,
an extra hierarchy level is inserted, or a rest pivot differs — even when
Godot still plays the clip.

**Fallback:** bundled skinned GLB (model + clips, Scene import) for any
consumer/profile that does not pass the above checks.

Scope limits: one engine version (4.7.2), one importer profile, CPU
skin-deformed tip (no GPU vertex deformation, culling bounds, runtime
module swap, or persistence tested). Other engines/importers unverified.

## Files

| File | Role |
| --- | --- |
| `skeletal-library.mjs` | payload builders, mesh-free skin plugin, GLB parse/rewrite, Khronos validation, canonical rig compare, verdict/profile logic |
| `skeletal-library-main.mjs` | standalone CLI: staging, sidecar → Animation Library, Godot probe orchestration, JSON report |
| `skeletal-probe.gd` | Godot-side measurement (tracks, bones, rotation, deformed tip) |
| `skeletal-library.test.mjs` | fast unit tests (fake runner) + opt-in real-Godot e2e |

## S6: shared skeletal library across variants

`skeletal-shared-main.mjs` runs the production exporter end-to-end:
two model-only GLBs (bound arm + sleeve — different part ids, vertex
counts, weights; same skin-v1 rig) and one mesh-free skin-declared
library from `exportProjectGlb(profile:'skeletal', mode:'animation-library')`,
staged with libraries rewritten to the approved `animation_library`
profile. Both variants must resolve `Skeleton3D:elbow`, rotate 90° at
1 s and deform their tips to analytic positions (arm 50/50 tip
(−0.5,1.5,0); sleeve 25/75 tip (−0.75,1.25,0)). A renamed-`elbow`
library and a skin-stripped library must be reported as mismatched
bindings, never silently still. Files: `skeletal-shared.ts` (pipeline),
`skeletal-shared.mjs` (pure evaluation), `skeletal-shared-probe.gd`,
`skeletal-shared-main.mjs` (tsx CLI shell), `skeletal-shared.test.mjs`.

## M2: equip modules on the same Godot actor (`lowpoly-modler-g833.17`)

```bash
npx vitest run scripts/godot-roundtrip/equip.test.mjs   # unit + fake runner
LOWPOLY_EQUIP_E2E=1 npx vitest run scripts/godot-roundtrip/equip.test.mjs  # real Godot
npm run godot:equip -- --out report.json [--godot <path>] [--keep]
# exit: 0 pass; 1 expectation failed; 2 engine unavailable; 3 import/probe failed
```

Reference adapter `equip-adapter.gd` (static, `RefCounted`): resolves the
family contract against the actor's imported `Skeleton3D`. The contract
(`contract.json`, built by `equip.ts` via `buildEquipContract` from the
production `planSkeletalExport` + `familyJointRestMatrices`) carries:
slot + allowed candidates + parent path; a **rigid anchor/mount**
(`anchor: {path: GearSlot, kind: Node3D, parentPath: ".", anchorBinding:
<root joint>, kinds: ["skin"], required}` — mount must exist as a
direct child of that parent, of that kind, with the anchor bone present,
else `incompatible-anchor`); and a **family rest/parentage contract**
(`family: {namespace, profile, revision, jointOrder, joints:
[{name, parent, origin}]}`, origins = family global-rest translations).
The adapter recomputes a 32-bit FNV-1a `layoutDigest` over
`profile|namespace|revision|name^parent^origin` from each live
Skeleton3D (actor and donor) and requires equality with the contract
digest plus per-bone parent/rest agreement, else
`incompatible-family` (checked after the bind loop so a missing bone
still classifies `absent-bone`). Measured: actor/donor/contract digest
all `49061ad8` for `skin-v1|shoulder|1|shoulder^^0,0,0;elbow^shoulder^0,1,0`.
It then validates every candidate skin bind by bone name against the
actor's global-rest inverse bind (rest space preserved; tolerance
2e-3 m / 0.01 rad), duplicates the candidate mesh, builds a **fresh
per-actor `Skin`** remapped by name (bind order preserved, so
reversed-order modules stay valid), attaches it into the slot — and
only then frees the previous gear. Rejection classes: `absent-bone`,
`bad-inverse-bind`, `incompatible-slot`, `incompatible-parent`,
`incompatible-anchor`, `incompatible-family`; on rejection the
previously equipped item is untouched. Duplicated gear carries a valid
`custom_aabb` (flat meshes expanded to >=0.02 m/axis).

Probe `equip-probe.gd` builds two actors from **one loaded PackedScene**
sharing **one AnimationLibrary resource** (shared-source evidence is
computed from live instance ids: same PackedScene on re-load, same
library instance id for both players, distinct per-actor Skin instance
ids — never a literal flag), equips sleeve on A and arm on B mid-clip
(A@0.5 s, B@0.25 s on `Bend`). Player time is measured **immediately
after each equip, before any re-seek** (`timeMeasuredImmediatelyAfterEquip`),
on the initial equips, every swap, and after reload. It swaps A five
times and asserts B intact after **every** swap (gear, 0 s/1 s deformed
tips, elbow rotation, restored player time), runs the six classified
rejects (absent bone / bad inverse bind / incompatible slot /
incompatible parent / incompatible anchor / incompatible family; first
four are byte-level mutations of production exports in `equip.ts`, the
last two are contract mutations), a reversed-bind-order sleeve, and a
**real donor-free** check: the candidate passed to the adapter IS a
live donor instance (`donor`), its mesh instance id differs from the
equipped copy, the donor is freed, and the gear still deforms. It then
frees actor B alone while A remains valid/deforming. **Real disk
reload:** the equipped A is owner-stamped, packed to
`res://reloaded-actor.tscn` (`PackedScene.pack` + `ResourceSaver.save`),
freed, and re-loaded from disk via
`ResourceLoader.load(..., CACHE_MODE_REPLACE)` (fresh PackedScene
instance id ≠ original), verifying the persisted sleeve gear, then
mid-clip equip (arm) with immediate time preservation and playback
(`advance` moves the playhead) on the reloaded instance. Node/resource
counts are snapshotted for **both** actors pre-equip, after the initial
equips, after every swap, and after rejects/reversed/donor-free
(measured: A stays 10→11 nodes / 2→4 resources after first equip and
then constant across all five swaps and later states; same for B) —
any growth fails. `equip.mjs` evaluates all of the above
deterministically; missing evidence fails by name. `equip.ts` stages
production `exportProjectGlb` skeletal exports + `contract.json` in a
fresh temp project (cleaned after the run unless `--keep`).

Measured real-Godot results (4.7.2.stable.official, exit 0): initial
A sleeve tip@1s (−0.75,1.25,0), B arm tip@1s (−0.5,1.5,0), both elbow
90°, player times 0.5/0.25 preserved immediately; 5/5 swaps ok with B
intact each time; 6/6 rejects classified with prior gear preserved;
reversed sleeve deforms; donor-free gear valid after the supplying
donor freed; A intact after B freed; reload pack/save/load-from-disk
ok, persisted gear sleeve, re-equip arm tip@1s (−0.5,1.5,0), time
0.75 preserved, playback advance ok. Test counts: unit 17 passed +
1 skipped (18 total; e2e gated), real e2e `LOWPOLY_EQUIP_E2E=1` 18/18
passed.

Limits: headless dummy renderer — CPU deform/bounds only, no GPU skinning
or pixel culling evidence; one engine (4.7.2), one rig (shoulder/elbow),
gear mutations are synthetic byte rewrites of production exports.
