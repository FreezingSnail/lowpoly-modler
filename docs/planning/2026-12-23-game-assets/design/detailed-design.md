# Reusable game assets in Modler

Proposed design for [epic lowpoly-modler-g833](../implementation/plan.md). Planning record `lowpoly-modler-z6wr`. Read the [evidence](../research/findings.md) for current behavior and the [acceptance matrix](../implementation/acceptance.md) for how to prove each promise.

## Outcome and boundaries

An artist authors motion once on a stable rig. They can change the body geometry, substitute rigid or weighted components, preview the result against existing clips, then deliver either a ready-to-play model or a family of compatible assets. A consumer can tell before playing a clip whether a given combination will work. The same conventions cover vehicles, creatures, wearable equipment, machinery and props.

The initial engine target is **Godot 4.7.2**, where Modler already has a working rigid workflow. The asset format stays glTF 2.0 binary with portable JSON metadata. One adapter and one supported engine version are a practical first proof. Other engine importers need their own verification.

### Release boundaries

| Release | An artist can… | Keep out of scope |
| --- | --- | --- |
| A · Reliable rigid assets | Validate a family, replace a keyed assembly's attachment in rest space, stage two variants and play one library on both. | Changing today's rigid pivot paths, rewriting clips or requiring skinning. |
| B · Deformable meshes | Turn an eligible group chain into bones, bind a continuous mesh, edit weights, pose, save, reopen and play a bundled GLB. | Full DCC import, cloth, muscle simulation, bind-pose retargeting. |
| C · Mixed assemblies | Start from a saved rig, combine weighted and rigid parts, share one skeletal library, exchange modules in the editor and Godot. | Automatic fitting to unrelated proportions, arbitrary nested skeletons, collision or gameplay rules. |
| D · Production delivery | Check combinations at scale, consolidate eligible geometry and stage reproducible engine packages with reports and a working example. | Running inventory, input, cameras, animation state machines, physics, damage or navigation in Modler. |

Start R1, R2, R3 and S0 independently. Validate the engine binding before building the full weight editor. Do not tie existing static exports to completion of the skeletal milestones.

## Artist workflow

1. **Start from a rig.** In Add or Rig, create a simple joint chain or choose a rig from a native project. Show stable names, rest silhouette, unit scale, available slots and compatible clips. Copy the definition and selected clips into the new document with fresh IDs. No external file link is required to reopen the project.
2. **Model in rest space.** Show an optional reference body. Select rigid attachment or deformable mesh. Rigid pieces preview their anchor alignment. Weighted pieces preview joint influence, unbound vertices, deformation and any locked influences. A reference body can be excluded from a module export explicitly.
3. **Fit and animate.** In Animate, audition a clip, scrub a problem frame, select a target, solve a chain or plant an interval and inspect the affected ordinary keys. Save poses under the rig. Overlays identify the actual parts, vertices and frames in the current selection.
4. **Replace.** Select a slot, preview a native component without destructive changes, see compatibility, affected resources and clearance. Apply once or cancel. Changing a helmet or wheel must never require reauthoring a walk or drive.
5. **Check and deliver.** Choose bundled, family or module output. Show exactly what will be measured and written, issues by severity, omissions, destination and validation coverage. Select a finding to focus its scope. A failed check should suggest the closest corrective action.

Extend the existing Rig tree, My Props, Animate workspace and GLB dialog. Avoid a separate editor for each stage. Keep simple props one operation away from a model-only GLB.

## Architecture

```mermaid
flowchart LR
    A[Native project and clips] --> B[Family definition and local bindings]
    B --> C[Validated rest pose and sampled controls]
    C --> D[Rigid transforms]
    C --> E[Skin matrices and weights]
    D --> F[Evaluated geometry]
    E --> F
    F --> G[Viewport, picking and motion checks]
    B --> H[Delivery plan]
    F --> H
    H --> I[GLB files and manifest]
    I --> J[Godot import and binding check]
    J --> K[Engine verification report]
```

