# MCP efficiency implementation plan

## Filed increments

Each check confirms that a Bead exists. Epic `lowpoly-modler-1p3` owns the implementation status and dependencies. Run `bd ready --parent lowpoly-modler-1p3` to see what can start.

- [x] `lowpoly-modler-1p3.1` P0 · Add a compact scene summary and measure inspection cost
- [x] `lowpoly-modler-1p3.2` P0 · Page parts and faces with group filters and field selection
- [x] `lowpoly-modler-1p3.3` P1 · Return concise change counts from edit batches
- [x] `lowpoly-modler-1p3.4` P1 · Read bounded changes since a known revision
- [x] `lowpoly-modler-1p3.5` P0 · Ship bounded procedural expansion with linear arrays
- [x] `lowpoly-modler-1p3.6` P0 · Create radial arrays around an explicit axis and pivot
- [x] `lowpoly-modler-1p3.7` P0 · Mirror a group as an editable hierarchy
- [x] `lowpoly-modler-1p3.8` P0 · Scatter parts reproducibly from a seed
- [x] `lowpoly-modler-1p3.9` P0 · Create open tubular arcs with explicit geometry budgets
- [x] `lowpoly-modler-1p3.10` P0 · Revolve profiles into editable lathed meshes
- [x] `lowpoly-modler-1p3.11` P0 · Sweep a cross-section along a path
- [x] `lowpoly-modler-1p3.12` P0 · Select and recolor many faces atomically
- [x] `lowpoly-modler-1p3.13` P0 · Paint gradients and repeating patterns in bulk
- [x] `lowpoly-modler-1p3.14` P0 · Reuse named materials across selected surfaces
- [x] `lowpoly-modler-1p3.15` P1 · Bake procedural rotations into ordinary animation keys
- [x] `lowpoly-modler-1p3.16` P1 · Bake orbit, oscillation, pulse and staggered motion
- [x] `lowpoly-modler-1p3.17` P1 · Report geometry budgets and redundant mesh candidates
- [x] `lowpoly-modler-1p3.18` P1 · Preview and apply safe mesh simplification through MCP
- [x] `lowpoly-modler-1p3.19` P1 · Change round primitive resolution in place
- [x] `lowpoly-modler-1p3.20` P1 · Frame selected nodes and reuse camera presets
- [x] `lowpoly-modler-1p3.21` P1 · Save the active native project and create a standalone snapshot

## Delivery and measurement

Start with step 1. Steps 5, 9 and 12 are independent high-priority starting points. For a first end-to-end demo, read a summary, find a part using a projection, repeat it around a circle, recolor the result and check the new totals. The numbers identify increments. Only the explicit Beads dependencies block work.

The original inspection returned about 1.16 MB for 8,020 faces. The expanded scene reached 1.75 MB for 11,769 faces, and the optimized scene needed 699 KB for 4,046 faces. Face rows accounted for 78–93% of serialized scene content. One gradient expanded to 612 commands and one animation contained 174 keys. These observations motivate the targets. They do not measure billed tokens. The separate Three.js model had different geometry and counted triangles.

Use deterministic fixtures for like-for-like comparisons. Record UTF-8 bytes of the request, structured response and full MCP envelope separately, plus call count, authored commands, expanded work, duration and resulting mesh counts. For host-context cost, measure the excerpt actually presented to the model and use provider token telemetry only when available. Do not print full inspections or binary payloads during measurement.

## Shared integration rules

- First write a failing behavioral test for the increment. Ship its implementation, published schema, help, examples and regression checks together. Include malformed requests and the desktop MCP path. Follow [desktop MCP](../../../desktop-mcp.md) for compatibility.
- Extend [the live editor API](../../../../src/scripting/liveEditorApi.ts) and [command declarations](../../../../src/scripting/editBatchDeclarations.ts) where applicable. Keep no-argument inspection and existing response shapes available. Document the compact route first. Use `npm run mcp:schema:check` for affected schemas and exercise the [Rust sidecar](../../../../src-tauri/crates/modler-mcp/src/lib.rs) against the same fixtures.
- Expand declarative commands through the editor, with no arbitrary code execution. Validate revisions, locks, IDs and bounded output before committing. A rejected batch leaves the document unchanged. Each successful document-changing batch remains one Undo step. Preserve editable parts, paint, keys and export behavior.
- Reuse [Simplify Model](../../../../src/editor/simplifyModel.ts), [primitive builders](../../../../src/editor/primitives.ts), [scene rendering](../../../../src/scripting/sceneRender.ts) and [project lifecycle](../../../../src/editor/projectLifecycle.ts) for their respective increments.

