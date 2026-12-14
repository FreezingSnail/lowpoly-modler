# Native procedural modeling • DSL v1

## Overview

Extend Modler’s existing JSON commands and pure TypeScript builders. Artists and agents can describe curves, profiles and modifier chains with numeric data. The editor builds native parts that work with ordinary selection, painting, animation, saving and GLB export. This revision supersedes R01–R09. No embedded runtime, second language, executable documents or new runtime dependency. These are implementation contracts, not available commands until the linked work lands.

## Detailed requirements

- Preserve completed G01 and ongoing G02–G05 work, existing command forms, default IDs and primitive menu behavior. Support external generators through add-mesh.
- Compose multiple named results in one revision-pinned transaction, with matching disposable preview and one undo. Use existing stable IDs across the batch. Do not invent placeholder resolution or parse strings as code.
- Keep expanded work bounded. Expose the same reusable geometry builders to TypeScript callers and the MCP edit planner. Emit native records with deterministic ordering. Keep the current project format.
- Demonstrate a tapered asymmetric hull with 49 rings, a curved conduit and a local modifier in a compact request. Record input size and actual editing fidelity.
- In scope are the three feature gates in [the plan](../implementation/plan.md). Persistent generator graphs, new authoring UI and general Boolean work remain separate.

## Architecture overview

```mermaid
flowchart LR
  Client[MCP edit batch] --> Validate[Declarations and editDsl]
  Validate --> Plan[Working document planner]
  Plan --> Raw[Indexed mesh]
  Plan --> Builders[Parametric primitives and surfaces]
  Plan --> Modify[Local modifiers]
  Native[TypeScript callers] --> Builders
  Builders --> Gate[Topology and budget]
  Raw --> Gate
  Modify --> Gate
  Gate --> Candidate[Native candidate]
  Candidate --> Preview[Render and discard]
  Candidate --> Commit[One session apply]
```

## Components and interfaces

### G • Native geometry

Use strict DSL v1. For example, this batch creates a single open panel.

```json
{"dslVersion":1,"baseRevision":0,"commands":[{"type":"add-mesh","name":"Panel","position":{"x":0,"y":0,"z":0},"vertices":[[0,0,0],[2,0,0],[2,1,0],[0,1,0]],"faces":[{"indices":[0,1,2,3],"baseColor":[112,128,144,255]}]}]}
```

G01 builds indexed triangles. G02 publishes add-mesh with triangles. G03 extends the schema to loops. G04 adds corner mapping and materials. G05 covers preview and discovery. The optional caller-supplied partId follows in D01.

## Data models

```ts
type Triple = [number, number, number]
type MeshFaceInput = {
  indices: number[]
  baseColor?: Rgba
  smoothShading?: boolean
  materialId?: string
  mapping?: {textureId: string, slot: number, uvs: Uv[]}
}
type MeshInput = {
  name?: string, position: Vec3, rotation?: Quaternion, scale?: Vec3,
  baseColor?: Rgba, vertices: Triple[], faces: MeshFaceInput[]
}
type AddMesh = MeshInput & {type: 'add-mesh', parentGroupId?: string | null, partId?: string}
```

Use existing add-part transformation and parent resolution. Position is required for raw input and defaults to zero in helper constructors. Identity rotation, positive unit scale, zero pivot, name Mesh and the existing default primitive color unless overridden. Face color overrides part fallback. RGBA uses integer bytes. Smooth true is stored, false omitted. Resolve material and texture references on the working document. Require the existing texture slot and one finite upper-left {u,v} per corner in order. Honor current tiling rules. No mapping gives three null mapping fields. Allocate no new textures. Use the same parent lookup as add-part.

Vertices are part-local finite triples with absolute component at most 1,000,000. Indices are zero-based safe integers. Preserve ordered loops and outward CCW intent. Generate deterministic part IDs with generatePartId using mesh, base revision and command index, and the D01 partId rules when provided. Check all candidate vertex and face IDs against global sets before accepting a prefix. Suffix collisions deterministically. Use ordinal suffixes -vN and -fN. Report affected part IDs in output order like loft. Discover element IDs through part-topology.

