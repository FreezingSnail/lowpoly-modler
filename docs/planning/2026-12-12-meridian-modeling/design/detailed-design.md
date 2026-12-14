# Meridian public modeling workflow

## Overview

Epic `lowpoly-modler-xmg` enables an artist or an agent using the public desktop MCP to author and review an editable battle scene without local source access or an external viewer. The [plan](../implementation/plan.md) maps one demo to each task. This is a proposed design. New command names and bounds below are implementation decisions, not advertised APIs today.

## Detailed requirements

1. Discover primitives, validation rules and workflows from a fresh client. Retain safe recovery after changes and replacement.
2. Build named parts and paint specific faces inside one atomic edit. Place groups using measured parent transforms and signed axes.
3. Match camera metadata to pixels in a new camera mode. Preserve older calls and archives. Provide an authored starting view, an empty black background and controlled lighting.
4. Compare poses, classify occlusion and try variants without mutating editor state. Distinguish framing a subject from hiding other subjects.
5. Preserve flat geometry, pixel art, editable repeated structures, scene hierarchy, clips and supported glTF material properties. Keep effects optional.
6. Reproduce the [original brief](../research/brief.md) using only public tools during the creative run. Count failures and manual workarounds separately. Use the real model for visual review and tiny deterministic fixtures for regression tests.

## Architecture overview

```mermaid
flowchart LR
  Client --> Sidecar
  Sidecar --> Catalog
  Sidecar --> IPC --> Desktop
  Desktop --> Inspection
  Desktop --> EditValidator --> WorkingCopy
  WorkingCopy --> Preview
  WorkingCopy --> Commit --> Document
  Document --> Inspection
  Document --> Pose
  Preview --> Pose
  Pose --> Camera --> Review
  Document --> Native
  Document --> GLB
```

## Components and interfaces

### Shared integration rules

Each task owns one public behavior and its focused tests. Read only its section and necessary shared contracts. Extract new logic into a focused helper when touching a large switch. The entry points in the plan are navigation hints. Change only the paths needed.

- Edit commands use DSL v1 and the existing maximum of 64 commands. Extend editBatchDeclarations, editDsl types and strict validation, liveEditorApi dispatch, affected IDs and journal, generated schema and one positive and negative fixture together. Regenerate rather than hand-edit generated command schemas. Preserve the existing expanded work, face, part and response budgets across all commands.
- Read and render additions start with strict TypeScript parsers, then public scene-tools schema, desktop forwarding and Rust allowlists where applicable. Verify through the public boundary. Keep old envelopes working. Match status codes and never silently coerce invalid values.
- Persistent changes follow document validation, clone and load, projectManifest and archive round-trip fixtures. Optional settings default to legacy behavior. Document the compatibility behavior for files opened by older releases. Selecting a camera or reviewing a scene must not dirty geometry.
- For shared schema, dispatch or manifest files, integrate one task at a time, regenerate on the current tree and rerun parity checks. Independent ready tickets can have overlapping files. Use focused code paths and coordinate those edits.
- All new names and numeric limits below are proposed defaults. Existing stricter repository limits win. Reference and example registration stay synchronized with each task that adds a public option.

### D

**Discovery and safe errors.** Serve `get_modeling_reference` in the sidecar from checked-in generated content without editor IPC. Topics are index, command, primitives, query and workflow. An index row supplies name, category and one-line purpose. Detail requests accept one name and return field constraints, alternatives, defaults, a working example and related names. Bound pages to 16 KiB UTF-8, splitting between fields or examples. Bind cursors to catalog version and topic. Pin examples against canonical DSL and fixture state, including a named assembly with the existing animate-rotation command.

The short server instructions should mention summary first, revision pins, +Y up, +Z front, parent-local placement, XYZW quaternions, reference topics, render early and preserve unsaved projects. Point users to pose sampling, lighting and fixed-camera comparison. Keep error corrections close to their tools. On project-replaced use full inspect_scene without query, verify project identity and reacquire revision. Never replay the previous write automatically.

### N

**Authoring and placement.** Optional add-part.partId follows the existing stable grammar and shares the group namespace. Generated IDs remain unchanged on omission. For primitive faces use exactly one of stored faceId or faceRef={partId,name}. Resolve name against the current mesh’s exact primitive suffix, e.g. side-0. Do not parse revision numbers or fall back to face indices. Unsupported and edited-away faces fail explicitly.

Spatial query takes nodeId or groupId with includeDescendants and cursor. Return node ID, parent ID, local TRS and pivot, column-major world and parent matrices, world pivot, normalized signed axes, determinant status, local and world min/max/size and oriented center/axes/half-extents. Transform actual mesh vertices into the measurement frame. For shear, return matrix and axis-aligned bounds with oriented and TRS values null and a reason. For empty groups return null bounds. Use the same frame and clip sampling as render_scene.

