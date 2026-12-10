# Effects animation and modeling plan

Planning bead: `lowpoly-modler-55z`  
Date: 2026-12-10  
Scope: plan only. No production behavior was changed for this bead.

## Problem statement

A rickshaw-camper scene asked for animated flames on exhaust pipes. The existing
animation model can rock rigid parts, but it cannot key the squash/stretch or
shape changes that make a flame read as fire. The same scene exposed two
modeling problems: an agent and a human could not detect that the front frame
and steering stem intersected the front wheel, and a per-face fill on a solid
face failed until the separate "Make paintable" workflow was discovered. This
plan separates confirmed limitations from candidate solutions and scopes the
work needed for a coherent editor and agent flame workflow.

## Evidence reviewed

- Animation data and sampling:
  `src/editor/animationTypes.ts`, `src/editor/animationPose.ts`,
  `src/editor/animationEdits.ts`, `src/editor/animationClipValidation.ts`.
- Animation workspace and editor:
  `src/ui/animationWorkspace.ts`, `src/ui/AnimationTimeline.tsx`,
  `src/App.tsx` Animate mode and Set Key paths.
- Persistence and export:
  `src/storage/projectManifest.ts`, `docs/project-archive.md`,
  `src/export/projectAnimationExport.ts`, `src/export/exportGlb.ts`,
  `src/export/animatedExport.test.ts`, `src/export/animationFixture.ts`.
- Scene inspection, DSL, and MCP:
  `src/scripting/editDsl.ts`, `src/scripting/liveEditorApi.ts`,
  `src/scripting/sceneRender.ts`, `docs/edit-dsl.md`,
  `docs/live-editor-api.md`, `src-tauri/crates/modler-mcp/schema/scene-tools.schema.json`,
  `src-tauri/src/acp/scene-instructions.md`.
- Paintability:
  `src/paint/fillFace.ts`, `src/paint/makePaintable.ts`,
  `src/editor/editability.ts`, `src/App.tsx` paint status,
  `src/ui/TextureCanvas.tsx`.
- Geometry and bounds:
  `src/viewport/dropToGround.ts`, `src/viewport/meshGeometry.ts`,
  `src/viewport/sceneObjects.ts`, `src/editor/primitives.ts`.
- Baseline targeted tests run during planning:
  `npx vitest run src/editor/animationPose.test.ts
  src/editor/animationEdits.test.ts src/export/animatedExport.test.ts
  src/viewport/sceneObjects.test.ts` — 4 files, 43 tests passed.

The working tree already contained unrelated dirty changes. They were left
untouched.

## Confirmed limitations

These are direct consequences of the current code, not guesses.

1. **Pose keys store position and rotation only.**
   `PoseKey` has exactly `frame`, `position`, and `rotation`
   (`src/editor/animationTypes.ts:14`). Validation checks only those fields
   (`src/editor/animationClipValidation.ts:109`), the sampler interpolates only
   those fields (`src/editor/animationPose.ts:289`), and the exporter writes
   only position and quaternion tracks (`src/export/exportGlb.ts:407`). A node
   has a static `scale`, but it is not a keyable pose channel. Animate staging
   explicitly drops scale (`src/ui/animationWorkspace.ts:226`), and Animate mode
   rejects the Resize tool (`src/App.tsx:2428`). Set Key therefore sends only
   position and rotation (`src/App.tsx:3583`).
   **Consequence:** no squash/stretch, no flame growth/shrink, and no
   scale-based hiding or shape swapping.

2. **Interpolation is fixed linear.**
   Sampling is component-wise position lerp plus shortest-path quaternion slerp
   (`src/editor/animationPose.ts:319`). Export relies on Three's default
   `LINEAR` sampler, and the tests assert it
   (`src/export/animatedExport.test.ts`). There is no step, ease, or
   per-segment interpolation choice.
   **Consequence:** a flame needs many keys to avoid mechanical motion, and
   snappy/hold flicker cannot be authored directly.