Reject unreferenced vertices, repeated corners, zero-length edges, duplicate loops even when reversed or rotated, non-finite data, degenerate triangles, non-simple or nonplanar polygons, conflicting directed edge uses, edges with over two incidents and disconnected vertex fans. Allow boundary edges, disconnected components with disjoint indices and distinct seam vertices. No automatic welding or global orientation reversal. For each loop use Newell normal, dominant projection, inclusive nonadjacent segment tests, native triangulation and area/winding sanity. With d = max(1, local face bounding-box diagonal), start with length tolerance 1e-7 d and double-area tolerance 1e-10 d². Require n−2 valid triangles, preserve collinear boundary corners if triangulable. Edge and fan checks use indexed maps. No promise of watertightness or global self-intersection detection.


### B • Budgets and validation

Keep the live caps. Check count products and sums as safe integers before sampling, cloning large arrays or allocating vertices. Reject a step before entering the next expansion if its costs exceed the remaining ledger. Check interpolated values and generated coordinates again. Charge actual work exactly once to accountGeneratedExpansion. For a topology replacement, account for the entire new mesh even when the part count stays fixed. Reserve conservatively for possible splits before constructing it. Preserve limits and accounting for existing legacy paths.

| Scope | Limit |
|---|---|
| New mesh | 8,192 vertices, 4,096 faces, 16,384 corners, 3–32 corners per face |
| Batch | 64 commands, 512 generated parts, 8,192 generated faces, 32,768 expansion units (parts + vertices + faces), 32,768 new mesh corners |
| Modifier work | Separate cumulative limit of 32,768 vertex, edge or face visits per new iterative or search operation batch. Preflight iterations and candidate pairs. Simple validation passes use mesh caps. |
| Sample controls | 2–32 stations, 3–32 ring points, 1–256 axial intervals, 2–64 scalar knots unless tighter bounds specified |
| Transport | Existing 512 KiB request, 16 MiB response and desktop request deadline |

Only the new variants adopt new bounds. Return the indexed failing field and the violated cap. Limit per-face scans to the loop size. Use indexed adjacency, never full-scene pair enumeration. Profile maximum legal work with a process watchdog and a disposable desktop project. If a synchronous path stalls, lower its documented cap or move expensive work to the existing cancellable worker pattern before enabling it in preview. Keep existing Weld behavior.

### D • Composition and primitive API

D01 extends optional stable partId from add-part to add-mesh, create-arc, lathe-profile, extrude-profile, sweep-profile and loft-profile. Preserve generated IDs when omitted. Reject duplicate part/group IDs, unknown parents and forward references at the failing index. Resolve references in working order. A later command uses the actual stored partId. On failure discard all earlier changes. No ref field, dollar-prefixed alias or dimensions field on add-part.

Implement new families through a strict `create-shape` command using a discriminated `shape` field. Position, optional partId, parentGroupId, name, baseColor, rotation, scale and smoothShading follow the native creation conventions. Validate fields by variant. Use separate pure builder functions in src/editor/procedural with a typed entry point alongside primitives.ts. Do not add option-dependent shapes to PRIMITIVE_KINDS or alter existing menu defaults. Counts and builders consume the same normalized values. All dimensions are finite and positive unless explicitly signed. All public angles are degrees.

