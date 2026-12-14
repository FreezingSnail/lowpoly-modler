# Native procedural modeling implementation plan

## Implementation checklist

Use this index for the 29 current increments of `lowpoly-modler-d3m`. Status and claims live in Beads. R01–R09 were retired without implementation. Read the [design](../design/detailed-design.md) and [dispatch guide](dispatch.md) with each ticket. Start with the failing case and build the smallest integrated increment that passes the demo. New test names identify files to create. Estimates are planning aids.

| Step | Bead | Objective | Requires | Priority | Minutes |
|---|---|---|---|---|---:|
| [G01](#g01) | `lowpoly-modler-d3m.1.1` | Build editable native parts from indexed triangles | — | P1 | 90 |
| [G02](#g02) | `lowpoly-modler-d3m.1.2` | Publish add-mesh through the existing edit batch planner | G01 | P1 | 135 |
| [G03](#g03) | `lowpoly-modler-d3m.1.3` | Preserve native quads and validate simple polygon loops | G02 | P1 | 115 |
| [G04](#g04) | `lowpoly-modler-d3m.1.4` | Map generated faces to existing materials and UV slots | G03 | P2 | 100 |
| [G05](#g05) | `lowpoly-modler-d3m.1.5` | Preview raw meshes and publish an editable topology example | G04 | P1 | 90 |
| [D01](#d01) | `lowpoly-modler-d3m.2.10` | Extend caller-chosen partId to mesh and profile creation | G05 | P1 | 110 |
| [D02](#d02) | `lowpoly-modler-d3m.2.11` | Sample bounded scalar profiles and section curves | — | P1 | 85 |
| [D03](#d03) | `lowpoly-modler-d3m.2.12` | Introduce create-shape with a superellipsoid builder | D01, D02 | P1 | 125 |
| [D04](#d04) | `lowpoly-modler-d3m.2.13` | Generate capsule, dome, ogive and frustum profiles | D03 | P2 | 110 |
| [D05](#d05) | `lowpoly-modler-d3m.2.14` | Extrude variable-radius panels and corner-height wedges | D03 | P2 | 110 |
| [D06](#d06) | `lowpoly-modler-d3m.2.15` | Create editable airfoil sections with tapered span | D03 | P2 | 85 |
| [D07](#d07) | `lowpoly-modler-d3m.2.16` | Sweep a helical tube and document existing torus support | D03 | P2 | 90 |
| [D08](#d08) | `lowpoly-modler-d3m.2.17` | Create solid annular sectors with welded full rings | D03 | P2 | 95 |
| [D09](#d09) | `lowpoly-modler-d3m.2.18` | Publish a discoverable native primitive gallery | D04, D05, D06, D07, D08 | P2 | 95 |
| [M01](#m01) | `lowpoly-modler-d3m.3.8` | Extend taper-part with profile scaling and shared falloff | D01, D02 | P1 | 115 |
| [M02](#m02) | `lowpoly-modler-d3m.3.9` | Subdivide straight extrusions at shared axial planes | D01 | P1 | 130 |
| [S01](#s01) | `lowpoly-modler-d3m.3.1` | Sample control nets into native periodic surfaces | G05, D01, D02 | P1 | 125 |
| [S02](#s02) | `lowpoly-modler-d3m.3.2` | Extend loft-profile with parametric stations and interpolation | S01 | P1 | 135 |
| [S03](#s03) | `lowpoly-modler-d3m.3.3` | Blend custom outlines and add rounded or pointed loft caps | S02, D05 | P2 | 120 |
| [S04](#s04) | `lowpoly-modler-d3m.3.4` | Add spline path sampling to sweep-profile | D01, D02 | P1 | 100 |
| [S05](#s05) | `lowpoly-modler-d3m.3.5` | Twist editable parts with bounded local falloff | G05, M01 | P1 | 95 |
| [S06](#s06) | `lowpoly-modler-d3m.3.6` | Compose subdivision with the existing bend-part in preview | M02 | P1 | 85 |
| [S07](#s07) | `lowpoly-modler-d3m.3.7` | Ship the compact native hull and conduit workflow | S03, S04, S05, S06 | P1 | 110 |
| [M03](#m03) | `lowpoly-modler-d3m.3.10` | Shear a region of an editable part | M01 | P2 | 65 |
| [M04](#m04) | `lowpoly-modler-d3m.3.11` | Relax mesh positions with pinned boundaries | M01 | P2 | 90 |
| [M05](#m05) | `lowpoly-modler-d3m.3.12` | Displace surfaces along normals with reproducible noise | M01 | P2 | 85 |
| [M06](#m06) | `lowpoly-modler-d3m.3.13` | Shell planar sheets into closed thin solids | M02 | P2 | 110 |
| [M07](#m07) | `lowpoly-modler-d3m.3.14` | Conform one part to a surface with bounded projection | M01 | P2 | 120 |
| [M08](#m08) | `lowpoly-modler-d3m.3.15` | Bridge compatible open boundary loops within a part | M02, S01 | P2 | 120 |

Use the [verification commands](dispatch.md#verification) for all phases. For each schema change update declarations, runtime validation, planner dispatch, budgets, copy-on-write preview and affected IDs. Include sync/async parity and a rejected final command proving atomicity. Run `npm run mcp:schema:generate` and review both generated files before schema checks. Keep existing menu and archive formats.

## Phase 1 • Native mesh creation and topology validation

Feature `lowpoly-modler-d3m.1`. An open panel and a closed tapered shell pass topology inspection, mapped painting, preview, apply, undo, archive and GLB. Reject malformed connectivity and budget overruns atomically. Preserve legacy commands.

### G01

**Build editable native parts from indexed triangles** • `lowpoly-modler-d3m.1.1`

**Own** src/editor/generatedMesh.ts, src/editor/generatedMesh.test.ts.

**Integrate** independently against the current project baseline.

**First failing example** — Prove a two-triangle rectangle must share four vertex IDs, while a bad last index returns a path and no part.

**Implementation** — Create a pure MeshInput to PartRecord builder beside primitives. Use the existing transform, RGBA and solid-face shapes. Preflight B counts before allocation. Validate finite triples, local ranges, referenced and distinct corners, area, duplicate faces, consistent edge direction, edge incidence and connected fans. Maintain indexed maps and deterministic IDs against supplied occupied sets. Keep this callable by both later adapters.

**Acceptance** — Test reversed duplicates, one edge with three faces, a bow-tie vertex, disjoint islands, unused vertices, ID collisions and independent input copies. Verify native document validation and mesh adjacency.

**Demo** — Build an open panel and closed tetrahedron in memory and print the ordered boundary and shared edges.

```sh
npm run typecheck
npx vitest run generatedMesh
```

### G02

**Publish add-mesh through the existing edit batch planner** • `lowpoly-modler-d3m.1.2`

**Own** src/scripting/{editBatchDeclarations,editDsl,liveEditorApi,addMesh.test}.ts and schema outputs.

**Integrate** with [G01](#g01).

**First failing example** — An add-mesh triangle currently fails the DSL. A valid triangle followed by an invalid edit must leave the session untouched.

**Implementation** — Declare the command with exactly three indices per face in this step. Use dependency-free field definitions, strict runtime keys, count-first batch corner and expansion bounds, generatePartId with globally safe prefixes, parent and placement resolution and the G01 builder. Register dispatch, generated expansion accounting, compact affected IDs and journal behavior alongside loft. Generate and review both schema artifacts.

**Acceptance** — Exercise sync and async parity, unknown parent, invalid scale, stale/busy session, cap and cap+1, mixed loft overflow, rollback, stable IDs, single revision and undo/redo. Prove accounting occurs once. Update exhaustive schema and reference expectations.

**Demo** — Apply two triangles via apply_edits and inspect their shared edge with part-topology, then undo.

```sh
npm run typecheck
npx vitest run addMesh geometryBudgets editBatchSchemaGeneration sceneToolsSchema
npm run mcp:schema:check
cargo test --manifest-path src-tauri/crates/modler-mcp/Cargo.toml
```

### G03

**Preserve native quads and validate simple polygon loops** • `lowpoly-modler-d3m.1.3`

**Own** src/editor/generatedMesh.ts, src/scripting/{editDsl,editBatchDeclarations,addMesh.test}.ts and schema outputs.

**Integrate** with [G02](#g02).

**First failing example** — A concave five-corner panel must stay one face. A crossing or folded loop must fail before triangulation.

**Implementation** — Raise the loop cap to 32. Check Newell plane, projected winding, inclusive segment intersections, collinear handling, triangulation coverage and ordered native corner preservation. Canonicalize duplicate cycles under rotation and reversal. Count all corners before geometric work. Avoid changes to the shared triangulator unless a focused regression demonstrates a defect.

**Acceptance** — Verify 3/4/5/32 and rejected 33 corners, rotated collinear chains, all-coincident points, bow-ties, nonplanarity, near-threshold area and reversed winding. Bound the regression with an external test watchdog. Confirm imported loops remain editable.

**Demo** — Render or export the concave panel and verify n−2 nondegenerate triangles and one selectable native face.

```sh
npm run typecheck
npx vitest run generatedMesh addMesh cutFace
npm run mcp:schema:check
cargo test --manifest-path src-tauri/crates/modler-mcp/Cargo.toml
```

### G04

**Map generated faces to existing materials and UV slots** • `lowpoly-modler-d3m.1.4`

**Own** src/editor/generatedMesh.ts, src/scripting/{editDsl,editBatchDeclarations,liveEditorApi,generatedAppearance.test}.ts and schema outputs.

**Integrate** with [G03](#g03).

**First failing example** — A shared vertex needs distinct UVs on adjacent faces. Reject the entire batch if its final face references a missing texture.

**Implementation** — Extend face schema and the builder with materialId, mapping, smoothShading and per-face byte colors. Resolve references against the working document, preserve tiling and slot conventions and copy UV arrays. Check material binding and solid versus mapped precedence. Create no textures implicitly.

**Acceptance** — Test missing texture/slot/material, extra keys, UV count and nonfinite coordinates. Assert per-corner seams, smooth flags, paint edit, undo, native archive round trip and GLB UV/color/material behavior against the current exporter.

**Demo** — Apply a two-tone panel with one mapped face, repaint that face and reopen the archive with its UVs intact.

```sh
npm run typecheck
npx vitest run generatedAppearance addMesh namedMaterials
npm run mcp:schema:check
cargo test --manifest-path src-tauri/crates/modler-mcp/Cargo.toml
```

### G05

**Preview raw meshes and publish an editable topology example** • `lowpoly-modler-d3m.1.5`

**Own** src/scripting/{liveEditorApi,sceneRender.test,sceneToolsSchema.test}.ts, src-tauri/crates/modler-mcp/{schema,fixtures,src/lib.rs}, docs/{edit-dsl,desktop-mcp}.md.

**Integrate** with [G04](#g04).

**First failing example** — render_scene currently excludes new geometry. A raw preview must draw a panel without changing selection or history.

**Implementation** — Add only add-mesh to PREVIEW_COMMAND_TYPES, refresh its diagnostic and catalog prose, retain existing digest semantics and document the constraints. Add a validated indexed shell example with one shared edge and a part-topology paging recipe. Update Rust reference handling if required.

**Acceptance** — Verify matching digest, mismatch, busy and stale failure, mixed rejection, candidate cleanup, untouched journal/dirty state and current preview hashes. Prove Weld remains excluded. Exercise example lookup and schema checks.

**Demo** — Fetch the example offline, preview it, apply with the digest and inspect editable face loops. Undo once.

```sh
npm run typecheck
npx vitest run sceneRender sceneToolsSchema addMesh
npm run mcp:schema:check
cargo test --manifest-path src-tauri/crates/modler-mcp/Cargo.toml
```

## Phase 2 • Composable DSL and advanced primitives

Feature `lowpoly-modler-d3m.2`. Publish the documented shape variants through apply_edits, use same-batch IDs, preview them and inspect editable results. Preserve legacy commands. Demonstrate a compact primitive gallery from offline examples.

### D01

**Extend caller-chosen partId to mesh and profile creation** • `lowpoly-modler-d3m.2.10`

**Owned files** — src/editor/procedural/creationIds.ts, src/scripting/{editDsl,editBatchDeclarations}.ts, generated schema pair, src/scripting/{liveEditorApi,creationIds.test}.ts and docs/edit-dsl.md.

**Integration** — [G05](#g05)

**First failing example** — A loft cannot currently be named by ID and targeted by the next command.

**Implementation** — Extend the six creation commands listed in D. Reuse add-part grammar, uniqueness and fallback generation. Resolve earlier parts and groups on the working copy. Audit each creator for preview safety and enable pure paths. Keep affected IDs and assignment order stable.

**Acceptance** — Cover omitted, duplicate, conflicting group, invalid and forward IDs, valid later transforms, mixed-batch rollback, compact IDs, and previewDigest. Existing generated IDs must stay identical.

**Demo** — Create a named loft and transform it in a single preview, then apply and undo.

```sh
npm run typecheck
npx vitest run creationIds loftProfile sceneRender
npm run mcp:schema:check
cargo test --manifest-path src-tauri/crates/modler-mcp/Cargo.toml
```

### D02

**Sample bounded scalar profiles and section curves** • `lowpoly-modler-d3m.2.11`

**Owned files** — src/editor/procedural/profileMath{,.test}.ts and scripts/profile-sample.mjs.

**Integration** — Independent sampler using the current project toolchain.

**First failing example** — A nonuniform three-knot shoulder must interpolate the exact middle sample without overshooting a linear control.

**Implementation** — Create pure profile evaluators and normalized station schedules under src/editor/procedural. Implement D02 and explicit per-gap counts. Provide a small read-only Node/tsx demo reporting interpolated coordinates for the design fixture. Keep this increment independent of declarations and the live API.

**Acceptance** — Test endpoint and derivative continuity, unequal knot spacing, explicit Bézier handles, monotonic knot validation, nonfinite inputs, invalid subdivision sums and 49 unique station positions. No DOM imports.

**Demo** — Run node --import tsx scripts/profile-sample.mjs and show 49 distinct axial positions and widths at the five control sections.

```sh
npm run typecheck
npx vitest run profileMath
node --import tsx scripts/profile-sample.mjs
```

### D03

**Introduce create-shape with a superellipsoid builder** • `lowpoly-modler-d3m.2.12`

**Owned files** — src/editor/procedural/superellipsoid.ts, src/scripting/{editDsl,editBatchDeclarations}.ts, generated schema pair, src/scripting/{liveEditorApi,superellipsoid.test}.ts and docs/edit-dsl.md.

**Integration** — [D01](#d01), [D02](#d02)

**First failing example** — A stock sphere cannot vary horizontal and vertical roundness independently.

**Implementation** — Build a strict shape discriminator and reusable typed creation path with counted native mesh output. Implement the D03 signed-power surface, shared polar vertices, wrapped indices and explicit dimensions. Use generatedMesh validation and D01 placement. Register the command in schema, planner and preview.

**Acceptance** — Check exponent 1, independent exponents, normals, two poles, no duplicated seam, budget rejection before allocation, stable partId, legacy sphere behavior and GLB bounds.

**Demo** — Preview a sphere and squared-off ellipsoid side by side, commit once and inspect polar incidence.

```sh
npm run typecheck
npx vitest run superellipsoid generatedMesh primitives
npm run mcp:schema:check
cargo test --manifest-path src-tauri/crates/modler-mcp/Cargo.toml
```

### D04

**Generate capsule, dome, ogive and frustum profiles** • `lowpoly-modler-d3m.2.13`

**Owned files** — src/editor/procedural/axialShapes.ts, src/scripting/{editDsl,editBatchDeclarations}.ts, generated schema pair, src/scripting/{liveEditorApi,axialShapes.test}.ts and docs/edit-dsl.md.

**Integration** — [D03](#d03)

**First failing example** — A dome with one pole should never emit a zero-area closing ring.

**Implementation** — Add four strict variants to create-shape. Compile D04 dimensions to bounded radius-height sequences and reuse countLatheGeometry and createLatheMesh. Deduplicate tangency samples and flatten caps. Check asymmetric capsule radii independently.

**Acceptance** — Test exact height, nonpositive residual capsule body, one or two poles, distinct cap normals, frustum endpoints, unsupported combinations, budget and legacy lathe parity.

**Demo** — Build four named solids in one gallery batch and inspect their top and bottom loops.

```sh
npm run typecheck
npx vitest run axialShapes latheProfile
npm run mcp:schema:check
cargo test --manifest-path src-tauri/crates/modler-mcp/Cargo.toml
```

### D05

**Extrude variable-radius panels and corner-height wedges** • `lowpoly-modler-d3m.2.14`

**Owned files** — src/editor/procedural/cornerShapes.ts, src/scripting/{editDsl,editBatchDeclarations}.ts, generated schema pair, src/scripting/{liveEditorApi,cornerShapes.test}.ts and docs/edit-dsl.md.

**Integration** — [D03](#d03)

**First failing example** — One sharp and three rounded corners must not duplicate tangent endpoints. A four-height top can be nonplanar.

**Implementation** — Implement D05 dimensions and rounded contour generation with distinct corner radii. Reuse native extrusion where appropriate. Build wedge sides and split a warped top deterministically. Avoid changing existing primitive presets.

**Acceptance** — Cover zero and mixed radii, tangency, overlap, max loop length, equal versus unequal heights, winding, cap triangles and unchanged legacy wedge and chamfered box.

**Demo** — Inspect a rounded panel with an intentionally square corner and a four-height wedge.

```sh
npm run typecheck
npx vitest run cornerShapes extrudeProfile chamferedBoxPrimitive
npm run mcp:schema:check
cargo test --manifest-path src-tauri/crates/modler-mcp/Cargo.toml
```

### D06

**Create editable airfoil sections with tapered span** • `lowpoly-modler-d3m.2.15`

**Owned files** — src/editor/procedural/airfoil.ts, src/scripting/{editDsl,editBatchDeclarations}.ts, generated schema pair, src/scripting/{liveEditorApi,airfoil.test}.ts and docs/edit-dsl.md.

**Integration** — [D03](#d03)

**First failing example** — Symmetric upper and lower sampling produces coincident endpoints if both loops include the leading edge.

**Implementation** — Implement D06 with one vertex at each end of the section, CCW order, centered span and two corresponding rings. Apply tipScale about the local chord midpoint. Use shared capped loft geometry.

**Acceptance** — Check loop lengths, thickness at center, positive and negative camber, winding, finite limits, zero tipScale rejection and no unreferenced vertices.

**Demo** — Compare a symmetric and cambered section in a side render and inspect the tapered end.

```sh
npm run typecheck
npx vitest run airfoil loftProfile
npm run mcp:schema:check
cargo test --manifest-path src-tauri/crates/modler-mcp/Cargo.toml
```

### D07

**Sweep a helical tube and document existing torus support** • `lowpoly-modler-d3m.2.16`

**Owned files** — src/editor/procedural/helix.ts, src/scripting/{editDsl,editBatchDeclarations}.ts, generated schema pair, src/scripting/{liveEditorApi,helix.test}.ts and docs/edit-dsl.md.

**Integration** — [D03](#d03)

**First failing example** — A 360-degree flat arc already works. A path with nonzero pitch needs independent ring heights.

**Implementation** — Sample D07 into validated sweep path and circular section inputs. Use the existing sweep transport and count functions. Separate pitch sign from angular order. Add create-arc examples for partial and full tori instead of introducing another torus command.

**Acceptance** — Check handedness, sample limits, radius and pitch errors, caps, deterministic section frames, repeated endpoint behavior and current arc counts.

**Demo** — Preview a helical conduit next to a complete torus built with create-arc.

```sh
npm run typecheck
npx vitest run helix sweepProfile createArc
npm run mcp:schema:check
cargo test --manifest-path src-tauri/crates/modler-mcp/Cargo.toml
```

### D08

**Create solid annular sectors with welded full rings** • `lowpoly-modler-d3m.2.17`

**Owned files** — src/editor/procedural/annularSector.ts, src/scripting/{editDsl,editBatchDeclarations}.ts, generated schema pair, src/scripting/{liveEditorApi,annularSector.test}.ts and docs/edit-dsl.md.

**Integration** — [D03](#d03)

**First failing example** — A partial annular plate needs radial ends, while a complete ring must have no coincident end caps.

**Implementation** — Implement the D08 concentric loop builder, count partial and full topology separately, orient inner normals inward and use shared corners across top, bottom and walls. Keep circular tube arcs unchanged.

**Acceptance** — Test smallest valid segment count, 90° and 360°, inverted radii, insufficient segments, cap incidence, outward volume and budget rejection.

**Demo** — Render a quarter-annulus and full ring and inspect shared edges at the full seam.

```sh
npm run typecheck
npx vitest run annularSector createArc
npm run mcp:schema:check
cargo test --manifest-path src-tauri/crates/modler-mcp/Cargo.toml
```

### D09

**Publish a discoverable native primitive gallery** • `lowpoly-modler-d3m.2.18`

**Owned files** — src-tauri/crates/modler-mcp/{fixtures,src/lib.rs,schema}, docs/desktop-mcp.md, src/scripting/{liveEditorApi,shapeGallery.test}.ts and docs/edit-dsl.md.

**Integration** — [D04](#d04), [D05](#d05), [D06](#d06), [D07](#d07), [D08](#d08)

**First failing example** — A caller using only the embedded reference must be able to find each variant and issue a valid batch.

**Implementation** — Add named fixture batches covering each shape and the existing torus. Verify Rust command reference exposes nested variants, numeric conventions and budget guidance. Document ordinary partId chaining, omitted defaults and schema rejection. Keep each page under current response caps.

**Acceptance** — Exercise offline command and example discovery, valid and malformed fixture generation, no new tool, desktop preview/apply and one undo. Check old catalog branches preserved.

**Demo** — Fetch the gallery offline and use a disposable desktop session to preview, commit and inspect the named parts.

```sh
npm run typecheck
npx vitest run shapeGallery sceneToolsSchema editBatchSchemaGeneration
npm run mcp:schema:check
cargo test --manifest-path src-tauri/crates/modler-mcp/Cargo.toml
npm run build
```

## Phase 3 • Native surfaces and mesh modifiers

Feature `lowpoly-modler-d3m.3`. Run the compact S07 fixture in a clean desktop project, preserve digest, topology, undo, editable paint, archive and GLB. Complete each modifier demo with invalid-input rollback and measured budgets before feature closure.

### M01

**Extend taper-part with profile scaling and shared falloff** • `lowpoly-modler-d3m.3.8`

**Owned files** — src/editor/procedural/profileTaper.ts, src/scripting/{editDsl,editBatchDeclarations}.ts, generated schema pair, src/scripting/{liveEditorApi,profileTaper.test}.ts and docs/edit-dsl.md.

**Integration** — [D01](#d01), [D02](#d02)

**First failing example** — Two uniform endpoint factors cannot describe a wider midsection and different transverse scaling.

**Implementation** — Implement the M01 profile branch, normalized region weights and a reusable copy-on-write position pass with lock, bounds, finite geometry and affected-ID checks. Use D02 curves. Keep legacy taper form and defaults. Audit preview and document a bulge recipe.

**Acceptance** — Exercise linear endpoint parity, center peak, axis permutations, asymmetric factors, mixed-form rejection, exact region fades, zero span, pinned out-of-region coordinates and preserved painted corners.

**Demo** — Apply four scale controls to a named loft and inspect its changing width and height.

```sh
npm run typecheck
npx vitest run profileTaper liveEditorApi sceneRender
npm run mcp:schema:check
cargo test --manifest-path src-tauri/crates/modler-mcp/Cargo.toml
```

### M02

**Subdivide straight extrusions at shared axial planes** • `lowpoly-modler-d3m.3.9`

**Owned files** — src/editor/procedural/subdividePart.ts, src/scripting/{editDsl,editBatchDeclarations}.ts, generated schema pair, src/scripting/{liveEditorApi,subdividePart.test}.ts and docs/edit-dsl.md.

**Integration** — [D01](#d01)

**First failing example** — Independent wall splits create cracks or disconnected edges. A mapped box split into eight segments must retain one shared vertex per edge cut.

**Implementation** — Implement M02 eligibility, full count preflight and shared edge-plane map. Rebuild ordered strips with stable IDs and per-corner UV interpolation, retaining cap correspondence. Reject unsupported meshes before publication. Add pure preview.

**Acceptance** — Check a capped box with eight intervals gives 36 vertices and 34 faces. Verify closed incidence, unchanged end caps, mapped seams, locks, invalid input, segment caps, rollback, geometry ledger and GLB.

**Demo** — Inspect a subdivided painted rail and confirm neighboring wall strips share inserted vertices.

```sh
npm run typecheck
npx vitest run subdividePart generatedAppearance geometryBudgets
npm run mcp:schema:check
cargo test --manifest-path src-tauri/crates/modler-mcp/Cargo.toml
```

### S01

**Sample control nets into native periodic surfaces** • `lowpoly-modler-d3m.3.1`

**Owned files** — src/editor/procedural/controlSurface.ts, src/scripting/{editDsl,editBatchDeclarations}.ts, generated schema pair, src/scripting/{liveEditorApi,controlSurface.test}.ts and docs/edit-dsl.md.

**Integration** — [G05](#g05), [D01](#d01), [D02](#d02)

**First failing example** — A wrapped sleeve must have one seam and an open sheet must retain both boundary rows.

**Implementation** — Implement S01 create-surface as a strict creation command. Sample rows then columns with D02 helpers. Count endpoints, worst-case splits and all grid products before interpolation. Emit modular indices, consistent winding and bounded nonplanar splits. Export the cell joiner for S02.

**Acceptance** — For 4×8 intervals verify 45 open vertices, 40 wrapped V and 32 doubly wrapped on a torus. Reject ragged controls, NaNs, collapsed cells, reversals, unsupported fields and over-budget requests.

**Demo** — Preview a waved sheet and a cylindrical sleeve. Inspect one seam edge shared by exactly two faces.

```sh
npm run typecheck
npx vitest run controlSurface generatedMesh sceneRender
npm run mcp:schema:check
cargo test --manifest-path src-tauri/crates/modler-mcp/Cargo.toml
```

### S02

**Extend loft-profile with parametric stations and interpolation** • `lowpoly-modler-d3m.3.2`

**Owned files** — src/editor/procedural/parametricLoft.ts, src/scripting/{editDsl,editBatchDeclarations}.ts, generated schema pair, src/scripting/{liveEditorApi,parametricLoft.test}.ts and docs/edit-dsl.md.

**Integration** — [S01](#s01)

**First failing example** — The explicit loft path rejects 49 stations. Five authored sections should yield 49 rings without raising that legacy limit.

**Implementation** — Implement the S02 discriminated station variant and use D02 sampling, signed powers, parameter offsets, rotations, axis mapping and S01 joiner. Support explicit per-gap density and numeric Bézier controls. Check dimensions after interpolation. Do not interpret expressions.

**Acceptance** — Verify the acceptance hull has 1,176 vertices, 1,152 side cells and two flat caps. Check CCW winding, exact knots, smooth sides, alternate axes, asymmetry, nonpositive interpolation, unequal interval counts, angle units and legacy parity.

**Demo** — Preview the hull portion of the fixture and inspect top, side and three-quarter views.

```sh
npm run typecheck
npx vitest run parametricLoft loftProfile geometryBudgets
npm run mcp:schema:check
cargo test --manifest-path src-tauri/crates/modler-mcp/Cargo.toml
```

### S03

**Blend custom outlines and add rounded or pointed loft caps** • `lowpoly-modler-d3m.3.3`

**Owned files** — src/editor/procedural/loftEnds.ts, src/scripting/{editDsl,editBatchDeclarations}.ts, generated schema pair, src/scripting/{liveEditorApi,loftEnds.test}.ts and docs/edit-dsl.md.

**Integration** — [S02](#s02), [D05](#d05)

**First failing example** — A custom section blended to a rounded rectangle needs consistent correspondence. A pointed end must use a single vertex.

**Implementation** — Implement S03 perimeter resampling, stable seam, four corner radii and explicit cap options. Preserve supplied custom corner zero and reject incompatible winding. Normalize round and point depths along the end axis. Recount cap rings and worst-case triangles.

**Acceptance** — Cover different outline counts, sharp corners, non-simple outlines, malformed caps, closed volume, no duplicate pole, seam ordering and budget+1. Legacy boolean caps continue to work.

**Demo** — Blend an asymmetric custom section into a rounded rectangular body and compare open, round and pointed ends.

```sh
npm run typecheck
npx vitest run loftEnds parametricLoft loftProfile
npm run mcp:schema:check
cargo test --manifest-path src-tauri/crates/modler-mcp/Cargo.toml
```

### S04

**Add spline path sampling to sweep-profile** • `lowpoly-modler-d3m.3.4`

**Owned files** — src/editor/procedural/splineSweep.ts, src/scripting/{editDsl,editBatchDeclarations}.ts, generated schema pair, src/scripting/{liveEditorApi,splineSweep.test}.ts and docs/edit-dsl.md.

**Integration** — [D01](#d01), [D02](#d02)

**First failing example** — An uneven four-point path must support a smoothly curved, 24-interval conduit without changing the polyline default.

**Implementation** — Add optional pathInterpolation and steps to the existing command. Sample the open Catmull-Rom path by arc length using installed Three math or equivalent bounded helper. Validate resampled points and feed current transport, count and caps.

**Acceptance** — Check the six-sided example gives 150 vertices. Verify straight path agreement, endpoint preservation, frame continuity, closed variant rejection, zero tangent, duplicates, steps at 63 and 64, and legacy closed sweep.

**Demo** — Preview and inspect the curved conduit from the fixture using four authored points.

```sh
npm run typecheck
npx vitest run splineSweep sweepProfile
npm run mcp:schema:check
cargo test --manifest-path src-tauri/crates/modler-mcp/Cargo.toml
```

### S05

**Twist editable parts with bounded local falloff** • `lowpoly-modler-d3m.3.5`

**Owned files** — src/editor/procedural/twistPart.ts, src/scripting/{editDsl,editBatchDeclarations}.ts, generated schema pair, src/scripting/{liveEditorApi,twistPart.test}.ts and docs/edit-dsl.md.

**Integration** — [G05](#g05), [M01](#m01)

**First failing example** — A quarter twist must rotate the final ring while leaving the first fixed and retaining mapped corner correspondence.

**Implementation** — Implement twist-part with M01 shared local selection and weight helper. Stage finite right-handed rotation using the current bounds and signed degrees. Preserve IDs and native UV order. Reject folds or unsupported damage instead of deleting paint.

**Acceptance** — Assert exact zero identity, positive and negative endpoints, invalid angle, selection fade, locks, zero span, material and texture preservation, atomic rejection and one undo.

**Demo** — Twist the mapped end of a segmented rail and compare the initial and final ring coordinates.

```sh
npm run typecheck
npx vitest run twistPart profileTaper generatedAppearance
npm run mcp:schema:check
cargo test --manifest-path src-tauri/crates/modler-mcp/Cargo.toml
```

### S06

**Compose subdivision with the existing bend-part in preview** • `lowpoly-modler-d3m.3.6`

**Owned files** — src-tauri/crates/modler-mcp/{fixtures,src/lib.rs,schema}, docs/desktop-mcp.md, src/scripting/{liveEditorApi,bendComposition.test}.ts and docs/edit-dsl.md.

**Integration** — [M02](#m02)

**First failing example** — A box bent without intermediate sections lacks visible curvature. A subdivided box must preview with the same arc as apply.

**Implementation** — Use the existing bend-part degrees, axis and transverseAxis behavior unchanged. Audit the preview allowlist, register the pure bend path, and publish a named add-part → subdivide-part → bend-part recipe. Use the current radius and zero-span checks.

**Acceptance** — Compare bent ring centers with analytic values, signed curvature, zero-angle legacy behavior and invalid radius. Test digest parity, named targeting, no preview state changes, UV retention and a rejected late command.

**Demo** — Preview a segmented curved rail and undo the whole construction in one action.

```sh
npm run typecheck
npx vitest run bendComposition sceneRender liveEditorApi
npm run mcp:schema:check
cargo test --manifest-path src-tauri/crates/modler-mcp/Cargo.toml
npm run build
```

### S07

**Ship the compact native hull and conduit workflow** • `lowpoly-modler-d3m.3.7`

**Owned files** — src-tauri/crates/modler-mcp/{fixtures,src/lib.rs,schema}, docs/desktop-mcp.md, test/desktop/dom/native-hull-flow.*, src/scripting/{liveEditorApi,nativeHullRecipe.test}.ts and docs/edit-dsl.md.

**Integration** — [S03](#s03), [S04](#s04), [S05](#s05), [S06](#s06)

**First failing example** — An agent needs to discover and refine both parts in a single batch without transferring expanded mesh arrays.

**Implementation** — Publish the exact design fixture through the existing modeling example registry. Include a separate equal-sampling 25×16 control with matching original ring data for byte comparison. Exercise the installed helper and existing preview, apply, topology, archive and export flow. Record cold and five warm measurements.

**Acceptance** — Verify the main minified batch stays under 2 KiB, vertex counts 1,176 and 150, visible offset and taper, compact results, changed digest rejection, stable part IDs and no runtime dependency. Capture views and verify edit, undo twice, redo, archive reopen and GLB. Report cost separately from visual fidelity.

**Demo** — Fetch the fixture via get_modeling_reference, preview the paired forms in three views, change a station and commit the revised batch once.

```sh
npm run typecheck
npx vitest run nativeHullRecipe parametricLoft splineSweep twistPart sceneToolsSchema
npm run mcp:schema:check
cargo test --manifest-path src-tauri/crates/modler-mcp/Cargo.toml
npm run build
```

## Additional Phase 3 modifiers

These can proceed when their own prerequisites are met. They are independent of the S07 demo and required for Phase 3 acceptance.

### M03

**Shear a region of an editable part** • `lowpoly-modler-d3m.3.10`

**Owned files** — src/editor/procedural/shearPart.ts, src/scripting/{editDsl,editBatchDeclarations}.ts, generated schema pair, src/scripting/{liveEditorApi,shearPart.test}.ts and docs/edit-dsl.md.

**Integration** — [M01](#m01)

**First failing example** — A centered shear must offset opposite rings equally in opposite directions.

**Implementation** — Implement M03 factor, signed offset and transverse-axis validation on the common position pass. Preserve unselected vertices, parent and pivot. Include a compact recipe.

**Acceptance** — Test exact endpoints, distinct axes, zero factor, local versus parent transforms, falloff, invalid numeric input and painted rollback.

**Demo** — Shear only the upper section of a named part, preview and undo.

```sh
npm run typecheck
npx vitest run shearPart profileTaper
npm run mcp:schema:check
cargo test --manifest-path src-tauri/crates/modler-mcp/Cargo.toml
```

### M04

**Relax mesh positions with pinned boundaries** • `lowpoly-modler-d3m.3.11`

**Owned files** — src/editor/procedural/smoothPart.ts, src/scripting/{editDsl,editBatchDeclarations}.ts, generated schema pair, src/scripting/{liveEditorApi,smoothPart.test}.ts and docs/edit-dsl.md.

**Integration** — [M01](#m01)

**First failing example** — In-place neighbor updates make smoothing depend on vertex order and can move a panel boundary.

**Implementation** — Implement M04 with indexed adjacency, simultaneous iterations, pinned boundary vertices, region weights and cumulative work preflight. Use a fresh output buffer per pass or two reusable buffers. Keep face shading independent.

**Acceptance** — Test a bumped grid, shuffled storage, unchanged boundaries, zero strength, maximum iteration count, isolated or invalid neighborhoods, work rejection and preserved UVs.

**Demo** — Reduce the center bump of a gridded sheet while its four sides remain fixed.

```sh
npm run typecheck
npx vitest run smoothPart meshAdjacency profileTaper
npm run mcp:schema:check
cargo test --manifest-path src-tauri/crates/modler-mcp/Cargo.toml
```

### M05

**Displace surfaces along normals with reproducible noise** • `lowpoly-modler-d3m.3.12`

**Owned files** — src/editor/procedural/displacePart.ts, src/scripting/{editDsl,editBatchDeclarations}.ts, generated schema pair, src/scripting/{liveEditorApi,displacePart.test}.ts and docs/edit-dsl.md.

**Integration** — [M01](#m01)

**First failing example** — Uniform Cartesian vertex jitter cannot follow a curved surface normal.

**Implementation** — Implement M05 with shared seeded generation conventions, fixed vertex order and incident unit normals computed from the original geometry. Apply one signed offset per vertex using the region weight. Reject ambiguous normals and damaged output.

**Acceptance** — Same seed must repeat after undo. Verify different seeds, amplitude bound, shading independence, region pinning, zero amplitude, degenerate input, locks and no mutation after a failed later command.

**Demo** — Add a repeatable subtle relief to a curved part, then undo it.

```sh
npm run typecheck
npx vitest run displacePart profileTaper
npm run mcp:schema:check
cargo test --manifest-path src-tauri/crates/modler-mcp/Cargo.toml
```

### M06

**Shell planar sheets into closed thin solids** • `lowpoly-modler-d3m.3.13`

**Owned files** — src/editor/procedural/shellPart.ts, src/scripting/{editDsl,editBatchDeclarations}.ts, generated schema pair, src/scripting/{liveEditorApi,shellPart.test}.ts and docs/edit-dsl.md.

**Integration** — [M02](#m02)

**First failing example** — Offsetting each polygon independently leaves gaps along shared edges.

**Implementation** — Implement M06 eligibility using indexed boundary cycles. Preflight the duplicate surface and perimeter. Preserve front IDs, generate one inner vertex per original, reverse inner faces and bridge only boundary edges. Use deterministic solid rim appearance and reject mapped or nonplanar input in this version.

**Acceptance** — Verify positive thickness, closed incidence and signed volume for a quad and a triangulated panel. Reject holes, concave boundaries, duplicate edges, mapped faces, invalid thickness and overflow atomically.

**Demo** — Give a flat plate thickness and inspect the closed perimeter without an internal wall.

```sh
npm run typecheck
npx vitest run shellPart meshAdjacency generatedMesh
npm run mcp:schema:check
cargo test --manifest-path src-tauri/crates/modler-mcp/Cargo.toml
```

### M07

**Conform one part to a surface with bounded projection** • `lowpoly-modler-d3m.3.14`

**Owned files** — src/editor/procedural/conformPart.ts, src/scripting/{editDsl,editBatchDeclarations}.ts, generated schema pair, src/scripting/{liveEditorApi,conformPart.test}.ts and docs/edit-dsl.md.

**Integration** — [M01](#m01)

**First failing example** — Source and target in different transformed groups must align without changing the target.

**Implementation** — Implement M07 in source-local space. Resolve targetPartId and distinct source partId, direction axis and sign, positive maxDistance and nearest-hit tie break. Preflight source count × target triangles before loops, reject singular transforms and any missed vertex. Use the shared staged position pass.

**Acceptance** — Test nested transforms, deterministic ties, target immutability, distance limit, no hit, changed locks and budget rejection. Confirm failures leave positions and paint untouched.

**Demo** — Project a small gridded panel onto a curved part and verify the parent transforms remain unchanged.

```sh
npm run typecheck
npx vitest run conformPart profileTaper sceneIntersections
npm run mcp:schema:check
cargo test --manifest-path src-tauri/crates/modler-mcp/Cargo.toml
```

### M08

**Bridge compatible open boundary loops within a part** • `lowpoly-modler-d3m.3.15`

**Owned files** — src/editor/procedural/bridgeLoops.ts, src/scripting/{editDsl,editBatchDeclarations}.ts, generated schema pair, src/scripting/{liveEditorApi,bridgeLoops.test}.ts and docs/edit-dsl.md.

**Integration** — [M02](#m02), [S01](#s01)

**First failing example** — Two separated open rings in a single part should be joined without flipping the adjacent face winding.

**Implementation** — Implement M08 with ordered loopA and loopB vertex IDs, explicit correspondence and opposite boundary traversal. Validate disjoint manifold edges, count new strips and reuse the S01 split rule. Preserve existing faces and add solid bridge faces with stable IDs.

**Acceptance** — Cover equal loops, wrong direction, repeated vertex, mismatched lengths, occupied edges, nonmanifold output, collapsed bridge, corner budget and preservation of adjacent paint.

**Demo** — Join two open square rims, inspect the new side faces and undo to recover the exact input loops.

```sh
npm run typecheck
npx vitest run bridgeLoops meshAdjacency controlSurface
npm run mcp:schema:check
cargo test --manifest-path src-tauri/crates/modler-mcp/Cargo.toml
```