## 1. Add a compact scene summary and measure inspection cost

**Objective** · Let an agent connect and plan work without loading face records.

**Integration** · Can start independently. Add inspect_scene({query:{kind:'summary'}}) through inspectDetails. Include revision, selection counts, part/group/face/paintable/clip totals and bounded group counts with a cursor. Count directly from the document. Lead tool help with this query and retain the existing no-argument contract.

**Tests** · Compare totals with full inspection on empty, nested and generated 4k/12k-face fixtures. Test stale cursors and prove the summary avoids constructing full inspection. Record structured JSON bytes and complete MCP response bytes separately.

**Demo** · Connect, read the current revision and totals in one call. Each reference fixture returns a first summary page under 5,000 UTF-8 bytes of structured JSON, with no face rows.

## 2. Page parts and faces with group filters and field selection

**Objective** · Read only the IDs and attributes needed for the next edit.

**Integration** · Build on `lowpoly-modler-1p3.1`. Add parts and faces queries with group or part scope, explicit descendant semantics, allowlisted fields and stable revision cursors. Return IDs even for narrow projections. Reuse existing face-paint and topology queries for detail.

**Tests** · Cover nested scopes, unknown fields, bad IDs, empty results, stale pages and stable ordering. Projected rows must equal the same fields from full inspection without materializing unrelated faces.

**Demo** · Fetch names and transforms for one group, then IDs and colors for one part. No unrelated nodes or texture data appear.

## 3. Return concise change counts from edit batches

**Objective** · Allow agents to continue after edits without another full read.

**Integration** · Build on `lowpoly-modler-1p3.1`. Add an opt-in compact result to the batch contract. Include revision, created IDs or bounded references, added/removed counts, face delta and new totals. Keep legacy affected lists and detailed failures available.

**Tests** · Compare add, delete, duplicate, mixed batches and no-ops with summary totals. Cover field validation, truncation, rejection and legacy clients.

**Demo** · Add twelve parts, use the returned revision for the next edit and reconcile counts against a summary without full inspection.

## 4. Read bounded changes since a known revision

**Objective** · Refresh cached scene data after other edits, Undo and Redo.

**Integration** · Build on `lowpoly-modler-1p3.2` and `lowpoly-modler-1p3.3`. Implement changes-since-revision with a bounded per-project journal, changed and removed IDs, scope invalidation and revision-pinned pages. Handle paint and key changes. Signal resync on evicted history or project replacement, including reused revisions.

**Tests** · Replay mixed edits into a cached scene and compare with fresh reads. Check undo/redo, stale page, replacement, eviction, empty delta and bounded memory.

**Demo** · Refresh two edited parts with a delta and projected reads. After replacing the project, obtain an explicit resync response without leaking prior IDs.

## 5. Ship bounded procedural expansion with linear arrays

**Objective** · Replace repetitive copies with one editable operation and establish shared expansion limits.

**Integration** · Can start independently. Implement linear-array as the first declarative command in the existing edit engine. Specify local offsets, source inclusion, copy/texture behavior and deterministic IDs. Preflight generated nodes, faces, work and response size across the batch. Keep the 64-command envelope while supporting bounded larger expansions.

**Tests** · Verify transforms, locked ancestors, duplicate IDs, nested parents, budget boundaries and rollback after a failing sibling command. Compare with ordinary duplicates and test undo and export.

**Demo** · Generate a row of 80 editable tiles in one command and undo it once. Over-budget input fails before any document changes.

## 6. Create radial arrays around an explicit axis and pivot

**Objective** · Author a circular assembly without listing every transform.

**Integration** · Build on `lowpoly-modler-1p3.5`. Add radial-array using the shared copy and budget path. Specify parent-local pivot, signed sweep, rotation alignment, phase and endpoint behavior for partial and complete circles.

**Tests** · Test axis choices, parent transforms, nonzero pivots, a single item, negative sweep, full-circle seam and stable ID collisions.

**Demo** · Arrange 16 editable panels evenly in one command with no overlapping endpoint. Show a partial arc and one-step Undo.

## 7. Mirror a group as an editable hierarchy

**Objective** · Duplicate symmetric assemblies with one mirror-group command.

**Integration** · Build on `lowpoly-modler-1p3.5`. Reuse duplicate-part reflection and copy semantics, remap descendant IDs and preserve hierarchy, pivots, winding, normals and paint independence. State the policy for authored keys and shared rigs, rejecting unsupported copies explicitly.

