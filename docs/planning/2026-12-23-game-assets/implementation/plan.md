# Game asset implementation plan

Epic `lowpoly-modler-g833` · Planning record `lowpoly-modler-z6wr` · [Architecture](../design/detailed-design.md) · [Acceptance](acceptance.md) · [Findings](../research/findings.md)

## Delivery index

Beads owns status, claims and dependencies. This index maps one demonstrable increment to each record. R1 and R2 are the original review issues. The other 24 live under the new epic. Start at the four rows marked Start. Each change includes implementation, a regression case, user-facing diagnostics and a working demo.

| Step | Bead | Outcome | Priority | Requires |
| --- | --- | --- | --- | --- |
| [R1](#r1) | `lowpoly-modler-xmzk` | Measure export budgets on rigged assets | P1 | Start |
| [R2](#r2) | `lowpoly-modler-v2vm` | Verify library playback on actual imported models | P1 | Start |
| [R3](#r3) | `lowpoly-modler-g833.1` | Compare rig definitions across files | P1 | Start |
| [R4](#r4) | `lowpoly-modler-g833.2` | Create a project from a reusable rig and define slots | P1 | R3 |
| [R5](#r5) | `lowpoly-modler-g833.3` | Swap a rigid component on an animated host | P1 | R4 |
| [R6](#r6) | `lowpoly-modler-g833.4` | Expose a game delivery check in the editor and API | P1 | R1, R3 |
| [R7](#r7) | `lowpoly-modler-g833.5` | Stage a reusable rigid asset family | P1 | R2, R3, R5, R6 |
| [S0](#s0) | `lowpoly-modler-g833.6` | Qualify a skeletal library representation in Godot | P1 | Start |
| [S1](#s1) | `lowpoly-modler-g833.7` | Edit skeletal controls through existing groups | P1 | R4, S0 |
| [S2](#s2) | `lowpoly-modler-g833.8` | Bind a continuous mesh and evaluate a bend | P1 | S1 |
| [S3](#s3) | `lowpoly-modler-g833.9` | Commit weights safely and protect mesh edits | P1 | S2 |
| [S4](#s4) | `lowpoly-modler-g833.10` | Use evaluated geometry across interactive surfaces | P1 | S3 |
| [S5](#s5) | `lowpoly-modler-g833.11` | Export a bundled skinned GLB | P1 | S4, R6 |
| [S6](#s6) | `lowpoly-modler-g833.12` | Share a skeletal library across model variants | P1 | S5, R2 |
| [W1](#w1) | `lowpoly-modler-g833.13` | Author, inspect and repair joint weights | P1 | S4 |
| [W2](#w2) | `lowpoly-modler-g833.14` | Bind a procedural chain from its cross sections | P2 | W1, S5 |
| [W3](#w3) | `lowpoly-modler-g833.15` | Transfer weights to a fitted replacement | P2 | W1 |
| [M1](#m1) | `lowpoly-modler-g833.16` | Exchange weighted components in a live rig | P1 | R5, S6, W1 |
| [M2](#m2) | `lowpoly-modler-g833.17` | Equip modules on the same Godot actor | P1 | M1, R7 |
| [A1](#a1) | `lowpoly-modler-g833.18` | Unify pose solving, planted intervals and playback timing | P1 | R3 |
| [A2](#a2) | `lowpoly-modler-g833.19` | Review clearance on the actual animated configuration | P1 | A1, R5, S4 |
| [A3](#a3) | `lowpoly-modler-g833.20` | Expose authoring and diagnostics through bounded MCP operations | P1 | M1, A2, W2, W3 |
| [O1](#o1) | `lowpoly-modler-g833.21` | Consolidate eligible rigid geometry at export | P2 | R5, R6 |
| [O2](#o2) | `lowpoly-modler-g833.22` | Offer optional lower-detail assets with binding checks | P2 | O1, A2, M1 |
| [V1](#v1) | `lowpoly-modler-g833.23` | Validate a matrix of interchangeable assemblies | P1 | M2, A2, W2, W3 |
| [V2](#v2) | `lowpoly-modler-g833.24` | Publish a verified mixed family through editor and CLI | P1 | V1, R7, A3, O1 |

## Delivery order and stop conditions

| Release | Work | Decision at the end |
| --- | --- | --- |
| A · Rigid | R1–R7 | A second author can ship a verified family without adopting bones. Keep this release if later experiments stop. |
| B · Bend | S0–S5 with W1 for artist-ready weight editing | Proceed to modular skin exchange only after rest and bent samples agree across Modler, decoded GLB and Godot. |
| C · Exchange | S6, M1–M2 | Show one live actor switching modules and two independent instances with one library. If separate libraries fail, retain bundled output and mark the pairing unverified. |
| D · Scale | A1–A3, W2–W3, O1, V1–V2 | A fresh checkout can reproduce the verified family. Document exactly which combinations passed and where coverage ended. |
| Optional | O2 | Accept lower-detail copies only where preservation is measured. Skip this increment if the target platform does not need it. |

**First demonstration.** Run the real checks on the two cars, compare an independently captured mismatched door and measure both valid budgets. Present the failure in a form an artist can resolve. This is useful even if the skeletal work is postponed.

**Earliest deformation demonstration.** Run S0 alongside the rigid work. Follow R3 → R4 → S1 → S2 to the bend preview. Add S3, S4, R6 and S5 to reach a saved, engine-playable arm. Keep W1 and S6 independently reviewable after their prerequisites.

**Earliest plug-and-play demonstration.** Finish the rigid package in parallel with the arm. Join both streams through M1 and M2. Existing hand-assigned weights are sufficient for this proof. Procedural generation, garment transfer and LOD do not block it.

### Coordination

| Boundary | Coordination rule |
| --- | --- |
| Document and archives | R4 establishes optional slot/family fields. S1 and S3 extend them in order. Allocate the next free format version at integration and align all archive writers. |
| Engine harness | R2 owns the original command and process orchestration. S0 uses its own lab fixtures. S6 integrates the proven profiles. M2 owns the example loader. Keep versioned import presets together. |
| Editor | R6 owns the delivery panel. S1 owns control editing. W1 owns weight editing. A1 owns solving and playback. Share a single transaction API and isolate changes to App and Viewport. |
| Geometry and delivery | S4 owns pose evaluation. S5 owns joint serialization. O1 works on a separate projection before the writer. Do not merge a change that silently reorders joint streams. |
| Automation | Land pure planners with each increment. A3 integrates public catalog, permissions, schemas, help and end-to-end recipes. Verify R6's earlier read-only surface still works. |

Use `bd ready --parent lowpoly-modler-g833` for children. Read `bd show lowpoly-modler-xmzk` and `bd show lowpoly-modler-v2vm` separately. Start with the failure described in the record, use a disposable native fixture, then run the [applicable gates](acceptance.md). Report before/after observations, source files, tests, engine and host versions, unverified paths and any constraints discovered. Never count a mock or unavailable host as an engine pass.

## Implementation increments

### R1

**Measure export budgets on rigged assets.** Fix the false limit failure while keeping static subgroup export restrictions.

**Implementation.** Separate the geometry counting view in `src/scripting/assetCheck.ts` from the file-producing scope in `sceneExport.ts`. Distinguish the selected root and the delivered document. Preserve the legacy pass flag and add explicit measured, skipped and unavailable states.

**Start with tests.** Reproduce on the two car fixtures with 100/100 limits, exact limits and one below. Include an unrelated root, absent profile and a partial rig cut. Compare measured counts to the decoded model-only file.

**Integration.** This can start against the current repository. Keep the guard against partial rig export. R6 consumes the measurement result.

**Demo.** Both valid cars report 3/3 and 4/4 meshes/surfaces. A real overage names the exceeded field and partial coverage stays visible.

### R2

**Verify library playback on actual imported models.** Promote the rigid Godot examples into a repeatable command covering model and library pairs.

**Implementation.** Extend `scripts/godot-roundtrip/` with an additive pair mode. Generate the shared-car fixtures via the production exporter, import with the recorded profile in a clean stage, resolve every path and sample actual transforms. Keep existing model and material diagnostics.

**Start with tests.** Reproduce the independent Pilot Door capture, then break a rest transform without changing paths. Distinguish an unavailable engine from a passing run. Include two positive models, both clips and the current chair check.

**Integration.** This can start against the current repository. Reuse scripts/godot-roundtrip/runner.mjs and compare.mjs. S0 owns skeletal probes.

**Demo.** One invocation verifies both models. The altered variant fails with the track and expected binding even while its wheels move.

### R3

**Compare rig definitions across files.** Give a family a stable, inspectable compatibility contract independent of local document IDs.

**Implementation.** Add a pure comparison module beside `src/editor/sharedRig.ts` and expose a bounded comparison of two native fixtures through a local CLI. Project only stable names, parents, rest fields, units and export profile. Record canonicalization and field-specific differences.

**Start with tests.** Begin with compatible renamed meshes and incompatible imported families that pass their individual checks. Test different IDs, ordering, duplicate names, opposite quaternion signs, changed pivots, parent paths and variable optional slots.

**Integration.** This can start against the current repository. Use the same comparer in project creation, module replacement and handoff.

**Demo.** A local comparison identifies a moved hinge before any GLB is generated. Reordering mesh records changes no binding.

### R4

**Create a project from a reusable rig and define slots.** Start a second asset on the same controls without rebuilding the hierarchy.

**Implementation.** Extend `src/ui/AnimationRigPanel.tsx`, `src/editor/sharedRig.ts`, `document.ts` and storage. Add explicit rig source selection, control mapping preview, rest guide, removable reference geometry, slots and optional library clips. Use the native picker and reuse socket datums. Reuse names on fresh IDs.

**Start with tests.** Test imported clips and poses, missing parents, socket exclusions, undo, cancel, older archives, worker saves, incompatible family and reopening without the source. Preserve current rigid capture.

**Integration.** Build on [R3](#r3). Preserve the earlier demonstrations and include the relevant negative case from the acceptance matrix.

**Demo.** Create a second vehicle from a saved car rig. Install a wheel mount, reopen the file and play Drive under the same binding paths.

### R5

**Swap a rigid component on an animated host.** Replace a wheel, shell plate or tool while keeping every existing host key.

**Implementation.** Add a pure rest-space replacement planner beside `componentInsert.ts` and `socketFit.ts`. Connect My Props and the Rig tree. Preserve static snap refusal on animated frames. Check ownership, external references, remapping, resource sharing, locks and source identity.

**Start with tests.** Start with a keyed wheel ancestor. Test a nonzero socket pivot, opposing mating axes, stale preview, blocked references, incompatible roles, duplicate owners, cancellation and exact undo/redo. Compare host keys and transforms before and after.

**Integration.** Build on [R4](#r4). Preserve the earlier demonstrations and include the relevant negative case from the acceptance matrix.

**Demo.** Swap two wheel sizes at the middle of Drive, scrub, undo and redo. The pivot remains fixed and the unrelated door animation is identical.

### R6

**Expose a game delivery check in the editor and API.** Show what will be exported, what was checked and which issues need attention.

**Implementation.** Extend `GlbExportDialog.tsx`, `glbExportDialogModel.ts`, `exportSummary.ts` and `liveEditorApi.ts`. Share a profile-based planner across UI and inspection. Include clip targets, loop intent, displacement, unsupported lanes, asset scope and actual limits. Link findings to selections.

**Start with tests.** Exercise stale checks, missing engine, incomplete contact pages, invalid numeric limits, empty projects, multiple roots, texture changes, marker-only clips, translating loops and valid legacy exports. Include keyboard and small-screen operation.

**Integration.** Build on [R1](#r1), [R3](#r3). Preserve the earlier demonstrations and include the relevant negative case from the acceptance matrix.

**Demo.** An artist sees exactly why one package is incomplete, corrects its settings, and verifies a second package without modifying the model.

### R7

**Stage a reusable rigid asset family.** Deliver a verified package with two editable variants, one clip library and substitutable rigid parts.

**Implementation.** Extend `scripts/stage-model/` with an opt-in family mode and reuse the production GLB writer. Implement manifest, receipt, coverage and atomic destination handling. Include a complete base model and a separate module projection that safely preserves its mount. Use R2 on the final files.

**Start with tests.** Add a clean deterministic rebuild, a repeated module, invalid path, partial write, changed library and stripped metadata tests. Preserve the current model-only command and receipt v1. Check imported names, frames, seconds and marker metadata.

**Integration.** Build on [R2](#r2), [R3](#r3), [R5](#r5), [R6](#r6). Preserve the earlier demonstrations and include the relevant negative case from the acceptance matrix.

**Demo.** Build the rigid demonstration from saved native inputs, play the same clips on both variants in Godot and name any failed pairing before publication.

### S0

**Qualify a skeletal library representation in Godot.** Determine exactly which minimal glTF representations retain valid skeletal animation targets.

**Implementation.** Recreate the planning experiment under `scripts/godot-roundtrip/` as an independent diagnostic. Use the installed GLTFExporter with a narrowly scoped extension for mesh-free skin metadata. Compare ordinary channel nodes, declared skin without mesh and a skinned bundle. Record importer options and engine version.

**Start with tests.** Use the two-joint bend from the evidence. Validate emitted GLB bytes and paths. Remove the unreferenced skin to model optimization. Inspect rotation and sampled tip. Exercise postprocessor loss, an extra hierarchy level and nonzero pivot offset.

**Integration.** This can start against the current repository. Keep this diagnostic isolated from the shipping writer until the fixture passes. Coordinate only the launcher with R2.

**Demo.** Publish a runnable diagnostic choosing an approved library profile or a clear unsupported result with a bundled fallback. Do not build the library path on a guessed importer convention.

### S1

**Edit skeletal controls through existing groups.** Create and pose bones with an explicit root while retaining the native clip model.

**Implementation.** Add an opt-in skeletal profile and bone guides to RigTree, rigOverlay, rigPicking and AnimationRigPanel. Convert eligible groups through a dry run. Use binding names and stable parent references. Reject unsupported scale keys, disconnected bones and unsafe conversion. Preserve existing carrier exports.

**Start with tests.** Start with a pivoted two-link arm. Compare local and world frames between profiles. Cover end guides, zero-length joints, selection, ordinary animation keys, display renames, cancellation, recapture and archive recovery.

**Integration.** Build on [R4](#r4), [S0](#s0). The skeletal reader needs a version gate before any files can be saved.

**Demo.** Build or convert an arm, bend the elbow in Animate, save, reopen and scrub the same clip. Unimplemented skeletal exports give an explicit reason.

### S2

**Bind a continuous mesh and evaluate a bend.** Produce a first visible deformation using a source-vertex weight table and a CPU reference evaluator.

**Implementation.** Add a pure palette evaluator using `sceneMath.ts` and `animationPose.ts`. Map `meshGeometry.ts` face corners to source vertices. Preview rigid assignment and two-joint interpolation in an isolated read-only pose view. Hold results in a transient plan until persistence and edit safety land.

**Start with tests.** Compute the expected tip and blended midpoint analytically. Include nonidentity mesh rest, a moving root, joint pivots, seam duplicates, split normals, an invalid row and out-of-range bind references. Compare rest points and one-weight rigid transforms.

**Integration.** Build on [S1](#s1). Do not expose commit until S3 makes data loss impossible.

**Demo.** Scrub the temporary arm preview from straight to bent. One continuous mesh follows both joints. Cancel leaves revision and archive unchanged.

### S3

**Commit weights safely and protect mesh edits.** Make the first bound mesh editable, recoverable and impossible to lose silently.

**Implementation.** Implement native skin records, structural checks, bind/rebind/unbind transactions, archive versioning, checkpoints, worker codecs and undo. Audit topology and object mutations, block operations without provenance, and prevent unsupported static export or insertion of weighted data. Offer an explicit bind-space editing mode.

**Start with tests.** Test archive fidelity, incremental saves, malformed and oversized weights, deletion, rescaling, rig changes, generator refresh, duplication, simulated older readers, UV edits and refusal of unimplemented render or export paths. A stale plan must fail without partial mutation.

**Integration.** Build on [S2](#s2). Keep the skin preview gated until S4 is complete.

**Demo.** Commit the arm skin, save and reopen it, move a vertex in rest space and preview the same bend. Unsupported destructive edits explain what would be lost.

### S4

**Use evaluated geometry across interactive surfaces.** Make the displayed pose agree with selection, overlays, bounds and motion evaluation.

**Implementation.** Integrate the CPU oracle with viewport/sceneObjects.ts, `meshGeometry.ts`, picking, animation playback, editorRenderer, offscreen render paths and spatial queries. Resolve palettes once per rig and sample. Use typed caches keyed by source and time. Add GPU evaluation only after profiling against the oracle.

**Start with tests.** Pick a triangle that moved away from its rest location. Compare hit IDs, bounds, edges, lighting, UVs, clipping and contact queries at keys and between keys. Exercise time jumps, revisions, cache eviction, disposal and mixed rigid/skinned scenes.

**Integration.** Build on [S3](#s3). Run the baseline and performance comparison described in the acceptance matrix.

**Demo.** Select a bent forearm at its visible position. Scrub it while an attached rigid cuff and the measured bounds follow together.

### S5

**Export a bundled skinned GLB.** Complete the first standalone skeletal model from native authoring to engine playback.

**Implementation.** Add a skeletal path in `exportGlb.ts` alongside the rigid path, sharing material derivation and time conversion. Map control carriers to joint-local TRS, expand joint attributes, emit inverse binds and preserve rigid attachments. Extend counts and diagnostics. Enable only tested modes.

**Start with tests.** Validate actual bytes with Khronos, Three.js and Godot. Check rest, bent and interpolated positions, weights and indices, winding, textured seams, joint counts, nonzero pivots, animated root and absence of double transforms. Re-run all rigid export suites.

**Integration.** Build on [S4](#s4), [R6](#r6). Do not enable library export until S6 validates it on actual pairs.

**Demo.** Open the bundled arm in Godot, seek the bend and measure the same moving tip and cuff as in Modler.

### S6

**Share a skeletal library across model variants.** Let two differently shaped bodies use the same skeletal clip file.

**Implementation.** Add skeletal model-only and animation-library profiles using the S0 result. Integrate library eligibility, final-byte validation and importer probing. Check actual bone names, rest transforms, binding matrices, track paths and time sampling. Keep legacy rigid libraries separate.

**Start with tests.** Use two meshes with different IDs, counts and weights. Verify no geometry in the mesh-free path. Test a renamed bone, wrong rest, independent bone order, stripped declaration, direct part key, unsupported importer and mixed-profile refusal.

**Integration.** Build on [S5](#s5), [R2](#r2). Preserve the earlier demonstrations and include the relevant negative case from the acceptance matrix.

**Demo.** An arm and a second sleeve model play Bend from one imported library. A deliberately mismatched joint reports its binding instead of remaining silently still.

### W1

**Author, inspect and repair joint weights.** Give artists precise control over a skinned region with a low-friction first bind.

**Implementation.** Support nearest segment and envelope previews, selected-vertex numeric assignment, an influence heatmap, brush strokes, normalize, smooth, lock and explicit mirror maps. Add bounded unbound and excessive-loss reports. Keep generated weights deterministic.

**Start with tests.** Exercise zero-length segments, ambiguous mirrors, disconnected islands, locked sums, five-way ties, shared vertex seams and single-stroke undo. Preserve IDs through supported moves and reject edits without provenance.

**Integration.** Build on [S4](#s4). Preserve the earlier demonstrations and include the relevant negative case from the acceptance matrix.

**Demo.** Repair an elbow crease in a posed preview, mirror it to the other side and show no influence change outside the selected region.

### W2

**Bind a procedural chain from its cross sections.** Generate a continuous flexible asset without hand-assigning every ring.

**Implementation.** Connect the existing longitudinal loft recipe to a chain planner. Use station distances, local tangents and stable orientation across bends. Produce an ordered chain and adjacent weights. Offer a baked copy if live regeneration cannot guarantee vertex provenance.

**Start with tests.** Cover uneven sections, close folded segments, repeated stations, cap vertices, taper, rapid curvature and a regeneration that changes ring count. Check continuity, rigid fins and clean rollback on ambiguous mapping.

**Integration.** Build on [W1](#w1), [S5](#s5). Coordinate with the existing procedural authoring project. Do not introduce a second generator framework.

**Demo.** Create and animate a low-poly fish or hose. Reuse the same procedural binding logic on the second shape and inspect the exported bend.

### W3

**Transfer weights to a fitted replacement.** Fit a separate deforming accessory to an existing rig using a reference mesh.

**Implementation.** Use a bounded spatial index in rest space. Filter source regions by binding set, distance, surface direction and selection. Interpolate barycentrically, deduplicate, keep the best four and report discarded mass. Offer manual resolution and cancellable preview.

**Start with tests.** Test a folded arm close to the torso, opposite normals, outliers, coincident triangles, zero-area source, asymmetric geometry and locked rows. Do not guess between ambiguous matches. Compare deterministic reruns.

**Integration.** Build on [W1](#w1). Preserve the earlier demonstrations and include the relevant negative case from the acceptance matrix.

**Demo.** Project weights to a jacket. Highlight ambiguous armpit vertices, repair them manually, then scrub the base walk without changing its keys.

### M1

**Exchange weighted components in a live rig.** Install separate rigid and skinned parts on one already animated asset.

**Implementation.** Extend the replacement transaction and module writer. Use family-space rest geometry and remap by stable binding. Strip no shared materials or foreign references. Deliver a self-contained skinned module and explicit compatible slot metadata with a preview of missing dependencies.

**Start with tests.** Test left and right sleeves, a hard shell, out-of-order source joints, two modules sharing paint, repeated swaps, stale sources and incompatible parents. Confirm the host rig and animation tracks are unchanged across undo/redo and archive reload.

**Integration.** Build on [R5](#r5), [S6](#s6), [W1](#w1). Preserve the earlier demonstrations and include the relevant negative case from the acceptance matrix.

**Demo.** Replace a sleeve and rigid tool independently under one moving arm. Show that the tool, sleeve and elbow remain aligned with no duplicate control hierarchy.

### M2

**Equip modules on the same Godot actor.** Prove that exported components are interchangeable in an actual consumer.

**Implementation.** Add a small reference adapter under `scripts/godot-roundtrip/`. Resolve the family contract, rigid anchors and imported Skeleton3D. Remap binds per actor, preserve rest space and attach the candidate before removing the old item. Verify the module is independent of its donor scene.

**Start with tests.** Equip mid-clip and after reloading. Include two simultaneous actors using the same source resource, an absent bone, bad inverse bind, reversed local order, culling bounds, repeated swaps and freeing the donor. Measure active player time and node/resource counts.

**Integration.** Build on [M1](#m1), [R7](#r7). Call the consuming adapter from the verification command and record imported paths.

**Demo.** Two instances run one library with different gear. Switching one actor leaves the other intact. A rejected replacement preserves the previously equipped item.

### A1

**Unify pose solving, planted intervals and playback timing.** Make high-quality motion authoring discoverable on any compatible control chain.

**Implementation.** Join existing poseLibrary, twoBoneSolver, pointConstraint, animationTargetEdits and timeline surfaces into a preview, bake and review flow. Extend `poseTransition.ts` with an opt-in eased bake and an endpoint comparison across clips. Show poles, reachability, motion arcs, replaced keys, marker times, loop closure and root displacement. Keep 24 fps source and sample continuously at presentation time.

**Start with tests.** A foot or gripper holds a fixed point. Test a near-straight chain, unreachable pose, changed hierarchy, preserved unrelated scales, whole turns, seam checks and a 96-frame interval at 24, 30, 60 and 120 Hz. Compare direct and eased transitions, preserve exact endpoints and reject overwriting existing keys without an explicit choice. Confirm a single undo restores prior keys.

**Integration.** Build on [R3](#r3). Preserve the earlier demonstrations and include the relevant negative case from the acceptance matrix.

**Demo.** Author a mechanical reach and a planted step with the same solver. Show that changing playback sampling leaves contact times and total duration unchanged.

### A2

**Review clearance on the actual animated configuration.** Find intersections, foot drift and socket misalignment under movement with explicit coverage.

**Implementation.** Extend animationMotionReview, runMotionReview and motion-analysis. Share sampled palettes and geometry bounds, then run exact tests on bounded candidate pairs. Include pose extremes, marker times, fractional samples and seam frames. Record intentional contacts separately.

**Start with tests.** Use an oversized rigid shell against a deforming limb, a missed between-key contact, a known safe moving pair, a reduced pair budget and a stale worker response. Verify frame jumps and affected IDs in the UI.

**Integration.** Build on [A1](#a1), [R5](#r5), [S4](#s4). Preserve the earlier demonstrations and include the relevant negative case from the acceptance matrix.

**Demo.** The report selects the first colliding pose and shows the touched parts. Exhausting a search limit returns incomplete and names the untested range.

### A3

**Expose authoring and diagnostics through bounded MCP operations.** Let a smaller agent author and verify a complete variant through the same safe operations as the editor.

**Implementation.** Reuse editBatchDeclarations, editPreflight, liveEditorApi and the active catalog. Expose rig creation or adoption, scoped weights, envelope and chain bind, transfer, swap, clip sample and coverage operations. Use semantic selection and paged summaries. Regenerate schemas and verify Rust host routing.

**Start with tests.** Test UI versus DSL output, limited profiles, old hosts, stale generations, cancellation, duplicate apply, bounded page sizes, schema drift, invalid IDs and native picker restrictions. Verify only one committed revision per accepted action.

**Integration.** Build on [M1](#m1), [A2](#a2), [W2](#w2), [W3](#w3). Coordinate API and generated schema changes, including the installed sidecar.

**Demo.** Using a disposable fixture, discover the available operations, bind a chain, replace a part and diagnose one motion conflict without downloading every vertex or repeating edits.

### O1

**Consolidate eligible rigid geometry at export.** Reduce runtime fragmentation while preserving editable parts and equipment boundaries.

**Implementation.** Build an opt-in export projection using existing material keys. Merge only compatible rigid siblings in a common frame. Preserve protected nodes and flat normals, avoid order-dependent materials, and report per-source ownership and savings. Measure the decoded result rather than editor parts.

**Start with tests.** Use repeated same-material panels and a protected animated door, socket, module boundary and semitransparent detail. Compare world triangles, winding, UVs, material bindings, transforms and counts. Reject unsafe mirrored or nonrepresentable transforms.

**Integration.** Build on [R5](#r5), [R6](#r6). Preserve the earlier demonstrations and include the relevant negative case from the acceptance matrix.

**Demo.** A 100-panel fixture consolidates its safe subset while the door remains animated and removable. Report counts for both profiles and prove unchanged source bytes.

### O2

**Offer optional lower-detail assets with binding checks.** Produce lower-detail delivery variants without damaging slots or skin data.

**Implementation.** Start with the existing simplify preview on rigid copies. Remap weights only where the reducer returns verifiable provenance. Otherwise preserve weighted pieces and report exclusions. Compare material, seam and socket errors and sample deformation at extremes. Never rewrite the native model.

**Start with tests.** Test small pieces, disconnected islands, a weighted elbow, seam protection, impossible target and failed simplification. Verify before and after counts, source map, stable paths and bounded error or explicit exclusion.

**Integration.** Build on [O1](#o1), [A2](#a2), [M1](#m1). This is optional for the first production package. It must never alter V2 defaults.

**Demo.** A family exports a cheaper rigid variant and the same library. A requested reduction that would damage a sleeve remains unapplied with a reason.

### V1

**Validate a matrix of interchangeable assemblies.** Choose representative combinations and reproduce failures without editing a production scene.

**Implementation.** Add a cancellable batch planner over a family and module catalog. Cover nominal, boundary and pairwise combinations, plus explicitly requested tuples. Reuse R6 and A2, cache by source, rig and selection, and keep an exact list of tested and excluded combinations.

**Start with tests.** Use the mixed-character, vehicle and continuous-chain fixtures. Test invalid slot combinations, a three-way failure missed by pairwise coverage, truncation, cache invalidation, interrupted runs and deterministic issue ordering.

**Integration.** Build on [M2](#m2), [A2](#a2), [W2](#w2), [W3](#w3). Preserve the earlier demonstrations and include the relevant negative case from the acceptance matrix.

**Demo.** From a batch report, reopen a failing combination at the problem frame, swap the offender, then recheck only the affected cases.

### V2

**Publish a verified mixed family through editor and CLI.** Finish a single repeatable route from native projects to playable game assets.

**Implementation.** Extend the family package to canonical skeletal models, modules, clips, optional rigid optimization and reports. Provide a UI entry and documented CLI/headless recipe using the same delivery planner. Include engine-side examples for a prop, shared vehicle, flexible chain and mixed actor. Document limitations, fallback and migration.

**Start with tests.** Run deterministic double builds, validate all final bytes, use the clean Godot fixture and deliberately corrupt one library. Exercise stale paths, missing importer, mid-write failure, unsupported GPU host and representative authoring performance. Check all old export modes.

**Integration.** Build on [V1](#v1), [R7](#r7), [A3](#a3), [O1](#o1). Release A through C remain independently usable. Include O2 output only when qualified.

**Demo.** A second author follows the guide from a clean project, creates a variant, verifies the package, then hot-swaps a module without repairing node paths. A negative package reports the failing artifact and cannot claim verification.