3. **Loop closure is not checked or assisted.**
   A clip stores a boolean `loop`, but nothing compares the pose at frame zero
   with the pose at `endFrame`. The resolver holds the final pose through the
   end (`src/editor/animationPose.ts:200`), playback wraps with modulo
   `endFrame` (`src/ui/animationWorkspace.ts:214`), and export writes an
   explicit end sample (`src/export/projectAnimationExport.ts:71`). A loop only
   works when the author manually repeats the start pose at the end. Nothing
   warns when that is missed.
   **Consequence:** a visible seam is easy to author, especially for
   multi-track flame clusters.

4. **Single-face cards render double-sided in the editor but not in GLB.**
   The viewport sets `THREE.DoubleSide` when a part has one face
   (`src/viewport/sceneObjects.ts:219`). The export material never sets `side`
   (`src/export/exportGlb.ts:101`), so `GLTFExporter` writes a front-sided
   material. The existing viewport test asserts double-sided behavior, but no
   GLB test covers the mismatch.
   **Consequence:** a plane/card flame that looks correct in the editor can
   disappear from one side after export.

5. **Material, visibility, and morph animation are absent from the data model.**
   The document stores per-face static `baseColor` and optional texture
   mapping. Export writes node TRS tracks only. glTF core animation supports
   node TRS and morph target weights, not arbitrary material opacity/color.
   There are no morph targets or skinned animation in the editable document.
   **Consequence:** color/opacity/visibility cannot be keyed through the current
   workflow, and a single rigid part cannot change silhouette. These are
   confirmed limitations, not planned features of the flame MVP.

6. **Shape authoring is rigid-part and static-mesh based.**
   Primitives, Pull, Inset, Join, and Simplify are committed mesh edits. A
   flame can be modelled from pyramids/wedges/planes and shaped statically, but
   its silhouette cannot deform per frame. There is no taper/leaf/flame
   primitive and no procedural flame modifier.
   **Consequence:** a convincing flame must come from a cluster of separately
   animated parts, a painted card, or a later morph/skin milestone.

7. **There is no intersection query or editor feedback.**
   Inspection exposes local part bounds
   (`src/scripting/editDsl.ts:484`, `src/scripting/liveEditorApi.ts:350`) and
   picking uses raycasts. There is no world-space pair query, triangle test,
   highlight, or status message. The front wheel/frame overlap is only found by
   eye. An agent can compute rough AABBs from transforms, but it has no
   confirmed result and no visual feedback.
   **Consequence:** intersections are discovered late and fixed by trial and
   error.

8. **Paintability feedback is misleading and split across modes.**
   Solid faces have `textureId: null`; the human Fill action calls
   `fillFaceInSession`, which silently returns the unchanged document for an
   unmapped face (`src/paint/fillFace.ts:291`). The status then says "Face
   unchanged · same color or empty region" (`src/App.tsx:1939`), which conflates
   an unmapped face with a same-color or empty fill. "Make paintable" exists but
   is only in the Paint toolbar, and the full scene inspection does not expose
   an explicit paintable flag. The agent gets `unmapped-face`
   (`src/scripting/liveEditorApi.ts:1500`) without a remediation instruction,
   and `scene-instructions.md` never mentions `make-face-paintable`.
   **Consequence:** users and agents stall at the last step of coloring a solid
   flame shape.

## Prioritized gaps

Priority reflects the flame workflow, then adjacent modeling quality.

**P1 — required for a coherent flame loop**

- Keyable scale in the document, preview, export, and agent DSL.
- Animate-mode scale authoring.
- Loop-closure detection and a close-loop action.
- Export parity for single-face double-sided cards.
- A flame fixture and end-to-end acceptance path.

**P1 — required for the reported modeling failure**

- A read-only world-space intersection query that separates confirmed
  triangle intersections from AABB false positives.

**P2 — important polish / discoverability**