- D02 interpolation supports linear, smooth (3t²−2t³), catmull-rom (cubic Hermite per component with centered secants and one-sided endpoints, scaled by interval length), and bezier (explicit outgoing and incoming control values per interval). Use actual knot positions, require increasing knots, return exact endpoints, reject invalid sampled dimensions. Scalar knots use {t,value,in?,out?} in [0,1] with both endpoints present. For loft Bézier interpolation, station out and the next station in are control sections with the same cross-section fields as the endpoints, excluding at and nested handles. Use cubic Bernstein weights at the normalized interval fraction. Taper control handles are transverse scale pairs. A two-value linear interval reproduces existing linear scaling. Reuse for stations and falloff.
- D03 superellipsoid uses width, height, depth, latitudeExponent and longitudeExponent in [0.25,4], segments 3–32 and rings 2–64 intervals. Signed powers of cosine/sine with half-dimensions, single poles at ±Y and modular seam. Exponent 1 yields an ellipsoid. Recompute native smooth flags.
- D04 capsule, dome, ogive and frustum use +Y revolution through the lathe core. Use radius, height, segments and steps (2–24) for curved profiles. Capsule uses separate positive bottomRadius and topRadius and height greater than their sum. Dome is a half ellipse, ogive uses r(t)=radius×(1−t²), frustum uses two positive radii and straight sides. Center bounds at the origin. Keep distinct caps flat and avoid repeated poles.
- D05 rounded-box and wedge use width, height and depth. Rounded-box takes four XY cornerRadii in CCW order from bottom left and 1–6 cornerSteps. Radius zero gives one corner. Reject overlapping radii. Extrude the rounded outline along Z. Wedge accepts four positive cornerHeights above its base instead of height. Split a nonplanar top predictably. Preserve existing wedge and chamfered-box.
- D06 airfoil uses chord, thickness, signed camber, span and positive tipScale. Sample 4–15 intervals at x=t×chord with center 4×camber×t×(1−t) and half thickness 0.5×thickness×sin(πt), merge endpoints and loft along +Z.
- D07 helix uses radius, pitch, turns, tubeRadius, steps and segments. Sample [r cos a, pitch×a/(2π), r sin a], a from zero to 2π×turns, through the existing sweep limits. Positive turns, signed nonzero pitch and steps 3–63 with at least four intervals per turn. Reject degenerate sections and reversals. Reuse create-arc for complete and partial tori.
- D08 annular-segment uses innerRadius, outerRadius, height, spanDegrees and segments around +Y. Require 0 < inner < outer and 0 < span ≤ 360. A full ring welds by index. Partial rings close both radial ends. Orient top, bottom, inner and outer loops separately. Use 1–256 segments with each interval strictly below 180°.
- D09 publishes the variant reference, valid compact examples and a create → modify workflow. No new MCP tool names.

### P • Planner and preview

Update editBatchDeclarations, editDsl, liveEditorApi dispatch, affected IDs, preflight, compact results, journal paths and any exhaustive schema checks as one vertical change per command. Keep schema declarations dependency-free. Use nested oneOf or equivalent complete variants with strict additionalProperties. Generate the apply_edits artifacts. Preserve hand-authored tool branches including render_scene.previewBatch and Rust reference metadata.

```mermaid
sequenceDiagram
  participant Agent
  participant API
  participant Planner
  participant Session
  Agent->>API: inspect_scene summary
  Agent->>API: render_scene with previewBatch
  API->>Planner: validate and resolve IDs in order
  Planner-->>API: temporary candidate
  API-->>Agent: PNG and existing previewDigest
  Agent->>API: apply_edits with same commands and digest
  API->>Planner: check revision, digest, locks and budgets
  Planner->>Session: apply once on success
  Session-->>Agent: committed revision and affected IDs
```

Use PREVIEW_COMMAND_TYPES only for audited copy-on-write paths. Preview and apply must use the same planner and existing digest over generation, revision and ordered commands. Keep digest optional, verify when supplied. No live selection, texture, history, dirty or journal changes during preview or on failure. Recheck current state after rendering. Preserve sync/async parity, active grant and stale-session handling. Never blindly retry an unknown apply outcome. Inspect first. Use part-topology for element IDs.
### S • Native surfaces

All new variants take the common creation fields described in D. Keep original explicit station and path commands unchanged when new fields are absent. Use normalized samples and modular indices at periodic seams. For generated cells preserve planar quads, otherwise split consistently along the first-to-third diagonal with corner correspondence. Reject zero area and local inversions. Count worst-case splits before expansion. Raw add-mesh polygons keep their stricter planarity rule.