**Tests** · Test each axis, nested scales, asymmetric textures, locked children, rig membership, key handling and rollback.

**Demo** · Mirror a painted assembly, edit the mirrored side independently and verify both silhouettes in GLB.

## 8. Scatter parts reproducibly from a seed

**Objective** · Generate star and debris fields without authoring each placement.

**Integration** · Build on `lowpoly-modler-1p3.5`. Implement scatter-parts using a deterministic seed, local bounds, count, rotation/scale ranges and optional exclusion volumes. Bound placement attempts, report impossible requests and preserve normal part editability.

**Tests** · Check repeatability across runs, containment, exclusions, invalid ranges, impossible density and generated geometry limits.

**Demo** · Recreate a field of 80 fragments with a clear central region from one request and the same seed.

## 9. Create open tubular arcs with explicit geometry budgets

**Objective** · Make one low-poly curved mesh instead of a chain of overlapping primitives.

**Integration** · Can start independently. Add create-arc to the shared mesh builder and DSL. Specify radius, tube thickness, span, segment counts, caps and shading. Preflight topology size and produce stable editable face IDs.

**Tests** · Verify partial and complete circles, caps, seams, winding, normals, face counts, invalid radii and degenerate spans. Exercise painting, save/reopen and export.

**Demo** · Create a capped 270-degree arc with one command, paint one face, and show the mesh in the editor and exported GLB.

## 10. Revolve profiles into editable lathed meshes

**Objective** · Describe stepped tubular silhouettes with a compact profile.

**Integration** · Build on `lowpoly-modler-1p3.9`. Implement lathe-profile using the arc topology and budget checks. Define radius/height pairs, angular resolution, closure and axis vertices. Reject degenerate or unsupported self-intersecting profiles.

**Tests** · Test axis poles, hollow profiles, seams, winding, stable IDs, limits and archive round trips.

**Demo** · Revolve one stepped profile into a single editable housing. Inspect the triangle count, paint a band and export.

## 11. Sweep a cross-section along a path

**Objective** · Build curved trim and irregular tubing from reusable profiles.

**Integration** · Build on `lowpoly-modler-1p3.9`. Implement sweep-profile with a bounded polyline and section, deterministic frame transport, explicit end caps and open/closed path semantics. Reuse mesh validation and reject ambiguous reversals.

**Tests** · Check straight and bent paths, duplicate points, near-parallel segments, closure twist, cap normals, face budgets and invalid profiles.

**Demo** · Sweep a rectangular section around a bend. Demonstrate continuous orientation, selectable faces and a successful round trip.

## 12. Select and recolor many faces atomically

**Objective** · Apply a palette to a chosen region without one request per face.

**Integration** · Can start independently. Add reusable bounded selectors by explicit part/group scope, face IDs and local orientation or range. Ship bulk recoloring with explicit mapped-face behavior, respecting existing set-part, fill-face and atlas rules.

**Tests** · Compare selector results with explicit IDs. Verify nested locks, mixed solid and mapped faces, atlas neighbors, empty matches, stale IDs and one-step undo.

**Demo** · Recolor a band across multiple parts in one operation, leaving surrounding paint and independent copies intact.

## 13. Paint gradients and repeating patterns in bulk

**Objective** · Replace hundreds of face allocations and fills with a handful of commands.

**Integration** · Build on `lowpoly-modler-1p3.12`. Implement paint-gradient and repeating stripes over selected faces with local bounds, direction, stops, spacing and phase. Reuse atlas clipping and preflight texture capacity. Use solid face colors when sufficient.

**Tests** · Test deterministic samples at stops, reversed axes, seams, zero extents, clipped texels and atlas exhaustion without partial paint.

**Demo** · Shade a 512-face planet in at most five authored commands and apply stripes to a separate selection. Compare with the 612-command baseline and inspect exported colors.

## 14. Reuse named materials across selected surfaces

**Objective** · Let one shared palette change update multiple parts without repainting each.

**Integration** · Build on `lowpoly-modler-1p3.12`. Add stable material assignments, update and detach through the selector path. Define overrides and mapped-face precedence. Persist references through native archives and resolve appearance for GLB. Keep older documents loadable.

**Tests** · Test shared updates, local detach, duplicate semantics, missing IDs, paint precedence, deletion, undo and old/new archive compatibility.

**Demo** · Assign one material to three separate assemblies, detach one and change the other two together. Reopen and verify the exported result.

## 15. Bake procedural rotations into ordinary animation keys

**Objective** · Specify a looping spin with direction and duration in one command.