- Editor intersection highlighting and status feedback.
- Paintability status, action placement, and agent remediation.
- Sampled-frame rendering through MCP for visual verification.
- Optional STEP interpolation; easing is a separate decision.
- Multi-track timeline, keyed-part duplication with phase offset, and a
  tapered flame primitive are workflow candidates, not MVP blockers.

## Coherent flame workflow

The recommendation is a low-poly cluster of rigid tongues with keyed scale,
rotation, and position, not a material shader or a morph target. This fits the
existing part/group hierarchy, exports as core glTF, and can be authored through
both the editor and the DSL.

### Modelling

1. Create an exhaust nozzle or use the existing pipe. Parent a `FlameRig` group
   to the exhaust mount so the whole effect can be placed once.
2. Build four flame tongues under the rig. Use tapered pyramids or wedges pulled
   from a box/pyramid, or crossed plane cards for a cheaper painted flame. Put
   each tongue's pivot at its base with `set-pivot` before any keys. A pivot at
   the base makes scale Y grow upward instead of expanding around the middle.
3. Give each tongue a distinct static silhouette and a hot-core/outer-color
   face arrangement. Use one shared atlas slot per tongue or solid base colors;
   `make-face-paintable` followed by `fill-face`/`draw-face-shape` is the
   supported color path. Crossed cards rely on the double-sided export fix.
4. Keep the flame geometry outside the exhaust except at the mounted base. Use
   the intersection query before committing if the rig is tight.

No new primitive is required for the MVP. A dedicated tapered "flame tongue"
primitive is a candidate optimization only if the manual recipe proves too
slow; it must not block the animation work.

### Animation

Use a 24-frame loop at 24 fps. Frame 0 and frame 24 must contain the same pose
for every track. Stagger the tongues so the cluster flickers continuously:

- Tongue A phase 0, B phase 6, C phase 12, D phase 18.
- Per tongue, key scale Y approximately `0.75 -> 1.25 -> 0.95 -> 1.18 -> 0.75`
  across `0/6/12/18/24`, with scale X/Z moving inversely enough to preserve
  volume. Keys can be adjusted per tongue for variety.
- Add small rotation sway around the base, for example `-4° -> +5° -> -3° -> 0°`
  on alternating axes. Position movement should stay small; the scale pulse
  does most of the work.
- Keep loop on. Use the loop-closure helper to prove every track returns to its
  frame-zero pose. If a tongue has no frame-zero key, the resolver supplies the
  rest pose, and Close loop should copy that resolved pose to `endFrame`.
- Use linear interpolation for the MVP with enough keys. STEP is a candidate for
  deliberate flicker/snap, but it should be an explicit aesthetic choice, not a
  requirement. Easing is not native glTF; do not promise it without a sampling
  policy.

The result is a squash/stretch loop rather than a rigid rock. It is
"convincing" in the low-poly sense: readable silhouette changes, phase offsets,
and a seamless repeated cycle. It does not claim fluid simulation or material
animation.

### Editor path

Animate mode must allow the Resize gesture, stage scale in memory, show the
scale value or key state for the selected target, and include scale in Set Key.
The Timeline should warn when a loop clip is open and offer Close loop. Scrub,
play, save, and export must all preserve the same committed clip; staging remains
session-only.

### Agent path

1. `inspect_scene({})` and record the revision, ids, hierarchy, pivots, and
   existing exhaust transform.
2. Create the `FlameRig` and tongue parts in one batch. `add-part` produces
   solid faces, so call `make-face-paintable` before `fill-face` or
   `draw-face-shape` for each face. Use `set-pivot` before keys.
3. Create the clip and set keys at `0/6/12/18/24` with position, rotation, and
   scale. Include scale on every key the agent authors; an omitted scale means
   the node's rest scale under the absolute-pose rule.
4. Inspect the keys and loop closure. If the clip is open, repair the end keys
   or run the Close loop action; do not accept a seam.
5. `render_scene` (rest today; sampled frame after the candidate bead) or export
   the GLB and play it in Three/Godot. Validate scale tracks, boundary samples,
   double-sided cards, and the loop seam.