World pose follows T(position) × R × S × T(−pivot) along the ancestor chain. Absolute position is the world pivot. Use sceneMath and verify the reconstructed matrix within relative tolerance 1e-6. Signed axes are ±X, ±Y, ±Z. Local offset follows normalized axes in scene units. Rotate in degrees using local postmultiplication or world premultiplication. Look-at maps local forward to target minus pivot, then orthogonalizes up using the least aligned canonical axis on ties in X,Y,Z order. Antiparallel alignment uses that same deterministic fallback. Reject coincident targets, dependent local axes, nonpositive scales, cycles and unrepresentable results. Avoid silently changing keyed transforms or pivot semantics.

### R

**Camera and presentation.** Legacy inputs keep the current raster. Report the actual raster projection separately from the fit. Teach agents to request cameraMode=physical. Its perspective camera uses effective vertical FOV, aspect and a fit against both frustum axes. Physical yaw is camera orbit from +Z toward +X, with negative tilt looking down. Keep explicit field over preset over default precedence. Convert to the turntable convention once. Orthographic height replaces FOV for fixed parallel views.

Choose one of fit, explicit camera, or cameraId. An explicit camera has position, target, up, projection and the relevant lens. Reject conflicts with view, angles, targets for fit, padding and zoom. Fit near and far against the visible scene with positive margins. Neither target framing nor later clip samples recenter a fixed camera. Report effective matrices and dimensions. R05 integrates the existing large-scene restoration contract. Keep independent turntable and GIF defaults unchanged.

### V

**Visual checks.** Top-left origin with normalized coordinates. Clip triangles against the homogeneous frustum before dividing by w. Return rect or null, clipped flag, sample size, visiblePixels, silhouettePixels and visibility ratio. Ratio is visible divided by isolated on-screen pixels. Return null for zero denominator. Limit visibility sampling to 16 requested subjects and 256 pixels on the longest side. Opaque blockers include unselected geometry. For transparent or masked geometry report approximation flags. No geometry edits based solely on estimated occlusion.

Contact sheets accept either 1–9 views or 1–9 frames, ordered row-major with caller-selected columns, fixed cell size and metadata per cell. Reject composites beyond 1024 per side or transport limits. Sample animation under one shared pose of the camera. Target lists affect fit. Isolation independently filters visible descendants. Release intermediate buffers on cancel and failure.

Preview accepts a normal edit envelope pinned to the render revision. Validate against a private document and private texture pages, evaluate with the normal command path, discard on failure or success. Begin with transforms. Extend only to documented pure commands. Never publish history, deltas, texture ownership, dirty state, IDs, playhead changes or renderer caches into the session. Recheck generation and revision before returning. Digest is SHA-256 over a canonical sorted-key serialization of generation, revision and ordered validated commands, excluding label and result verbosity. With a digest, revalidate unchanged input before one ordinary commit. No preview token grants authority.

### P

**Paint.** Normalize rectangles and mask samples to texel centers in the face’s mapped coverage, then intersect the slot or sheet. Reuse the existing shape rasterizer. draw-face-shapes accepts up to 256 ordered shapes on one face. paint-pattern resolves one explicit face or existing selector, up to 64 mapped faces. Limit new operations to 1,048,576 candidate texel visits per batch, including overdraw. Reject over-budget before allocation. Do not write hidden neighbors, external unowned pages or locked sheets.

Seeded patterns reuse the scatter stream with a stable face-specific seed and documented traversal. Pattern options include palette, seed, positive integer pitch, phase, width, border and density in [0,1] when relevant. Store RGBA bytes, no dependency on a runtime shader. Variable resolution uses isolated new rectangular sheets at supported dimensions. Preserve fixed atlas slots and existing mappings. Reuse orientation and nearest filtering from the paint path.

### M

**Appearance.** Extend existing named records with optional metallic and roughness in [0,1], doubleSided and emissiveStrength in [0,32]. Keep legacy precedence for unlit, emission, tint and alpha. Patch omission preserves and null clears. Defaults are metallic zero, roughness one, strength one and current side handling. Include resolved appearance in grouping and invalidation. Use linear RGB exactly once. Keep unlit plus nonblack emission invalid. Document supported GLB values including elevated emission. Test with decoded factors, not just file size.

Store background, dither, antialias, outline, ambient, directional, points and bloom under optional project presentation. Resolve explicit render options over saved options over old defaults. Direction is normalized and nonzero, point count at most eight, intensities nonnegative and ranges positive. Lighting and post effects are presentation, never extra meshes. Bloom runs at half resolution capped to 512 pixels per side for the intermediate, remains opt-in and preserves alpha. Record runtime-only differences for GLB consumers.

### I

**Reusable assemblies.** Start with static materialized copies using the same remap and budget rules as existing component insertion. No linked sources with keyed descendants, shared rigs, locked sheets or nested links in this release. A definition is an ordinary source group. Copies remain ordinary nodes plus optional link records. Each copy root owns placement. Source changes below that root propagate in the same document transaction after validation and before publish. Keep surviving destination IDs stable, preserve independent UV pages and apply overrides last. Unrelated edits skip refresh.