Keep the document authoritative. Rig definitions, slots, weights and authored keys are persistent. Expanded vertex streams, GPU buffers, current poses, contact results, compatibility reports and export plans are derived. Read the same snapshot for preview, diagnosis and serialization. Never serialize the scrubbed pose as rest geometry.

### One control hierarchy

Reuse [Shared Rig](../../../../src/editor/sharedRig.ts) and the existing ordinary group tracks. No duplicate bone animation timeline. Legacy capture and exporter behavior stay available. The new explicit skeletal profile records a connected set of controls selected from a single top-level rig. Conversion first previews candidate controls, incidental grouping and keyed non-controls. Require mapped parents and a single root. Include intervening controls or report the missing ancestor. Exclude socket markers, decoration and geometry-only containers. Bone tip displays are authoring guides, not extra animation targets.

A transform's pivot group remains the editor control. Its stable binding name identifies a joint within the family. A display rename leaves the binding intact. Existing rigid models retain their current carrier and contents hierarchy. The new skeletal export uses one joint node per control and converts pivot offsets when building local channels. Never assume those two exported profiles can share files directly.

Use the current project limit of one active Shared Rig. Multiple independent characters can be assembled in the engine. Each component has at most one selected family. A different limb length or relocated hinge requires a new compatible family revision or a deliberate future retarget operation.

### Suggested native records

These are proposed logical fields. Reuse existing definition fields and document validators rather than writing two authoritative copies. Reserve the next unused archive version at integration time. The reviewed manifest currently tops out at 32.

```ts
type Binding = string
type SlotKind = 'rigid' | 'skin'
type FamilyRef = {
  namespace: string
  revision: number
  profile: 'rigid-v1' | 'skin-v1'
  layoutDigest: string
}
type Slot = {
  id: string
  anchor: Binding
  kinds: SlotKind[]
  mountInJoint: RestTransform
  required: boolean
  allowedBindings?: Binding[]
}
type Influence = { joint: Binding, weight: number }
type WeightRow = { vertexId: string, influences: Influence[] }
type PartSkin = {
  partId: string
  family: FamilyRef
  meshToRigAtBind: Matrix4
  rows: WeightRow[]
}
type Attachment = {
  instanceId: string
  componentId: string
  slotId: string
  kind: SlotKind
  ownedRootIds: string[]
  family: FamilyRef
}
```

Define `RestTransform` as translation, normalized XYZW quaternion and scale. A matrix is a finite column-major 16-number array. `meshToRigAtBind` is a rest snapshot, validated against the current part placement on bind, save and export. Derived inverse bind matrices are recomputed from that snapshot and the immutable family rest layout. Lock and mirror metadata belongs to authoring records only. Slot offsets are in joint axes. Store socket fitting's authored role and authored offset independently so no second offset is applied on load.

**Family comparison.** Canonicalize names, parent bindings, profile, explicit axis/units, rest position, rotation, scale and pivot. Stable parent-first order with binding-name tie breaks. Normalize quaternion sign, signed zero and number serialization once across hosts. Hash canonical UTF-8 bytes using the existing staging digest convention. Exclude document IDs, mesh order, display labels and material names. A digest is an exact identity shortcut. On mismatch compare records and report the first divergent path and field, plus a count. Use existing rig comparison tolerances for diagnostics. Never silently approve a differing family version. Permit explicit revalidation and restamping only after the recorded compatible layout has been adopted. Compare required slot definitions separately so adding an unused optional slot does not invalidate an animation library.

**Slot identity.** Keep host controls permanent. If a previously captured group contains replaceable geometry, preserve the group, replace only owned descendants and protect every declared control. Treat any track targeting a removable descendant as a separate explicit migration. Require a stable module ID and compatible slot kind. A skeleton-bound part must resolve every influencing binding. A purely rigid accessory may target an equivalent slot on multiple families only when each slot contract is explicitly declared and verified.

**Local, pair and runtime checks are different.** Validate each declaration against its live document. Compare the proposed library, model and module by stable bindings and rest frames. Then check the imported engine paths and sampled transforms. Include only resolved controls in a library. A clip with an animated attachment or special effect must either use a declared control, travel bundled if supported, or be excluded explicitly with the offending track named.

### Persistence and edit safety