6. Save and reopen to prove format v3 preserves keyed scale and loop metadata.

## Animation model and export plan

### Keyed scale

- Add an optional absolute local `scale: Vec3` to `PoseKey`.
- A key without scale resolves to the target node's rest scale. This preserves
  the meaning of every v1/v2 clip and keeps static non-unit or mirrored scale
  intact.
- Sampled `LocalPose` and renderer `NodePoseOverride` carry scale; unkeyed nodes
  fall back to the node scale.
- `set-key.scale` is optional. Under the absolute-pose rule, omitting it means
  the node's rest scale. Agents that re-key a scaled target should pass the
  inspected scale explicitly.
- Resolve, validate, clone, and interpolate scale component-wise. There is no
  per-axis interpolation mode in the MVP.

### Interpolation

- Keep LINEAR as the default and the flame MVP baseline.
- Candidate: add a track-level `'linear' | 'step'` mode. It maps directly to
  glTF `STEP` and Three `InterpolateDiscrete`.
- Easing/cubic is not in scope unless a bake policy is designed. glTF cubic
  spline tangents are not a drop-in for a UI "ease in/out" toggle, and baking
  samples changes file size and preview/export parity.

### Loop closure

- Add a pure helper that compares resolved frame-zero and end-frame poses for a
  loop clip: position distance, quaternion angle, and scale distance with tight
  tolerances.
- Expose the result in the Timeline and through inspection.
- Add a one-undo Close loop edit that writes the frame-zero pose to `endFrame`
  for mismatched tracks. Do not silently rewrite clips on open or export.

### Persistence

- Keep reading archive versions 1 and 2 exactly as today.
- Write version 3 only when a clip uses keyed scale or another new animation
  field such as interpolation. A clip without new fields can still write
  version 2, so old projects do not churn.
- Version 1/2 keys default to the node's rest scale. Never silently drop keyed
  scale when a newer project is opened and re-saved.
- Update `PROJECT_FORMAT_VERSION`, the manifest validator, clone/parse paths,
  `docs/project-archive.md`, and round-trip tests.

### Export

- Extend `AnimatedPoseKey` with optional scale and fill missing values from the
  resolved rest scale.
- Emit a `${uuid}.scale` `VectorKeyframeTrack` only when the track has authored
  scale. Preserve old GLB output for old clips.
- Keep explicit boundary samples and Float32 time checks.
- Add scale and STEP samplers to the glTF validator/Three/Godot checks.
- Keep loop as consumer metadata; do not invent a non-standard glTF loop
  extension.

### DSL and MCP

- `set-key` accepts optional scale; keys inspection returns scale for authored
  keys.
- Update the checked-in `scene-tools.schema.json` descriptions and fixtures;
  the tool count stays four.
- Document that solid faces need `make-face-paintable`, not `set-part`
  baseColor, before fill/draw.
- A sampled-frame `render_scene` is a candidate that would let an agent verify a
  frame visually without changing the document.

## Intersection detection and feedback

### Query

Add one strict read-only query, for example:

```ts
{ kind: 'intersections', nodeIds?: string[], cursor?: { revision, offset } }
```

- Omit `nodeIds` to check every part; pass a selection to scope a reported
  overlap. Requested nodes are tested against all other parts, not only against
  each other.
- Return unique unordered pairs and exclude a part against itself.
- Page at the existing bounded row size.

### Geometry

- Broad phase: exact transformed mesh-vertex world AABBs. Local part bounds
  already exist; the world transform and parent chain do not.
- Narrow phase: triangle-triangle intersection, or edge-versus-triangle in both
  directions, only for AABB-overlapping pairs. Low-poly meshes are small, so
  this is affordable when scoped.
- Report `a`, `b`, `aabbOverlap`, `triangleIntersectionCount`, a representative
  world-space contact point, and a least-penetration axis/depth candidate.
- Distinguish `intersecting` from `aabb-only`. A wheel is a good example: its
  AABB can overlap a thin fork while the actual triangles do not.