Only explicit root placement, material overrides and detach are allowed on linked members. Keep links inspectable through stale or broken states. Reject active source deletion while linked unless explicitly detached first. Added and removed leaves use fresh mappings and normal cleanup. Ambiguous remaps reject with a detach hint. Loading invalid link metadata never deletes valid copy geometry. No runtime GPU instancing requirement. Export expanded ordinary nodes.

### G

**Procedural geometry.** Bake editable arrays of vertices and faces. Keep UV correspondence and face IDs on deformation. Jitter uses signed seeded displacements per local axis. Taper linearly interpolates positive factors over normalized axial extent. Bend a strip using an arc centered on its midpoint with radius equal to length divided by absolute angle in radians. Require absolute angle at most 180 degrees and strictly positive inner radius. Refuse inverted or degenerate results. Straight extrusions reuse the two-station sweep. Raised plates use bilinear subdivision of convex planar quads with inward gaps. Endpoint parts use the midpoint, length and normalized direction. Wrap details using actual side facets, and distribute on triangulated faces with probability proportional to area. Keep source unchanged for additive generators.

### B

**Benchmark.** Use the original unmodified brief with a clean disposable project. The creating agent receives that brief, released instructions and public tools only. Harness development and artifact verification can use local code. Record client and app versions, timings to first usable image and delivery, calls per tool, edits, rejected calls, generated geometry, corrective edits and any external fallback. Never infer an unknown count from the difference between revisions.

The session baseline is 435 parts, 29 groups, 4,992 faces and one rotating track over 2,880 frames at 24 fps. These are comparison points, not geometry quotas. Record unavailable historical latency and total calls as unknown. Require front, three-quarter, end, isolated craft and registered quarter-cycle reviews. Score station dominance, open reflectors, legible factions and singles, paint quality, background and effects separately as pass, partial or fail with evidence. Verify three frigates, eight fighters, about sixteen rocks, one explosion, a roughly 4:1 hull, station-only motion, closure and reopenable paint. Keep the human review visible alongside numeric estimates.

## Data models

| Optional data | Identity and ownership | Lifetime |
|---|---|---|
| cameras and defaultCameraId | Unique stable IDs with explicit pose and lens | Native project |
| presentation | One validated record, no implicit meshes | Native project and render overrides |
| material properties | Existing material ID and precedence | Native and supported GLB factors |
| instance links | Source group, root copy, source signature, node and face maps, override map | Native, removed on detach |
| reference cursor | Topic, version, offset | Read response |
| preview digest | Project generation, revision and canonical commands | Caller held, never serialized in project |

```mermaid
flowchart LR
  Source --> Link --> ExpandedCopy
  Overrides --> ExpandedCopy
  ExpandedCopy --> Document
  Document --> Archive
  Document --> Export
  Presentation --> Archive
  Presentation --> Renderer
  Cameras --> Renderer
  Document --> Renderer
```

## Error handling

Preserve existing top-level transport errors. Add optional sanitized details with reason, known field path, allowedFields and safe next action. Example for the observed limit failure is reason unknown-field, path query.limit and guidance to reuse nextCursor as cursor. Limit is a known safe spelling. Redact unrecognized input keys, raw values, exception strings and filesystem paths. Semantic edit errors point to the exact command and field. Validation, stale revision, busy, budget and unsupported topology failures publish nothing. Unknown write outcome requires reinspection and reconciliation before any further write.

## Testing strategy

Write a failing example before the change. Add one success and one edge case per leaf. For edits verify failure atomicity, one undo, stable affected IDs and old request behavior. For persistent behavior reopen an archive. For public contracts run schema parity, representative desktop transport and focused Rust tests. Verify physical projection with pixel landmarks within two pixels at a fixed 512-pixel fixture and analytic matrix checks. Keep legacy snapshots separate. Run the public-client recipe after discovery, naming and camera basics, then the full brief after integration. Record actual results in Beads.

## Appendices

### Technology choices

Keep TypeScript as the editing authority, Rust as the bounded sidecar and Three.js as the existing scene and raster layer. Generate offline discovery assets from repository declarations. Reuse native archive, current atlas, sheet and GLB paths.

### Research findings

See [discovery](../research/discovery.md), [camera and spatial evidence](../research/rendering.md) and [editable assets](../research/assets.md). The most important correction is that emissive color already ships. The missing pieces are discovery, intensity and presentation.

### Alternative approaches

Changing legacy camera semantics in place risks invalidating reference images. A new mode lets callers opt in. A separate renderer would reproduce the original mismatch. Virtual linked meshes would reduce duplication but would require every editor and exporter operation to understand references. Materialized copies favor editing compatibility at a measurable memory cost. Expanding atlas slots globally would require migration, whereas explicit sheets isolate the change.
