# Implementation plan for optional normal maps

- [ ] 1. `lowpoly-modler-7t3.1` Import and light an optional normal PNG end to end
- [ ] 2. `lowpoly-modler-7t3.2` Add shared-page controls and a lit comparison view
- [ ] 3. `lowpoly-modler-7t3.3` Paint independent grayscale height and derive normals
- [ ] 4. `lowpoly-modler-7t3.4` Seed editable height from selected paint
- [ ] 5. `lowpoly-modler-7t3.5` Preserve relief through copying, UV edits and geometry workflows
- [ ] 6. `lowpoly-modler-7t3.6` Export resolved normals and tangents in GLB
- [ ] 7. `lowpoly-modler-7t3.7` Retain supported normals when importing GLB and glTF
- [ ] 8. `lowpoly-modler-7t3.8` Expose bounded relief edits and inspection through MCP
- [ ] 9. `lowpoly-modler-7t3.9` Add Godot material reporting and a directional lighting fixture
- [ ] 10. `lowpoly-modler-7t3.10` Bound normal-map memory and complete large-scene delivery

## Delivery sequence

Beads epic `lowpoly-modler-7t3` owns status and dependencies. This checklist maps each ticket to its delivery step. [Detailed design](../design/detailed-design.md) records assumptions and shared contracts. No implementation is authorized by this plan.

Start each increment with a failing fixture for the behavior below. Implement the smallest working path, run affected suites, demonstrate it and attach evidence before closing its ticket. Use new synthetic fixtures and disposable sessions throughout. Keep existing examples unchanged.

```mermaid
flowchart TD
  A[1 PNG vertical slice] --> B[2 Controls and preview] --> C[3 Height painting]
  C --> D[4 Color seed]
  C --> E[5 Editing safety]
  C --> F[6 GLB export]
  D --> H[8 MCP]
  E --> H
  F --> G[7 glTF import]
  F --> I[9 Godot diagnostics]
  E --> J[10 Performance and delivery]
  G --> J
  H --> J
  I --> J
```

After step 3, color generation, editing safety and export can proceed independently. Coordinate changes to shared texture records and fixtures. Godot diagnostics depend directly on export so that the Modler importer cannot mask a delivery problem.

## 1. Import and light an optional normal PNG end to end

**lowpoly-modler-7t3.1** · Entry point

Prove the full path on a synthetic mapped page while keeping plain projects unchanged.

**Implementation and integration** — Extend TextureRecord, document validation, manifest, archive and worker transfer. Add a minimal Paint action for a matching RGB/RGBA PNG, with remove and Undo. Bind linear data through TextureCache and the custom lighting shader. Establish tangent orientation and a safe fallback. Guard any operation that would discard the new field until its preservation work lands.

**Tests** — Begin with a legacy archive, a mixed archive and a known directional PNG. Cover missing assignment, invalid dimensions, corrupt declared image, flat control, save/reopen, worker decode and undo. Verify layouts, materials and cameras survive the new version. Compile and render the shader in WebGL.

**Demo** — Import an asymmetric ridge, rotate the key light, save and reopen. Show reversed bright edges, an unchanged flat control and identical triangle counts.

## 2. Add shared-page controls and a lit comparison view

**lowpoly-modler-7t3.2** · Requires `lowpoly-modler-7t3.1`

Make page ownership, strength and source replacement predictable.

**Implementation and integration** — Extend TextureCanvas and Paint controls with page dimensions, referenced parts, strength, enable, replace, remove and a temporary continuous-light view. Normalize DirectX input only on request. Check revision, generation and shared locks at commit.

**Tests** — Test cancel, stale file selection, same-color pages with different normals, disabled versus deleted, fractional and zero strength, shared locks, undo and redo. Verify unlit and ordinary dither-off behavior.

**Demo** — Toggle flat and lit views, adjust strength, switch shared pages and undo a replacement. Confirm unrelated parts retain their own lighting.

## 3. Paint independent grayscale height and derive normals

**lowpoly-modler-7t3.3** · Requires `lowpoly-modler-7t3.2`

Create raised and recessed marks without repainting color.

**Implementation and integration** — Add a height source and lossless single-channel persistence. Route height pencil, line, rectangle, fill, sample and reset through existing gesture transactions. Generate island-aware gradients and preview dirty texels plus a one-pixel halo.

**Tests** — Start with neutral, ramp and opposing-step golden data. Check both axes, borders, disconnected islands, mirrored UVs, cancel, one Undo per gesture, byte-identical color and height after reopen. Compare incremental to full recomputation.

**Demo** — Draw a recessed panel and raised border. Move the light, repaint color, undo the stroke and reopen the saved height layer.

## 4. Seed editable height from selected paint

**lowpoly-modler-7t3.4** · Requires `lowpoly-modler-7t3.3`

Turn existing paint into editable detail by explicit choice.

**Implementation and integration** — Implement a deterministic luminance seed with invert, page or region scope and preview. Reuse height transactions. State which data will be replaced, retain height outside scope and keep subsequent color changes independent.

**Tests** — Cover known RGB weights, transparent gaps, selected boundaries, existing PNG replacement, unchanged bytes on Cancel, stale page rejection and Undo. Verify repeatability.

**Demo** — Generate only a seam region, leaving a nearby number flat. Change its color and demonstrate the height stays fixed.

## 5. Preserve relief through copying, UV edits and geometry workflows