- Start with the rest pose. A later option can use a clip/frame and pose
  overrides, but that should not delay the rest-pose frame/wheel acceptance case.

### Editor feedback

- Add an on-demand Check intersections action for the selection or whole scene.
  Do not make it an always-on warning: low-poly joints and sockets often
  overlap intentionally.
- Highlight confirmed pairs with red outline/Box3 helpers and show the pair
  names, triangle count, and suggested separation axis/depth in the status line.
- Do not auto-nudge. Offer Focus pair, then let the human use Move or the agent
  use `transform-part`/`reparent-node`. An automatic least-penetration nudge can
  make a different contact worse.

### Validation

- Box through box reports intersecting.
- Disjoint boxes report clear.
- Coplanar/tangent faces report touching or clear, not a deep intersection.
- A rotated thin part whose AABB overlaps another but whose triangles do not
  reports `aabb-only`.
- The front wheel/frame case is the acceptance fixture.
- Query is revision-pinned, bounded, and read-only; no Undo entry.

## Paintability discoverability

- Add an explicit `paintable`/`mapping` field to full inspection face records.
  A solid face is visible to an agent without one `face-paint` query per face.
- Human Fill/Line/Rectangle on a solid face should say that it is solid and
  needs Make paintable, not "same color or empty region". Make the action
  reachable where the user selected the face, not only in the Paint toolbar.
- Keep allocation explicit. Auto-allocating on fill would change pixel and Undo
  behavior; a one-click follow-up is safer.
- Agent `unmapped-face` should name the exact next command:
  `make-face-paintable` for the reported `faceId`, then fill/draw.
- Add the paint workflow to `scene-instructions.md` and both API docs.
- Tests cover solid-face inspection, human feedback/action visibility, and the
  agent issue message.

## Implementation beads

All children are under `lowpoly-modler-55z`. Dependencies are `blocks` edges.

| Bead | Scope | Depends on | Primary validation |
| --- | --- | --- | --- |
| `55z.1` | Pose scale model, format v3, sampler | — | Archive round-trip, v1/v2 compatibility, sampler tests |
| `55z.2` | Scale preview and GLB scale tracks | `55z.1` | Editor/GLB sample parity, glTF validator, Three mixer |
| `55z.3` | `set-key.scale`, keys inspection, docs/schema | `55z.1` | DSL workflow test, schema fixtures |
| `55z.4` | Animate Resize/stage/Set Key scale UX | `55z.2`, `55z.3` | Workspace tests, desktop squash/stretch check |
| `55z.5` | Loop-closure diagnostics and Close loop | `55z.1` | Closed/open loops, rest fallback, one-step undo |
| `55z.6` | Single-face double-sided GLB parity | — | GLB `doubleSided` test, solids unaffected |
| `55z.7` | Intersection inspection query | — | Box/wheel fixtures, AABB-only case, bounded read-only |
| `55z.8` | Editor intersection feedback | `55z.7` | Pair highlight/status, front-wheel desktop check |
| `55z.9` | Solid-face paintability feedback | — | Inspection flag, human status, agent message |
| `55z.10` | Candidate: sampled-frame `render_scene` | `55z.2` | Rest default, scale frame, stale revision |
| `55z.11` | Candidate: STEP interpolation | `55z.2` | Hold semantics, GLB `STEP`, old clips `LINEAR` |
| `55z.12` | Flame fixture and end-to-end acceptance | `55z.2`, `55z.3`, `55z.4`, `55z.5`, `55z.6`, `55z.9` | GLB validation, loop seam, save/reopen, evidence |

`55z.10` and `55z.11` are explicitly candidates. They should be confirmed
before dispatch and are not required for the flame MVP.

## Flame acceptance recipe (`lowpoly-modler-55z.12`)

This recipe is implemented by `src/scripting/flameFixture.ts`,
`src/scripting/flameWorkflow.test.ts`, and
`evidence/lowpoly-modler-55z/verify.mjs`. It is fixture/test code only; no
production semantics changed for this bead.

