# Native modeling workflow

## Overview

Let a modeling agent refine a complex animated project, review it from the intended camera and verify preservation entirely through Modler. Today an agent can already edit native geometry, animate, render selected poses and inspect many individual facts. The gaps appeared during repeated, coordinated edits to the Hadal Garden miniature. The first deliverable is a useful scoped inspection of one assembly and its motion. Each further capability ships independently. This document proposes interfaces and budgets for implementation.

## Detailed requirements

| Area | Acceptance outcome |
|---|---|
| Discovery | A host shows the actual helper profile, role enforcement, review capabilities and who can write. Existing default sessions retain behavior. |
| Scope | Resolve groups, children, rest transforms, and one target's authored keys without loading peers. |
| Motion | At integer frames measure motion relative to a moving ancestor, check selected pairs and show worst frame, limits and endpoint closure. |
| Appearance | Identify palette variation, texture usage and changed color or normal data without image extraction. Reuse a shared finish and consolidate only opted-in solids. |
| Preview | Render the intended transaction including replacements, hierarchy operations, simplification and worker welds when supported. A mismatched receipt never applies. |
| Revisions | Rebuild a loft and its paired appendages while preserving stable identity. Keep manually modified geometry safe. |
| Composition | Compare alternatives with fixed framing before detailed work and revisit visibility, silhouette, finish and motion after structural changes. |
| Performance | Report real viewport submissions independently from model-only export counts. |
| Evaluation | Use matched ordinary, guided and isolated runs with clear evidence of model effort, breakages and visual results. |

## Architecture overview

```mermaid
flowchart TD
  Client --> Helper[Existing MCP profiles and trusted specialist setup]
  Helper --> Contract[Inspection or batch validation]
  Contract --> Read[Committed revision]
  Contract --> Plan[Disposable batch planner]
  Read --> Pose[Pose and geometry services]
  Read --> Appearance[Surface summaries]
  Read --> Runtime[Last viewport frame]
  Plan --> Render[Native renderer]
  Render --> Review[Fixed-camera evidence]
  Plan --> Commit[Revalidate exact batch and commit]
  Pose --> Review
  Appearance --> Review
  Review --> Client
```

Keep queries on inspect_scene. Extend review_model on compact for combined findings. Follow existing edit declaration generation for new commands. Publish examples and rejection cases in the helper reference for each changed interface. The desktop editor remains the authority for grants, locks, geometry, transforms, pixels and undo. Use the native IPC paths and compact wrappers. Do not add a scripting escape hatch.

## Components and interfaces

### Read path

- Add a paged groups query with optional parentGroupId and includeDescendants, and keys with optional nodeId and subtree selection. Include explicit versus inherited scale on scoped rows. Retain unfiltered behavior. Filter before offset and use bounded rows with stale cursor checks.
- Introduce motion-analysis with clipId, targetIds, optional relativeTo, frameRange containing start, end and step, and optional explicit pairs with tolerance. Require integer bounds inside the clip, positive step and include the endpoint exactly once. Start with 16 targets, 16 pairs and 256 poses per request. Keep pair lists independently bounded. Return sampled bounds, extrema, closure, measured frames and workload. Evaluate transforms once per pose. Convert mesh vertices using inverse reference world matrix times target world matrix. Distances are world metres even when bounds are in relative coordinates. Resolve explicit pairs through the editor distance kernel. A surface intersection, an intended mounting contact and a penetration are different findings. Avoid claims about volume containment or motion between samples.
- Add surface-analysis for one part, group subtree or whole scene. Return deterministic top colors by count, named bindings and appearance flags, mapped and enabled-normal area fractions, unique sheet dimensions, stored RGBA statistics and separate stable digests over decoded color and normal bytes with dimensions. Distinguish solid, stored and visible appearance. Shared sheets count once. No pixel payloads. Limit top lists to 32 with omitted counts, page texture rows and report unmeasured denominators.
- Add viewport-stats reporting the last completed live frame with generation, revision, timestamp, viewport dimensions, camera identity or pose, animation sample, counters and pass scope. Record actual submissions after rendering. Headless, stale, transient and unavailable observations must be explicit. Avoid forcing redraw or reading global debug objects. Never infer FPS from draw counts.

### Writing and preview

- Extend render_scene.previewBatch with the same planners as apply_edits. Bind previewDigest to generation, revision and exact command content. For async welds include the resulting geometry and transferred paint in verification. Recompute and compare before commit, or reuse a bounded private result with strict ownership and expiry. Reject unsupported mixtures before dispatch. Preserve cancellation, lock checks and one undo step.
- Build palettes on named materials and explicit face selectors. Offer a read-only, deterministic consolidation proposal over opaque, unmapped, unbound solid colors using an explicit color-distance threshold. Report exclusions, changed faces, maximum shift and prospective budget. Never silently quantize mapped, emissive, named or transparent surfaces. Apply only a current reviewed proposal through an atomic batch. Preserve flat versus smooth shading.
- Extend versioned recipes to longitudinal lofts and a group of paired control surfaces at normalized stations. Store the editable parameters, stable owned IDs and signatures beside normal resolved meshes. Start with topology-preserving updates. Refuse incompatible dependencies or artist edits before mutation. Detaching a recipe keeps resolved editable geometry. Old projects remain readable.

### Component relationships

