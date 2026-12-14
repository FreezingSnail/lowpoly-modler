# Comfy RV asset production implementation plan

## Step index

Each check below records a planning artifact. A Bead ID means the issue was filed in Lowpoly Modler. A G key means the definition is present in the separate [Comfy RV graph](comfyrv.graph.json). These checks never represent implementation progress. Use Beads for all status and ownership.

| Step | Issue or graph key | Priority | Prerequisites | Deliverable |
|---|---|---|---|---|
| ✓ E1 | `lowpoly-modler-xrj.1` | P0 | None | [Correct solid GLB color conversion](#e1) |
| ✓ E2 | `lowpoly-modler-xrj.2` | P0 | E1 | [Batch face spans into one primitive per compatible surface](#e2) |
| ✓ E3 | `lowpoly-modler-xrj.3` | P0 | E2 | [Reuse compatible GLB materials across parts](#e3) |
| ✓ E4 | `lowpoly-modler-xrj.4` | P1 | E3 | [Expose export cost through inspect_scene](#e4) |
| ✓ E5 | `lowpoly-modler-xrj.5` | P1 | E3 | [Add a reproducible headless Godot round-trip report](#e5) |
| ✓ B1 | `lowpoly-modler-opi.1` | P0 | E3 | [Export stable authored material names and distinct bindings](#b1) |
| ✓ B2 | `lowpoly-modler-opi.2` | P0 | B1 | [Import named glTF materials as editable stable bindings](#b2) |
| ✓ B3 | `lowpoly-modler-opi.3` | P0 | B2 | [Round-trip bounded asset and node extras](#b3) |
| ✓ B4 | `lowpoly-modler-opi.4` | P0 | B3 E5 | [Report binding drift in the Godot round-trip command](#b4) |
| ✓ B5 | `lowpoly-modler-opi.5` | P1 | B3 | [Read and edit semantic extras by stable node ID](#b5) |
| ✓ M1 | `lowpoly-modler-cyp.1` | P1 | B3 | [Keep unlit surfaces unlit on import, preview and export](#m1) |
| ✓ M2 | `lowpoly-modler-cyp.2` | P1 | M1 | [Retain emissive factors on lit materials](#m2) |
| ✓ M3 | `lowpoly-modler-cyp.3` | P1 | M2 | [Preserve independent texture tint and base pixels](#m3) |
| ✓ M4 | `lowpoly-modler-cyp.4` | P1 | M3 | [Support opaque, masked and blended glTF alpha](#m4) |
| ✓ M5 | `lowpoly-modler-cyp.5` | P1 | M4 | [Edit render properties on named materials through MCP](#m5) |
| ✓ M6 | `lowpoly-modler-cyp.6` | P2 | M5 | [Add a compact material inspector for artists](#m6) |
| ✓ S1 | `lowpoly-modler-e9n.1` | P1 | None | [Move selected mesh vertices precisely through MCP](#s1) |
| ✓ S2 | `lowpoly-modler-e9n.2` | P1 | S1 | [Pull a face through MCP while preserving cap paint](#s2) |
| ✓ S3 | `lowpoly-modler-e9n.3` | P1 | S2 | [Inset painted faces in scripted batches](#s3) |
| ✓ S4 | `lowpoly-modler-e9n.4` | P1 | S3 | [Align parts to an explicit world-space anchor](#s4) |
| ✓ S5 | `lowpoly-modler-e9n.5` | P1 | S4 | [Set exact part-local dimensions without distorting parents](#s5) |
| ✓ S6 | `lowpoly-modler-e9n.6` | P3 | S5 | [Create tapered bodies from corresponding profile rings](#s6) |
| ✓ U1 | `lowpoly-modler-1fa.1` | P1 | B3 | [Create custom paint sheets with a first mapped face](#u1) |
| ✓ U2 | `lowpoly-modler-1fa.2` | P1 | U1 | [Project a face selection into one continuous UV rectangle](#u2) |
| ✓ U3 | `lowpoly-modler-1fa.3` | P1 | U2 | [Move, scale and rotate UV selections numerically](#u3) |
| ✓ U4 | `lowpoly-modler-1fa.4` | P1 | U3 | [Expose paint-sheet creation and UV editing in Paint mode](#u4) |
| ✓ U5 | `lowpoly-modler-1fa.5` | P1 | U3 | [Name atlas regions and protect paint layout across edits](#u5) |
| ✓ U6 | `lowpoly-modler-1fa.6` | P2 | U5 U4 | [Inspect UV overlap and texel density with visible warnings](#u6) |
| ✓ U7 | `lowpoly-modler-1fa.7` | P2 | U5 U4 | [Preview alternate PNG paint jobs against a locked sheet](#u7) |
| ✓ A1 | `lowpoly-modler-3vw.1` | P2 | B5 | [Attach an explicit spatial contract to an asset root](#a1) |
| ✓ A2 | `lowpoly-modler-3vw.2` | P2 | A1 | [Author visible attachment sockets and placement markers](#a2) |
| ✓ A3 | `lowpoly-modler-3vw.3` | P2 | A2 E4 | [Validate placement, fit and export limits before handoff](#a3) |
| ✓ W1 | `lowpoly-modler-aa8.1` | P1 | None | [Diagnose MCP helper and host capability drift](#w1) |
| ✓ W2 | `lowpoly-modler-aa8.2` | P1 | E5 B2 | [Stage a native source and deterministic model export with hashes](#w2) |
| ✓ W3 | `lowpoly-modler-aa8.3` | P2 | W1 | [Create a blank or template project through guarded MCP replacement](#w3) |
| ✓ W4 | `lowpoly-modler-aa8.4` | P2 | W3 | [Open a locally chosen native project from MCP](#w4) |
| ✓ W5 | `lowpoly-modler-aa8.5` | P2 | W4 B2 | [Append locally chosen glTF references through MCP](#w5) |
| ✓ W6 | `lowpoly-modler-aa8.6` | P2 | W5 U5 | [Insert a saved static component with remapped identities](#w6) |
| ✓ W7 | `lowpoly-modler-aa8.7` | P2 | B3 W1 | [Export one static group without unrelated references](#w7) |
| ✓ W8 | `lowpoly-modler-aa8.8` | P2 | W1 | [Add reproducible orthographic and perspective review framing](#w8) |
| ✓ G1 | `G1` | P1 | None | [Inspect Modler source packages without publishing](#g1) |
| ✓ G2 | `G2` | P1 | G1 | [Stage GLB as external glTF, binary and PNGs](#g2) |
| ✓ G3 | `G3` | P1 | G2 | [Validate an opt-in Modler profile and manifest](#g3) |
| ✓ G4 | `G4` | P1 | G3 | [Publish a pilot chair transactionally with repeatable Godot metadata](#g4) |
| ✓ G5 | `G5` | P1 | G3 | [Exercise actual Roadliner paint, steering and shader bindings](#g5) |
| ✓ G6 | `G6` | P2 | G3 | [Validate adjustable splitter fit across starter RVs](#g6) |
| ✓ G7 | `G7` | P1 | G3 | [Protect layered artwork and validate staged paint layouts](#g7) |
| ✓ G8 | `G8` | P2 | G3 | [Verify room placement and vehicle orientation on staged imports](#g8) |
| ✓ G9 | `G9` | P2 | G5 G6 G7 G8 | [Capture matched game views of staged candidates](#g9) |
| ✓ G10 | `G10` | P2 | G4 G9 | [Enroll one approved native-source prop in the catalog](#g10) |

## Start here

This plan uses the SlugDD implementation step and the completed assessment in `bd show lowpoly-modler-xqo`. The user selected the full roadmap with separate issue trackers. No application code or source-policy changes are part of the plan. Specific API shapes, budgets and policies below are proposed implementation decisions. Preserve compatibility with existing documents and clients.

Start E1 for asset fidelity. S1 and W1 have independent starting points. The shortest chair demonstration runs E1 → E2 → E3 → E5. Continue E3 → B1 → B2 → B3 and combine with E5 in B4 to measure the Roadliner round trip. W2 connects a saved document to the staged game pipeline. G1–G4 can develop with synthetic packages while this work proceeds. Never count a synthetic fixture as evidence for a production asset.

```mermaid
flowchart LR
  Source["Saved .lowpoly"] --> W2["W2 validated archive and model-only GLB"]
  W2 --> Receipt["Three-file package"]
  Receipt --> G1["G1 verify hashes"]
  G1 --> G2["G2 external glTF, binary, PNGs"]
  G2 --> G3["G3 verify profile and manifest"]
  G3 --> G4["G4 disposable pilot"]
  G3 --> QA["G5–G9 fit, paint, room and visual review"]
  QA --> G10["G10 approved catalog enrollment"]
  G4 --> G10
```

## Worker instructions for DeepSeek Flash and GPT Luna

Use one leaf per assignment. Copy this brief with the selected issue ID. The model names describe the intended task size. They do not select a runtime or supersede the repository's dispatch rules.

> Read AGENTS.md and run bd show ISSUE. Read the named plan step, its shared contract and the nearest existing test. Check prerequisites and claim only the assigned ready leaf if you own status. First demonstrate the failure. Implement the smallest working behavior that satisfies the ticket, then run the ticket checks and demo. Preserve other workers' changes. Report changed paths, the initial failure, final command results, measured values and any checks you could not run. Stop at the boundary of this issue.

From Modler use `bd ready -l comfyrv-assets --exclude-type epic` and `bd show <id>`. From Comfy RV use `bd ready -l modler-integration --exclude-type epic` after filing the graph. Follow the game producer, worker and independent review rules there. Cross-repository references identify delivered artifacts. They are not Beads edges between databases.

**Parallel work** · E1 touches export, S1 touches the edit DSL, W1 touches diagnostics. Coordinate shared hunks in exportGlb.ts, projectManifest.ts, liveEditorApi.ts, editBatchDeclarations.ts, App.tsx and the Rust sidecar. Assign one editor at a time per shared hunk and regenerate the command schema from the combined declarations. The prerequisite column lists behavior dependencies only.

**Verification** · The issue contains the targeted command. Run new tests in addition to listed regression files. For Modler run `npm test`, `npm run typecheck` and `npm run build` at integration. Add `npm run mcp:schema:check` and `cargo test --manifest-path src-tauri/Cargo.toml --workspace` for protocol changes. Use opt-in real Godot imports in fresh directories. CI fixtures must be self-contained. Record observed counts, tool versions, camera and image evidence separately from timing. Do not infer frame rate from surface counts.

## Shared contracts

**Native data** · Keep existing optional fields absent for old documents. B3 establishes v7 and reads v1–6. Coordinate subsequent optional fields in one unreleased schema. If a released reader would lose data, bump the writer version with migration coverage. Validate at load, edit and export boundaries. Keep user-defined JSON separate from reserved internal keys. Preserve named materials across copy, import, Undo and reopen. Key exported surfaces by binding identity, texture identity, sidedness, alpha behavior, lighting and effective color or tint. Group only within a mesh. Use deterministic first occurrence order. Do not alter the viewport's face-to-triangle mapping.

**Automation** · Preserve DSL v1, the 64-command envelope and existing expansion and transport limits. Use the current command declarations, planner, lock policy, generated schema and sidecar. Rejection leaves revision, session, pixels and history unchanged. Successful changes are one Undo action per batch. New queries are read-only and bounded, with revision-pinned paging where necessary. Test unknown fields, stale input, locks, no-ops and a failing second command. Verify the actual tools/list schema. Keep all local picker and dirty-document decisions in the desktop application.

**UVs and paint** · Upper-left coordinates, pixel centers and unchanged PNG bytes are the reference. New arbitrary sheets leave slot pages intact. Regions are integer rectangles in source pixels. Shared boundaries have zero overlap area. Keep existing clamp sampling on imported out-of-range UVs. A layout digest identifies mapping, not paint. Changes to linked geometry must respect the existing external texture pause protocol. A transient preview never changes saved or exported art.

**Receipt and handoff** · Receipt v1 uses three fixed siblings source.lowpoly, model.glb and receipt.json. UTF-8 receipt fields are version (1), mode (model-only), exporterVersion (nonblank string), source and model (each {sha256,byteLength}, lowercase hex SHA-256 and positive integer byte count), counts ({meshes,primitives,triangles,materials,textures}, nonnegative integers). Use the exact archived source and the serialized model bytes. Count textures as unique glTF texture entries. No timestamps, absolute paths or gameplay IDs in the receipt. A digest checks integrity. Rebuild from source to verify provenance.

**Production boundaries** · Keep gameplay logic in Comfy RV. Follow its [asset contract](../../../../../comfyrv/tools/assets/model-library/CONTRACT.md), [catalog](../../../../../comfyrv/poc/src/models/modelLibrary.js) and [paint binder](../../../../../comfyrv/godot/scripts/vehicles/roadliner_paint_binder.gd). These relative links assume sibling checkouts. Preserve the Three.js constructor lane, existing Roadliner registration, layered sources, protected HAND_PAINT content and import sidecars. Do not migrate existing game assets as part of a fixture. G10 needs explicit acceptance of the source-policy change and a new asset identity.

## Regression measurements

These are observations from the original review with Godot 4.7.2 headless, before implementation. Compare the same inputs after archive encode/decode and GLB export. Preserve triangle totals and aim to restore original surface counts on unchanged assets. Diagnose any divergence by binding. Never merge different game roles just to meet a count.

| Fixture | Triangles | Original surfaces | Observed Modler surfaces | Additional check |
|---|---:|---:|---:|---|
| Camp chair | 84 | 7 | 84 | First swatch #9a6d48, regression #ccaf91 |
| Camp lantern | 104 | 6 | 104 | Unlit panel survives |
| Tuner front splitter | 116 | 8 | 116 | Direct and fallback lookups distinguished |
| Player | 500 | 12 | 500 | Fur and clothing remain distinct |
| Daytripper | 432 | 26 | 432 | Two images and front axle names |
| Roadliner | 600 | 29 | 600 | One body paint surface, four axles, sage swap |
| Roadliner interior | 1320 | 90 | 1320 | Twelve living tiles and expanded cab |

Of 73 inputs, 69 passed intake. BLEND blocked willowbend-fence-sign, willowbend-parking-patio, willowbend-furniture-slots and endless_kit. The observed helper advertised six tools while the host exposed four. These are reproducible starting points, not guarantees about another installation. The existing [MCP guide](../../../desktop-mcp.md), [import notes](../../../gltf-import.md) and [Godot animation workflow](../../../godot-animation.md) describe the starting behavior.

## E · Export efficient Godot surfaces and preserve solid colors

Epic `lowpoly-modler-xrj`. Make GLB output match source colors and limit surfaces to distinct compatible bindings per mesh. Keep all three export modes working. Round-trip a chair with seven surfaces, 84 triangles and sRGB #9a6d48. A fresh single-color box has one surface. MCP estimates match the GLB.

<a id="e1"></a>

### E1 · Correct solid GLB color conversion

`lowpoly-modler-xrj.1` · P0 · Independent start

**Start in** `src/export/exportGlb.ts`, `src/import/gltfMaterials.ts`, `src/viewport/sceneObjects.ts`

In createExportMaterial convert solid sRGB bytes to linear Three color once, using the viewport convention. Keep alpha linear and textured factors white. Leave imported bytes and archive encoding alone.

**Tests** · Round-trip a synthetic #9a6d48 chair swatch and middle gray. Check GLB linear RGB against an independent sRGB formula within 1e-6 and decoded bytes within one. Cover 0, 255, partial alpha and a PNG.

**Demo** · Compare reloaded chair swatch to #9a6d48, previously #ccaf91.

<a id="e2"></a>

### E2 · Batch face spans into one primitive per compatible surface

`lowpoly-modler-xrj.2` · P0 · Builds on E1

**Start in** `src/export/exportGlb.ts`, `src/viewport/meshGeometry.ts`

Change createPartMesh only on the export copy. Bucket triangles by resolved material and sidedness in first-use order. Build one index buffer with contiguous group ranges after writing UVs. Preserve triangle order within a bucket and all corner attributes. Do not merge parts or change picking.

**Tests** · Red test interleaved A/B/A, a box, a card and a negative-scale mesh. Verify winding, UV seams, normals and triangle multiset after decode. Cover static, animated and Shared Rig models plus meshless libraries.

**Demo** · Export one solid box as one surface and 12 triangles. Seven single-material chair parts yield seven surfaces and 84 triangles.

<a id="e3"></a>

### E3 · Reuse compatible GLB materials across parts

`lowpoly-modler-xrj.3` · P0 · Builds on E2

**Start in** `src/export/exportGlb.ts`, `src/export/sharedRigExport.test.ts`

Create an export-scoped material cache for all scene builders. Key by effective appearance, texture identity, sidedness and authored material identity when present. Dispose each resource once per build. Never reuse caches across projects.

**Tests** · Compare repeated parts and same-color distinct palette entries, opposite sidedness, distinct textures and two exports after a color edit. Assert shared material indices without shared transforms or nodes.

**Demo** · Seven chair parts using three anonymous colors give three materials, seven surfaces and independent nodes.

<a id="e4"></a>

### E4 · Expose export cost through inspect_scene

`lowpoly-modler-xrj.4` · P1 · Builds on E3

**Start in** `src/scripting/liveEditorApi.ts`, `src/scripting/editDsl.ts`, `src/export/exportGlb.ts`, `src/scripting/geometryBudgets.test.ts`

Add opt-in query kind export-budget for committed model-only output. Share the grouping and cache key logic. Report revision, meshes, primitives, triangles, unique materials, used textures and sum of width × height × 4 per used texture. Exclude unreferenced pages. Keep legacy geometry counts unchanged.

**Tests** · Compare every count to decoded export on a box, repeated texture, empty document and rig. No image encoding during inspection. Check malformed input, no revision change and no face rows.

**Demo** · Inspect a six-face box and see one primitive. Explain that primitives are a cost proxy, not measured draw calls.

<a id="e5"></a>

### E5 · Add a reproducible headless Godot round-trip report

`lowpoly-modler-xrj.5` · P1 · Builds on E3

**Start in** `src/export/godotAnimationWorkflow.test.ts`, `src/import/fixtures.test.ts`, `scripts/godot-roundtrip/ (new)`

Ship a local diagnostic command using the same importModelFiles, native archive encode/decode and exportProjectGlb path as the editor. Generate a synthetic chair. Optionally accept a local glTF with companions. Compare original and output via a fresh temporary Godot editor import and instantiated scenes. Print machine-readable counts and swatches.

**Tests** · Test success, missing executable, missing companion, importer refusal and cleanup. Read originals only, stage under a temp root, never require a sibling repo in CI. Report actual engine version, surfaces, triangles, AABB and colors. Fail on changed chair counts or >1 byte color drift.

**Demo** · Run the synthetic chair end to end and optionally point at the game camp-chair. Preserve a compact before/after report.

## B · Preserve game material and node bindings

Epic `lowpoly-modler-opi`. Carry semantic names, binding identity and bounded glTF extras through editing, archive, inspection and export. The staged Roadliner has a single Roadliner_BodyPaint surface, four addressable axles and steering flags. Equal-looking materials with distinct roles remain independent.

<a id="b1"></a>

### B1 · Export stable authored material names and distinct bindings

`lowpoly-modler-opi.1` · P0 · Builds on E3

**Start in** `src/export/exportGlb.ts`, `src/viewport/meshGeometry.ts`, `src/scripting/namedMaterials.test.ts`

Preserve MaterialRecord.id through surface planning. Emit its authored name for a bound solid or textured face. Anonymous faces retain prior fallback names. Keep mapped pixel precedence. Allocate deterministic collision suffixes for distinct identities or incompatible variants and document the rule. Keep editor grouping/picking independent.

**Tests** · Two identical colors named Body and Trim must not coalesce. Test repeated use across parts, duplicate display names, anonymous faces and a textured binding. Update assertions that explicitly expected derived keys for named materials.

**Demo** · Bind Roadliner_BodyPaint to a mapped part, save and reopen, and inspect a single GLB surface with that exact name.

<a id="b2"></a>

### B2 · Import named glTF materials as editable stable bindings

`lowpoly-modler-opi.2` · P0 · Builds on B1

**Start in** `src/import/gltfScene.ts`, `src/import/gltfMaterials.ts`, `src/import/modelImport.ts`, `src/editor/document.ts`

Carry a nonblank source material name and source index into one MaterialRecord per import prefix and index. Assign materialId to every matching face across meshes and append records atomically with the model. Preserve anonymous colors, UVs, mapped texture priority and explicit doubleSided. Use existing archive fields.

**Tests** · Test same name on different source indices, material shared across meshes, two imports into one project, multi-primitive mesh, save/reopen and rejected import. Inspect bindings and emitted names.

**Demo** · Import an independently built textured body and re-export it with its named surface and image intact.

<a id="b3"></a>

### B3 · Round-trip bounded asset and node extras

`lowpoly-modler-opi.3` · P0 · Builds on B2

**Start in** `src/editor/document.ts`, `src/storage/projectManifest.ts`, `src/import/gltfImport.ts`, `src/import/gltfScene.ts`, `src/export/exportGlb.ts`

Preserve glTF asset.extras on the import root as source contract data and nodes[].extras on the corresponding part or group. Use optional validated JSON records and archive v7 with v1–6 readers. Keep source keys separate from internal Three metadata. Emit node extras exactly once on the semantic node or animated carrier. Publish source contract under root extras for the adapter.

**Tests** · Limit depth to 8, serialized UTF-8 to 16 KiB per record and 256 KiB per project. Reject unsafe keys, nonfinite values and overflow before mutation. Verify nested arrays, false, zero, independent copies, v6 reopen, no extras on generated body children and no extra archival fields on old input.

**Demo** · Round-trip steeringWheel, trailerPivot, groundContacts and a placement grid. Check exact JSON and nested transforms after reopen.

<a id="b4"></a>

### B4 · Report binding drift in the Godot round-trip command

`lowpoly-modler-opi.4` · P0 · Builds on B3 E5

**Start in** `scripts/godot-roundtrip/`, `src/export/runtimeNames.ts`, `src/export/exportGlb.ts`, `src/import/gltfScene.ts`

Extend the report with a small expectation file for required node names, material surface cardinality, node extras and rest world transforms. Compare node IDs by declared semantic name, document import wrapper paths, and fail ambiguous names. Keep rig control paths stable. Use synthetic body and axle fixtures by default.

**Tests** · Detect a removed or duplicate axle, wrong pivot, renamed body material, split body surface and dropped flag. Assert exactly one painted surface, four axle groups and two steering flags. Preserve legacy report invocation.

**Demo** · Run against a local copy of Roadliner when available. Target 29 surfaces, 600 triangles and one Roadliner_BodyPaint match. Leave the real sage swap to the game harness.

<a id="b5"></a>

### B5 · Read and edit semantic extras by stable node ID

`lowpoly-modler-opi.5` · P1 · Builds on B3

**Start in** `src/scripting/editBatchDeclarations.ts`, `src/scripting/liveEditorApi.ts`, `src/editor/document.ts`

Add set-metadata {nodeId,extras} to replace the entire bounded node extras object, null clears it. Add inspect_scene kind node-metadata with nodeId and revision. Reuse B3 validation and exclude reserved attachment or source-contract fields. Respect descendant locks on groups.

**Tests** · Test a placement array and boolean, identical request, clear, bad key, stale revision, locked node, rollback of a later command, Undo/Redo and reopen. Bound replies without leaking unrelated records.

**Demo** · Set and inspect a steering flag, then verify it in an exported carrier.

## M · Preserve unlit, emission, texture tint and transparent materials

Epic `lowpoly-modler-cyp`. Keep supported appearance data intact across import, editing, preview, project storage and Godot interchange. Lantern unlit, light emission and label alpha survive. Mixed opaque and transparent fixtures keep their intended sides, tint and cutoff.

<a id="m1"></a>

### M1 · Keep unlit surfaces unlit on import, preview and export

`lowpoly-modler-cyp.1` · P1 · Builds on B3

**Start in** `src/import/gltfImport.ts`, `src/import/gltfMaterials.ts`, `src/editor/document.ts`, `src/storage/projectManifest.ts`, `src/viewport/ditheredLighting.ts`, `src/export/exportGlb.ts`

Add optional unlit to the persisted binding and carry KHR_materials_unlit from source metadata including unnamed materials. Honor it in viewport/render previews and export via MeshBasicMaterial. Keep lighting enabled for ordinary surfaces. Include flag in batching and cache invalidation.

**Tests** · Round-trip two equal swatches with different lighting. Assert extension only on unlit, same map, alpha and sides, and defaults for old archives. Compare preview toggles with the lamp body still shaded.

**Demo** · Reopen a lantern with one unlit panel and inspect its extension and shaded frame.

<a id="m2"></a>

### M2 · Retain emissive factors on lit materials

`lowpoly-modler-cyp.2` · P1 · Builds on M1

**Start in** `src/import/gltfImport.ts`, `src/import/gltfMaterials.ts`, `src/editor/document.ts`, `src/storage/projectManifest.ts`, `src/viewport/ditheredLighting.ts`, `src/export/exportGlb.ts`

Preserve emissiveFactor as optional linear RGB triple in [0,1]. Add to lit preview after shading and to the standard export material without modifying albedo. Retain diagnostics for unsupported emissive maps or strengths. Do not add a light source.

**Tests** · Test absent, black, fractional, invalid and nonfinite values, distinct material keys, archive reopen and GLB values within 1e-6. Unlit has precedence and unsupported combinations produce a diagnostic.

**Demo** · Toggle lighting around a two-tone lamp and inspect the unchanged emissive factor after re-export.

<a id="m3"></a>

### M3 · Preserve independent texture tint and base pixels

`lowpoly-modler-cyp.3` · P1 · Builds on M2

**Start in** `src/import/gltfMaterials.ts`, `src/viewport/sceneObjects.ts`, `src/viewport/ditheredLighting.ts`, `src/export/exportGlb.ts`, `src/storage/projectManifest.ts`

Replace destructive tint baking for newly imported bound base-color textures with a separate linear RGB mapTint factor. Share image bytes across tints. Keep prior baked records at identity. Multiply sampled colors in linear space once. Do not change solid palette precedence.

**Tests** · Two tints on one PNG share pristine pixels but remain separate surfaces and re-export factors. Test a pre-change baked archive, edited pixel, white tint, alpha and material updates. Revise the old bake warning and docs.

**Demo** · Repaint one source texel and see both tinted variants retain their independent shades after reopening.

<a id="m4"></a>

### M4 · Support opaque, masked and blended glTF alpha

`lowpoly-modler-cyp.4` · P1 · Builds on M3

**Start in** `src/import/gltfImport.ts`, `src/import/gltfMaterials.ts`, `src/viewport/ditheredLighting.ts`, `src/viewport/sceneObjects.ts`, `src/export/exportGlb.ts`, `src/storage/projectManifest.ts`

Replace only the MASK/BLEND intake rejection. Persist explicit mode, scalar alpha and finite nonnegative cutoff with default 0.5. Respect texture alpha and factor once. Match discard and blend/depth flags in preview and exporter, preserve legacy unspecified alpha behavior. Keep other unsupported-feature checks.

**Tests** · Test an opaque PNG with transparent pixels, MASK around threshold, BLEND with partial factor, double-sided labels and invalid cutoff. Recheck import warnings and archive defaults. No global transparency change.

**Demo** · Load a synthetic transparent sign and smoke card. Optionally repeat intake of the four rejected Comfy RV fixtures and record any remaining warnings.

<a id="m5"></a>

### M5 · Edit render properties on named materials through MCP

`lowpoly-modler-cyp.5` · P1 · Builds on M4

**Start in** `src/scripting/editBatchDeclarations.ts`, `src/scripting/liveEditorApi.ts`, `src/editor/document.ts`, `src/scripting/namedMaterials.test.ts`

Extend create-material and update-material with optional appearance fields from M1–M4, preserving omitted properties and documenting resets. Add paged materials inspection by ID with effective flags and usage counts. Invalidate affected previews and retain stable IDs.

**Tests** · Exercise partial patch, explicit reset, bad tuple, unsupported combination, locked dependent, mixed batch rejection, duplicate and shared users. Reopen and compare emitted GLB flags.

**Demo** · Author a lamp and a cutout sign entirely through commands, inspect their properties and change one independently.

<a id="m6"></a>

### M6 · Add a compact material inspector for artists

`lowpoly-modler-cyp.6` · P2 · Builds on M5

**Start in** `src/ui/MaterialInspector.tsx (new)`, `src/App.tsx`, `src/viewport/sceneObjects.ts`

Expose the selected named binding and its users, name, unlit, emission, map tint and alpha settings. Call the same M5 validation and transaction path. Show shared-user count and disable irrelevant fields. Keep editing colors independent from editing texture pixels.

**Tests** · Test missing or mixed selection, invalid input cancel, Undo, global update of users and a locked user. Verify keyboard focus and panel fit at laptop size. Check named texture users as well as solid faces.

**Demo** · Edit lantern brightness and sign cutoff, save, reopen and export.

## U · Author continuous UV layouts and protected paint variants

Epic `lowpoly-modler-1fa`. Support deliberate texture layouts, multi-face projection, numeric editing, layout protection, variant review and safe link behavior. Map a stripe over multiple panels, protect a 1024 by 512 layout, change its paint and confirm the UV hash stays fixed after reopen.

<a id="u1"></a>

### U1 · Create custom paint sheets with a first mapped face

`lowpoly-modler-1fa.1` · P1 · Builds on B3

**Start in** `src/paint/allocateUv.ts`, `src/editor/document.ts`, `src/storage/projectManifest.ts`, `src/scripting/liveEditorApi.ts`

Add create-paint-sheet {textureId,name,partId,faceId,width,height,background} for a solid face. Allocate a fresh arbitrary-UV texture using existing imported-image semantics and null URI. Use dimensions 1–4096 and at most 8,388,608 pixels, checked before allocation. Fit the initial planar loop inside the sheet with upper-left origin. Preserve existing automatic slot pages.

**Tests** · Reject occupied ID, mapped input, zero projection area and oversize before allocation. Verify one owner, named PNG, archive round trip, nearest sampling, subsequent brush paint and no slot mutation.

**Demo** · Create a 1024×512 sheet on one body panel, paint and reopen it.

<a id="u2"></a>

### U2 · Project a face selection into one continuous UV rectangle

`lowpoly-modler-1fa.2` · P1 · Builds on U1

**Start in** `src/paint/allocateUv.ts`, `src/editor/faceGeometry.ts`, `src/scripting/liveEditorApi.ts`, `src/paint/asepriteLink.ts`

Add project-uv {partId,faceIds,textureId,plane,rect,flipU?,flipV?}. Use 1–256 distinct faces, one local XY/XZ/ZY plane and one shared projected AABB. Positive second axis points up. Map to pixel centers within an integer top-left rectangle. Support solid or same-sheet faces only. Reject collapsed faces. Preserve pixel bytes and corner ordering.

**Tests** · Test two coplanar quads and an angled panel, shared vertex agreement within 1e-6, asymmetric orientation, bounds, mismatched sheets, locked sharers, stale IDs, paused live link and Undo.

**Demo** · Project three panels and draw a single continuous stripe across their shared edges.

<a id="u3"></a>

### U3 · Move, scale and rotate UV selections numerically

`lowpoly-modler-1fa.3` · P1 · Builds on U2

**Start in** `src/ui/textureCanvasGeometry.ts`, `src/paint/paintTarget.ts`, `src/scripting/liveEditorApi.ts`

Add transform-uv {partId,faceIds,pivotPx,scale,quarterTurns,offsetPx} for one arbitrary sheet. Use upper-left pixel coordinates, positive finite XY scale then clockwise quarter turns then integer translation. Apply once to all loops. Keep any existing out-of-range mapping readable and reject new out-of-bounds edits with face IDs.

**Tests** · Test non-square sheet, four rotations, shared loop seams, unchanged pixels, mixed slot/UV refusal, overlapping islands, stale request, partial failure and undo.

**Demo** · Move and rotate a door island without moving its geometry or any paint pixels.

<a id="u4"></a>

### U4 · Expose paint-sheet creation and UV editing in Paint mode

`lowpoly-modler-1fa.4` · P1 · Builds on U3

**Start in** `src/ui/TextureCanvas.tsx`, `src/ui/textureCanvasGeometry.ts`, `src/App.tsx`, `src/paint/allocateUv.ts`

Provide sheet dimensions, face selection, axis, pixel rectangle and numeric transform controls for U1–U3. Outline selected loops and show a reversible projected preview. Reuse the same pure planners as MCP. Keep slot painting and existing pointer drawing usable.

**Tests** · Test rectangular pixel coordinates at zoom, apply/cancel, invalid projection, selection changes, Undo and disabled locked inputs. Exercise the panel at laptop dimensions with 1024×512 art.

**Demo** · In the GUI map a body side and rotate a door island. Compare saved UVs with equivalent scripted edits.

<a id="u5"></a>

### U5 · Name atlas regions and protect paint layout across edits

`lowpoly-modler-1fa.5` · P1 · Builds on U3

**Start in** `src/paint/asepriteLink.ts`, `src/editor/session.ts`, `src/editor/document.ts`, `src/storage/projectManifest.ts`, `src/scripting/liveEditorApi.ts`

Add set-sheet-layout {textureId,regions,locked} for ≤64 unique named in-bounds integer rectangles. Expose a stable layout digest over dimensions, ordered face references, UVs and regions, excluding pixels. Share a before/after guard across GUI and MCP to prevent changing or deleting locked layouts, including repack, weld and topology changes, until explicitly unlocked. Permit pixel edits and Undo.

**Tests** · Cover duplicate keys, invalid rect, attempted lock bypass in mixed batch, shared texture, save/reopen, topology and simplify rejection, live pixel updates and successful explicit unlock. Avoid hashing every pixel during a brush stroke.

**Demo** · Lock six body regions, repaint without digest drift, then show a rejected projection and unchanged history.

<a id="u6"></a>

### U6 · Inspect UV overlap and texel density with visible warnings

`lowpoly-modler-1fa.6` · P2 · Builds on U5 U4

**Start in** `src/ui/textureCanvasGeometry.ts`, `src/ui/TextureCanvas.tsx`, `src/scripting/liveEditorApi.ts`, `src/scene/sceneMath.ts`

Add inspect_scene kind uv-layout by textureId. Return dimensions, regions, lock and digest, paged face IDs, out-of-range and degenerate loops, texels per world unit from triangle areas and positive-area overlap pairs. Use bounded candidates, report truncation and distinguish shared edges. Show warnings and lock controls beside the active sheet.

**Tests** · Test shared edge only, mirrored overlap, nonuniform ancestor, zero-area face, deliberate overlap and exhausted budget. Reject stale page cursors. Never auto-repair a layout or expose full pixels.

**Demo** · Find two panels sharing paint and verify the same highlighted IDs in canvas and inspection.

<a id="u7"></a>

### U7 · Preview alternate PNG paint jobs against a locked sheet

`lowpoly-modler-1fa.7` · P2 · Builds on U5 U4

**Start in** `src/ui/TextureCanvas.tsx`, `src/viewport/sceneObjects.ts`, `src/paint/asepriteCoordinator.ts`, `src/ui/projectFile.ts`

Offer local PNG preview for one protected texture. Require exact dimensions and matching current digest. Preview through a transient map override only, label it clearly, and reset on cancel, project replacement, active link change or layout drift. Never overwrite source artwork. Actual game job registration belongs in Comfy RV.

**Tests** · Test wrong dimensions, stale decode, cancel, shared users, preview switching and cleanup. Export, snapshots and archive bytes must still match the committed paint. Verify no dirty/Undo changes.

**Demo** · Switch cream and sage preview images on one shell and return to the original pixels.

## S · Expose precision modeling through the existing edit DSL

Epic `lowpoly-modler-e9n`. Bring existing Shape tools to MCP, support measured placement, and add lofted profiles for changing sections. A scripted camper shell can be refined, resized, aligned and saved with stable editable topology. Each batch is atomic.

<a id="s1"></a>

### S1 · Move selected mesh vertices precisely through MCP

`lowpoly-modler-e9n.1` · P1 · Independent start

**Start in** `src/editor/editCorners.ts`, `src/editor/editPolicy.ts`, `src/scripting/editBatchDeclarations.ts`, `src/scripting/liveEditorApi.ts`

Expose move-vertices {partId,vertexIds,delta} using translateVertices and part-local offsets. Require 1–256 distinct stored IDs on one part. Use the existing topology query for discovery. Retain shared vertices, mapping and shading. Report affected vertices and incident faces.

**Tests** · Exercise missing, duplicate, foreign, locked and nonfinite inputs, zero offset, rotated parent, painted quad, later-command rollback and Undo/Redo. Compare positions to GUI kernel output.

**Demo** · Move the two upper windshield corners together and verify both endpoints by part-topology.

<a id="s2"></a>

### S2 · Pull a face through MCP while preserving cap paint

`lowpoly-modler-e9n.2` · P1 · Builds on S1

**Start in** `src/editor/pullFaceUv.ts`, `src/editor/pullFace.ts`, `src/scripting/liveEditorApi.ts`

Add pull-face {partId,faceId,distance} using pullFaceWithUvs on the current batch document. Distance is a finite nonzero local normal offset within kernel rules. Use explicit pull only, no neighboring auto-join. Return cap, new sides, vertices and touched textures through existing affected fields.

**Tests** · Compare slot, imported shared mapping and solid caps to the UI kernel. Check unsupported geometry, exhausted allocation, stale face, locks and atomic failure. Verify side ownership, winding and one Undo.

**Demo** · Pull a painted camper panel, inspect new side IDs and confirm the original cap texels stay fixed.

<a id="s3"></a>

### S3 · Inset painted faces in scripted batches

`lowpoly-modler-e9n.3` · P1 · Builds on S2

**Start in** `src/editor/insetFacePaint.ts`, `src/editor/insetFaceAction.ts`, `src/editor/insetFace.ts`, `src/scripting/liveEditorApi.ts`

Add inset-face {partId,faceId} using the paint-preserving editor helper and existing INSET_FACE_SCALE. Use the pure document edit without nesting a session transaction. Report center and rim IDs predictably for the next pull.

**Tests** · Cover mapped and solid quads, imported UV policy, unsupported faces, full atlas, lock rejection and rollback of a subsequent failure. Assert matching pixels and topology after Undo/Redo.

**Demo** · Inset a cabinet front and pull the center in a second revision using returned IDs.

<a id="s4"></a>

### S4 · Align parts to an explicit world-space anchor

`lowpoly-modler-e9n.4` · P1 · Builds on S3

**Start in** `src/viewport/alignParts.ts`, `src/editor/editPolicy.ts`, `src/scripting/liveEditorApi.ts`

Expose align-parts {partIds,anchorId,axis} for 2–64 distinct parts including the anchor, x/y/z. Use alignPartsToAnchor for world bounds centers. Preserve the anchor, other world coordinates, rotation, scale and pivots. Match editor transform restrictions.

**Tests** · Check nested rotated and scaled parents, missing anchor, singular parent, keyed and locked parts, idempotence and mixed batch rollback. Compare against the existing UI action.

**Demo** · Align four wheel centers along Y and confirm unchanged lateral positions.

<a id="s5"></a>

### S5 · Set exact part-local dimensions without distorting parents

`lowpoly-modler-e9n.5` · P1 · Builds on S4

**Start in** `src/viewport/partTransform.ts`, `src/scene/sceneMath.ts`, `src/scripting/liveEditorApi.ts`

Add set-dimensions {partId,dimensions} with one or more positive x/y/z lengths. Define lengths as local mesh extents times absolute local scale before ancestor transforms. Keep scale sign, pivot and unspecified axes. Reject zero requested-axis extent and nonfinite output. Reuse resize protections.

**Tests** · Check mirrored and nested parts, a zero-depth plane, degenerate extents, out-of-range factors, missing axes and stale revision. Resolve target length within 1e-6 and preserve existing UVs.

**Demo** · Set a wheel to an exact diameter and width and verify unchanged axle pivot.

<a id="s6"></a>

### S6 · Create tapered bodies from corresponding profile rings

`lowpoly-modler-e9n.6` · P3 · Builds on S5

**Start in** `src/editor/primitives.ts`, `src/scripting/editBatchDeclarations.ts`, `src/scripting/liveEditorApi.ts`, `src/scripting/sweepProfile.test.ts`

Add loft-profile with 2–32 increasing local z stations, each carrying 3–32 equal-count CCW XY vertices, optional caps and sweep-style placement. Connect corresponding corners in order. Split nonplanar bands consistently, reuse profile validation, deterministic IDs and expansion budgets. No implicit resampling.

**Tests** · Test a straight extrusion against sweep, tapered cab, winding and cap normals, mismatched counts, repeated station, invalid section, budget overflow, paintability, Undo and reload. Document limits on detecting global self-intersections.

**Demo** · Generate a narrower roof from two unequal-width sections and export a closed outward-facing shell.

## A · Author asset conventions, sockets and fit checks

Epic `lowpoly-modler-3vw`. Support optional game asset declarations, placement data, explicit attachments and author-facing validation without hardwiring gameplay into the editor. Validate a vehicle, an interior and an accessory against different conventions and catch a broken mount before publishing.

<a id="a1"></a>

### A1 · Attach an explicit spatial contract to an asset root

`lowpoly-modler-3vw.1` · P2 · Builds on B5

**Start in** `src/editor/document.ts`, `src/scripting/liveEditorApi.ts`, `src/export/exportGlb.ts`, `docs/project-archive.md`

Define set-asset-profile {rootGroupId,assetId,family,units,up,forward,right,origin} for a top-level group using validated namespaced extras. Store a profile version, meters, +Y and distinct orthogonal signed horizontal axes. Origin is a finite local point plus descriptive label. Expose via node-metadata. Never auto-rotate the mesh.

**Tests** · Check vehicle +X/+Z and interior +Z/+X, invalid collinear axes, repeated asset ID, non-root and locked tree. Assert unchanged matrix, native round trip and emitted extras.

**Demo** · Declare a vehicle and a room with different forward axes and recover both contracts from GLB.

<a id="a2"></a>

### A2 · Author visible attachment sockets and placement markers

`lowpoly-modler-3vw.2` · P2 · Builds on A1

**Start in** `src/editor/groupNodes.ts`, `src/editor/document.ts`, `src/viewport/sceneObjects.ts`, `src/scripting/liveEditorApi.ts`

Add create-socket {parentGroupId,groupId,name,role,position,rotation,spanM?} as a named empty unit-scale group with validated extras. Support mount, ground-contact, hitch and placement. Span must be positive when present. Draw selectable editor-only axes and names for sockets. Keep guides out of GLB and render_scene. Use group transforms for later edits.

**Tests** · Verify repeated role with distinct names, duplicate name rejection within root, nested rotation, locked parent, Undo, static and animated export of empty groups and no guide geometry. Exclude marker groups from unintended Shared Rig recapture or document explicit handling.

**Demo** · Place a rear-wing datum and wheel contacts and inspect their exported poses.

<a id="a3"></a>

### A3 · Validate placement, fit and export limits before handoff

`lowpoly-modler-3vw.3` · P2 · Builds on A2 E4

**Start in** `src/scene/sceneMath.ts`, `src/scripting/liveEditorApi.ts`, `src/scripting/sceneIntersections.ts`, `src/ui/GlbExportDialog.tsx`

Add read-only asset-check query for one declared root and optional limits. Compare rest world ground contacts with declared plane within 1 mm, check named descendants, unique sockets, meter span range, finite positive XZ footprint and mesh/surface limits. Expose a concise dialog report and bounded diagnostics with node IDs. Keep family-specific thresholds caller-supplied.

**Tests** · Cover floating wheel, tilted ancestor, missing/duplicate marker, invalid footprint, right-at-limit span and excess surfaces. Distinguish absent metadata from failure. No automatic edits or change to normal GLB availability.

**Demo** · Check a valid splitter at 1.8 m and report the offending mount for an incompatible 2.1 m span.

## W · Make model projects reusable and reviewable through MCP

Epic `lowpoly-modler-aa8`. Verify installed helper capabilities and support authorized inputs, reusable components, scoped export and camera-matched previews. Open a template safely, append a component, frame it, export only its scope and restore the saved document without touching other projects.

<a id="w1"></a>

### W1 · Diagnose MCP helper and host capability drift

`lowpoly-modler-aa8.1` · P1 · Independent start

**Start in** `src-tauri/crates/modler-mcp/src/lib.rs`, `src-tauri/crates/modler-mcp/tests/stdio.rs`, `src-tauri/src/mcp_setup.rs`, `docs/desktop-mcp.md`

Add a local diagnostic that launches the selected helper via stdio, runs initialize and tools/list, and reports version, advertised names, command schema fingerprint and missing expected capabilities. Compare an optional host-reported list separately. Do not assume the observed four versus six tools is a server defect. Never modify host configuration.

**Tests** · Test full helper, four-tool fixture, bad handshake, timeout, stale schema, unavailable app and disconnected host. Bound stdout and clean up child processes. Run cargo test --manifest-path src-tauri/Cargo.toml -p modler-mcp.

**Demo** · Compare the debug helper with a four-name host list and identify save_project and snapshot_project as missing from that list only.

<a id="w2"></a>

### W2 · Stage a native source and deterministic model export with hashes

`lowpoly-modler-aa8.2` · P1 · Builds on E5 B2

**Start in** `scripts/godot-roundtrip/`, `src/storage/projectArchive.ts`, `src/export/exportGlb.ts`, `src/scripting/sceneExport.ts`

Provide a local CLI that reads a saved .lowpoly, decodes with production validation and stages source.lowpoly, model.glb and receipt.json under a fresh output directory. Model-only mode, existing serializer, receipt v1 per plan. Reuse E5 file and canvas support. Keep paths out of MCP. Do not write to the game or add a second exporter.

**Tests** · Run twice on a textured fixture. Verify byte-identical artifacts, SHA-256, no absolute paths or timestamps, reject malformed archive and existing destination, clean partial files on error. Confirm archive bytes copied exactly. Report exporter version and actual counts.

**Demo** · Export a saved chair and show the three artifacts can be checked independently without an open editor.

<a id="w3"></a>

### W3 · Create a blank or template project through guarded MCP replacement

`lowpoly-modler-aa8.3` · P2 · Builds on W1

**Start in** `src/editor/projectLifecycle.ts`, `src/scripting/desktopSceneClient.ts`, `src-tauri/crates/modler-scene-ipc/src/lib.rs`, `src-tauri/crates/modler-mcp/src/lib.rs`, `src-tauri/src/scene/server.rs`

Add new_project {baseRevision,template} with built-in blank and simple prop starter fixtures. Route through the same ProjectLifecycle replacement path and generation guard as the UI. Dirty sessions return confirmation-required for local resolution. Clear the prior save destination only on success. Do not add arbitrary file paths or a force flag.

**Tests** · Check stale revision, dirty and editing rejection, pending save, template validation, history reset and stale page cursor after success. Update helper capability baseline. Run cargo test --manifest-path src-tauri/Cargo.toml --workspace.

**Demo** · Create a starter project, edit it, then show a second new_project cannot silently discard the work.

<a id="w4"></a>

### W4 · Open a locally chosen native project from MCP

`lowpoly-modler-aa8.4` · P2 · Builds on W3

**Start in** `src/desktop/projectIo.ts`, `src/editor/projectLifecycle.ts`, `src-tauri/src/files.rs`, `src-tauri/src/scene/server.rs`, `src-tauri/crates/modler-mcp/src/lib.rs`

Add open_project {baseRevision} using a user-selected desktop file. Return bounded pending status while picker is active and resolve via inspection of the request outcome. Use the existing file request identity and generation gate. Never accept a caller-supplied path. Dirty replacement uses the existing local dialogue.

**Tests** · Test cancel, corrupt bytes, concurrent edit while picker open, stale callback, busy second request and successful save destination. Never include raw paths. Cover TS and Rust wire messages, run cargo test --manifest-path src-tauri/Cargo.toml --workspace.

**Demo** · Open a saved chair, observe a new generation, and show that an old edit batch cannot touch it.

<a id="w5"></a>

### W5 · Append locally chosen glTF references through MCP

`lowpoly-modler-aa8.5` · P2 · Builds on W4 B2

**Start in** `src/import/modelImport.ts`, `src/scripting/desktopSceneClient.ts`, `src/desktop/projectIo.ts`, `src-tauri/crates/modler-mcp/src/lib.rs`

Reuse W4 local selection and bounded request status for import_model {baseRevision}. Accept the same glTF/GLB and companions as the manual importer. Validate import guard immediately before one appendImportedModel edit. Return root ID, bounded warnings and counts. Keep the active save destination.

**Tests** · Cover missing companion, cancel, disposal, edit race, duplicate names, two imports with fresh IDs, Undo and one revision advance. Run cargo test --manifest-path src-tauri/Cargo.toml --workspace.

**Demo** · Import a reference vehicle beside a new accessory, inspect its axle names and undo only the append.

<a id="w6"></a>

### W6 · Insert a saved static component with remapped identities

`lowpoly-modler-aa8.6` · P2 · Builds on W5 U5

**Start in** `src/storage/projectArchive.ts`, `src/import/modelImport.ts`, `src/editor/copyPart.ts`, `src/scripting/desktopSceneClient.ts`

Offer insert_component {baseRevision} using W4 picker and W5 append semantics. Decode an ordinary static archive under a fresh wrapper. Rewrite every group, part, vertex, face, texture owner and material reference with a deterministic fresh map. Copy pixels. Preserve intra-component sharing and local transforms. Reject clips, rigs or protected layouts that cannot be remapped, with a reason.

**Tests** · Insert the same painted wheel twice. Edit one without changing the other. Verify references, mixed slot sizes, metadata collision reporting, archive reopen, invalid archive rollback, bounds and single Undo. Run cargo test --manifest-path src-tauri/Cargo.toml --workspace.

**Demo** · Use one saved wheel twice in a camper and prove each instance can be painted independently.

<a id="w7"></a>

### W7 · Export one static group without unrelated references

`lowpoly-modler-aa8.7` · P2 · Builds on B3 W1

**Start in** `src/scripting/sceneExport.ts`, `src/export/exportGlb.ts`, `src-tauri/crates/modler-mcp/src/lib.rs`, `src-tauri/crates/modler-scene-ipc/src/lib.rs`

Extend export_scene with optional rootGroupId in model-only mode. Include its descendant meshes and necessary ancestors as transform-only nodes to preserve world placement. Keep used materials, shared textures and metadata. Reject incompatible shared rigs or empty scope explicitly. Do not change whole-scene or clip export defaults.

**Tests** · Test nested nonuniform parents, textured siblings, outside owners, unknown scope, revision mismatch, size bound, rig rejection and byte-equivalent legacy output. No mutation of selection, history or original ownership. Run cargo test --manifest-path src-tauri/Cargo.toml --workspace.

**Demo** · Export a splitter from a vehicle scene and verify matching world bounds with no vehicle meshes.

<a id="w8"></a>

### W8 · Add reproducible orthographic and perspective review framing

`lowpoly-modler-aa8.8` · P2 · Builds on W1

**Start in** `src/scripting/sceneRender.ts`, `src/export/turntableRenderer.ts`, `src/export/turntableFraming.ts`, `src-tauri/crates/modler-mcp/src/lib.rs`

Extend render_scene with opt-in orthographic framing and explicit perspective FOV. Reuse existing target bounds and named views. Document reproducible +X front, +Z front, side, top and scale reference recipes. Preserve legacy yaw/pitch and sampled animation. Keep game shaders and composition in the game.

**Tests** · Test projected bounds and constant orthographic scale with depth, extreme aspect, incompatible options, invalid FOV, stale revision and rest versus sampled clips. No viewport changes. Run cargo test --manifest-path src-tauri/Cargo.toml --workspace.

**Demo** · Render the same shell from matched front, side and top views and show framing repeatability after reopening.

## G · Publish approved Modler assets through Comfy RV tooling

Comfy RV graph key `G`. Game repository handoff. Bind native sources to deterministic exports, stage the external glTF package, validate gameplay and publish via the existing game pipeline. A disposable pilot publishes twice identically and passes real Godot checks. Existing Roadliner, artwork and legacy constructors remain protected. Verify a failure restores previous files.

<a id="g1"></a>

### G1 · Inspect Modler source packages without publishing

`G1` · P1 · Independent start · comfyrv-tools

**Start in** `tools/assets/model-library/lib/common.mjs`, `tools/assets/model-library/CONTRACT.md`, `tools/assets/modler/inspect.mjs (new)`

Implement a read-only Node inspector for the receipt below. Verify version, sizes and hashes independently. Reject missing files, traversal and symlinks outside the package. Keep native bytes opaque. Print only a bounded deterministic summary.

**Tests** · Use synthetic inputs first. Tamper one byte, remove a file and change version. Each must fail before writing. Use a real W2 package when available.

**Demo** · Run node tools/assets/modler/inspect.mjs <fixture-directory> twice with identical output.

<a id="g2"></a>

### G2 · Stage GLB as external glTF, binary and PNGs

`G2` · P1 · Builds on G1 · comfyrv-tools

**Start in** `tools/assets/model-library/lib/gltf.mjs`, `lib/png.mjs`, `tools/assets/modler/stage.mjs (new)`

Validate GLB 2.0 JSON and BIN chunk ranges. Extract stable PNG names and one external .bin. Remove embedded image payloads, remap retained views and preserve four-byte alignment. Keep samplers, attributes, materials, extensions, extras and hierarchy. Write only to a fresh temporary directory.

**Tests** · Check shared PNGs, duplicate names, interleaved accessors, malformed offsets, unsupported encoding and no-image chair. Reload and compare accessor values, pixel hashes, primitive counts and node names. Reject nonlocal URIs.

**Demo** · Stage a chair and a two-image van twice with identical hashes, no embedded data and no writes to live game outputs.

<a id="g3"></a>

### G3 · Validate an opt-in Modler profile and manifest

`G3` · P1 · Builds on G2 · comfyrv-tools

**Start in** `tools/assets/model-library/lib/{profile-contract,registry,validate,catalog}.mjs`, `poc/src/models/modelLibrary.js`

Define a discriminated source kind for pilot fixtures. Validate native source, receipt and exporter identity, generated file hashes, units and axes, counts, bounds, semantic bindings, pivots and textures. Use a temporary catalog until source policy is accepted. Preserve legacy constructor graph checks and the reviewed Roadliner exception.

**Tests** · Reject ID collisions, mismatched family, missing files, forged hash, axis drift and missing required parts. Also run node tools/assets/model-library/validate-asset.mjs --registered --quiet.

**Demo** · Stage and validate a synthetic prop. Corrupt one coordinate field and get a specific diagnostic without publication.

<a id="g4"></a>

### G4 · Publish a pilot chair transactionally with repeatable Godot metadata

`G4` · P1 · Builds on G3 · comfyrv-tools

**Start in** `tools/assets/model-library/lib/{export-asset,import-metadata}.mjs`, `test-rollback.mjs`, `tools/godot/model-library/import-profile.json`

Reuse publishStagedExport with the new validator in a disposable repository. Default to staging, require an opt-in pilot catalog ID and preserve compatible sidecars, UIDs and art. Reject collisions with any reviewed or constructor-owned output.

**Tests** · Inject a failure after generated-directory replacement. Verify manifest and old files restored byte-for-byte. Check nearest sampling, no mipmaps or automatic compression and stable hash on repeat. Run existing rollback and import-policy checks on disposable copies.

**Demo** · Publish the fixture twice, then perform fresh headless Godot import with seven surfaces, 84 triangles and chair swatch #9a6d48 within one byte.

<a id="g5"></a>

### G5 · Exercise actual Roadliner paint, steering and shader bindings

`G5` · P1 · Builds on G3 · comfyrv-gameplay

**Start in** `godot/scripts/vehicles/roadliner_paint_binder.gd`, `godot/scripts/driving/driving_vehicle_visual.gd`, `godot/scripts/rendering/retro_material_adapter.gd`, `tools/assets/model-library/verify-godot-import.mjs`

Add a temporary-project comparison mode with real game lookups against staged and reference scenes. Inspect one Roadliner_BodyPaint surface, four axle names, two steering flags and their world pivots. Run before and after retro adaptation. Require the B4/W2 round trip for final acceptance.

**Tests** · Apply sage to instance A and keep cream on B. Verify no shared override, front steering response, stationary rear axles and 29 surfaces/600 triangles on the unchanged round trip. Corrupt a name and pivot separately.

**Demo** · Print a machine-readable diff showing the sage swap succeeds and the reviewed Roadliner files remain unchanged.

<a id="g6"></a>

### G6 · Validate adjustable splitter fit across starter RVs

`G6` · P2 · Builds on G3 · comfyrv-gameplay

**Start in** `godot/scripts/cosmetics/cosmetic_fit.gd`, `godot/data/cosmetic_part_catalog.gd`, `tools/assets/tuner-garage/validate-tuner-garage.mjs`

Use a throwaway catalog with staged splitter and real wrapper mounts. Check mount space under SourceOrientation/CosmeticMounts, separate center/end nodes and one axis conversion. Report direct path and name fallback separately. Fail ambiguous fallback.

**Tests** · Test 1.70, 1.80 and 1.94 m spans. Only center scales on Z. Ends retain scale and move to ±span/2. Reapplying creates no duplicates. Missing sections or unsupported span leave Stock.

**Demo** · Fit the candidate to Roadliner, Daytripper and Rambler. Record seam overlap, names, world bounds and unchanged collision.

<a id="g7"></a>

### G7 · Protect layered artwork and validate staged paint layouts

`G7` · P1 · Builds on G3 · comfyrv-assets

**Start in** `tools/assets/texture-sources/{lib,validate}.mjs`, `tools/aseprite/`, `godot/data/paints/roadliner_paints.gd`

Validate native provenance against exact dimensions, region orientation and the existing 28 paint masks. Compare game semantic UV hash only with its own algorithm. Keep editor layout digest separate. Use game Aseprite tooling only, preserve HAND_PAINT and exclude GUIDES.

**Tests** · Test missing layers, flipped UV, changed mask, incorrect PNG dimensions and valid edited colors on copies. Run node tools/assets/texture-sources/validate.mjs. Compare original art and provenance hashes before/after.

**Demo** · Accept two disposable variants on a matching 1024 by 512 sheet and reject a rotated region with a named diagnostic.

<a id="g8"></a>

### G8 · Verify room placement and vehicle orientation on staged imports

`G8` · P2 · Builds on G3 · comfyrv-assets

**Start in** `poc/src/models/modelLibrary.js`, `poc/src/models/windows.js`, `tools/godot/model-library/build-model-library.mjs`, `godot/scripts/camp/camp_visual_attachment.gd`

Add isolated wrapper comparison for expanded Roadliner room and exterior. Apply +X vehicle and +Z room conversion once. Validate 3 by 4 living grid, extra cab area, window identity and furnishing placements against source metadata. Keep expanded scale independent.

**Tests** · Catch a missing tile, doubled rotation, reversed living window and shifted ground contact. Compare rest bounds at harness tolerance and check 90 surfaces/1320 triangles on unchanged interior-roadliner.

**Demo** · Load the temporary wrapper with twelve usable slots. Show a useful diff after perturbing one placement.

<a id="g9"></a>

### G9 · Capture matched game views of staged candidates

`G9` · P2 · Builds on G5 G6 G7 G8 · comfyrv-assets

**Start in** `tools/assets/ps1-rendering/{presets.json,capture.mjs}`, `godot/scenes/qa/ps1_baseline.gd`, `godot/scripts/rendering/retro_material_adapter.gd`

Add candidate versus reference capture mode using identical cameras, lighting and retro settings per pair. Include garage, chase, camp with character scale, and interior. Use the existing evidence format in isolated output. Cover chair, lantern, splitter, painted Roadliner and room.

**Tests** · Record engine, viewport, input hashes, cameras and diagnostics. Reject missing frames and mixed revisions. Report absent display as incomplete. Separate rendered evidence, headless checks and device timing. Never refresh accepted baselines.

**Demo** · Generate a paired review index for lamps, windows, seams, wheel stance and fit, with image metrics and space for visible differences.

<a id="g10"></a>

### G10 · Enroll one approved native-source prop in the catalog

`G10` · P2 · Builds on G4 G9 · comfyrv-tools

**Start in** `tools/assets/model-library/lib/registry.mjs`, `tools/assets/model-library/validate-asset.mjs`, `tools/godot/model-library/build-model-library.mjs`, `docs/design/godot-model-library.md`

Requires a game-approved source policy extension and new asset ID. If missing, record the decision needed and leave blocked. Connect native profile to registered validation, publication and wrapper generation. Do not invent IDs, migrate constructor entries or replace Roadliner.

**Tests** · Run full registered validation and fresh and repeat Godot imports. Check wrapper orientation, unchanged unrelated manifests and stale receipt rejection after a native edit. Verify a negative fixture still catches legacy source drift.

**Demo** · Show the new prop in the game gallery after repeat export and report source, output hashes and capture evidence.
