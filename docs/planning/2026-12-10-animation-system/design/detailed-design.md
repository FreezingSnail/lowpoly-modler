# Bone-free animation editor and reusable GLB clips

## Overview

Animate rigid parts and groups with a clip timeline. Select a part or pivot, move the playhead, pose it using the existing transform tools, and add a keyframe. Auto Key can record the pose when a transform completes. One timeline shows the keys for every animated target in the active clip, so the arm, leg, and body motion of a robot can be timed together.

Simple models can key parts directly and export one GLB containing the model and its clips. For reuse, a model can declare a **Shared Rig** from an existing hierarchy of pivot groups. A car's chassis, wheel, and door pivots form the rig. Duplicate the editable project to make a variant, attach its own meshes, and use the same Godot animation library on both model exports.

## Detailed requirements

| Workflow | Acceptance |
| --- | --- |
| Hinged object | Set an off-center hinge pivot, key an opening clip, and see the lid swing about the hinge in editor playback and in Godot. |
| Rigid character | Key nested leg pivots and body motion in one walk clip. See their keys against a common ruler, adjust timing, and preview a complete cycle. Godot plays the same nested motion. |
| Whole model | Key a group to bob and spin. Use intermediate rotation keys to show a full turn. Any unkeyed children follow the group. |
| Two ways to key | **Add Keyframe** works with Auto Key on or off. With Auto Key off, a drag stages a pose. With Auto Key on, a completed pose change writes one key in one undo step. Scrubbing, playback, and cancelled drags leave stored keys intact. |
| Portable clips | Export a self-contained GLB with named nonempty clips. A shared rig can also export model variants with a stable pivot hierarchy and a separate GLB containing selected named clips for that hierarchy. |
| Shared car rig | A variant can change, add, remove, or rename mesh attachments while retaining the shared pivot hierarchy and rest layout. Import both models and one library in Godot and play the same wheel and door motion on both. |
| Existing projects | Open existing archives and preserve rest poses, signed scale, keys, key timing, interpolation, and clip playback. Archive round trips preserve any newly declared shared rig. |

V1 uses absolute parent-local transform keys and compatible rig layouts. A car with different wheel-pivot spacing needs its own layout and matching clips. Character deformation, automatic retargeting, and editing incoming GLB animations are separate features.

### Animate workspace

The dock has one clip header and a timeline below the viewport. Keep pivot creation, pivot placement, and attachment together in the existing Rig controls. Give the clip header a selector and actions to create, rename, or delete a clip, plus play/pause, loop, end frame, and Auto Key. Keep **Close Loop** near the loop status, where start and end pose mismatches are already reported. The viewport keeps the Move, Rotate, and Resize tools.

```text
Clip [ Walk        ▾ ]  [ Play ]  [ Loop ]  [ Auto Key ]     Frame [ 12 ]  End [ 24 ]
Target                  0                 12                 24
Body                    ◆                  ◆                  ◆
  Left thigh            ◆         ◆                           ◆
    Left shin           ◆                  ◆                  ◆
  Right thigh           ◆                  ◆                  ◆

[ Add Keyframe ]  [ Delete Key ]  [ Move to frame           ]
```

- Show one row for each keyed target in scene-tree order, plus the selected editable unkeyed target. Indent nested targets and use names from the Parts tree. Selecting a row selects the same node in the viewport and Parts tree. Selecting a key also moves the playhead to that key. A single shared ruler and playhead stay aligned across rows.
- Allow moving a selected key by dragging it to an integer frame or using the frame field. Apply one undoable edit when the move finishes. An occupied frame in the same row rejects the move and keeps both keys in place. Keyboard users can select a row or key, scrub with the frame input, and move or delete a key without dragging.
- Create clips at the existing 24-frame default. Keep 24 fps and frames from zero through the inclusive end frame. While playing, sample fractional time. When the user pauses to edit, snap the playhead and the displayed pose to the same whole frame before accepting a key. Bound rendered ruler ticks to the available width and keep rows scrollable when the dock is full.
- Keyframes capture the full local transform. If a track starts after frame zero, the clip starts at that node's rest pose and interpolates to its first key. The final authored pose holds through the end. Rotation takes the shortest path between successive orientations. The existing loop check remains available to close a cycle deliberately.

## Architecture overview