* Extend [document validation](../../../../src/editor/document.ts), creation, cloning, session undo, checkpoints, project manifests, normal and incremental archives, workers, import remapping and native props together. Fields absent on legacy documents stay absent. Preserve old version selection when possible. Older readers must reject unsupported data rather than stripping weights.
* Store weights by part ID and source vertex ID. Require one row per vertex, one to four distinct registered bindings, finite positive weights and sum within 1e-5 of one. Validate every reference before allocating GPU arrays. Resolve duplicate influences and ties deterministically in the authoring tool. Invalid persisted rows are errors. Never auto-bind unknown vertices to the root.
* In the first release, restrict skeletal controls to finite translations, unit quaternions and unit scale in rest and all participating clips. Allow fixed positive part scale through the bind transform. Refuse singular, reflected or sheared binds until tested. The rigid profile keeps its current transform support. Give artists the exact offending control and frame. Never bake away an animated scale behind their back.
* Moving a vertex while preserving its ID keeps its weights. Duplicating a mesh rekeys every row. A topology command must supply old-to-new vertex provenance with interpolation coefficients or refuse atomically. For split edges interpolate endpoint weights, combine equal joints, prune and normalize with a reported loss. For unknown weld, generator rebuild, linked refresh, Boolean, simplification or face deletion paths, block the affected operation until a tested mapping exists. Material and UV edits must not change weights.
* A bound part has no independent animated part transform. Its rest placement is fixed until explicit rebind. Affected rest edits require a preview of dependencies, a replacement family revision and revalidation or a clean refusal. Reparent, delete, rig clear, duplicate, merge and component insertion must not leave dangling IDs. Never allow an old exporter to serialize a skinned asset as silently static.
* Keep source-of-truth tools local and undoable. External GLB skin import and reconstruction of authored rig controls are deferred. Communicate the current import limitation when a user chooses an interchange file.

## Deformation and playback

Use meters, +Y up, +Z front, column vectors and the [current pivot convention](../../../../src/scene/sceneMath.ts). Let the control's sampled position, rotation, scale and persistent pivot be p, R, S and c. Its full local transform is T(p) R S T(−c). Define G as that group's world transform and J = G T(c) as the world joint frame. For a root under an identity container the joint transform is T(p) R S. For a child of a control with pivot c_parent the local joint transform is T(−c_parent) T(p) R S. That same adjustment applies to every exported position key. Rotations remain parent-local. A rigid child authored under the contents frame needs the corresponding T(−c) offset relative to the joint.

Let M0 be the mesh's rest matrix in the same model coordinates as all J0. Bake fixed transforms once or retain them through the inverse bind, never both.

```text
inverseBind[j] = inverse(J0[j]) * M0
position(t)    = sum_j weight[j] * J[j,t] * inverseBind[j] * vertexLocal
rest check     = M0 * vertexLocal
```

If a renderer multiplies the evaluated positions by a mesh world matrix, premultiply the palette by its inverse first. The outer game entity transform applies once. Verify nonzero pivots, a nonidentity mesh placement, a moving root and nested rotated joints. Keep a CPU reference evaluator independent of the export writer. For a two-joint test, place the elbow at (0,1,0), tip at (0,2,0). A +90° Z bend puts the fully weighted tip at (−1,1,0) and a 50/50 test point starting at that tip at (−0.5,1.5,0).

[Mesh derivation](../../../../src/viewport/meshGeometry.ts) emits triangle corners. For each corner use part ID, face ID and the face's vertex ID at the original corner index to fetch the row. Replicate across UV seams and split normals. Include joint indices and weights in any deduplication key. Preserve winding, face provenance, sidedness, materials, paint and normal maps. Test normals and tangent handedness under joint rotation. Define faceting explicitly. Runtime skinned vertex normals can differ from per-frame geometric face normals, so measure and document the chosen shading behavior.