- S01 `create-surface` takes a rectangular control net points[u][v] of finite triples (2–32 rows and columns), uSegments, vSegments, optional wrapU, wrapV and interpolation linear or catmull-rom. Sample piecewise bilinear or tensor-product cubic intervals. Open axes include the endpoint. Wrapped axes require at least three controls and samples, omit the repeated endpoint and join by index. Wind in increasing U then V order. Validate segment counts against B before allocation. No callbacks.
- S02 extend loft-profile with profileMode parametric. Use 2–32 strictly increasing at values, axis x/y/z (default z), 3–32 segments, interpolation from D02 and subdivisions as an integer per gap or a list per gap. Total intervals 1–256. Evaluate each shared boundary once. Coordinates (u,v,at) map to (u,v,at) for Z, (at,u,v) for X and (v,at,u) for Y. An ellipse or superellipse has full width and either full height or distinct upperHeight and lowerHeight. Signed-power cos and sin scaled by half-width and the appropriate half-height define its loop. Exponent defaults to 1. Optional offsetX, offsetY and rotationDegrees act in the section plane after sampling. Snap near-axis trig values to zero. Interpolate corresponding points for unlike sections. Increasing-angle order is CCW. Wind sides out, reverse the start cap and leave the end cap forward. Flat caps by default, smoothShading controls the sides. Reject mixed legacy shapes and parametric records.
- S03 add rounded-rectangle and custom CCW loops using a fixed seam and matching segment count. Use four bounded radii and equal samples per corner for rounded rectangles. Use perimeter resampling starting at corner zero for custom outlines. Support capStart and capEnd values flat, open, round or point. For round specify axial depth and integer steps 2–8, scale rings along a quarter ellipse, terminate in one shared pole. Point uses one pole at the supplied depth. Reject simultaneous caps and cap overrides. Charge all added rings and cap faces.
- S04 extend sweep-profile with pathInterpolation catmull-rom and steps. Open curves sample 1–63 arc-spaced intervals and use the existing validated sweep frame transport. Preserve polyline and closed-path behavior without these fields. Reject closed plus new interpolation in v1, adjacent duplicates, reversal and zero tangents.
- S05 twist-part uses axis, partId and signed angleDegrees up to 360°. Rotate about transverse bounds center by angle × normalized axial coordinate. Positive rotation is right-handed. S06 reuses bend-part with its current angleDegrees, axis and transverseAxis. Keep current limits, no-op behavior and center convention. Demonstrate explicit subdivision followed by bend. No duplicate bend command.

### M • Modifiers

Use partId in the working document, local coordinates and current local bounds. For new position-only edits, preserve stored topology, UV order, shading, paint, material IDs, part transform, tracks and parent. Follow bend-part for locks and affected IDs. Reject nonfinite or collapsed output, incompatible winding and invalid triangulation before publishing. Original faces remain ordered and native triangulation handles warped quads like the existing deformation path. Do not silently split an artist’s painted face. Reject a deformation requiring destructive repair. For topology-changing commands explicitly define new IDs and corner mappings. Preserve untouched elements.

- M01 taper-part accepts either existing startFactor/endFactor or a profile of {t,scale:[a,b]} with strictly positive transverse factors and D02 interpolation. Axes follow S02. Bulge is a profile peaking inside the interval. The profile branch of M01, S05 and M03–M05 share optional region {axis,min,max,falloff} in local units. Require min < max and 0 ≤ falloff ≤ half-span. Zero falloff selects the inclusive interval. Zero outside, full inside beyond the fade, smoothstep at each inner boundary. Omission means full weight.
- M02 subdivide-part takes axis and segments 2–64. Slice supported straight extrusions at uniform local planes. Require planar convex quad walls with two vertices on each opposing end plane and optional end caps, no existing intermediate rings. Reject unsupported inputs before changes. Reuse inserted edge vertices globally. First strip retains source face ID. Other strips get deterministic collision-safe suffixes. Interpolate UVs separately per face edge, preserve slot and appearance. Recount the full replacement.
- M03 shear-part uses distinct axis and transverseAxis plus signed factor, displacing the latter by factor × distance from the axial midpoint × region weight. M04 smooth-part uses 1–16 simultaneous adjacency-average iterations with strength in [0,1], region weights and pinned boundary vertices. M05 displace-part applies signed amplitude along averaged adjacent unit normals with deterministic seeded noise (existing randomize-vertices seed conventions), independent of shading flags. Do not reuse randomize-vertices as a normal displacement.
- M06 shell-part builds an inward copy of a single connected consistently wound planar sheet of solid faces with one simple convex boundary and positive thickness. Reverse inner loops, bridge perimeter, keep source IDs and copy source appearance. M07 conform-part moves a source onto a different target along a signed source-local axis. Transform target triangles into source space, choose closest nonnegative hit within maxDistance, break ties by stored face then triangle order, reject a miss. M08 bridge-loops joins two disjoint open boundary cycles in one part using ordered vertexIds arrays of equal length 3–32, validated opposite traversal, solid new quads or deterministic triangle splits. Reject nonmanifold, closed, ambiguous or collapsed input. These are bounded first versions. No unrestricted mesh surgery.

