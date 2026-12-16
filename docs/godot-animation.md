# Godot animation workflows

For normal-map/relief materials in exported GLBs — creation,
compatibility limits, Godot importer settings and the
`scripts/godot-roundtrip --direct/--normals/--lit` diagnostics — see
the [normal maps guide](normal-maps.md).

Lowpoly Modler exports rigid part/group animation to glTF binary (`.glb`).
There are two supported ways to use those clips in Godot 4:

| Workflow | Files | Godot import types | Use when |
| --- | --- | --- | --- |
| **Bundled model** | `<project>.glb` (model + all nonempty clips) | Scene | One model, no reuse needed. |
| **Shared library** | `<project>-model.glb` per variant + `<project>-animations.glb` | Scene for each model, **Animation Library** for the clips | The same clips must play on several differently meshed variants of one model. |

Both workflows are verified end to end for the chest-hinge, rigid-robot-walk,
whole-object bob-and-spin, and two-variant shared-car fixtures. The
reproducible verification runs (Godot 4.7.2 headless, Three.js `GLTFLoader`,
Khronos validation, DSL/MCP-authored equivalents) were recorded under
`evidence/lowpoly-modler-kbu.6/` (historical artifacts are not tracked).

## Before you export

- The editor runs at a fixed **24 fps**, frames `0..endFrame` inclusive, so a
  24-frame clip exports as exactly **1.000 s** in the GLB and in Godot
  (seconds = frame / 24).
- Interpolation is linear for position/scale and shortest-path for rotation.
  Full-turn motions (a spinning wheel, a bob-and-spin) need intermediate
  orientation keys; identical start/end orientations alone describe no turn.
- The editor's per-clip **Loop** flag is a preview preference. Core glTF
  stores only keyframes, names and durations — Godot decides looping (see
  *Looping* below).
- For the shared-library workflow the project must declare a **Shared Rig**
  (Rig controls → Create Shared Rig) and the rig must still match the live
  hierarchy. Only clips whose targets are *all* registered rig controls can
  enter a library; the export picker names the blocking target otherwise.
  A clip that animates a plain part travels with the bundled model instead.

Default export filenames: `<project>.glb`, `<project>-model.glb` and
`<project>-animations.glb`. Desktop MCP `export_scene` accepts the same three
shapes (`model-with-animations`, `model-only`, `animation-library` with an
explicit `clipIds` list) pinned to the inspected revision; see
[desktop-mcp.md](./desktop-mcp.md).

## Importer settings (both workflows)

Apply the same settings to every model GLB and to the library GLB. The
verified set (Godot 4.7.2 effective `.import` parameters, also recorded in
the historical acceptance run) is:

| Setting | Value | Why |
| --- | --- | --- |
| Import mode (models) | Scene | Bundled clips arrive on the model's `AnimationPlayer`. |
| Import mode (library) | Animation Library | The library GLB imports as an `AnimationLibrary` resource, not a scene. |
| Animation › Import | on | Without this, no clips are imported. |
| Animation › FPS | **120** | Godot bakes imported curves on an FPS grid. 120 is a multiple of the editor's 24 fps, so every authored key time lands exactly on the grid. With the default 30, key times fall between bake points (in the fixture, up to 10 mm of position error at steep segments). Any multiple of 24 (24, 48, 120…) preserves authored times; 120 also keeps between-key samples dense. |
| Animation › Trimming | off | Do not trim clip heads/tails; durations must stay `endFrame/24`. |
| Animation › Remove Immutable Tracks | on (default) | Drops tracks that only hold default values. |
| Animation › Import Rest as RESET | off (default) | Rest pose already lives in the node transforms; no `RESET` clip is created. |
| AnimationPlayer subresource › Optimizer | **off** | Godot's default animation optimizer shifts sampled key times/values beyond a 1 mm / 0.1° tolerance (measured up to 5.6° and 36 mm on the earlier hinge gate). Turn `optimizer/enabled` off for the imported `AnimationPlayer`, or accept looser timing. |
| Nodes › Use Name Suffixes / Use Node Type Suffixes | on (default) | Keep defaults; avoid naming nodes or clips with Godot suffixes you do not mean (for example a trailing `-loop` token, below). |
| glTF › Naming Version | 2 (default) | |
| glTF › Embedded Texture Handling | Embed as Uncompressed (1) | Editor textures are embedded in the GLB. |