```mermaid
flowchart LR
  Director --> Brief[Protected IDs, views, palette and goals]
  Brief --> Blockout[Compare neutral alternatives]
  Blockout --> Geometry --> Surface --> Animation
  Animation --> Reviewer[Same-view review]
  Reviewer -->|Scoped finding| Geometry
  Reviewer -->|Finish finding| Surface
  Reviewer -->|Motion finding| Animation
  Reviewer -->|Accepted or budget reached| Director
```

Only a trusted configuration can select restricted roles. Preserve one delegated writer in isolated mode and read-only review. Let planning and inspection proceed independently. In guided mode prompts communicate ownership without claiming enforcement. Use the existing bounded review loop and route unresolved evidence to the director. A request to change a protected feature updates the brief through the host. Do not silently freeze a creative direction.

### Data flow and data models

```mermaid
sequenceDiagram
  participant H as Host
  participant M as Modler
  participant R as Reviewer
  H->>M: Summary and scoped evidence
  H->>M: Preview at pinned revision
  M-->>H: Candidate and digest
  H->>M: Commit identical batch and digest
  M-->>H: New revision and affected IDs
  H->>R: Changed scope and approved baseline
  R->>M: Repeat camera and pose checks
  R-->>H: Measurements, omissions and scoped findings
```

Use existing revision/generation envelopes and typed errors. Long-running work captures immutable input and checks ownership again on completion. New evidence includes requested and evaluated scope, units, measured or approximate status, truncation reason and affected IDs. For large requests enforce work caps before expensive allocation, bound per-call geometry work across frames, yield or cancel on desktop, and return explicit partial status with remaining ranges. Preserve current IPC byte ceilings. Limit summaries to the most important findings with a follow-up query for detail.

Composition extends fixed-view ID masks with normalized occupied bounds, edge margins, visible fraction and local boundary contrast. Compare like camera matrices, resolution and pose. Flag changed lighting or membership as confounders. Missing masks, subpixel targets, transparency and changed framing require explicit caveats. Thresholds belong to the brief. Keep artistic assessment human-readable and advisory.

### Benchmark protocol

Use disposable copies of [Hadal Garden](../../../../example/hadal-garden/Hadal-Garden.lowpoly) at SHA-256 ba8b7a32fb21a037a5b82a999220d35cd7564f02f6ce594a6f214572a5aab77d. Pin the source content separately from the fresh editor revision. Target the same brief as the last two refinements. Reduce the one-metre vessel to 90 cm, shift its path, articulate the sliding foils, illuminate the bridge, improve titanium and stern readability, and reduce redundant surfaces. Protect the cave composition, rail mounts, loop, hatch details and 22 normal maps. Review garden-view at 512 square for frames 0, 64, 104, 152 and 192. Evaluate rail travel across frames 0–192. Use Titanium as a visual reference, not an input shortcut or exact pixel target.

Retain existing benchmark arm IDs. A uses ordinary compact with manual coordination, B uses staged single context, C uses isolated roles. Record any separate full-profile comparison independently. Match model, helper build, budgets, brief, input digest and camera. Capture wall time, tokens, per-role calls, retries, stale writes, manual interventions, external tool events, export counts and live frame counters where available. Count setup by a trusted harness separately from agent actions. Agent success requires zero filesystem inspections, unpacking, Python, or external geometry verification and no unsolicited export. Missing event coverage is unknown. Score anonymized same-view sets for silhouette, separation, finish, animation readability and preservation. Publish per-arm evidence and limitations. Simulated, unavailable and live runs remain distinct.

## Error handling

Reject malformed scopes, unknown IDs, singular reference transforms, invalid ranges and unsupported preview commands explicitly. Preserve stale-revision, project replacement, cancellation and busy handling. A budget stop reports the unmeasured remainder. Never translate empty or skipped results to a pass. Invalidate generation-bound receipts on replacement or grant loss. Do not replay uncertain writes. Recipe drift, conflicting materials, invalid configs and preview mismatches leave the document untouched. Report setup capabilities without secrets, unrestricted paths or prompt-driven permission changes.

## Testing strategy

Each issue begins with a failing regression and ends with a working example, docs and focused tests. Use small deterministic fixtures for interpolation, exact gaps, shared sheets, conflicting ownership and occlusion. Run affected Vitest suites, npm run typecheck, npm run mcp:schema:check for DSL changes and cargo test --manifest-path src-tauri/Cargo.toml -p modler-mcp for helper changes. Exercise desktop paths for WebGL, ACP and worker cancellation. Verify no changes to selection, playhead, dirty state, history or revision on reads, previews and failures. Check successful transactions by undo and redo. Use the large benchmark for comparative evidence after the native path works. Mark environment-dependent checks unavailable when appropriate.

## Appendices

### Technology choices

Keep TypeScript editor computations, Rust helper discovery and host permission boundaries, the native project archive, Vitest and the existing benchmark recorder. No additional runtime or sidecar is needed for agents.

### Research findings

See [inspection](../research/inspection.md), [authoring](../research/authoring.md) and [specialist workflows](../research/specialists.md). Implementation steps reference the source files to extend.

### Alternative approaches

Snapshot extraction duplicates evaluator and schema knowledge. Per-frame calls squander round trips and can mix revisions. A new permissions system duplicates trusted role configuration. Unconstrained procedural scripts make safe updates and ownership difficult. A separate benchmark runner would diverge from existing recorder semantics. Preserve the current tools and extend their contracts instead.