**Integration** · Can start independently. Add animate-rotation to the existing clips and key path. Sample enough quaternion keys to preserve signed full turns, specify frame range and local axis, preserve rest scale and require explicit handling of overlapping keys.

**Tests** · Test positive and negative turns, midpoints, nonidentity rest poses, conflicts, loop closure, invalid ranges, key budgets and exported playback.

**Demo** · Author three counter-rotating arcs over 288 frames in three commands. Check intermediate orientation and matching endpoints in the editor and GLB.

## 16. Bake orbit, oscillation, pulse and staggered motion

**Objective** · Create related motion across groups without hand-writing sampled poses.

**Integration** · Build on `lowpoly-modler-1p3.15`. Reuse the rotation baker for pivot orbits, positional oscillation, scale pulses and per-target phase offsets. Define sampling, conflicts, local space, loop endpoint and scale rules.

**Tests** · Test phase order, frame rounding, zero amplitude, scale bounds, nested targets, repeated edits and one failed target rolling back the batch.

**Demo** · Recreate a ten-track 12-second reference loop with at most 15 motion commands. Verify the sampled motion, editable keys and closed endpoints.

## 17. Report geometry budgets and redundant mesh candidates

**Objective** · Identify expensive parts and potential waste without reading every face.

**Integration** · Build on `lowpoly-modler-1p3.2`. Extend scoped inspection with ranked per-part and group counts. Distinguish polygons from rendered triangles. Report duplicates, hidden flags and likely enclosure separately with evidence and uncertainty. Bound candidate searches and avoid automatic deletion.

**Tests** · Compare totals to mesh triangulation, exercise shared edges, hidden parts, nested transforms, animated parents and partial intersections. Verify candidate limits and no mutation.

**Demo** · Find high-cost spheres inside larger meshes on a fixture and report potential savings. An intersecting visible neighbor is not classified as safely removable.

## 18. Preview and apply safe mesh simplification through MCP

**Objective** · Show expected savings and simplify editable geometry without losing authored work.

**Integration** · Build on `lowpoly-modler-1p3.17`. Expose the existing editor simplifyModel path for a scoped read-only preview and matching revision-checked apply. Report skipped parts, reasons and before/after face and triangle counts. Treat enclosure hints separately from seam merging.

**Tests** · Compare predicted and actual counts and respect locked, hidden, split, nonmanifold and nonuniform painted surfaces. Cover stale previews, unchanged results, rollback and Undo.

**Demo** · Preview and simplify a fixture in two calls, inspect preserved detail and restore the original with one Undo.

## 19. Change round primitive resolution in place

**Objective** · Reduce tessellation without deleting and recreating every part.

**Integration** · Build on `lowpoly-modler-1p3.17`. Add set-primitive-segments for a bounded selection of eligible cylinders, spheres and tubes. Preflight savings, preserve IDs, parent transforms, pivots, shading, keys and rig membership. Refuse unsafe topology or paint remaps with specific reasons.

**Tests** · Cover supported resolutions, edited meshes, mapped faces, locks, animation, stale revision and undo. Compare predicted counts with actual geometry and GLB.

**Demo** · Reduce a set of 32-segment cylinders to eight segments in one edit after preview. Verify stable part IDs, matching motion and explicit skips for unsupported parts.

## 20. Frame selected nodes and reuse camera presets

**Objective** · Make consistent before-and-after renders and allow explicit viewport framing.

**Integration** · Can start independently. Extend render_scene with named views, target IDs, fit padding and zoom. Resolve bounds at the requested frame. Keep renders read-only. Provide a separate explicit desktop view action for applying and restoring framing without editing the model.

**Tests** · Test aspect ratios, empty and missing targets, animated bounds, clipping, unsupported hosts, stale revisions and unchanged revision, history, selection and playhead.

**Demo** · Render the same close-up before and after an edit, then explicitly apply and restore that view in the editor.

## 21. Save the active native project and create a standalone snapshot

**Objective** · Finish a modeling session with a reopenable native artifact.

**Integration** · Can start independently. Use projectLifecycle and the desktop save adapter. Pin generation and revision, use the active authorized destination for Save, and expose a separate native snapshot without changing the dirty baseline. Return clear unsaved, canceled, busy and stale outcomes without exposing raw paths.

**Tests** · Test failed writes, cancel, unsaved projects, edits during save, project replacement, read-only snapshot and recovery. Reopen archives and compare painted geometry, hierarchy and keys.

**Demo** · Save an existing project, make and reopen a separate native snapshot, then demonstrate a newer edit staying dirty during an earlier save.