Use one sampled palette per rig and time. Keep the first preview CPU-based for correctness, with cached indices and typed buffers. Move interactive playback to a GPU path only if measurements justify it. Picking, bounds, motion contacts, selection overlays, screenshot/GIF paths and export verification must agree with the visible pose. If a surface is unsupported during rollout, mark it unavailable explicitly. Never display a rest result as a successful pose check. Dispose stale buffers and invalidate by topology, weights, rest, time, override pose and rig revision. Avoid full document clones or a geometry rebuild per frame.

**Timing.** Preserve 24 fps authorship. Each interval lasts 1/24 second. For 60 Hz presentation sample continuous time with the committed interpolation rules. Do not renumber existing integer keys or change duration. Use ordinary keyed orientations for complete turns. Compare loop endpoints, contacts, named markers and root displacement in seconds. Report in-place, translating or unclassified root tracks. Leave the decision to consume displacement to the engine and record the selected policy. A translating cycle must never be advertised as a seamless in-place loop.

## Binding and component replacement

### Weight authoring

Offer rigid assignment, a two-joint blend, nearest joint segment, envelopes and ordered cross-section binding. The first two are enough for the first bend. For envelopes, score within an explicit radius using distance to the closest clamped segment. A zero-length bone is a point. For a generated chain interpolate between adjacent station bindings by longitudinal distance, never by proximity to a folded neighboring segment. Return unbound IDs, ambiguous matches, discarded weight and the worst loss before commit.

The editor shows a color ramp for one joint, numeric values, normalization, locked channels, smoothing over adjacency, explicit mirror pairs and undo per stroke. Reserve locked weight before filling the remainder. Refuse an impossible lock budget. Resolve ties by binding name. Reject auto-mirroring on ambiguous vertices. Transfer to clothing by projection onto the source rest surface within a user-specified distance and normal threshold. Interpolate barycentrically, combine joints, restrict to the slot's allowlist and flag missing or ambiguous matches. Do not project across nearby opposing limbs without a source region. Validate the garment under motion even after a successful transfer.

### Transaction boundary

```mermaid
sequenceDiagram
    actor Artist
    participant Editor
    participant Planner
    participant Document
    Artist->>Editor: Choose a compatible module
    Editor->>Planner: Snapshot, slot, local source and selected clips
    Planner->>Planner: Compare family, remap, solve rest placement, sample
    Planner-->>Editor: Proposed changes, warnings, coverage, revision
    Artist->>Editor: Apply
    Editor->>Document: Recheck source, host revision and locks
    Document-->>Editor: One undoable replacement or no change
```

1. Select the slot on the active family. Open a local source through the existing picker or prop library. Validate the source as data, including archive size, IDs, ownership and external references. Close over the selected subtree and required resources only.
2. A rigid attachment resolves the host's joint, slot offset and the inverse of its component mount in rest space. Express the result in the destination parent's contents frame. If the mount uses opposing socket normals, apply the existing mate rule once. Preserve the child transform across all frames by parenting, with no edits to animated ancestors. An attachment may target a moving host. Do not silently attach a module's own animated root or discard interior clips.
3. Weighted replacements bind in common skeleton space. Remap every weight by binding, then compute the new rest transform and inverse binds. Never parent a weighted sleeve under a moving arm and apply the same arm transform a second time. Rigid decorations can use sibling anchors.
4. Reject incompatible slots, duplicate owners, absent module resources, locks, stale source tokens and external tracks pointing into removed contents. Preserve nodes and materials still referenced elsewhere. Keep host name, binding, clip IDs and key arrays unchanged. Only owned roots and their exclusive resources are replaced. Respect independent per-side slots and required versus optional capacity. First version allows one instance per slot.
5. Preview rest and selected poses with current and proposed geometry. Report unresolved contacts, intentionally overlapping pairs and untested frames separately. Cancel leaves selection, revision and dirty state unchanged. Apply must recheck the preview's document generation, revision, source identity, rig and slot. A single undo restores exact prior ownership, weights and references.

### Constraints and mixed configurations