**lowpoly-modler-7t3.5** · Requires `lowpoly-modler-7t3.3`

Keep mapped detail aligned throughout editing.

**Implementation and integration** — Carry both source kinds through owned copies, shared atlas slots, linked instances, mirroring, resize and sheet packing. Use neutral gutters. Reorient vectors when pixels rotate. Preflight conflicting strengths, source kinds, destructive welds and reprojections before publication.

**Tests** — Exercise copy independence, double mirrors, adjacent islands, resize then pack, layout locks, mixed sources, external color refresh and undo. Compare source texels or equivalent lit orientation. Assert unsupported paths leave the original intact.

**Demo** — Copy and mirror a marked part, repack its sheet and compare under side lighting. Demonstrate an unsupported remap fails before any loss.

## 6. Export resolved normals and tangents in GLB

**lowpoly-modler-7t3.6** · Requires `lowpoly-modler-7t3.3`

Deliver directional detail to external renderers with accurate resource counts.

**Implementation and integration** — Extend export material keys, image ownership and the shared basis across model-only, animated and shared-rig builds. Emit linear normalTexture with strength once and update countModelExport. Keep animation-only libraries free of images.

**Tests** — Decode GLBs and run the Khronos validator. Check UV orientation, tangent signs, normal image bytes, shared texture reuse, different strengths, unlit and plain controls. Compare decoded counts and triangle totals with the budget.

**Demo** — Export imported and painted sources. Show independent normal bindings and a matching budget with unchanged triangle count.

## 7. Retain supported normals when importing GLB and glTF

**lowpoly-modler-7t3.7** · Requires `lowpoly-modler-7t3.6`

Allow supported exported assets to return to Modler with their relief intact.

**Implementation and integration** — Extend gltfImport metadata and gltfMaterials conversion. Resolve base and normal bindings jointly, preserve scale and use a neutral color page for supported normal-only materials with UVs. Narrow existing simplification warnings to unsupported cases.

**Tests** — Cover embedded and companion PNG images, shared color with divergent maps, missing normal assignment, absent UV, incompatible UV sets, transforms, unsupported images and corrupted data. Repeat export/import on a mirrored patch.

**Demo** — Reopen the previous GLB and inspect both relief bindings. Show that a plain file opens quietly and an unsupported binding gives a targeted warning.

## 8. Expose bounded relief edits and inspection through MCP

**lowpoly-modler-7t3.8** · Requires `lowpoly-modler-7t3.4`, `lowpoly-modler-7t3.5`

Make surface authoring usable in large scripted scenes.

**Implementation and integration** — Add optional page summaries and revision-pinned operations for generating from paint, bounded height regions, strength, disable and remove. Reuse editor validators, apply planning and preflight. Update generated schemas, helper references and examples. Exclude raw PNG transfer in this increment.

**Tests** — Run schema generation and check, helper tests and an isolated editor session. Cover stale revisions, replacement, shared locks, malformed data, oversized edits, compact inspection and atomic rollback. Confirm a fresh summary succeeds after rejection.

**Demo** — Apply one small height region through MCP, render it, inspect costs and undo. Reject an oversized request while keeping the connection usable.

## 9. Add Godot material reporting and a directional lighting fixture

**lowpoly-modler-7t3.9** · Requires `lowpoly-modler-7t3.6`

Make the Godot handoff reproducible and diagnose orientation errors.

**Implementation and integration** — Extend scripts/godot-roundtrip with a direct exported-GLB path, optional normal state, texture size, scale and tangent reporting. Provide an isolated lit comparison scene using asymmetric and mirrored patches. Record version, importer settings and renderer.

**Tests** — Check a fresh headless import, then render opposing directional lights on both axes. Compare edge direction with Modler, including a neutral control, an unshaded surface and fractional scale. Preserve old report consumers and fixtures.

**Demo** — Show a clean Godot import report and paired lit captures demonstrating the same raised and recessed edges as Modler.

## 10. Bound normal-map memory and complete large-scene delivery

**lowpoly-modler-7t3.10** · Requires `lowpoly-modler-7t3.5`, `lowpoly-modler-7t3.7`, `lowpoly-modler-7t3.8`, `lowpoly-modler-7t3.9`

Keep editing responsive and ship an end-to-end workflow guide.

**Implementation and integration** — Optimize cache separation, incremental updates and cleanup using synthetic repeated parts and 1024-square pages. Document creation, controls, compatibility limits, Godot settings, MCP examples and diagnostics. Record before and after metrics alongside the release evidence.

**Tests** — Measure plain versus mapped GPU bytes, upload regions and frame latency. Repeated replace, undo, project switch and capture teardown must return allocations to baseline. Verify no normal allocation on plain pages, no geometry increase, and no regeneration for strength-only edits. Run relevant tests, typecheck, build and schema check.

**Demo** — Create, paint, script, save, reopen, export and inspect a dense synthetic project in Godot. Show bounded uploads and stable resource counts across repeat cycles.

## Release evidence

Record the fixture identity, exact commands, engine and renderer versions, screenshots with fixed lighting and camera, baseline and final resource counts, and any remaining warnings. Run `npm run typecheck`, `npm test`, `npm run build` and `npm run mcp:schema:check` alongside affected native and browser suites. Use the new direct Godot path from step 9. Record any unavailable renderer as unverified. A passing headless metadata report alone cannot establish lighting correctness.