1. Start with an empty project and create `Exhaust Rig` and `Flame Rig`.
   Parent the tube nozzle and four 0.18 x 1 x 0.18 pyramid tongues under the
   rig. Add two single-face cross cards at the mouth to exercise double-sided
   export.
2. Inspect the new ids. For each tongue, call `set-pivot` with
   `{ x: 0, y: -0.5, z: 0 }` **before** any keys. Then `make-face-paintable`
   every tongue and card face and draw a cool rectangle, a mid ellipse and a
   hot core ellipse in face space.
3. Create a 24-frame clip with `loop: true`. Key every tongue at frames
   `0/6/12/18/24`. Each tongue is phase-shifted by one six-frame step; scale Y
   follows `0.75 -> 1.25 -> 0.95 -> 1.18 -> 0.75`, X/Z pulse inversely, and
   rotation twists a few degrees around Y. Frame 0 and 24 resolve to the same
   pose.
4. Inspect clips and keys: `loopClosed` must be true and every key must carry
   scale. Scope the intersection query to the nozzle and flame parts and
   require `aabb-only` rather than `intersecting`.
5. Export the GLB, run its bytes through `gltf-validator`, load them in Three,
   and sample the mixer at each key and at `1.25 s` after a repeat wrap. The
   human path opens the same project, selects a tongue, enters Animate,
   chooses Resize, drags the Y scale handle, presses Set Key, toggles Loop,
   scrubs/plays, saves and reopens.

## Validation plan

- **Unit/data:** pose scale validation, rest fallback, sampler at integer and
  fractional frames, loop closure, manifest v1/v2/v3 round-trips, paint status,
  intersection pairs.
- **Export:** glTF validator, exact scale/position/rotation samples, LINEAR (and
  STEP if approved), double-sided single-face material, Float32 time checks,
  Three `AnimationMixer` loop seam.
- **Editor:** Animate Resize stages scale, Set Key writes one undo step, scrub
  and playback show the sampled scale, loop warning and Close loop behave,
  leaving Animate restores the rest pose.
- **Agent:** one live-API workflow test that creates the flame rig, makes faces
  paintable, sets pivots, keys scale/rotation/position, inspects closure, and
  exports. It must fail if scale or paint allocation is skipped.
- **Persistence:** save and reopen a v3 flame project, confirm scale keys and
  loop surviving an app restart with no source files.
- **Intersections:** front wheel/frame fixture, true positive, tangent, and
  AABB-only false positive. Human and agent results must agree.
- **Evidence:** keep the final GLB, screenshots, inspection JSON, and test
  transcript under `evidence/lowpoly-modler-55z/`.

## Decisions still open

1. **Omitted `set-key.scale` semantics.** Recommendation: omitted means the
   node's rest scale under the absolute-pose rule. The alternative, preserving
   an existing key's scale, is less absolute and harder to explain.
2. **Double-sided rule.** Recommendation: derive it from the existing
   single-face rule. An explicit document flag is more general but needs a
   persistence and UI contract.
3. **Narrow-phase intersection algorithm.** Recommendation: triangle-triangle
   on AABB-overlapping pairs. A cheaper edge-sample test may be enough for
   low-poly, but it can miss deep overlaps.
4. **STEP interpolation.** Recommendation: defer until the flame fixture proves
   linear keys are insufficient. Do not add easing without a bake policy.
5. **Flame primitive.** Recommendation: no new primitive for MVP; use
   pyramids/wedges/planes. Revisit only if the recipe is too slow for users.
6. **Sampled-frame rendering.** Recommendation: schedule after scale preview if
   agent visual verification is still needed; it is not a blocker for export.
7. **Multi-track timeline and keyed-part duplication with phase offset.**
   Recommendation: defer. They improve authoring speed but do not change the
   flame asset contract.
8. **Morph targets, skinning, and material animation.** Recommendation: later
   milestone. They are not standard parts of the current model and would expand
   persistence, export, and editor scope far beyond this epic.