```mermaid
flowchart LR
    A["Animate dock and viewport"] --> B["Animation workspace"]
    B --> C["Commit key or clip edit"]
    C --> D["EditorSession and project document"]
    R["Rig controls"] --> D
    D --> E["Resolve pose tracks"]
    E --> B
    E --> F["GLB clip writer"]
    D --> G["Shared rig validation and scene builder"]
    G --> F
    F --> H["Model with clips"]
    F --> I["Model only"]
    F --> J["Animation library GLB"]
```

## Components and interfaces

### Keying and preview

Keep [`animationWorkspace.ts`](../../../../src/ui/animationWorkspace.ts) as the owner of active clip, playhead, playback, and temporary pose overrides. Extend the timeline and viewport wiring in [`App.tsx`](../../../../src/App.tsx) and [`AnimationTimeline.tsx`](../../../../src/ui/AnimationTimeline.tsx). The edit layer remains responsible for creating or replacing keys, moving keys, changing clip length, and deleting clips.

- **Add Keyframe** takes the selected node's staged pose, or its sampled pose at the current whole frame, and applies the existing key edit. When no key exists, this action can write the rest pose as an explicit key. When a key exists, writing the same effective pose is a no-op. Compare rotations by orientation so equivalent quaternion signs do not generate extra history entries.
- **Auto Key** starts off when entering Animate or opening a project, and remains armed while switching clips within the same Animate session. Its state is session-only. On gesture start, capture the active clip ID, frame, node ID, revision, initial effective pose, and keying mode. Keep pointer updates in staging. On successful gesture end, compare the final pose with the starting pose and commit one key only if the pose changed and the captured context still applies.
- A cancelled gesture clears its preview. A clip, frame, target, tool, lock, keying mode, or revision change during a gesture invalidates that gesture. Playback, project replacement, mode exit, and pivot-edit mode also invalidate it. Use a gesture identity so a late release cannot commit a later pose. With Auto Key off, a normal release leaves the preview staged until a manual key or a change of workspace context.
- The same key writer serves manual and automatic keying. Rest-model edits and pivot setup continue through the existing rig and transform edit paths. Save, export, and scripting read the committed project document. The [DSL and MCP design](dsl-and-mcp.md) adds shared-rig commands and exposes the new export modes while preserving existing clip and key contracts.

### Shared Rig setup

Use the existing pivot tools to make a top-level group and the nested groups that should serve as controls. Put geometry below those groups. **Create Shared Rig** records the selected top-level group and its current descendant groups as controls and shows the binding names it assigned. Give the rig a unique project-local name, such as `car`. Make the setup optional for ordinary part and group animation.

Start variants by saving a copy of the editable `.lowpoly` project. A simple workflow is to save a rig with placeholder geometry, make a master copy for clip authoring, and make separate model copies for the final meshes. Attach new meshes with the existing rig tools and remove placeholders. Variants may also add attachment groups after capture, provided those groups do not become ancestors of recorded controls. The Parts tree can still show friendly labels for controls. Display-label changes do not change binding names.

Record one Shared Rig per project. Its binding layout is a snapshot of the declared controls. Changing a recorded control's rest transform, parent, or pivot after capture marks the layout as changed and identifies the affected control. The user can undo the edit or create a revised shared layout with a distinct export namespace and use that revised layout for the corresponding variants and library. Removing the declaration is an undoable operation for returning to ordinary animation.

### GLB exports

| Export action | Contents |
| --- | --- |
| **Model + Animations** | Rest model and all nonempty committed clips. This is the existing model export behavior. With a Shared Rig, use its stable paths for registered targets. Clips can still include ordinary targets elsewhere in the model. |
| **Model Only** | Rest model and no clips. With a Shared Rig, build the same control hierarchy as Model + Animations, including a stable root and fixed-offset nodes. This is the target for variants that load their clips from a library. |
| **Animation Library** | A GLB containing the shared pivot nodes, their fixed-offset nodes, and the selected nonempty compatible clips. Leave out mesh attachments, materials and textures. Import it as an AnimationLibrary in Godot and assign it to each model's AnimationPlayer with the same root-relative track paths. |

Only clips whose targets are all registered controls can be exported in the shared library. A clip that animates a mesh part directly can travel with that model. The library picker explains which target blocks a clip and lets the user choose eligible clips. It never exports half of a clip.

