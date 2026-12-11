# Animation in Lowpoly Modler today

Lowpoly Modler already authors and exports bone-free transform clips. The proposed work can build on the current pose model, pivot setup, timeline, and GLB exporter. The main authoring gaps are Auto Key and seeing more than one target's keys at a time. Reusing clips across projects needs stable exported paths and a way to share a pivot hierarchy.

## Authoring and storage

| Area | Current behavior | Implication for the plan |
| --- | --- | --- |
| Targets | Groups and mesh parts share a node record with a stable project ID, parent group, rest position, quaternion, scale, and pivot. Animate can add an empty group as a pivot and attach parts or other groups to it. | A chest lid can use its own pivot. Rigid limbs and interchangeable car meshes can use nested groups. [Node records](../../../../src/editor/document.ts), [Rig UI](../../../../src/ui/AnimationRigPanel.tsx) |
| Pivot setup | Moving a pivot or reparenting preserves rest placement. The editor rejects moving a keyed node's pivot and reparenting a keyed subtree. It also rejects cycles, singular parents, and reparenting that requires shear. | Set up the control hierarchy before keying. Compatibility checks for variant rigs should report the specific changed control or rest transform. [Rig edits](../../../../src/editor/rigEdits.ts) |
| Timeline | Clip selection and creation, play/pause, loop and close-loop controls, a frame ruler, clip length, and key add/move/delete are wired. The only key row shows the selected node. Moving a key uses a frame field and button. Rename and delete exist in the edit layer and are absent from the timeline. | A shared playhead with several visible track rows would let an animator line up hips, knees, and feet without repeatedly changing selection. Clip management can use existing operations. [Timeline](../../../../src/ui/AnimationTimeline.tsx), [Animation edits](../../../../src/editor/animationEdits.ts) |
| Keying | Move, Rotate, and Resize stage a pose in memory. **Set Key** captures the selected node's pose at the current frame in one undoable edit. Scrubbing, playback, switching clips, and committed document revisions clear staging. Leaving Animate restores the rest view. | Reuse the staging and key-writing paths. A candidate Auto Key design commits once on a successful gesture and validates the captured clip, frame, editable target, and document revision. The current transform-cancel wiring is built around shared object transforms, so animation gesture cancellation needs explicit coverage. [App wiring](../../../../src/App.tsx), [Animation workspace](../../../../src/ui/animationWorkspace.ts), [Viewport gesture wiring](../../../../src/viewport/Viewport.tsx) |
| Persistence | Projects store clips and tracks with project-local IDs and absolute local pose keys on a 24 fps timeline. Version 3 adds optional key scale. Earlier keys inherit rest scale. The resolver supplies the rest pose at frame zero when needed and holds the last pose through clip end. | A standard keyframe timeline can ship with the existing full-pose keys. A track row can represent one target, with position, rotation, and scale shown in a selected-key inspector if needed. Keep existing pose and boundary behavior. [Archive](../../../project-archive.md#animation-clips), [Animation types](../../../../src/editor/animationTypes.ts), [Pose resolver](../../../../src/editor/animationPose.ts) |

```mermaid
flowchart LR
    A["Viewport transform"] --> B["Staged pose in Animate"]
    B --> C["Set Key"]
    C --> D["Committed clip in the project"]
    D --> E["Resolve and sample local poses"]
    E --> F["Viewport preview"]
    E --> G["Animated GLB"]
```

## Export and reuse

- Export already includes all nonempty committed clips in the model GLB. The bridge converts frames to float seconds, resolves boundary poses, and checks that timestamps stay strictly increasing after conversion to Float32. Rotation and translation are exported for each keyed node, with scale when explicitly authored. Preview and export share key resolution. Web and desktop export and the scene scripting export use the same GLB function. [Clip export bridge](../../../../src/export/projectAnimationExport.ts), [GLB exporter](../../../../src/export/exportGlb.ts), [File export](../../../../src/ui/exportFile.ts), [Scene export](../../../../src/scripting/sceneExport.ts)
- The animated exporter puts each node's position, rotation and scale on a pivot carrier. A fixed child offset implements `T(-pivot)` and holds the mesh or child nodes. A nested control's exported node path therefore includes its parent group's fixed-offset node. The existing static export instead writes the composed transform directly on one object per part or group. A model with no clips uses that static path today, so its imported paths can differ from a model exported with clips. [Static and animated scene builders](../../../../src/export/exportGlb.ts)
- Current GLB names derive from editable labels. The animated builder allocates unique names in document order and allocates names for both carriers and bodies. This works for a self-contained export, whose channels are bound to local node indices. A renamed group, a colliding label, or a switch to static export can change a path a separately imported clip needs. Reusable pivots need predictable names for every path segment, including fixed-offset nodes. [Runtime naming](../../../../src/export/runtimeNames.ts), [Animated scene builder](../../../../src/export/exportGlb.ts), [Interchange research](gltf-and-godot.md)
- Current model import omits incoming glTF clips with a warning and imports the rest pose. Reusable export to a game engine can build on the existing outbound flow. Reopening and editing a GLB's clips in Lowpoly Modler would require an inbound animation feature. [Import feature scan](../../../../src/import/gltfImport.ts), [Scene conversion](../../../../src/import/gltfScene.ts)

## Verification

- Ran seven existing Vitest files covering the sampler, animation edits, scale authoring, rig edits, workspace, timeline, and animated GLB export. All 82 tests passed. Animated export tests cover rest transforms, nested pivots, duplicate labels, clip bounds, scale, and playback via Three.js. [Animated export tests](../../../../src/export/animatedExport.test.ts)
- Earlier repository evidence records a painted hinge and a nested two-joint arm authored in the UI and played in Godot and Three.js. A later fixture also verifies animated scale against both engines. These checks establish the bundled export baseline. [Beginner workflow report](../../../../evidence/lowpoly-modler-9dr/summary.md), [Scale conformance report](../../../../evidence/lowpoly-modler-55z.2/godot-recheck-20261210/conformance.json)

## Questions for design

- Decide how authors create and share a pivot setup. A reusable template could preserve stable control IDs and rest transforms while allowing each variant to attach different meshes. An editor import or application of a clip library would be a distinct workflow from using it in a game engine.
- Define whether track rows show all keyed targets by default or start with selected targets and a way to reveal the rest. The robot walk is the clearest usability check.
- Keep Auto Key visibly armed. Decide when a change creates the first key and how a cancelled gesture, unchanged pose, or selection change is reflected in the timeline and undo history.