To make the FPS and optimizer choices the project default instead of
per-file, add this to `project.godot` (this is what the verification project
uses):

```ini
[importer_defaults]
scene={
"animation/fps": 120.0,
"_subresources": {
"nodes": {
"PATH:AnimationPlayer": {
"optimizer/enabled": false
},
"AnimationPlayer": {
"optimizer/enabled": false
}
}
}
}
```

Headless/CI equivalent of the import-mode switch: in the library file's
`.import` sidecar, `importer="animation_library"` makes `--import` produce an
`AnimationLibrary` resource (`.res`) instead of a scene. The verification
harness uses exactly that.

## Workflow A — bundled model (Scene import)

1. Export **Model + Animations** (`<project>.glb`) from the editor.
2. Copy the GLB into your Godot project and import it as a **Scene** with the
   settings above.
3. Instance the scene. An `AnimationPlayer` is created by the importer with
   every clip as an `Animation` in its default library; its **Root Node**
   points at the imported scene root, so track paths resolve relative to the
   model.
4. Play by clip name, for example `player.play("Walk")`. Clip names in Godot
   are the exported runtime names (the authored name, uniquified in document
   order if duplicates exist — the same names a library export uses).

Typical track paths in the bundled showcase fixture look like
`Chest/Chest body/Chest Lid:rotation` (hinge carrier under the chest
contents) and `Robot/Robot body/Robot Body/Robot Body body/Left Thigh:rotation`
(a nested robot leg pivot). You normally do not edit these by hand.

## Workflow B — shared AnimationLibrary on several variants

Export three files from the **same** Shared Rig declaration:

- each variant as **Model Only** (`<project>-model.glb`): the stable pivot
  hierarchy with that variant's own meshes attached under the pivots;
- one **Animation Library** (`<project>-animations.glb`) with the selected
  eligible clips. It contains the pivot nodes and clips only — no meshes,
  materials or textures (5,000-byte-scale file for a two-clip car rig).

Then in Godot:

1. Import each model GLB as a **Scene** (settings above).
2. Select the library GLB in the FileSystem dock, change its import mode to
   **Animation Library** in the Import dock, and **Reimport** (restart the
   editor when prompted). It now imports as an `AnimationLibrary` resource.
3. Instance a model variant. Add an `AnimationPlayer` as a child of the
   model root (or anywhere, with **Root Node** set to the model root — the
   default `..` from a child of the root is correct).
4. On that player, **Add Library…** and pick the imported
   `<project>-animations.glb` resource (default library name `""`).
5. Play the clip by name on each variant's player. The same library resource
   can be shared by every variant's player.

Track paths in the library are relative to the mixer root (the model root).
For the car fixture they are:

```text
car_Rig/car_Pivot:position
car_Rig/car_Pivot/car_Contents/front_left_wheel_Pivot:rotation
car_Rig/car_Pivot/car_Contents/driver_door_Pivot:rotation
```

`<namespace>_Rig` is an identity container named from the rig's export
namespace; each control is a `<binding>_Pivot` carrier with a
`<binding>_Contents` fixed-offset child. These names and paths are identical
in the model-only exports, the bundled export and the library, across
variants, because they come from the recorded declaration — node indices in
the GLB may differ and do not matter.

Variants may change, add, remove or rename **mesh attachments** under the
pivots. They may not move a control, change its parent, or change its rest
pivot: a car whose wheel pivots sit at different spacing needs its own rig
layout and its own matching library (there is no retargeting).