### Acceptance fixture

Proposed input for S07, 1,185 bytes of minified JSON. Replace baseRevision after inspecting the temporary project. Expect 49 × 24 = 1,176 hull vertices, 1,152 side cells, two flat caps and at most 2,306 hull faces. The conduit adds 25 × 6 vertices and at most 290 faces. Verify distinct editable parts and one undo.

```json
{
  "dslVersion": 1,
  "baseRevision": 0,
  "commands": [
    {"type":"loft-profile","partId":"hull","position":{"x":0,"y":0,"z":0},"profileMode":"parametric","axis":"z","segments":24,"interpolation":"catmull-rom","subdivisions":12,"smoothShading":true,"stations":[{"at":-90,"shape":"superellipse","width":24,"upperHeight":6,"lowerHeight":6,"offsetY":0,"exponent":0.75},{"at":-45,"shape":"superellipse","width":36,"upperHeight":5,"lowerHeight":10,"offsetY":0,"exponent":0.75},{"at":0,"shape":"superellipse","width":32,"upperHeight":5,"lowerHeight":9,"offsetY":0.5,"exponent":0.75},{"at":45,"shape":"superellipse","width":20,"upperHeight":4,"lowerHeight":6,"offsetY":2,"exponent":0.75},{"at":90,"shape":"superellipse","width":4,"upperHeight":2,"lowerHeight":2,"offsetY":4,"exponent":0.75}]},
    {"type":"sweep-profile","partId":"conduit","position":{"x":0,"y":7,"z":0},"path":[{"x":0,"y":0,"z":-18},{"x":0,"y":1,"z":-6},{"x":1,"y":1,"z":6},{"x":1,"y":0,"z":18}],"pathInterpolation":"catmull-rom","steps":24,"section":[{"x":0.5,"y":0},{"x":0.25,"y":0.43},{"x":-0.25,"y":0.43},{"x":-0.5,"y":0},{"x":-0.25,"y":-0.43},{"x":0.25,"y":-0.43}]},
    {"type":"twist-part","partId":"conduit","axis":"z","angleDegrees":8}
  ]
}
```

## Error handling

Preserve current invalid-batch, stale-revision, duplicate-id, digest-mismatch, lock and expansion-budget-exceeded behavior. Use existing invalid-mesh or invalid-topology issues where applicable. Add bounded component-specific reasons for bad knots, incompatible variants, invalid dimensions, invalid topology and unsupported modifier geometry. Include command index and field path. Never include full arrays in a diagnostic. Report no affected IDs on failed batches.

## Testing strategy

Use focused .test.ts tests, every cap and first overrun, schema parity, atomic rollback, native archive and GLB, preview digest and real desktop interaction. Measure cold and warm generation and UI latency on the largest accepted inputs before relaxing any cap. Exercise existing add-part, loft, arc, lathe, sweep, taper, bend, paint and Weld commands. Validate the final examples with the production DSL and the generated schema once implemented.

## Appendices

### Technology choices

Reuse TypeScript, the installed Three.js math utilities, existing triangulation, primitive builders, copy-on-write planner and MCP transport. All public inputs are finite data. No new runtime package or executable source field.

### Research findings

See [native geometry baseline](../research/geometry.md), [API inventory](../research/runtime.md) and [transaction integration](../research/integration.md).

### Alternative approaches

External generation can send indexed meshes through add-mesh. Internal JavaScript execution and a second language would introduce separate resource, deployment and validation concerns. Stable stored IDs already compose commands and remain useful to clients on subsequent turns. A retained procedural graph can be evaluated separately.