Build the registered control subtree through one path for all three exports. Use the existing pivot convention, where a local carrier has `T(position) × R(rotation) × S(scale)` and a fixed child has `T(-pivot)`. Place mesh attachments on the contents side of the proper carrier. Reserve all shared names before allocating attachment names so renaming or reordering meshes cannot claim a control's path. Preserve the appearance and transform math for non-control content.

```text
glTF scene
└── car_Rig
    └── chassis_Pivot
        └── chassis_Contents
            ├── front_left_wheel_Pivot
            │   └── front_left_wheel_Contents
            │       └── Wheel mesh        [model exports]
            └── driver_door_Pivot
                └── driver_door_Contents
                    └── Door mesh         [model exports]
```

The outer rig node is an identity container with a stable name. Generate each control's binding name once from its display label using lowercase ASCII letters, digits and underscores, starting with a letter. Resolve duplicate binding names at capture. Use the resulting name with `_Pivot` and `_Contents` suffixes so both path segments are unique across the exported scene, including in importers that uniquify names globally. These paths are stable across variants, clip selections, and export modes. GLB channel bindings continue to use document IDs to locate Three.js objects and are written as local node indices. When comparing variants, compare the named resolved paths and canonical rest layout. Node indices can differ between files.

Use the existing clip resolver, seconds conversion, and validator. Allocate unique clip runtime names before filtering the library selection so a name stays consistent between a library and the corresponding bundled model. Keep the project's loop setting for preview. Document Godot's loop import setting and include an import recipe for **Scene** and **Animation Library**, with trimming, optimizer, and coordinate settings recorded for the compatibility fixture. Core glTF stores keyframes and names, while playback mode comes from the engine. [glTF animations](https://registry.khronos.org/glTF/specs/2.0/glTF-2.0.html#animations), [Godot library import](https://docs.godotengine.org/en/stable/tutorials/assets_pipeline/importing_3d_scenes/import_configuration.html#using-animation-libraries)

Browser downloads, desktop saves, and MCP use the same exporter and validation. Default filenames are `<project>.glb` for the bundled model, `<project>-model.glb` for a model-only export, and `<project>-animations.glb` for a library. Export reads one committed document snapshot. MCP callers can request any of the three modes through `export_scene`. The existing request with just `baseRevision` selects the bundled model. [DSL and MCP design](dsl-and-mcp.md#revision-pinned-export)

## Data models

Keep the existing [`AnimationClip`, `AnimationTrack`, and `PoseKey`](../../../../src/editor/animationTypes.ts) records. Track keys are ordered whole frames. Position, rotation, and optional scale retain their existing meaning. The shared rig declaration describes bindings, separate from clip data:

```ts
interface SharedRigDefinition {
  exportNamespace: string
  rootGroupId: string
  controls: SharedRigControl[]
}

interface SharedRigControl {
  groupId: string
  bindingName: string
  parentGroupId: string | null
  rest: {
    position: Vec3
    rotation: Quaternion
    scale: Vec3
    pivot: Vec3
  }
}
```

- Store this as optional project metadata. Group IDs link the declaration to the current editable hierarchy. The namespace and control binding names are stable exported identifiers. The recorded parent relation is a tree rooted at `rootGroupId`; all non-root controls refer to a parent in the same declaration.
- Validate the declaration independently of the live scene. Its names and IDs must be unique within the appropriate scope, the tree must be connected and acyclic, and rest poses must be finite with valid unit rotations. Compare live rest transforms using the existing scene-math tolerances and allow equivalent quaternion signs. Use the recorded rest values when writing shared control nodes after compatibility passes so all copies of the declaration export the same layout.
- A missing or modified live control makes the declaration out of date. Keep the structurally valid declaration readable in the archive so a user can undo or repair the scene. Mesh attachments and display names do not participate in the compatibility comparison.
- Introduce the next archive manifest version for projects containing this metadata. Read versions 1–4 with no shared declaration. Continue using the lowest applicable existing format version for projects that do not use the feature. Preserve the archive ZIP and image layout. The authoring dock's selection, staging, and Auto Key toggle stay out of the archive.

## Error handling

| Situation | Expected behavior |
| --- | --- |
| No active clip, no editable target, or playback active | Disable actions that need an editable frame. Keep clip creation and playback controls available as appropriate. |
| Transform cancelled, unchanged, or superseded | Do not write a key or a history entry. Clear superseded staging and show current sampled pose. |
| Key move hits an occupied frame or clip length would cut off an existing key | Keep the stored keys and report the conflicting frame. |
| Shared rig has a missing control, changed hierarchy, or changed rest pose | Name the control and what changed, and block exports that promise the shared layout until repaired or replaced. The project remains editable. |
| Library clip targets an ordinary part or is empty | Report the reason in the export picker. Export only selected eligible clips and require at least one. |
| Godot cannot resolve a path | Check the mixer's root, resolved rig namespace and node paths against the model export, and the import settings on both files. Re-export from the same shared rig declaration if the assets have different layouts. |
| Invalid export data or save failure | Return the existing file export error with the affected clip or rig detail. Leave the project snapshot untouched. |

## Testing strategy

- **Timeline and keying.** Verify row ordering, an unkeyed selection, synchronized selection and playhead, keyboard key moves, collisions, and clip switching. Exercise manual keying and Auto Key through viewport Move, Rotate, and Resize. Confirm one undo per completed gesture, zero writes from preview/cancel/no-op, and no writes from stale releases after switching frame, clip, target, or document.
- **Data and compatibility.** Round-trip a shared rig with nested pivots and an independently modified mesh variant. Cover old manifests, legacy omitted key scale, keyed rest restrictions, a renamed display label, missing controls, reparented controls, changed pivot offsets, and stable names after changes to attachment ordering.
- **Format.** Use the Khronos validator on all three export shapes. Compare the shared subtree's names, paths, and rest world transforms across variants and export modes. Verify translation, rotation, and scale samples at start, end, and intermediate frames via GLTFLoader and AnimationMixer. Confirm the animation library asset has no meshes, materials, or textures.
- **Godot.** Use editor-exported hinge, robot, bob-and-spin, and two car variants. Check names and durations for the bundled clips. The two car model GLBs should each play an externally imported library on wheels and doors, with different mesh shapes under the pivots. Compare local and world transforms against the source clip at authored keys and between them. Use the existing conformance tolerances of 1 mm, 0.1°, and 1 ms for position, rotation and timing; use a componentwise tolerance of 0.001 for scale. Verify a deliberate missing pivot produces a path mismatch and record the importer settings used.
- **Editor usability.** Run the hinge and nested robot workflows at the existing 1280 × 800 laptop test size. Keying, rig setup, timeline, and export must remain usable without a pointer-only action. Reopen the saved project and confirm authoring poses match the original.
- **DSL and MCP.** Author a small shared rig through a revision-pinned edit batch, inspect its controls and clip eligibility, and export a model and library through MCP. Verify the same edit, inspection and export contracts in the TypeScript renderer and the advertised MCP schemas. [DSL and MCP testing](dsl-and-mcp.md#testing-and-acceptance)

## Appendices

### Technology choices

- Keep the project format and Three.js scene pipeline for editable clips and core glTF export. Use ordinary transform nodes for rigid control hierarchies, with Godot's AnimationLibrary as the first verified external reuse workflow. [Interchange research](../research/gltf-and-godot.md)
- Use full-pose tracks with the existing linear position and scale and shortest-path rotation sampling. Separate transform-channel editing, user-authored tangent curves, and a graph editor add authoring choices that are outside this first workflow.

### Research findings

The editor already implements manual keys, rig pivots, local transform sampling, and bundled GLB animation. All 82 existing tests in the focused pass passed. The research probe played one library clip on two mesh variants and matched the bundled scene at 0.25 s. It used temporary copies with matching exported nodes. The product must still prove that its normal export entry points generate those compatible paths. [Existing code research](../research/existing-animation-system.md), [Godot probe](../research/gltf-and-godot.md#local-godot-check)

### Alternative approaches

| Approach | Tradeoff for this release |
| --- | --- |
| Animate ordinary parts and bundle the clips in every model | Already supports a single model through one file. Every variant would carry a separate copy of its animation data. |
| Reuse clips by display name alone | Easy to set up initially. Renaming, duplicate labels, or an importer can change a name, and a matching name says nothing about parent space or pivot layout. |
| Rewrite clips for models with different pivot positions | Supports a wider range of variants. It needs explicit rules for translating, rotating, and scaling motion across different rest frames and is a separate retargeting design. |
| Add bones and skinning | Supports deforming geometry. The requested doors, rigid limbs, and vehicles already fit node-transform animation. |