Keep [the two-bone solver](../../../../src/editor/twoBoneSolver.ts) and target bake helpers. Surface planted spans, pole choice, unreachable targets and before/after displacement. Generate ordinary keys after preview. Extend [pose transitions](../../../../src/editor/poseTransition.ts) with an optional smoothstep time map t²(3 − 2t) before interpolating local transforms. Keep exact endpoints, linear as the existing default, the overwrite guard and the key budget. Show local joint deltas, model-space contact deltas and root displacement separately when comparing the outgoing and incoming poses of two clips. Bake only the selected range. Game code still decides when the transition occurs. Store named markers with the clip. For interchangeable geometry, choose a small body, a large body and outlier accessories. Check authored extremes, between-key samples, seam frames, plant intervals and optional socket clearance volumes. Report the actual combinations and sampled times. Pairwise sampling reduces cost but cannot certify unsampled higher-order collisions. A full matrix is optional and bounded.

### Common services for UI and agents

Define read-only planners for `compareRig`, `planBinding`, `planReplacement`, `reviewVariants` and `planDelivery`. Each returns affected stable IDs, typed issues, measured counts, skipped checks, source and revision identity, plus a bounded preview. The editor, CLI and live API call the same functions. Use [edit batch declarations](../../../../src/scripting/editBatchDeclarations.ts), transaction preflight, generated schema, catalog examples, desktop validators and profile permissions together. Add queries to the existing inspection surface instead of one tool per feature.

For large meshes, inspect summaries first, then page by joint, part or issue. Send brush regions, envelopes, generator stations or selected IDs for assignments. Never require thousands of per-vertex tool calls. Require a revision pin, stale rejection and one undo for each batch. Enforce host caps and cancel stale jobs. No arbitrary agent-supplied filesystem destinations. Publish command examples only when both UI and host support are present.

## Engine handoff

### GLB profiles

| Artifact | Rigid profile | Skeletal profile |
| --- | --- | --- |
| Bundled | Preserve current paths and eligible transform clips. | Canonical joint nodes, skin data, meshes, socket transforms, supported clips. |
| Model only | Current rest carriers and meshes. | Same joint names, rest transforms and inverse binds as bundled. No animation channels. |
| Library | Current stable pivot channels without geometry. | Same ordered joint hierarchy plus clip channels. For verified Godot versions preserve a skin declaration and inverse binds even without a mesh. |
| Standalone module | Own local geometry, mount transform and compatible slot declaration. | Weighted mesh plus a self-contained canonical joint hierarchy and bind data. Engine adapter maps it to the live skeleton. |

glTF indices are file-local. Never share node indices across files. Sort joint order deterministically, parent before child with stable binding tie breaks. Use a single rooted hierarchy and canonical portable joint names. For a skinned mesh emit POSITION, appropriate NORMAL/TEXCOORD/TANGENT attributes, JOINTS_0 as unsigned integer VEC4 and WEIGHTS_0 as float VEC4. Zero-pad with a valid joint index. Emit MAT4 float inverse binds in joint order. Keep skinned mesh nodes out of independently moving joint branches. Validate exported bind/rest parity on decoded bytes. Preserve the per-mesh bind basis even when several skins share a skeleton.

[The mesh-free probe](../research/findings.md) found that a plain channel hierarchy became ordinary node paths in Godot. Test the library shape with the real serializer. Start with a narrowly scoped exporter extension that uses the resolved node map to emit the skin and inverse bind data, with no dummy render mesh. Validate all binary offsets, accessor counts and names after any rewrite. If downstream tooling strips the declaration, fail the library verification and offer bundled export. Do not claim general engine support from one importer result.

### Reference Godot integration

The proposed adapter is a small example project under `scripts/godot-roundtrip/`. It is a consumption example and regression fixture, not a gameplay framework.

* Import model GLBs as Scene and libraries as Animation Library with the verified project profile. Resolve the mixer root and enumerate actual tracks. For skeletal assets compare bone names, parentage, rest matrices, skin binds and imported paths before equipping. Detect missing and ambiguous bindings. Verify evaluated joint motion and sample deformed vertex positions independently on CPU. Do not require a windowed GPU for those assertions.
* Instance the base once. For rigid attachments use the stable carrier or a BoneAttachment3D and the mount offset. For weighted modules, duplicate per-instance skin binding resources as needed, remap each bind by its declared identity to the host Skeleton3D, set the correct skeleton path and preserve the mesh's bind space. Check culling bounds. Remove the donor skeleton and animation player only after the remapped mesh succeeds. Never rely on bone array order between files.
* Replace atomically while a clip is already playing. Keep playback time, active library and host bone count. On failure retain the old attachment. Test two actors sharing the same imported resource with different equipment. Verify freeing a donor or one actor cannot invalidate the other.
* The adapter can apply explicit loop policies and return marker names and time in seconds. Game code owns event dispatch, hitboxes, root-motion consumption, collision responses, state transitions, cameras and effects.