### Missing-pivot diagnostic

If a track target path does not resolve, Godot keeps the other tracks
playing and the renamed/missing pivot simply stays at rest — there is no
hard failure. The verification harness records this explicitly: renaming a
wheel pivot in an instantiated car leaves the `…/front_left_wheel_Pivot`
tracks unresolved while the car-body track still moves the car. When a clip
does nothing on a pivot, check, in order:

1. the player's **Root Node** is the model root, not the `AnimationPlayer`
   itself or a subnode;
2. the library and the model were exported from the same rig declaration
   (same namespace, same control rest layout);
3. both files used the same importer settings above (a Scene-imported
   library GLB is a scene of empty pivot nodes, not a library — reimport it
   in Animation Library mode).

## Looping in Godot

The editor's loop flag does not travel in the GLB. In Godot, set each
`Animation`'s **Loop Mode**: `Linear` for clips authored as loops (the robot
`Walk`, the `BobSpin`), `None` for one-shots (`ChestOpen`, `Drive`,
`DoorOpen`). With `Linear`, playback wraps at the clip length; a seamless
loop also needs the end pose to match the start pose (close the loop in the
editor, or with the DSL `close-loop` command, before exporting).

One automatic exception: Godot sets loop mode on import for clips whose name
starts or ends with the token `loop` or `cycle` (case-insensitive). This is
deterministic but implicit — prefer setting Loop Mode explicitly in Godot
and treat name-triggered looping as a convenience, not the contract.

## Numerical tolerances

Conformance is checked at authored keys and between them against the editor
sampler and Three.js `GLTFLoader` playback:

| Quantity | Tolerance | Measured max error (Godot vs Three.js/editor) |
| --- | --- | --- |
| Position | 1 mm | 9.5e-8 m |
| Rotation | 0.1° | 8.7e-6° |
| Clip duration | 1 ms | 0 s |
| Scale (componentwise) | 0.001 | 7.2e-8 |

These hold with the importer settings above. The two ways to break them are
the bake FPS grid (use a multiple of 24, not the default 30) and the default
animation optimizer (disable it).

## Scripted equivalents

Everything above can be produced without the editor UI:

- **DSL/MCP:** author the rig and clips in one mixed edit batch
  (`create-group`, `set-group-pivot`, `add-part`, `capture-shared-rig`,
  `create-clip`, `set-key`, optionally `close-loop`), inspect with
  `inspect_scene` (`shared-rig` query, and `clips` with
  `includeLibraryEligibility: true`), then export with `export_scene` in
  `model-only` and `animation-library` modes pinned to the inspected
  revision. See [edit-dsl.md](./edit-dsl.md) and
  [desktop-mcp.md](./desktop-mcp.md). For the car fixture the DSL batch
  produces a byte-identical library GLB to the programmatic export.
- **Save/reopen:** `.lowpoly` archives round-trip clips and the Shared Rig
  declaration; re-exporting a reopened project yields the same paths and
  clip names.

## Limits

- Rigid TRS node animation only — no skinning, morph targets, material
  animation, or retargeting between different pivot spacings.
- Importing and editing existing GLB animations back into the editor is not
  supported; the GLB is a one-way interchange publication.
- Verified against Godot **4.7.2.stable** headless import/playback. Other
  4.x versions share the documented import modes, but only 4.7.2 is measured
  here.

## Reproduce the verification

```sh
npx vitest run src/export/godotAnimationWorkflow.test.ts   # editor/DSL/archive surfaces, no Godot needed
```

The full Godot acceptance harness was stored with historical bead evidence and
is not tracked. It defaulted the Godot executable to the standard macOS app path,
rebuilds all fixture GLBs, validates them, samples them in Three.js and in a
clean headless Godot project (Scene + Animation Library imports), and writes
`report.json`, `three-runtime.json` and `godot-runtime.json`. It needs no
network access and downloads nothing.
