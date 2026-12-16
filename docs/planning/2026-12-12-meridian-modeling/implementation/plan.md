# Meridian implementation plan

## Implementation checklist

The table maps each step to its live Beads record. Check the record for current status. Work through the [dispatch guide](dispatch.md) using [the shared contracts](../design/detailed-design.md#shared-integration-rules). The order is a dependency-safe fallback within this epic. Check external prerequisites before claiming.

| Step | Ticket | Deliverable |
|---|---|---|
| [D01](#d01) | `lowpoly-modler-xmg.1.1` | Serve a compact offline command index |
| [B01](#b01) | `lowpoly-modler-xmg.9.1` | Package the original brief and baseline capture |
| [R01](#r01) | `lowpoly-modler-xmg.3.1` | Make legacy raster behavior explicit |
| [D02](#d02) | `lowpoly-modler-xmg.1.2` | Describe one edit command on demand |
| [R14](#r14) | `lowpoly-modler-xmg.3.2` | Add a real perspective camera to the offscreen renderer |
| [N01](#n01) | `lowpoly-modler-xmg.2.1` | Accept a stable ID on add-part |
| [D03](#d03) | `lowpoly-modler-xmg.1.3` | Ship validated modeling examples |
| [D04](#d04) | `lowpoly-modler-xmg.1.4` | Publish geometry and transform conventions |
| [D05](#d05) | `lowpoly-modler-xmg.1.5` | Expose inspection recipes and field lists |
| [D06](#d06) | `lowpoly-modler-xmg.1.6` | Replace repetitive instructions with a creation workflow |
| [N02](#n02) | `lowpoly-modler-xmg.2.2` | Address a primitive face by semantic name |
| [N03](#n03) | `lowpoly-modler-xmg.2.3` | Paint a new face without a generated ID |
| [R02](#r02) | `lowpoly-modler-xmg.3.3` | Render real perspective through an explicit camera mode |
| [R03](#r03) | `lowpoly-modler-xmg.3.4` | Unify camera angles and pose metadata |
| [B02](#b02) | `lowpoly-modler-xmg.9.2` | Ship a small end-to-end modeling recipe |
| [D07](#d07) | `lowpoly-modler-xmg.1.7` | Explain rejected inspection fields safely |
| [D08](#d08) | `lowpoly-modler-xmg.1.8` | Carry structured validation details over IPC |
| [D09](#d09) | `lowpoly-modler-xmg.1.9` | Document and test replacement recovery |
| [N04](#n04) | `lowpoly-modler-xmg.2.4` | Read a node world transform and pivot |
| [N05](#n05) | `lowpoly-modler-xmg.2.5` | Measure local, oriented and world bounds |
| [N06](#n06) | `lowpoly-modler-xmg.2.6` | Page spatial rows at an animation frame |
| [N07](#n07) | `lowpoly-modler-xmg.2.7` | Set a node pose in world coordinates |
| [N08](#n08) | `lowpoly-modler-xmg.2.8` | Rotate groups or parts in degrees |
| [N09](#n09) | `lowpoly-modler-xmg.2.9` | Align one signed node axis |
| [N10](#n10) | `lowpoly-modler-xmg.2.10` | Aim a node at a point or another node |
| [N11](#n11) | `lowpoly-modler-xmg.2.11` | Translate along a signed axis |
| [N12](#n12) | `lowpoly-modler-xmg.2.12` | Fit a part between two points |
| [N13](#n13) | `lowpoly-modler-xmg.2.13` | Attach a child at a node pivot |
| [N14](#n14) | `lowpoly-modler-xmg.2.14` | Place a part flush on a face |
| [N15](#n15) | `lowpoly-modler-xmg.2.15` | Distribute named pivots along an axis |
| [N16](#n16) | `lowpoly-modler-xmg.2.16` | Orbit a node around a chosen point |
| [R04](#r04) | `lowpoly-modler-xmg.3.5` | Render from an explicit fixed camera |
| [V01](#v01) | `lowpoly-modler-xmg.4.1` | Measure per-node screen rectangles |
| [V09](#v09) | `lowpoly-modler-xmg.4.2` | Count visible pixels for opaque nodes |
| [V02](#v02) | `lowpoly-modler-xmg.4.3` | Report visibility against the whole scene |
| [V03](#v03) | `lowpoly-modler-xmg.4.4` | Create a contact sheet of named views |
| [V04](#v04) | `lowpoly-modler-xmg.4.5` | Compare clip frames under one camera |
| [M01](#m01) | `lowpoly-modler-xmg.6.1` | Show how to use shipped material features |
| [P01](#p01) | `lowpoly-modler-xmg.5.1` | Batch face drawing in one command |
| [P02](#p02) | `lowpoly-modler-xmg.5.2` | Paint named faces through a pattern command |
| [P03](#p03) | `lowpoly-modler-xmg.5.3` | Generate seeded industrial panel patches |
| [I01](#i01) | `lowpoly-modler-xmg.7.1` | Copy a static editable group without mirroring |
| [I02](#i02) | `lowpoly-modler-xmg.7.2` | Stamp several static copies with explicit poses |
| [B03](#b03) | `lowpoly-modler-xmg.9.3` | Produce a reusable battle review report |
| [P04](#p04) | `lowpoly-modler-xmg.5.4` | Add vent and grille patterns |
| [P05](#p05) | `lowpoly-modler-xmg.5.5` | Add diagonal hazard bands and dotted lights |
| [P06](#p06) | `lowpoly-modler-xmg.5.6` | Add panel seams and seeded edge wear |
| [P07](#p07) | `lowpoly-modler-xmg.5.7` | Allocate a variable-resolution face region |
| [P08](#p08) | `lowpoly-modler-xmg.5.8` | Expose face resolution in the UV inspector |
| [P09](#p09) | `lowpoly-modler-xmg.5.9` | Offer editable pattern presets to artists |
| [V05](#v05) | `lowpoly-modler-xmg.4.6` | Isolate subjects independently of framing |
| [V06](#v06) | `lowpoly-modler-xmg.4.7` | Preview an edit batch on a discarded working copy |
| [V07](#v07) | `lowpoly-modler-xmg.4.8` | Preview additive geometry, paint and animation |
| [V08](#v08) | `lowpoly-modler-xmg.4.9` | Commit exactly the reviewed batch once |
| [R09](#r09) | `lowpoly-modler-xmg.3.12` | Render solid backgrounds or transparency |
| [R10](#r10) | `lowpoly-modler-xmg.3.13` | Expose flat rendering and antialias controls |
| [R11](#r11) | `lowpoly-modler-xmg.3.14` | Render optional low-poly edge outlines |
| [R12](#r12) | `lowpoly-modler-xmg.3.15` | Persist presentation settings for preview and editor |
| [R13](#r13) | `lowpoly-modler-xmg.3.16` | Expose project display controls to artists |
| [M02](#m02) | `lowpoly-modler-xmg.6.2` | Store metallic and roughness on named materials |
| [M03](#m03) | `lowpoly-modler-xmg.6.3` | Resolve physical factors in rendering and GLB |
| [M12](#m12) | `lowpoly-modler-xmg.6.4` | Store sidedness on named materials |
| [M04](#m04) | `lowpoly-modler-xmg.6.5` | Carry double-sided state to render and GLB |
| [M05](#m05) | `lowpoly-modler-xmg.6.6` | Author emission strength separately from color |
| [M06](#m06) | `lowpoly-modler-xmg.6.7` | Export elevated emission without clipping |
| [M07](#m07) | `lowpoly-modler-xmg.6.8` | Expose material controls in the inspector |
| [M08](#m08) | `lowpoly-modler-xmg.6.9` | Set ambient and directional light in native scenes |
| [M09](#m09) | `lowpoly-modler-xmg.6.10` | Add a bounded set of point lights |
| [M10](#m10) | `lowpoly-modler-xmg.6.11` | Add optional glow for bright surfaces |
| [M11](#m11) | `lowpoly-modler-xmg.6.12` | Expose lighting settings and export limitations |
| [I03](#i03) | `lowpoly-modler-xmg.7.3` | Persist source links and inspect their status |
| [I04](#i04) | `lowpoly-modler-xmg.7.4` | Detach an instance without moving its meshes |
| [I11](#i11) | `lowpoly-modler-xmg.7.10` | Expose linked copy and detach in the tree |
| [I05](#i05) | `lowpoly-modler-xmg.7.5` | Refresh linked shape and internal transforms |
| [I06](#i06) | `lowpoly-modler-xmg.7.6` | Refresh mapped paint in linked copies |
| [I10](#i10) | `lowpoly-modler-xmg.7.7` | Override a material on one linked assembly |
| [I07](#i07) | `lowpoly-modler-xmg.7.8` | Propagate safe source edits within the same undo |
| [I08](#i08) | `lowpoly-modler-xmg.7.9` | Reconcile added and removed source parts |
| [I09](#i09) | `lowpoly-modler-xmg.7.11` | Expose linked assembly management in the editor |
| [G01](#g01) | `lowpoly-modler-xmg.8.1` | Jitter vertices with a repeatable seed |
| [G02](#g02) | `lowpoly-modler-xmg.8.2` | Taper an existing mesh along one axis |
| [G03](#g03) | `lowpoly-modler-xmg.8.3` | Bend a subdivided mesh around a chosen plane |
| [G04](#g04) | `lowpoly-modler-xmg.8.4` | Extrude a planar profile using the sweep builder |
| [G05](#g05) | `lowpoly-modler-xmg.8.5` | Panelize a planar quadrilateral |
| [G06](#g06) | `lowpoly-modler-xmg.8.6` | Connect two points with a sized primitive |
| [G07](#g07) | `lowpoly-modler-xmg.8.7` | Wrap a detail around a faceted cylinder |
| [G08](#g08) | `lowpoly-modler-xmg.8.8` | Distribute details across selected faces |
| [R06](#r06) | `lowpoly-modler-xmg.3.7` | Save named cameras in the native project |
| [R15](#r15) | `lowpoly-modler-xmg.3.8` | List named camera records |
| [R07](#r07) | `lowpoly-modler-xmg.3.9` | Render and manage named cameras |
| [R05](#r05) | `lowpoly-modler-xmg.3.6` | Share camera pose calculation with the viewport |
| [R16](#r16) | `lowpoly-modler-xmg.3.10` | Capture and recall named camera poses |
| [R08](#r08) | `lowpoly-modler-xmg.3.11` | Let artists select a startup camera |
| [B04](#b04) | `lowpoly-modler-xmg.9.4` | Publish a source-free Meridian walkthrough and comparison |

## Execution

Read one ticket and its linked design section. Write a failing case that exercises the example, implement only that behavior, then run the example again as the demo. Test both success and rejection using the existing native framework. Retain evidence in Beads. No separate testing phase is required. The first integrated public run is B02, the formation report is B03 and the independent full run is B04.

## First public build

### D01

**Serve a compact offline command index** · `lowpoly-modler-xmg.1.1` · [Design D](../design/detailed-design.md#d)

Add get_modeling_reference with topic=index to the Rust catalog. Read canonical command names from the embedded schema and return paged names and categories without opening an editor.

This is an independent starting point. Start in src-tauri/crates/modler-mcp/src/lib.rs, src-tauri/crates/modler-mcp/schema/scene-tools.schema.json, scripts/generate-edit-batch-schema.mjs.

**Test and demo** — With no app, enumerate each command once including animate-rotation. Reject a forged cursor. Existing tools still list.

**Verification** — cargo test --manifest-path src-tauri/crates/modler-mcp/Cargo.toml and npm test -- src/scripting/sceneToolsSchema.test.ts.

### B01

**Package the original brief and baseline capture** · `lowpoly-modler-xmg.9.1` · [Design B](../design/detailed-design.md#b)

Add a portable public-client run specification with the full original prompt, a separate scoring sheet and an event recorder for tool names, revisions, byte counts, errors and elapsed times. Omit payloads and private paths.

This is an independent starting point. Start in docs/desktop-mcp.md, scripts/bridge/protocol-selftest.mjs, test/desktop/specs/, example/meridian/Meridian.lowpoly.

**Test and demo** — Record an example run and print comparable call, failure, first-render and delivery metrics. Unknown historical values print unavailable.

**Verification** — Record the documented fixture invocation, exit status and output report path.

### R01

**Make legacy raster behavior explicit** · `lowpoly-modler-xmg.3.1` · [Design R](../design/detailed-design.md#r)

Return additive rasterProjection and renderHeadingDegrees metadata. Document today’s negated heading and the difference between fit and pixels. Pin omitted settings.

This is an independent starting point. Start in src/scripting/sceneRender.ts, src/export/turntableRenderer.ts, src/scripting/renderProjection.test.ts.

**Test and demo** — A legacy perspective fit still returns its original PNG with an explicit orthographic raster tag. Orthographic results agree.

**Verification** — npm test -- src/scripting/renderProjection.test.ts plus the focused case and npm run typecheck.

### D02

**Describe one edit command on demand** · `lowpoly-modler-xmg.1.2` · [Design D](../design/detailed-design.md#d)

Add topic=command with name, required keys, defaults, accepted variants and constraints from declarations. Resolve only relevant schema definitions.

Integrate after D01 (`lowpoly-modler-xmg.1.1`). Start in src-tauri/crates/modler-mcp/src/lib.rs, src-tauri/crates/modler-mcp/schema/scene-tools.schema.json, scripts/generate-edit-batch-schema.mjs.

**Test and demo** — Inspect add-part and draw-face-shape including both coordinate spaces. Unknown names produce a safe suggestion.

**Verification** — cargo test --manifest-path src-tauri/crates/modler-mcp/Cargo.toml and npm test -- src/scripting/sceneToolsSchema.test.ts.

### R14

**Add a real perspective camera to the offscreen renderer** · `lowpoly-modler-xmg.3.2` · [Design R](../design/detailed-design.md#r)

Add an internal camera option to the single-frame turntable path. Use a supplied pose and safe clip range. Leave multi-shot exports unchanged.

Integrate after R01 (`lowpoly-modler-xmg.3.1`). Start in src/scripting/sceneRender.ts, src/export/turntableRenderer.ts, src/scripting/renderProjection.test.ts.

**Test and demo** — Render two identical cubes at depths 4 and 8 with a fixed lens. The near one projects twice as wide. Legacy turntable raster stays identical.

**Verification** — npm test -- src/scripting/renderProjection.test.ts plus the focused case and npm run typecheck.

### N01

**Accept a stable ID on add-part** · `lowpoly-modler-xmg.2.1` · [Design N](../design/detailed-design.md#n)

Pass optional partId through validation and applyAddPart. Check part and group namespaces against the working document before creating mesh IDs.

This is an independent starting point. Start in src/scripting/liveEditorApi.ts (applyAddPart), src/editor/primitives.ts, src/scripting/editBatchDeclarations.ts.

**Test and demo** — Create a named hull and transform it later in one batch. A duplicate rolls back. Omitted IDs match legacy output.

**Verification** — npm test -- src/scripting/liveEditorApi.test.ts plus the focused case and npm run typecheck.

### D03

**Ship validated modeling examples** · `lowpoly-modler-xmg.1.3` · [Design D](../design/detailed-design.md#d)

Generate a small example registry for arrays, loft, sweep, movement, materials, paint, animate-rotation and stable IDs as available. Parse fixtures with the actual DSL and serve by name.

Integrate after D02 (`lowpoly-modler-xmg.1.2`). Start in src-tauri/crates/modler-mcp/src/lib.rs, src-tauri/crates/modler-mcp/schema/scene-tools.schema.json, scripts/generate-edit-batch-schema.mjs.

**Test and demo** — Fetch a rotation example for a child group and execute it on a named clip. A malformed example fails generation.

**Verification** — cargo test --manifest-path src-tauri/crates/modler-mcp/Cargo.toml and npm test -- src/scripting/sceneToolsSchema.test.ts.

### D04

**Publish geometry and transform conventions** · `lowpoly-modler-xmg.1.4` · [Design D](../design/detailed-design.md#d)

Add topic=primitives with native dimensions, axes, face names and UV orientation per primitive plus project units, pivot, quaternion order and frame rate. Derive sample bounds from real meshes.

Integrate after D01 (`lowpoly-modler-xmg.1.1`). Start in src-tauri/crates/modler-mcp/src/lib.rs, src-tauri/crates/modler-mcp/schema/scene-tools.schema.json, scripts/generate-edit-batch-schema.mjs.

**Test and demo** — Compare cylinder, wedge, plane, car-body and pyramid results against constructed vertices. Verify the cylinder axis and octagonal default.

**Verification** — cargo test --manifest-path src-tauri/crates/modler-mcp/Cargo.toml and npm test -- src/scripting/sceneToolsSchema.test.ts.

### D05

**Expose inspection recipes and field lists** · `lowpoly-modler-xmg.1.5` · [Design D](../design/detailed-design.md#d)

Add topic=query backed by inspection variants. Include cursor scope, face-paint, part-topology, export-budget, materials, changes and geometry examples.

Integrate after D01 (`lowpoly-modler-xmg.1.1`). Start in src-tauri/crates/modler-mcp/src/lib.rs, src-tauri/crates/modler-mcp/schema/scene-tools.schema.json, scripts/generate-edit-batch-schema.mjs.

**Test and demo** — Find a face and its UV slot from published examples without unpacking a snapshot. Reject limit in the fixture.

**Verification** — cargo test --manifest-path src-tauri/crates/modler-mcp/Cargo.toml and npm test -- src/scripting/sceneToolsSchema.test.ts.

### D06

**Replace repetitive instructions with a creation workflow** · `lowpoly-modler-xmg.1.6` · [Design D](../design/detailed-design.md#d)

Shorten server instructions and discovery descriptions at their sources. Advertise reference lookup and the blockout, silhouette, paint, motion and delivery stages. Keep safety and revision rules.

Integrate after D03 (`lowpoly-modler-xmg.1.3`), D04 (`lowpoly-modler-xmg.1.4`), D05 (`lowpoly-modler-xmg.1.5`). Start in docs/desktop-mcp.md, src-tauri/crates/modler-mcp/src/lib.rs, src/scripting/sceneToolsSchema.test.ts.

**Test and demo** — Compare serialized discovery bytes before and after. A clean client retrieves a primitive, a query and a spin example from the short guide.

**Verification** — cargo test --manifest-path src-tauri/crates/modler-mcp/Cargo.toml and npm test -- src/scripting/sceneToolsSchema.test.ts.

### N02

**Address a primitive face by semantic name** · `lowpoly-modler-xmg.2.2` · [Design N](../design/detailed-design.md#n)

Add a mutually exclusive faceRef with partId and face name to make-face-paintable and fill-face. Resolve by exact generated face membership at command time.

Integrate after N01 (`lowpoly-modler-xmg.2.1`). Start in src/scripting/liveEditorApi.ts (applyAddPart), src/editor/primitives.ts, src/scripting/editBatchDeclarations.ts.

**Test and demo** — Create a named box and fill front in one batch. A missing side or both reference forms rejects without mutation.

**Verification** — npm test -- src/scripting/liveEditorApi.test.ts plus the focused case and npm run typecheck.

### N03

**Paint a new face without a generated ID** · `lowpoly-modler-xmg.2.3` · [Design N](../design/detailed-design.md#n)

Share the faceRef resolver with draw-face-shape and face-paint lookup. Add a public recipe using stable IDs.

Integrate after N02 (`lowpoly-modler-xmg.2.2`). Start in src/scripting/liveEditorApi.ts (applyAddPart), src/editor/primitives.ts, src/scripting/editBatchDeclarations.ts.

**Test and demo** — In one batch create a cylinder, allocate side-0 and paint a stripe. Inspect it and reject an absent side after a topology change.

**Verification** — npm test -- src/scripting/liveEditorApi.test.ts plus the focused case and npm run typecheck.

### R02

**Render real perspective through an explicit camera mode** · `lowpoly-modler-xmg.3.3` · [Design R](../design/detailed-design.md#r)

Add cameraMode=physical to render_scene and call the new camera path for perspective. Compute target, distance and clip planes with an aspect-safe fit.

Integrate after R14 (`lowpoly-modler-xmg.3.2`). Start in src/scripting/sceneRender.ts, src/export/turntableRenderer.ts, src/scripting/renderProjection.test.ts.

**Test and demo** — Two equal cubes at different depths have different pixel widths. Measured bounds agree with the returned camera. Omission preserves legacy frames.

**Verification** — npm test -- src/scripting/renderProjection.test.ts plus the focused case and npm run typecheck.

### R03

**Unify camera angles and pose metadata** · `lowpoly-modler-xmg.3.4` · [Design R](../design/detailed-design.md#r)

In physical mode interpret explicit yaw as editor camera yaw. Convert once for orthographic rendering. Report view and projection matrices in both modes.

Integrate after R02 (`lowpoly-modler-xmg.3.3`). Start in src/scripting/sceneRender.ts, src/export/turntableRenderer.ts, src/scripting/renderProjection.test.ts.

**Test and demo** — Preset three-quarter and explicit +45/-20 agree on the same asymmetric marker. Test overhead and both side views.

**Verification** — npm test -- src/scripting/renderProjection.test.ts plus the focused case and npm run typecheck.

### B02

**Ship a small end-to-end modeling recipe** · `lowpoly-modler-xmg.9.2` · [Design B](../design/detailed-design.md#b)

Drive a disposable blank project through discovered MCP examples using stable IDs, a painted octagon, a rotating group and static marker. Capture two cameras, snapshot and GLB.

Integrate after B01 (`lowpoly-modler-xmg.9.1`), D06 (`lowpoly-modler-xmg.1.6`), N03 (`lowpoly-modler-xmg.2.3`), R03 (`lowpoly-modler-xmg.3.4`). Start in docs/desktop-mcp.md, scripts/bridge/protocol-selftest.mjs, test/desktop/specs/, example/meridian/Meridian.lowpoly.

**Test and demo** — One repeatable run reports costs and verifies the marker, animation, paint and depth. Refuse to replace a dirty project.

**Verification** — Record the documented fixture invocation, exit status and output report path.

## Diagnostics and spatial placement

### D07

**Explain rejected inspection fields safely** · `lowpoly-modler-xmg.1.7` · [Design D](../design/detailed-design.md#d)

Translate existing validator issues to allowlisted path, reason and allowed fields in the desktop error message. Preserve the generic unexpected-error fallback.

This is an independent starting point. Start in src/scripting/editDsl.ts, src/scripting/desktopSceneClient.ts, src-tauri/crates/modler-scene-ipc/src/lib.rs, src-tauri/crates/modler-mcp/src/lib.rs.

**Test and demo** — Send faces with limit and see cursor guidance. Unknown text containing paths, control characters or private values never appears.

**Verification** — npm test -- src/scripting/desktopSceneClient.test.ts and cargo test --manifest-path src-tauri/crates/modler-mcp/Cargo.toml.

### D08

**Carry structured validation details over IPC** · `lowpoly-modler-xmg.1.8` · [Design D](../design/detailed-design.md#d)

Add optional sanitized details to typed inspection failures through both transport ends. Retain code and message for older consumers.

Integrate after D07 (`lowpoly-modler-xmg.1.7`). Start in src/scripting/editDsl.ts, src/scripting/desktopSceneClient.ts, src-tauri/crates/modler-scene-ipc/src/lib.rs, src-tauri/crates/modler-mcp/src/lib.rs.

**Test and demo** — A stdio request returns details.path, reason and allowedFields for a bad limit. Old unstructured errors and unknown exceptions remain safe.

**Verification** — npm test -- src/scripting/desktopSceneClient.test.ts and cargo test --manifest-path src-tauri/crates/modler-mcp/Cargo.toml.

### D09

**Document and test replacement recovery** · `lowpoly-modler-xmg.1.9` · [Design D](../design/detailed-design.md#d)

Teach the client workflow to perform full inspection when project-replaced requires it, return to summary and recheck identity before editing. Align socket guidance with supported recovery.

This is an independent starting point. Start in docs/desktop-mcp.md, src-tauri/crates/modler-mcp/src/lib.rs, src/scripting/sceneToolsSchema.test.ts.

**Test and demo** — Replace the project mid-session and follow the returned steps. Stale edits never replay and no prior IDs are reused.

**Verification** — cargo test --manifest-path src-tauri/crates/modler-mcp/Cargo.toml and npm test -- src/scripting/sceneToolsSchema.test.ts.

### N04

**Read a node world transform and pivot** · `lowpoly-modler-xmg.2.4` · [Design N](../design/detailed-design.md#n)

Add kind=spatial for one node. Return world matrix, parent matrix, local TRS, world pivot and normalized basis columns using sceneMath.

This is an independent starting point. Start in src/scripting/editDsl.ts, src/scripting/liveEditorApi.ts (inspectDetails), src/scene/sceneMath.ts, src/scripting/scenePagedInspection.test.ts.

**Test and demo** — A rotated parent moves the child pivot and basis as predicted. Nonrepresentable TRS has a matrix and diagnostic, never fabricated rotation.

**Verification** — npm test -- src/scripting/scenePagedInspection.test.ts plus the focused case and npm run typecheck.

### N05

**Measure local, oriented and world bounds** · `lowpoly-modler-xmg.2.5` · [Design N](../design/detailed-design.md#n)

Add bounds and dimensions over transformed vertices, including descendant groups by explicit option. Distinguish empty nodes and define axes under shear.

Integrate after N04 (`lowpoly-modler-xmg.2.4`). Start in src/scripting/editDsl.ts, src/scripting/liveEditorApi.ts (inspectDetails), src/scene/sceneMath.ts, src/scripting/scenePagedInspection.test.ts.

**Test and demo** — A rotated rectangular group has different world and oriented extents. Empty and nonuniformly scaled cases follow the documented contract.

**Verification** — npm test -- src/scripting/scenePagedInspection.test.ts plus the focused case and npm run typecheck.

### N06

**Page spatial rows at an animation frame** · `lowpoly-modler-xmg.2.6` · [Design N](../design/detailed-design.md#n)

Add group scope, frame and clip sampling to spatial inspection. Reuse inspection cursor pinning and render pose sampling.

Integrate after N05 (`lowpoly-modler-xmg.2.5`). Start in src/scripting/editDsl.ts, src/scripting/liveEditorApi.ts (inspectDetails), src/scene/sceneMath.ts, src/scripting/scenePagedInspection.test.ts.

**Test and demo** — Page the habitat at frames 0 and 720. Its pivot stays fixed, mirror tips move, a stale cursor fails and no selection changes.

**Verification** — npm test -- src/scripting/scenePagedInspection.test.ts plus the focused case and npm run typecheck.

### N07

**Set a node pose in world coordinates** · `lowpoly-modler-xmg.2.7` · [Design N](../design/detailed-design.md#n)

Implement set-world-transform with an absolute world pivot position and optional rotation and scale. Convert via worldMatrixToLocalTransform.

Integrate after N04 (`lowpoly-modler-xmg.2.4`). Start in src/scene/sceneMath.ts, src/scripting/liveEditorApi.ts (applyTransformParts), src/viewport/alignParts.ts.

**Test and demo** — Place a child under a rotated parent and inspect the requested pose. Reject shear, invalid scale and locked targets atomically.

**Verification** — npm test -- src/scene/sceneMath.test.ts plus the focused case and npm run typecheck.

### N08

**Rotate groups or parts in degrees** · `lowpoly-modler-xmg.2.8` · [Design N](../design/detailed-design.md#n)

Implement rotate-group for groups and rotate-node for either node through one axis-angle handler. Distinguish local postmultiplication and world premultiplication.

Integrate after N07 (`lowpoly-modler-xmg.2.7`). Start in src/scene/sceneMath.ts, src/scripting/liveEditorApi.ts (applyTransformParts), src/viewport/alignParts.ts.

**Test and demo** — Four local 90 degree turns restore orientation. A world turn about the same tilted node differs and keeps its pivot fixed.

**Verification** — npm test -- src/scene/sceneMath.test.ts plus the focused case and npm run typecheck.

### N09

**Align one signed node axis** · `lowpoly-modler-xmg.2.9` · [Design N](../design/detailed-design.md#n)

Implement align-axis using a shortest rotation and a deterministic perpendicular fallback for the opposite direction.

Integrate after N08 (`lowpoly-modler-xmg.2.8`). Start in src/scene/sceneMath.ts, src/scripting/liveEditorApi.ts (applyTransformParts), src/viewport/alignParts.ts.

**Test and demo** — Align a cylinder +Y to world -Y and to a diagonal. Zero vectors reject and antiparallel input stays finite.

**Verification** — npm test -- src/scene/sceneMath.test.ts plus the focused case and npm run typecheck.

### N10

**Aim a node at a point or another node** · `lowpoly-modler-xmg.2.10` · [Design N](../design/detailed-design.md#n)

Implement look-at with signed forward and up axes, optional world up, target point XOR node pivot. Preserve position and scale.

Integrate after N09 (`lowpoly-modler-xmg.2.9`). Start in src/scene/sceneMath.ts, src/scripting/liveEditorApi.ts (applyTransformParts), src/viewport/alignParts.ts.

**Test and demo** — Aim a fighter +X at the enemy. Test parallel up fallback, coincident targets and invalid axis pairs.

**Verification** — npm test -- src/scene/sceneMath.test.ts plus the focused case and npm run typecheck.

### N11

**Translate along a signed axis** · `lowpoly-modler-xmg.2.11` · [Design N](../design/detailed-design.md#n)

Add offset-along-axis through the world conversion helper with a signed distance in scene units.

Integrate after N07 (`lowpoly-modler-xmg.2.7`). Start in src/scene/sceneMath.ts, src/scripting/liveEditorApi.ts (applyTransformParts), src/viewport/alignParts.ts.

**Test and demo** — Move a mast two units along its local axis under a scaled parent. A negative distance reverses the move.

**Verification** — npm test -- src/scene/sceneMath.test.ts plus the focused case and npm run typecheck.

### N12

**Fit a part between two points** · `lowpoly-modler-xmg.2.12` · [Design N](../design/detailed-design.md#n)

Implement fit-between for centered primitive parts with an explicit long axis. Use measured local extents, rotate and scale that dimension only.

Integrate after N05 (`lowpoly-modler-xmg.2.5`), N07 (`lowpoly-modler-xmg.2.7`). Start in src/scene/sceneMath.ts, src/scripting/liveEditorApi.ts (applyTransformParts), src/viewport/alignParts.ts.

**Test and demo** — A brace meets two diagonal endpoints within tolerance. Coincident endpoints and zero extents reject.

**Verification** — npm test -- src/scene/sceneMath.test.ts plus the focused case and npm run typecheck.

### N13

**Attach a child at a node pivot** · `lowpoly-modler-xmg.2.13` · [Design N](../design/detailed-design.md#n)

Implement attach-to-node as reparent plus explicit parent-local pivot offset, with preserve-world orientation as default. Reuse hierarchy checks.

Integrate after N07 (`lowpoly-modler-xmg.2.7`). Start in src/scene/sceneMath.ts, src/scripting/liveEditorApi.ts (applyTransformParts), src/viewport/alignParts.ts.

**Test and demo** — Attach an antenna, rotate the parent and inspect its tip. Cycles and unsafe conversion leave hierarchy unchanged.

**Verification** — npm test -- src/scene/sceneMath.test.ts plus the focused case and npm run typecheck.

### N14

**Place a part flush on a face** · `lowpoly-modler-xmg.2.14` · [Design N](../design/detailed-design.md#n)

Implement place-on-face using world normal and face center with selected contact axis and optional gap. Use transformed contact extent.

Integrate after N09 (`lowpoly-modler-xmg.2.9`), N05 (`lowpoly-modler-xmg.2.5`). Start in src/scene/sceneMath.ts, src/scripting/liveEditorApi.ts (applyTransformParts), src/viewport/alignParts.ts.

**Test and demo** — A light sits on a tilted facet with stated clearance. Reject degenerate faces and self-targets.

**Verification** — npm test -- src/scene/sceneMath.test.ts plus the focused case and npm run typecheck.

### N15

**Distribute named pivots along an axis** · `lowpoly-modler-xmg.2.15` · [Design N](../design/detailed-design.md#n)

Add distribute-along-axis with ordered IDs and explicit endpoints. Reuse transform-parts preflight.

Integrate after N07 (`lowpoly-modler-xmg.2.7`). Start in src/scene/sceneMath.ts, src/scripting/liveEditorApi.ts (applyTransformParts), src/viewport/alignParts.ts.

**Test and demo** — Space four bands over a tilted span. Endpoints remain exact and duplicate or locked members reject the entire command.

**Verification** — npm test -- src/scene/sceneMath.test.ts plus the focused case and npm run typecheck.

### N16

**Orbit a node around a chosen point** · `lowpoly-modler-xmg.2.16` · [Design N](../design/detailed-design.md#n)

Add rotate-around-point as the world-space translated axis-angle variant. Move both pivot and orientation.

Integrate after N08 (`lowpoly-modler-xmg.2.8`). Start in src/scene/sceneMath.ts, src/scripting/liveEditorApi.ts (applyTransformParts), src/viewport/alignParts.ts.

**Test and demo** — Orbit a mast about a remote hub. Radius remains fixed, inverse restores the pose and undo restores the original.

**Verification** — npm test -- src/scene/sceneMath.test.ts plus the focused case and npm run typecheck.

### R04

**Render from an explicit fixed camera** · `lowpoly-modler-xmg.3.5` · [Design R](../design/detailed-design.md#r)

Accept absolute position, target and up with fovDegrees or ortho height. Reject mixed fit controls. Derive clip planes from scene depth and keep pose fixed across frames.

Integrate after R03 (`lowpoly-modler-xmg.3.4`). Start in src/scripting/sceneRender.ts, src/export/turntableRenderer.ts, src/scripting/renderProjection.test.ts.

**Test and demo** — An off-center spinner stays in place between frames. Invalid, parallel and singular camera inputs report the field.

**Verification** — npm test -- src/scripting/renderProjection.test.ts plus the focused case and npm run typecheck.

## Review a painted formation

### V01

**Measure per-node screen rectangles** · `lowpoly-modler-xmg.4.1` · [Design V](../design/detailed-design.md#v)

Implement screen-layout for explicit node IDs and a fixed physical camera. Clip projected triangles to the frustum. Return normalized top-left rectangles and clipped state.

Integrate after R04 (`lowpoly-modler-xmg.3.5`), N05 (`lowpoly-modler-xmg.2.5`). Start in src/scripting/editDsl.ts, src/scripting/liveEditorApi.ts (inspectDetails), src/scene/sceneMath.ts, src/scripting/scenePagedInspection.test.ts.

**Test and demo** — An object crossing the near plane yields finite bounds. A behind-camera object has no rectangle. Compare with image landmarks.

**Verification** — npm test -- src/scripting/scenePagedInspection.test.ts plus the focused case and npm run typecheck.

### V09

**Count visible pixels for opaque nodes** · `lowpoly-modler-xmg.4.2` · [Design V](../design/detailed-design.md#v)

Add a small flat ID render for explicit targets against the entire visible depth buffer. Report sample dimensions and count per target on request.

Integrate after V01 (`lowpoly-modler-xmg.4.1`). Start in src/scripting/sceneRender.ts, src/export/turntableRenderer.ts, src/scripting/renderProjection.test.ts.

**Test and demo** — Two overlapping opaque boxes produce the expected foreground and rear counts. An unselected blocker still occludes.

**Verification** — npm test -- src/scripting/renderProjection.test.ts plus the focused case and npm run typecheck.

### V02

**Report visibility against the whole scene** · `lowpoly-modler-xmg.4.3` · [Design V](../design/detailed-design.md#v)

Add isolated silhouette counts to the ID mode and divide visible by isolated count. Report sampling caveats for alpha and subpixel geometry.

Integrate after V09 (`lowpoly-modler-xmg.4.2`). Start in src/scripting/sceneRender.ts, src/export/turntableRenderer.ts, src/scripting/renderProjection.test.ts.

**Test and demo** — One foreground box covers half a rear box. A fully hidden fighter scores zero. An empty silhouette has no ratio.

**Verification** — npm test -- src/scripting/renderProjection.test.ts plus the focused case and npm run typecheck.

### V03

**Create a contact sheet of named views** · `lowpoly-modler-xmg.4.4` · [Design V](../design/detailed-design.md#v)

Add bounded views to render_scene with fixed cell dimensions and stable row-major layout. Use the existing sheet compositor and report per-cell cameras.

Integrate after R04 (`lowpoly-modler-xmg.3.5`). Start in src/scripting/sceneRender.ts, src/export/turntableLayout.ts, src/export/turntableSpriteSheet.ts, src/scripting/sceneRender.test.ts.

**Test and demo** — Return one PNG for front, three-quarter, right and top. Reject too many cells or oversized output before rendering.

**Verification** — npm test -- src/scripting/sceneRender.test.ts plus the focused case and npm run typecheck.

### V04

**Compare clip frames under one camera** · `lowpoly-modler-xmg.4.5` · [Design V](../design/detailed-design.md#v)

Add a frames alternative to views with a single locked physical camera and shared pose sampler. Use a fixed fit for the sampled union if no explicit camera.

Integrate after V03 (`lowpoly-modler-xmg.4.4`). Start in src/scripting/sceneRender.ts, src/export/turntableLayout.ts, src/export/turntableSpriteSheet.ts, src/scripting/sceneRender.test.ts.

**Test and demo** — Frames 0, 720, 1440 and 2880 align. Static markers stay registered, endpoints match, invalid clip frames fail.

**Verification** — npm test -- src/scripting/sceneRender.test.ts plus the focused case and npm run typecheck.

### M01

**Show how to use shipped material features** · `lowpoly-modler-xmg.6.1` · [Design M](../design/detailed-design.md#m)

Add validated examples for emissive engines, unlit bolts and translucent glass using named materials. Explain linear color, alpha, assignment and unlit conflicts.

Integrate after D02 (`lowpoly-modler-xmg.1.2`). Start in docs/desktop-mcp.md, src-tauri/crates/modler-mcp/src/lib.rs, src/scripting/sceneToolsSchema.test.ts.

**Test and demo** — Read each recipe through MCP, assign to a fixture and decode the GLB factors. Invalid unlit plus nonblack emission rejects.

**Verification** — cargo test --manifest-path src-tauri/crates/modler-mcp/Cargo.toml and npm test -- src/scripting/sceneToolsSchema.test.ts.

### P01

**Batch face drawing in one command** · `lowpoly-modler-xmg.5.1` · [Design P](../design/detailed-design.md#p)

Implement draw-face-shapes with one faceId and ordered existing draw primitives. Preflight count and raster cost, reuse clipping and report indexed failures.

This is an independent starting point. Start in src/scripting/liveEditorApi.ts (applyBulkPaint), src/paint/shapes.ts, src/paint/paintTarget.ts, src/scripting/paintSheet.test.ts.

**Test and demo** — Compare eight panes against eight ordinary draws. An invalid final rectangle restores all pixels including neighboring slots.

**Verification** — npm test -- src/scripting/paintSheet.test.ts plus the focused case and npm run typecheck.

### P02

**Paint named faces through a pattern command** · `lowpoly-modler-xmg.5.2` · [Design P](../design/detailed-design.md#p)

Implement paint-pattern with faceRef or a bounded existing selector and first pattern window-grid. Expand into the shared raster operation. Keep paintable targets explicit.

Integrate after P01 (`lowpoly-modler-xmg.5.1`), N03 (`lowpoly-modler-xmg.2.3`). Start in src/scripting/liveEditorApi.ts (applyBulkPaint), src/paint/shapes.ts, src/paint/paintTarget.ts, src/scripting/paintSheet.test.ts.

**Test and demo** — Paint alternating windows on two tilted facets. A locked or unmapped member aborts all writes.

**Verification** — npm test -- src/scripting/paintSheet.test.ts plus the focused case and npm run typecheck.

### P03

**Generate seeded industrial panel patches** · `lowpoly-modler-xmg.5.3` · [Design P](../design/detailed-design.md#p)

Add industrial-panels with normalized density, integer seed and ordered palette. Partition a texel grid deterministically and respect per-face coverage.

Integrate after P02 (`lowpoly-modler-xmg.5.2`). Start in src/scripting/liveEditorApi.ts (applyBulkPaint), src/paint/shapes.ts, src/paint/paintTarget.ts, src/scripting/paintSheet.test.ts.

**Test and demo** — Equal seed and input yield equal slot bytes across runs. Different seeds alter panel placement and preserve surrounding pixels.

**Verification** — npm test -- src/scripting/paintSheet.test.ts plus the focused case and npm run typecheck.

### I01

**Copy a static editable group without mirroring** · `lowpoly-modler-xmg.7.1` · [Design I](../design/detailed-design.md#i)

Extract the existing hierarchy remap into duplicate-group. Preserve parent-local TRS and pivots and allocate independent paint. Reject keyed or unsafe sources.

This is an independent starting point. Start in src/editor/componentInsert.ts, src/editor/copyPart.ts, src/scripting/liveEditorApi.ts (applyMirrorGroup), src/editor/groupNodes.ts.

**Test and demo** — Copy a nested painted ship. Editing the clone leaves source IDs, geometry and atlas unchanged. Budget failure creates no partial group.

**Verification** — npm test -- src/scripting/liveEditorApi.test.ts plus the focused case and npm run typecheck.

### I02

**Stamp several static copies with explicit poses** · `lowpoly-modler-xmg.7.2` · [Design I](../design/detailed-design.md#i)

Implement bounded instance-group with linked=false, an array of named placements and the duplicate-group core. Return source-to-copy IDs.

Integrate after I01 (`lowpoly-modler-xmg.7.1`). Start in src/editor/componentInsert.ts, src/editor/copyPart.ts, src/scripting/liveEditorApi.ts (applyMirrorGroup), src/editor/groupNodes.ts.

**Test and demo** — Create four fighters in one undo and change only one canopy. Duplicate placement IDs abort the whole operation.

**Verification** — npm test -- src/scripting/liveEditorApi.test.ts plus the focused case and npm run typecheck.

### B03

**Produce a reusable battle review report** · `lowpoly-modler-xmg.9.3` · [Design B](../design/detailed-design.md#b)

Add a report command for a public-client creation session. Collect camera images, silhouettes, counts, endpoint equality, signed clip targets, native and GLB proof and reviewer scores.

Integrate after B02 (`lowpoly-modler-xmg.9.2`), V02 (`lowpoly-modler-xmg.4.3`), V04 (`lowpoly-modler-xmg.4.5`), P03 (`lowpoly-modler-xmg.5.3`), M01 (`lowpoly-modler-xmg.6.1`), I02 (`lowpoly-modler-xmg.7.2`). Start in docs/desktop-mcp.md, scripts/bridge/protocol-selftest.mjs, test/desktop/specs/, example/meridian/Meridian.lowpoly.

**Test and demo** — Report separates measured evidence from human signoff. Missing or clipped fighters and an animated battle group are flagged.

**Verification** — Record the documented fixture invocation, exit status and output report path.

## Complete painting and dry runs

### P04

**Add vent and grille patterns** · `lowpoly-modler-xmg.5.4` · [Design P](../design/detailed-design.md#p)

Add a slat pattern with alternating slots, border, axis and an optional cross grid. Validate pitch above zero.

Integrate after P02 (`lowpoly-modler-xmg.5.2`). Start in src/scripting/liveEditorApi.ts (applyBulkPaint), src/paint/shapes.ts, src/paint/paintTarget.ts, src/scripting/paintSheet.test.ts.

**Test and demo** — Compare a vent and crossed grille at 8 and 32 texels. Out-of-range inputs leave the atlas intact.

**Verification** — npm test -- src/scripting/paintSheet.test.ts plus the focused case and npm run typecheck.

### P05

**Add diagonal hazard bands and dotted lights** · `lowpoly-modler-xmg.5.5` · [Design P](../design/detailed-design.md#p)

Use a shared periodic mask for diagonal danger stripes and separated light dots. Expose pitch, width and phase.

Integrate after P02 (`lowpoly-modler-xmg.5.2`). Start in src/scripting/liveEditorApi.ts (applyBulkPaint), src/paint/shapes.ts, src/paint/paintTarget.ts, src/scripting/paintSheet.test.ts.

**Test and demo** — Render diagonal bands and an aligned running-light row crossing adjacent panes. Tiny faces clip without wraparound.

**Verification** — npm test -- src/scripting/paintSheet.test.ts plus the focused case and npm run typecheck.

### P06

**Add panel seams and seeded edge wear** · `lowpoly-modler-xmg.5.6` · [Design P](../design/detailed-design.md#p)

Extend the seeded panel operation with edge-only seam and chip masks and optional subtle per-panel tone variation.

Integrate after P03 (`lowpoly-modler-xmg.5.3`). Start in src/scripting/liveEditorApi.ts (applyBulkPaint), src/paint/shapes.ts, src/paint/paintTarget.ts, src/scripting/paintSheet.test.ts.

**Test and demo** — An unworn center remains intact, corners clip, the seed is reproducible and the surface stays editable after reload.

**Verification** — npm test -- src/scripting/paintSheet.test.ts plus the focused case and npm run typecheck.

### P07

**Allocate a variable-resolution face region** · `lowpoly-modler-xmg.5.7` · [Design P](../design/detailed-design.md#p)

Add an explicit width and height helper over create-paint-sheet and project-uv for one solid planar face. Preserve fixed-slot atlases.

This is an independent starting point. Start in src/paint/sheetOps.ts, src/paint/allocateUv.ts, src/scripting/liveEditorApi.ts (applyCreatePaintSheet), src/ui/SheetUvPanel.tsx.

**Test and demo** — A 128 by 16 strip holds more detail than the default slot and survives archive and GLB. Oversized or locked targets fail.

**Verification** — npm test -- src/scripting/paintSheet.test.ts plus the focused case and npm run typecheck.

### P08

**Expose face resolution in the UV inspector** · `lowpoly-modler-xmg.5.8` · [Design P](../design/detailed-design.md#p)

Offer rectangular allocation and report useful texel dimensions in face-paint. Share validation with the editor action.

Integrate after P07 (`lowpoly-modler-xmg.5.7`), P01 (`lowpoly-modler-xmg.5.1`). Start in src/paint/sheetOps.ts, src/paint/allocateUv.ts, src/scripting/liveEditorApi.ts (applyCreatePaintSheet), src/ui/SheetUvPanel.tsx.

**Test and demo** — Allocate a long strip through the UI and paint its ends through MCP. The typed dimensions match and a locked sheet stays untouched.

**Verification** — npm test -- src/scripting/paintSheet.test.ts plus the focused case and npm run typecheck.

### P09

**Offer editable pattern presets to artists** · `lowpoly-modler-xmg.5.9` · [Design P](../design/detailed-design.md#p)

Wire the existing pattern commands into a face inspector preset control with seed, palette and a single undoable apply action.

Integrate after P08 (`lowpoly-modler-xmg.5.8`), P06 (`lowpoly-modler-xmg.5.6`), P05 (`lowpoly-modler-xmg.5.5`), P04 (`lowpoly-modler-xmg.5.4`). Start in src/paint/sheetOps.ts, src/paint/allocateUv.ts, src/scripting/liveEditorApi.ts (applyCreatePaintSheet), src/ui/SheetUvPanel.tsx.

**Test and demo** — Preview a pane, then apply and repaint one pixel. Undo restores the previous texture without editing adjacent faces.

**Verification** — npm test -- src/scripting/paintSheet.test.ts plus the focused case and npm run typecheck.

### V05

**Isolate subjects independently of framing** · `lowpoly-modler-xmg.4.6` · [Design V](../design/detailed-design.md#v)

Add optional isolate node IDs to physical rendering. Filter drawing separately from target framing and preserve committed visibility state.

Integrate after R04 (`lowpoly-modler-xmg.3.5`). Start in src/scripting/sceneRender.ts, src/export/turntableRenderer.ts, src/scripting/renderProjection.test.ts.

**Test and demo** — Frame one frigate with surroundings visible, then isolate it at the same pose. Unknown IDs reject without changing the viewport.

**Verification** — npm test -- src/scripting/renderProjection.test.ts plus the focused case and npm run typecheck.

### V06

**Preview an edit batch on a discarded working copy** · `lowpoly-modler-xmg.4.7` · [Design V](../design/detailed-design.md#v)

Accept previewBatch on a single render. Start with transform-part and transform-group via the canonical working document path. Reject unsupported commands by index.

Integrate after R04 (`lowpoly-modler-xmg.3.5`). Start in src/scripting/liveEditorApi.ts (execute), src/editor/session.ts, src/scripting/sceneRender.ts, src/scripting/desktopSceneClient.ts.

**Test and demo** — Render two hinge angles with identical revision. Document, history, selection, playhead, dirty state and journal stay unchanged on success and failure.

**Verification** — npm test -- src/scripting/liveEditorApi.test.ts plus the focused case and npm run typecheck.

### V07

**Preview additive geometry, paint and animation** · `lowpoly-modler-xmg.4.8` · [Design V](../design/detailed-design.md#v)

Extend the allowlist to pure synchronous add, paint and key operations using copy-on-write pixels and cloned clips. Explicitly exclude external and worker operations.

Integrate after V06 (`lowpoly-modler-xmg.4.7`). Start in src/scripting/liveEditorApi.ts (execute), src/editor/session.ts, src/scripting/sceneRender.ts, src/scripting/desktopSceneClient.ts.

**Test and demo** — New paint and sampled keys appear in the preview only. A failing last edit cannot leak prior pixels or IDs.

**Verification** — npm test -- src/scripting/liveEditorApi.test.ts plus the focused case and npm run typecheck.

### V08

**Commit exactly the reviewed batch once** · `lowpoly-modler-xmg.4.9` · [Design V](../design/detailed-design.md#v)

Return a preview digest over generation, base revision and normalized commands. Accept optional digest on apply_edits and recompute before the ordinary commit.

Integrate after V07 (`lowpoly-modler-xmg.4.8`). Start in src/scripting/liveEditorApi.ts (execute), src/editor/session.ts, src/scripting/sceneRender.ts, src/scripting/desktopSceneClient.ts.

**Test and demo** — The reviewed transform batch commits as one undo. A modified command, intervening edit or replacement invalidates the digest.

**Verification** — npm test -- src/scripting/liveEditorApi.test.ts plus the focused case and npm run typecheck.

## Presentation and materials

### R09

**Render solid backgrounds or transparency** · `lowpoly-modler-xmg.3.12` · [Design R](../design/detailed-design.md#r)

Add an optional opaque RGB clear color or transparent mode to render_scene. Preserve target alpha and restore reused renderer state.

Integrate after R01 (`lowpoly-modler-xmg.3.1`). Start in src/scripting/sceneRender.ts, src/export/turntableRenderer.ts, src/scripting/renderProjection.test.ts.

**Test and demo** — Compare black and transparent corner RGBA on consecutive renders. Verify existing transparent exports.

**Verification** — npm test -- src/scripting/renderProjection.test.ts plus the focused case and npm run typecheck.

### R10

**Expose flat rendering and antialias controls** · `lowpoly-modler-xmg.3.13` · [Design R](../design/detailed-design.md#r)

Add explicit dither and antialias overrides to the offscreen renderer. Route through the existing lighting and renderer construction paths.

Integrate after R09 (`lowpoly-modler-xmg.3.12`). Start in src/scripting/sceneRender.ts, src/export/turntableRenderer.ts, src/scripting/renderProjection.test.ts.

**Test and demo** — Default still dithers. A matte face is uniform when disabled. Unsupported antialiasing reports the effective setting.

**Verification** — npm test -- src/scripting/renderProjection.test.ts plus the focused case and npm run typecheck.

### R11

**Render optional low-poly edge outlines** · `lowpoly-modler-xmg.3.14` · [Design R](../design/detailed-design.md#r)

Add a bounded crease and boundary line overlay respecting mesh visibility and pose. Share the helper with viewport drawing.

Integrate after R10 (`lowpoly-modler-xmg.3.13`). Start in src/viewport/sceneObjects.ts, src/viewport/Viewport.tsx, src/export/turntableRenderer.ts, src/viewport/ditheredLighting.ts.

**Test and demo** — An octagonal rim is visible without a diagonal across quads. Disabling restores original pixels and no lines export.

**Verification** — npm test -- src/export/turntableRenderer.test.ts plus the focused case and npm run typecheck.

### R12

**Persist presentation settings for preview and editor** · `lowpoly-modler-xmg.3.15` · [Design R](../design/detailed-design.md#r)

Save project presentation defaults for background, dither and antialias. Add one undoable set-presentation patch. Resolve per-render overrides above project values.

Integrate after R10 (`lowpoly-modler-xmg.3.13`). Start in src/editor/document.ts, src/storage/projectManifest.ts, src/storage/projectArchive.ts, src/scripting/liveEditorApi.ts.

**Test and demo** — Reopen a black scene, render a transparent override, then confirm the project remains black. Legacy defaults survive.

**Verification** — npm test -- src/storage/projectManifest.test.ts plus the focused case and npm run typecheck.

### R13

**Expose project display controls to artists** · `lowpoly-modler-xmg.3.16` · [Design R](../design/detailed-design.md#r)

Add compact background, dither, antialias and outlines controls. Extend presentation with outlines and reuse its resolved options for both views.

Integrate after R11 (`lowpoly-modler-xmg.3.14`), R12 (`lowpoly-modler-xmg.3.15`). Start in src/viewport/cameraControls.ts, src/viewport/Viewport.tsx, src/scripting/sceneRender.ts, src/App.tsx.

**Test and demo** — Toggle each setting and compare editor and MCP output after reopen. Changing display never adds geometry.

**Verification** — npm test -- src/scripting/renderFraming.test.ts plus the focused case and npm run typecheck.

### M02

**Store metallic and roughness on named materials** · `lowpoly-modler-xmg.6.2` · [Design M](../design/detailed-design.md#m)

Extend material creation, patch, validation, cloning, inspection and native serialization with optional unit scalar factors.

This is an independent starting point. Start in src/editor/materialOps.ts, src/editor/document.ts, src/storage/projectManifest.ts, src/scripting/materialAppearance.test.ts.

**Test and demo** — Set, update, clear and reopen metallic=0.8 and roughness=0.2. Invalid values fail and absent fields preserve matte defaults.

**Verification** — npm test -- src/scripting/materialAppearance.test.ts plus the focused case and npm run typecheck.

### M03

**Resolve physical factors in rendering and GLB** · `lowpoly-modler-xmg.6.3` · [Design M](../design/detailed-design.md#m)

Include factors in material grouping and use them in lit render and export materials. Keep unlit precedence.

Integrate after M02 (`lowpoly-modler-xmg.6.2`). Start in src/export/exportGlb.ts, src/import/gltfMaterials.ts, src/viewport/meshGeometry.ts, src/scripting/sceneExport.test.ts.

**Test and demo** — Two equal colors with different roughness split bindings. Decode both factors and compare the silver and matte preview.

**Verification** — npm test -- src/scripting/sceneExport.test.ts plus the focused case and npm run typecheck.

### M12

**Store sidedness on named materials** · `lowpoly-modler-xmg.6.4` · [Design M](../design/detailed-design.md#m)

Add optional doubleSided in named material commands, clone, inspection and native manifest. Distinguish explicit false from omission.

Integrate after M02 (`lowpoly-modler-xmg.6.2`). Start in src/editor/materialOps.ts, src/editor/document.ts, src/storage/projectManifest.ts, src/scripting/materialAppearance.test.ts.

**Test and demo** — Toggle false, true and reset. Each stored value round-trips and legacy bindings remain absent.

**Verification** — npm test -- src/scripting/materialAppearance.test.ts plus the focused case and npm run typecheck.

### M04

**Carry double-sided state to render and GLB** · `lowpoly-modler-xmg.6.5` · [Design M](../design/detailed-design.md#m)

Resolve explicit true and false in renderer and GLB material grouping alongside physical factors. Omission preserves legacy defaults.

Integrate after M12 (`lowpoly-modler-xmg.6.4`), M03 (`lowpoly-modler-xmg.6.3`). Start in src/export/exportGlb.ts, src/import/gltfMaterials.ts, src/viewport/meshGeometry.ts, src/scripting/sceneExport.test.ts.

**Test and demo** — View a wing from both sides and verify the exported flag. Flipping one record does not change its neighbor.

**Verification** — npm test -- src/scripting/sceneExport.test.ts plus the focused case and npm run typecheck.

### M05

**Author emission strength separately from color** · `lowpoly-modler-xmg.6.6` · [Design M](../design/detailed-design.md#m)

Add emissiveStrength for lit named emission, finite range 0 to 32 with implicit one. Persist, inspect and multiply once for preview.

Integrate after M02 (`lowpoly-modler-xmg.6.2`). Start in src/editor/materialOps.ts, src/editor/document.ts, src/storage/projectManifest.ts, src/scripting/materialAppearance.test.ts.

**Test and demo** — A lamp at 3 is brighter than at 1. Zero suppresses light, unlit combinations reject and old records remain unchanged.

**Verification** — npm test -- src/scripting/materialAppearance.test.ts plus the focused case and npm run typecheck.

### M06

**Export elevated emission without clipping** · `lowpoly-modler-xmg.6.7` · [Design M](../design/detailed-design.md#m)

Map the resolved factor and strength to glTF emission and KHR_materials_emissive_strength when required. Reuse exporter support where equivalent.

Integrate after M05 (`lowpoly-modler-xmg.6.6`). Start in src/export/exportGlb.ts, src/import/gltfMaterials.ts, src/viewport/meshGeometry.ts, src/scripting/sceneExport.test.ts.

**Test and demo** — Decode a strength-three lamp, compare effective linear RGB and validate the GLB. Unit strength needs no extension.

**Verification** — npm test -- src/scripting/sceneExport.test.ts plus the focused case and npm run typecheck.

### M07

**Expose material controls in the inspector** · `lowpoly-modler-xmg.6.8` · [Design M](../design/detailed-design.md#m)

Extend existing fields for physical factors, emission strength and side mode. Surface existing opacity and mode together with conflict feedback.

Integrate after M03 (`lowpoly-modler-xmg.6.3`), M04 (`lowpoly-modler-xmg.6.5`), M05 (`lowpoly-modler-xmg.6.6`). Start in src/ui/MaterialInspector.tsx, src/ui/materialInspectorModel.ts, src/viewport/sceneObjects.ts, src/viewport/meshGeometry.ts.

**Test and demo** — Make a two-sided matte panel and a bright lamp. Changing one property is undoable and the controls match after reopening.

**Verification** — npm test -- src/ui/materialInspector.test.ts plus the focused case and npm run typecheck.

### M08

**Set ambient and directional light in native scenes** · `lowpoly-modler-xmg.6.9` · [Design M](../design/detailed-design.md#m)

Share a resolved lighting rig between physical renders and viewport. Add ambient RGB and intensity plus one directional color, intensity and direction to presentation.

Integrate after R12 (`lowpoly-modler-xmg.3.15`). Start in src/viewport/sceneObjects.ts, src/viewport/Viewport.tsx, src/export/turntableRenderer.ts, src/viewport/ditheredLighting.ts.

**Test and demo** — Relight a cube from opposite sides. Both views agree. Zero direction rejects, legacy lighting and unlit material stay unchanged.

**Verification** — npm test -- src/export/turntableRenderer.test.ts plus the focused case and npm run typecheck.

### M09

**Add a bounded set of point lights** · `lowpoly-modler-xmg.6.10` · [Design M](../design/detailed-design.md#m)

Store up to eight world-space light records with ID, color, position, intensity and finite range. Reconcile by ID and dispose removed resources.

Integrate after M08 (`lowpoly-modler-xmg.6.9`). Start in src/viewport/sceneObjects.ts, src/viewport/Viewport.tsx, src/export/turntableRenderer.ts, src/viewport/ditheredLighting.ts.

**Test and demo** — A warm burst lights nearby hull panels only. Remove it, reopen and verify no scene geometry was added.

**Verification** — npm test -- src/export/turntableRenderer.test.ts plus the focused case and npm run typecheck.

### M10

**Add optional glow for bright surfaces** · `lowpoly-modler-xmg.6.11` · [Design M](../design/detailed-design.md#m)

Implement a capped reduced-resolution bloom pass in the shared physical renderer. Preserve alpha and disable by default. Report unavailable targets rather than changing base color.

Integrate after M08 (`lowpoly-modler-xmg.6.9`), M05 (`lowpoly-modler-xmg.6.6`). Start in src/viewport/sceneObjects.ts, src/viewport/Viewport.tsx, src/export/turntableRenderer.ts, src/viewport/ditheredLighting.ts.

**Test and demo** — An emissive engine has a measurable halo over black. A matte control remains dark. Disabled and legacy paths match baseline.

**Verification** — npm test -- src/export/turntableRenderer.test.ts plus the focused case and npm run typecheck.

### M11

**Expose lighting settings and export limitations** · `lowpoly-modler-xmg.6.12` · [Design M](../design/detailed-design.md#m)

Add lighting controls to project presentation for light direction, brightness, points and glow. Summarize native-only effects when exporting a runtime model.

Integrate after M09 (`lowpoly-modler-xmg.6.10`), M10 (`lowpoly-modler-xmg.6.11`), R13 (`lowpoly-modler-xmg.3.16`). Start in src/App.tsx, src/viewport/Viewport.tsx, src/export/turntableRenderer.ts.

**Test and demo** — An artist can recreate the explosion lighting without HTML. Native reload preserves it and the export states which effects require runtime setup.

**Verification** — npm test -- src/ui/materialInspector.test.ts plus the focused case and npm run typecheck.

## Reusable formations and procedural shapes

### I03

**Persist source links and inspect their status** · `lowpoly-modler-xmg.7.3` · [Design I](../design/detailed-design.md#i)

Record optional definition and node/face correspondence for linked static copies. Store source signatures and expose kind=instances showing current, stale or broken.

Integrate after I02 (`lowpoly-modler-xmg.7.2`). Start in src/editor/document.ts, src/storage/projectManifest.ts, src/storage/projectArchive.ts, src/scripting/liveEditorApi.ts.

**Test and demo** — Save and reopen two linked wings. A changed source reports stale and a missing reference never destroys ordinary materialized geometry.

**Verification** — npm test -- src/storage/projectManifest.test.ts plus the focused case and npm run typecheck.

### I04

**Detach an instance without moving its meshes** · `lowpoly-modler-xmg.7.4` · [Design I](../design/detailed-design.md#i)

Implement make-unique by clearing only the selected link. Protect linked descendants against direct edits while allowing root placement and detachment.

Integrate after I03 (`lowpoly-modler-xmg.7.3`). Start in src/editor/session.ts, src/editor/editPolicy.ts, src/editor/document.ts, src/scripting/liveEditorApi.ts.

**Test and demo** — A linked wing rejects geometry edits with a detach hint. After detaching, repaint it independently. Undo restores the link.

**Verification** — npm test -- src/editor/session.test.ts plus the focused case and npm run typecheck.

### I11

**Expose linked copy and detach in the tree** · `lowpoly-modler-xmg.7.10` · [Design I](../design/detailed-design.md#i)

Add link status and create or detach actions to the selected group controls. Call the existing operations and surface stale or unsupported source reasons.

Integrate after I04 (`lowpoly-modler-xmg.7.4`). Start in src/App.tsx, src/ui/partsTree.ts, src/editor/groupNodes.ts, src/ui/partsTree.test.ts.

**Test and demo** — Link two copies, detach one and verify the status survives reopen and undo.

**Verification** — npm test -- src/ui/partsTree.test.ts plus the focused case and npm run typecheck.

### I05

**Refresh linked shape and internal transforms** · `lowpoly-modler-xmg.7.5` · [Design I](../design/detailed-design.md#i)

Add refresh-instances for unchanged topology. Reuse stable destination IDs, keep each root pose and copy source-local child transforms and vertex positions.

Integrate after I04 (`lowpoly-modler-xmg.7.4`). Start in src/editor/componentInsert.ts, src/editor/copyPart.ts, src/scripting/liveEditorApi.ts (applyMirrorGroup), src/editor/groupNodes.ts.

**Test and demo** — Resize and reposition a source wing, refresh two copies and compare pivots. A detached copy remains unchanged. Topology mismatch is explicit.

**Verification** — npm test -- src/scripting/liveEditorApi.test.ts plus the focused case and npm run typecheck.

### I06

**Refresh mapped paint in linked copies** · `lowpoly-modler-xmg.7.6` · [Design I](../design/detailed-design.md#i)

Use face correspondence to copy mapped slot pixels independently. Resolve source named material bindings and preserve destination UV placement.

Integrate after I05 (`lowpoly-modler-xmg.7.5`). Start in src/editor/componentInsert.ts, src/editor/copyPart.ts, src/scripting/liveEditorApi.ts (applyMirrorGroup), src/editor/groupNodes.ts.

**Test and demo** — A shared paint change reaches both copies. Adjacent slots and detached copies are unchanged. Unrepresentable mappings abort cleanly.

**Verification** — npm test -- src/scripting/liveEditorApi.test.ts plus the focused case and npm run typecheck.

### I10

**Override a material on one linked assembly** · `lowpoly-modler-xmg.7.7` · [Design I](../design/detailed-design.md#i)

Add source-to-replacement named material overrides per instance and resolve after copying. Persist by source material ID.

Integrate after I06 (`lowpoly-modler-xmg.7.6`). Start in src/editor/componentInsert.ts, src/editor/copyPart.ts, src/scripting/liveEditorApi.ts (applyMirrorGroup), src/editor/groupNodes.ts.

**Test and demo** — Teal and rust overrides survive refresh and reload. Missing material rejects before any write.

**Verification** — npm test -- src/scripting/liveEditorApi.test.ts plus the focused case and npm run typecheck.

### I07

**Propagate safe source edits within the same undo** · `lowpoly-modler-xmg.7.8` · [Design I](../design/detailed-design.md#i)

Call the refresh core before publishing an eligible completed edit. Ensure UI and batch commits share the guard. Skip unchanged sources and avoid recursive commits.

Integrate after I10 (`lowpoly-modler-xmg.7.7`). Start in src/editor/session.ts, src/editor/editPolicy.ts, src/editor/document.ts, src/scripting/liveEditorApi.ts.

**Test and demo** — Move the definition wing once and see both copies change immediately. Undo restores all three, preserving a detached copy and placement.

**Verification** — npm test -- src/editor/session.test.ts plus the focused case and npm run typecheck.

### I08

**Reconcile added and removed source parts** · `lowpoly-modler-xmg.7.9` · [Design I](../design/detailed-design.md#i)

Update mappings for added and deleted static leaves. Preserve unaffected identities, refuse ambiguous face remaps and use existing cleanup paths.

Integrate after I07 (`lowpoly-modler-xmg.7.8`). Start in src/editor/componentInsert.ts, src/editor/copyPart.ts, src/scripting/liveEditorApi.ts (applyMirrorGroup), src/editor/groupNodes.ts.

**Test and demo** — Attach a fin and remove a pod. Linked copies match and no stale texture owner remains. Unsafe deletion offers detach.

**Verification** — npm test -- src/scripting/liveEditorApi.test.ts plus the focused case and npm run typecheck.

### I09

**Expose linked assembly management in the editor** · `lowpoly-modler-xmg.7.11` · [Design I](../design/detailed-design.md#i)

Extend linked group controls with override picker, source navigation and refresh. Reuse the same operations and diagnostics.

Integrate after I08 (`lowpoly-modler-xmg.7.9`), I11 (`lowpoly-modler-xmg.7.10`). Start in src/App.tsx, src/ui/partsTree.ts, src/editor/groupNodes.ts, src/ui/partsTree.test.ts.

**Test and demo** — Create a wing, link two copies, alter one override and detach. A GLB contains editable scene placements as ordinary meshes.

**Verification** — npm test -- src/ui/partsTree.test.ts plus the focused case and npm run typecheck.

### G01

**Jitter vertices with a repeatable seed** · `lowpoly-modler-xmg.8.1` · [Design G](../design/detailed-design.md#g)

Add randomize-vertices for one part using stable vertex order and per-axis amplitudes in local units. Reuse move-vertices checks and reject collapsed geometry.

This is an independent starting point. Start in src/editor/primitives.ts, src/editor/faceGeometry.ts, src/scripting/liveEditorApi.ts (applyScatterParts), src/scripting/editBatchDeclarations.ts.

**Test and demo** — Two equal seeds deform an eight-segment rock identically. Pinned vertices remain fixed and invalid geometry rolls back.

**Verification** — npm test -- src/editor/primitives.test.ts plus the focused case and npm run typecheck.

### G02

**Taper an existing mesh along one axis** · `lowpoly-modler-xmg.8.2` · [Design G](../design/detailed-design.md#g)

Add taper-part with positive start and end factors, centered transverse scaling and normalized axial position.

Integrate after G01 (`lowpoly-modler-xmg.8.1`). Start in src/editor/primitives.ts, src/editor/faceGeometry.ts, src/scripting/liveEditorApi.ts (applyScatterParts), src/scripting/editBatchDeclarations.ts.

**Test and demo** — Turn a box into a tapered hull while retaining face IDs, UV correspondence and end positions. Reject zero factors.

**Verification** — npm test -- src/editor/primitives.test.ts plus the focused case and npm run typecheck.

### G03

**Bend a subdivided mesh around a chosen plane** · `lowpoly-modler-xmg.8.3` · [Design G](../design/detailed-design.md#g)

Implement bend-part as a circular arc over a bounded signed angle and distinct longitudinal and transverse axes. Preserve existing topology.

Integrate after G02 (`lowpoly-modler-xmg.8.2`). Start in src/editor/primitives.ts, src/editor/faceGeometry.ts, src/scripting/liveEditorApi.ts (applyScatterParts), src/scripting/editBatchDeclarations.ts.

**Test and demo** — Bend a segmented strip 30 degrees. Zero is a no-op, foldovers reject and undo restores positions.

**Verification** — npm test -- src/editor/primitives.test.ts plus the focused case and npm run typecheck.

### G04

**Extrude a planar profile using the sweep builder** · `lowpoly-modler-xmg.8.4` · [Design G](../design/detailed-design.md#g)

Add extrude-profile as a validated two-station straight sweep. Share winding, cap and expansion limits. Reject self-intersecting outlines.

This is an independent starting point. Start in src/editor/primitives.ts, src/editor/faceGeometry.ts, src/scripting/liveEditorApi.ts (applyScatterParts), src/scripting/editBatchDeclarations.ts.

**Test and demo** — A five-point wing outline forms an editable capped mesh. Reverse winding is handled consistently and a bow tie rejects.

**Verification** — npm test -- src/editor/primitives.test.ts plus the focused case and npm run typecheck.

### G05

**Panelize a planar quadrilateral** · `lowpoly-modler-xmg.8.5` · [Design G](../design/detailed-design.md#g)

Generate bounded inset plates with rows, columns, gap and thickness from a convex planar quad. Preserve the source mesh and use a new output group.

Integrate after G04 (`lowpoly-modler-xmg.8.4`). Start in src/editor/primitives.ts, src/editor/faceGeometry.ts, src/scripting/liveEditorApi.ts (applyScatterParts), src/scripting/editBatchDeclarations.ts.

**Test and demo** — Create a 2 by 3 raised panel grid. Count six independent plates. Reject warped input or impossible gaps atomically.

**Verification** — npm test -- src/editor/primitives.test.ts plus the focused case and npm run typecheck.

### G06

**Connect two points with a sized primitive** · `lowpoly-modler-xmg.8.6` · [Design G](../design/detailed-design.md#g)

Add connect-points for box or cylinder from two world endpoints, transverse size and optional parent. Use the signed axis helper.

Integrate after N09 (`lowpoly-modler-xmg.2.9`). Start in src/editor/primitives.ts, src/editor/faceGeometry.ts, src/scripting/liveEditorApi.ts (applyScatterParts), src/scripting/editBatchDeclarations.ts.

**Test and demo** — A diagonal strut reaches both positions under a rotated assembly. Zero length and nonrepresentable shear reject.

**Verification** — npm test -- src/editor/primitives.test.ts plus the focused case and npm run typecheck.

### G07

**Wrap a detail around a faceted cylinder** · `lowpoly-modler-xmg.8.7` · [Design G](../design/detailed-design.md#g)

Implement wrap-around with one selected detail and one cylinder. Use side-face centers, outward normals, angular range and axial offset via the copy path.

Integrate after N09 (`lowpoly-modler-xmg.2.9`). Start in src/editor/primitives.ts, src/editor/faceGeometry.ts, src/scripting/liveEditorApi.ts (applyScatterParts), src/scripting/editBatchDeclarations.ts.

**Test and demo** — Place eight lights flush on an octagon and keep original editable faces. An incompatible target fails cleanly.

**Verification** — npm test -- src/editor/primitives.test.ts plus the focused case and npm run typecheck.

### G08

**Distribute details across selected faces** · `lowpoly-modler-xmg.8.8` · [Design G](../design/detailed-design.md#g)

Reuse scatter seed and copy budgets with triangle-area sampling, barycentric positions and optional normal alignment. Bound separation retries.

Integrate after N09 (`lowpoly-modler-xmg.2.9`). Start in src/editor/primitives.ts, src/editor/faceGeometry.ts, src/scripting/liveEditorApi.ts (applyScatterParts), src/scripting/editBatchDeclarations.ts.

**Test and demo** — Scatter repeatable rivets over two unequal surfaces. Every anchor lies on a selected face. Unsatisfiable separation leaves no copies.

**Verification** — npm test -- src/editor/primitives.test.ts plus the focused case and npm run typecheck.

## Saved views and the final benchmark

### R06

**Save named cameras in the native project** · `lowpoly-modler-xmg.3.7` · [Design R](../design/detailed-design.md#r)

Add optional named camera records and an undoable save-camera command using validated explicit poses. Round-trip through the native manifest.

Integrate after R04 (`lowpoly-modler-xmg.3.5`). Start in src/editor/document.ts, src/storage/projectManifest.ts, src/storage/projectArchive.ts, src/scripting/liveEditorApi.ts.

**Test and demo** — Save two named poses and inspect the reloaded manifest. Reject duplicate IDs. Older projects retain existing defaults.

**Verification** — npm test -- src/storage/projectManifest.test.ts plus the focused case and npm run typecheck.

### R15

**List named camera records** · `lowpoly-modler-xmg.3.8` · [Design R](../design/detailed-design.md#r)

Add a cameras inspection page with IDs, poses, projection, lens values and default flag when set. Use existing cursor handling.

Integrate after R06 (`lowpoly-modler-xmg.3.7`). Start in src/scripting/editDsl.ts, src/scripting/liveEditorApi.ts (inspectDetails), src/scene/sceneMath.ts, src/scripting/scenePagedInspection.test.ts.

**Test and demo** — Read two saved poses and their lens values. A fresh project returns an empty page and expired cursors reject.

**Verification** — npm test -- src/scripting/scenePagedInspection.test.ts plus the focused case and npm run typecheck.

### R07

**Render and manage named cameras** · `lowpoly-modler-xmg.3.9` · [Design R](../design/detailed-design.md#r)

Resolve cameraId in physical render. Implement replace and remove through save-camera options with clear invalid reference checks.

Integrate after R15 (`lowpoly-modler-xmg.3.8`). Start in src/scripting/sceneRender.ts, src/export/turntableRenderer.ts, src/scripting/renderProjection.test.ts.

**Test and demo** — Render by ID before and after reopening. Replacing updates the view, removing it returns unknown-camera.

**Verification** — npm test -- src/scripting/renderProjection.test.ts plus the focused case and npm run typecheck.

### R05

**Share camera pose calculation with the viewport** · `lowpoly-modler-xmg.3.6` · [Design R](../design/detailed-design.md#r)

Adapt editor pose capture and application to the physical camera contract. Integrate large-scene framing changes at their existing boundary.

Integrate after R04 (`lowpoly-modler-xmg.3.5`), `lowpoly-modler-4yi.3`. Start in src/viewport/cameraControls.ts, src/viewport/Viewport.tsx, src/scripting/sceneRender.ts, src/App.tsx.

**Test and demo** — Match editor and offscreen landmark positions at identical aspect in perspective and orthographic, including a 10,000-unit scene.

**Verification** — npm test -- src/scripting/renderFraming.test.ts plus the focused case and npm run typecheck.

### R16

**Capture and recall named camera poses** · `lowpoly-modler-xmg.3.10` · [Design R](../design/detailed-design.md#r)

Add a camera picker with capture, replace, recall and remove wired to the existing saved-camera commands. Keep recall transient.

Integrate after R05 (`lowpoly-modler-xmg.3.6`), R07 (`lowpoly-modler-xmg.3.9`). Start in src/viewport/cameraControls.ts, src/viewport/Viewport.tsx, src/scripting/sceneRender.ts, src/App.tsx.

**Test and demo** — Capture two poses and switch repeatedly with selection unchanged. Only persistent operations add undo entries.

**Verification** — npm test -- src/scripting/renderFraming.test.ts plus the focused case and npm run typecheck.

### R08

**Let artists select a startup camera** · `lowpoly-modler-xmg.3.11` · [Design R](../design/detailed-design.md#r)

Add a default camera ID action to the picker. Persist the selection and apply once on open. Clearing or deleting the default restores legacy startup.

Integrate after R16 (`lowpoly-modler-xmg.3.10`). Start in src/viewport/cameraControls.ts, src/viewport/Viewport.tsx, src/scripting/sceneRender.ts, src/App.tsx.

**Test and demo** — Open the habitat at the saved hero camera and orbit freely afterward. Reopen legacy files and confirm unchanged startup.

**Verification** — npm test -- src/scripting/renderFraming.test.ts plus the focused case and npm run typecheck.

### B04

**Publish a source-free Meridian walkthrough and comparison** · `lowpoly-modler-xmg.9.4` · [Design B](../design/detailed-design.md#b)

Author the final public modeling walkthrough against a fresh client and the original brief. Save the measured report and rendered evidence, including any remaining limitations. Use the official tools without the repo or a custom viewer during creation.

Integrate after B03 (`lowpoly-modler-xmg.9.3`), D08 (`lowpoly-modler-xmg.1.8`), D09 (`lowpoly-modler-xmg.1.9`), N06 (`lowpoly-modler-xmg.2.6`), N10 (`lowpoly-modler-xmg.2.10`), N11 (`lowpoly-modler-xmg.2.11`), N12 (`lowpoly-modler-xmg.2.12`), N13 (`lowpoly-modler-xmg.2.13`), N14 (`lowpoly-modler-xmg.2.14`), N15 (`lowpoly-modler-xmg.2.15`), N16 (`lowpoly-modler-xmg.2.16`), R08 (`lowpoly-modler-xmg.3.11`), V05 (`lowpoly-modler-xmg.4.6`), V08 (`lowpoly-modler-xmg.4.9`), P09 (`lowpoly-modler-xmg.5.9`), M06 (`lowpoly-modler-xmg.6.7`), M07 (`lowpoly-modler-xmg.6.8`), M11 (`lowpoly-modler-xmg.6.12`), I09 (`lowpoly-modler-xmg.7.11`), G03 (`lowpoly-modler-xmg.8.3`), G05 (`lowpoly-modler-xmg.8.5`), G06 (`lowpoly-modler-xmg.8.6`), G07 (`lowpoly-modler-xmg.8.7`), G08 (`lowpoly-modler-xmg.8.8`). Start in docs/desktop-mcp.md, scripts/bridge/protocol-selftest.mjs, test/desktop/specs/, example/meridian/Meridian.lowpoly.

**Test and demo** — A second operator can follow the published instructions. Compare the new run to the historical baseline, show every required view and verify native reload and GLB motion.

**Verification** — Record the documented fixture invocation, exit status and output report path.