### Package and report

Keep the existing model-only command and receipt v1 unchanged. Add a separate versioned delivery option. A package may contain one or several independently verified variants. The minimum family example is shown below.

```text
source/                     native source archives for reproducibility
models/base.glb
models/variant.glb
animations/main.glb
modules/wheel.glb
manifest.json               machine-readable identities and playback information
validation.json             deterministic coverage and issues
receipt.json                schema version, exporter version, file hashes and counts
```

The manifest names the family version, canonical controls and rests, slot contracts, units, profile, stable component and clip IDs, exact runtime names, artifact-relative paths and roles. Each clip declares authored fps, end frame, duration seconds, intended loop, root binding, displacement and marker records with frame and seconds. Distinguish excluded tracks, texture changes, unsupported features and missing engine verification. Use stable ordering and relative paths. Keep host timings and machine-specific logs outside deterministic bytes. Do not include a receipt's own hash in itself. Stage to a fresh temporary destination, validate final files and references, then publish atomically. Refuse path traversal, duplicate destinations and overwriting existing nonempty folders. Roll back a failed stage.

### Readiness and performance

Use check states pass, fail, skipped, incomplete and unavailable. A validation profile lists required checks. Mark an output verified only if all required checks pass on the same inputs and scope. Preserve legacy `pass` semantics for existing API readers while adding explicit coverage and verdict. Warnings such as allowed intersections are recorded with reasons. Report an incomplete search with visited pairs, limit and untested remainder. Never translate exhaustion into success or a fabricated collision.

A game delivery profile measures decoded meshes, surfaces, triangles, materials, textures, skin joints, weight channels, animated tracks and buffer bytes. Distinguish selected-root checks from full-document delivery. Preserve model-only budget behavior. Opaque rigid consolidation is opt-in, performed on the export copy. Group only under the same rigid frame and removable owner with compatible resolved material, UV, shading, render order and metadata. Protect sockets, named externally addressed nodes, independent animation, transparent ordering, mirrored transforms and skins. Report reasons for exclusions. Keep a source map and compare before/after geometry in world space. Treat optional lower-detail variants as separate artifacts with the same attachment contract. Never claim performance gains from fewer triangles alone.

## Failure handling, alternatives and rollout

| Failure | Required response |
| --- | --- |
| Missing or changed binding, rest mismatch, track to removed node | Name artifact, control and differing field. Refuse the incompatible pair. Preserve other editing and bundled workflows where safe. |
| Invalid weights, stale binding or untracked topology change | Select affected vertices, offer explicit repair or rebind. Never drop a skin on save. |
| Unsupported transform, invalid source, changed revision or aborted picker | Cancel without mutation. Return the smallest corrective action. |
| Missing engine, limited sampling, incompatible postprocessor | Keep output unverified. Report coverage and bundled fallback if applicable. |
| Destructive optimization or unrepresentable feature | Fall back to unoptimized output with disclosure or refuse that option. Preserve source. |

One native hierarchy avoids dual animation state. A second independent skeletal timeline would duplicate selection, keys, undo and playback. Linear blend skinning is sufficient for the first low-poly use cases, with known volume loss under twisting. Deliberately test a bent elbow and twisting chain. Defer dual-quaternion skinning, shape keys, physics cloth, general foreign skin import and automatic retargeting until a real fixture requires them.

Gate experimental authoring and export separately. Keep the reader and data-preserving save path available once a new archive format ships. Roll back by disabling new creation or the failing delivery profile, preserving existing native files and verified rigid output. [Acceptance and rollout](../implementation/acceptance.md) defines release evidence.
