# Native authoring improvements from Salt Widow

## Overview

Epic `lowpoly-modler-f9o3` addresses three repeatable problems from a native galleon session. An agent sent 13,220 commands to extend a clip, could not explain uneven playback from a single frame and enumerated thousands of faces to brighten sails. Deliver three independently useful capabilities through existing editor paths. The user delegated planning choices. All new names, limits and targets below are proposals for implementation, not claims about the current API.

## Detailed requirements

1. Extend five seconds of selected motion to twenty seconds at the existing 24 fps. Preserve the source, allow staggered events, author a different camera and undo the model edit once. Ordinary clips must remain independently editable.
2. Diagnose live frame pacing without forcing a draw, changing playback, collecting user content or guessing GPU time.
3. Adjust chosen solid colors while preserving cloth variation, reverse faces, seams, protected appearances and motion. Support native UI and agent use without enumerating face ids.
4. Preserve legacy archives, compact and full MCP, actor permissions, revision and generation checks, bounded requests, deterministic ordering and atomic failure. Never apply a partial result or retry a write on an uncertain outcome.
5. Demonstrate improvements with generated fixtures and separate command counts from network, time and rendering measurements. No private asset is required. No implicit render, snapshot, upload or export in a user's scene.

## Architecture overview

```mermaid
flowchart LR
  UI[Animate and color controls] --> Core[Shared pure editor planners]
  MCP[Modler MCP] --> DSL[Strict DSL and pinned preflight]
  DSL --> Core
  Core --> Doc[One immutable document edit]
  Doc --> Undo[Undo and redo]
  Doc --> Play[Existing evaluator and archive]
  Play --> View[Viewport]
  View --> Obs[Bounded timing window]
  Obs --> Read[Read-only inspection]
  Read --> MCP
```

Keep the editor responsible for expansion. No new project format, runtime interpreter, general script execution or standalone MCP server. The desktop and MCP use the same validation and operations. Future persistent layers are a separate architecture decision.

## Components and interfaces

### A. Editable motion reuse

Extend [animation edits](../../../../src/editor/animationEdits.ts), [declarations](../../../../src/scripting/editBatchDeclarations.ts), [parser](../../../../src/scripting/editDsl.ts), [planner](../../../../src/scripting/liveEditorApi.ts), transaction preflight and the Animate timeline. Use an existing source and a fresh destination created earlier in the same EditBatch, even across chunk boundaries. The source must predate the batch and stay unchanged. Reject moving pivots or changing target rest frames during the operation. A transaction may repeat into one new destination from one source. Both clips reside in the same document.

Example proposed command within an ordinary batch, with an illustrative one-node subset

```json
{
  "dslVersion": 1,
  "baseRevision": 12,
  "commands": [
    {"type":"create-clip","clipId":"long","name":"Long flight","endFrame":480,"loop":true},
    {"type":"repeat-node-tracks","sourceClipId":"short","clipId":"long","cycles":4,"nodeIds":["hull"]}
  ]
}
```

- Require 1–32 distinct existing node ids per repeat command, each with a source track. Cycles are safe integers from 2 through 32. Source must loop, have positive duration and pass effective endpoint closure on the selected tracks. Target duration must equal cycles × source endFrame with safe integer arithmetic. Require a looped destination. Reject a track already present at repeat time. Subsequent ordinary set-key edits may modify an intentionally copied key. Existing animation edit permissions apply, including specialist boundaries.
- Copy local transforms only. Include source id, selected track count, generated key count, target duration and counts of omitted model, camera, cut, marker and texture lanes in preflight. Show that selecting a child without its animated ancestors preserves only local motion. List unselected parents and let the user include them. Camera editing stays independent. Preserve all existing records verbatim.
- Use the same start, end, rest scale and quaternion rules as [animationPose](../../../../src/editor/animationPose.ts). Explicit keys retain optional scale. Synthesize missing boundary poses from the evaluator, including a held final key. Compare using existing loop tolerances. Use one interior boundary per seam. A cycle emits start and interior keys, and the final cycle also emits its end. Canonicalize signs for comparison only. Reject visible discontinuities, never silently close or ease them.
- Compute counts before allocation. Enforce existing motion ceilings of 2,048 per resulting repeated track and 8,192 generated keys per repeat command. Propose a total of 16,384 repeated and explicitly written target pose keys per repeat transaction, checked across chunks. No changes to unrelated legacy limits. Do not permit other bulk key generators or target lifecycle changes to evade accounting. Preserve the four-chunk, 64-command-per-chunk and wire bounds. Reject overflow with a smaller-selection suggestion, never split a requested atomic action silently.
- Build each ordered track once, avoiding thousands of immutable single-key sorts. Plan and publish one replacement of the new clip through the normal transaction. Keep precise affected clip ids. A journal miss must be explicit and prompt a fresh scoped inspection. Never return all generated keys by default.
- Add proposed `inspect_scene` query `clip-track-summary` with clipId and existing cursor rules. Return paged node id, key count, endpoint presence and effective closure, plus clip-level lane counts. No transforms or expanded key arrays. Reuse existing row, response and stale cursor checks. The timeline offers selection, cycle count, destination name, preflight and cancel with no writes.

```mermaid
sequenceDiagram
  participant H as UI or agent
  participant P as Planner
  participant E as Editor
  H->>P: Source identity, chosen nodes, cycles and exceptions
  P->>P: Validate boundaries, omissions and total cost
  P-->>H: Bounded impact or exact blocker
  H->>E: Apply pinned batch
  E->>P: Validate again on current document
  P-->>E: New ordinary clip with independent keys
  E-->>H: One revision and compact receipt
```

For the session replay, reserve 15 nodes for hand-timed cannon, smoke and lightning. Copy 114 tracks in four selections then append 217 ordinary keys for the exceptions. The resulting 222 commands fit 64 + 64 + 64 + 30. A separate camera action uses existing replace-camera-keys. This is a target until implemented and measured. See [the arithmetic and source review](../research/animation.md).

### B. Live playback diagnostics

Use [frame receipt state](../../../../src/viewport/viewportFrameReceipt.ts) and the existing completed-frame hook in [Viewport](../../../../src/viewport/Viewport.tsx). Add a read-only optional field to the existing query. Example proposed request

```json
{"query":{"kind":"viewport-stats","playbackWindowMs":2000}}
```

The unextended query must remain unchanged. When supported, capture a monotonic timestamp at completion using performance.now(), alongside the existing epoch receipt. Maintain a ring of at most 512 most recent completed playback frames per viewport and at most five seconds. Record only time, continuity id, clip identity and frame, call count and submitted triangles. No GPU reads, timer queries, scheduler invalidation, subscriptions from MCP or image data. Aggregate only on request. Preserve the existing receipt when no interval result is possible.

Return an optional playback object with status, reason, requested and observed duration, count, truncation flag, completed-frame Hz, median, p95 and maximum interval in ms, and mean calls and triangles. Input is integer 250–5000 ms. Intervals use consecutive completed frames in the window. Hz equals 1000 × (n−1) / elapsedMs. Percentiles use nearest rank. With fewer than three distinct timestamps or invalid timing, return insufficient data with null derived values. Mark partial windows and report actual span. Do not label long intervals as dropped frames, GPU time or actual monitor presentation.

Reset on play start, pause, scrub or seek, clip, generation, revision, size, visibility and context changes. Normal looping retains continuity. Treat stale, transient, paused, unavailable and lost contexts explicitly. Suppress rates for stale windows. A slow frame must remain measurable. Do not use an elapsed-clamped animation clock or infer seeks from a single long interval. Compare with [existing measurements](../research/playback.md).

### C. Selective palette operations

Add a paged solid-color inventory using existing surface inspection and a proposed `remap-solid-palette` command. Resolve original face colors from one stored part per command using the existing selector and optionally an inclusive face-index range. Support 1–64 distinct exact opaque RGBA source keys and opaque replacements, using byte tuples. Example proposed command

```json
{"type":"remap-solid-palette","selector":{"partId":"sail"},"mappings":[{"from":[31,35,43,255],"to":[60,66,75,255]}]}
```

Apply a single lookup per face against its original color. Do not cascade mappings. Plan disjoint scopes only, reject overlapping ranges and duplicate source entries. Limit each selection to 4,096 examined faces, preserve existing work and wire budgets. For very large parts, disjoint index windows are allowed. Abort on selected locked or hidden parts with actionable ids. Report mapped, material-bound, alpha and other unsupported appearances as protected with stable reason counts. Do not touch their pixels, bindings, relief, UVs or material definitions. Unlike general bulk paint, this action cannot allocate or fill a mapped page. Missing source colors are counted and skipped. An identity-only action creates no history entry.

The inventory returns stable paged original color and eligible face counts with exclusion reasons and per-part totals. Reuse [surface analysis](../../../../src/scripting/surfaceAnalysis.test.ts) and the [bulk operations](../../../../src/scripting/bulkRecolor.test.ts). Relative brightness is a client-side table builder over selected swatches. Use sRGB byte arithmetic, round once and clamp to 0–255 per channel. Proposed gain range 0–4 and offset −255 through 255, finite values only. Preserve alpha. Preview always starts from the pinned originals. Explicit remapping remains available for nonuniform transformations.

```mermaid
flowchart LR
  Material[Original solid face colors] --> Inventory[Paged counts]
  Inventory --> UI[Select swatches and relative change]
  UI --> Table[Exact RGBA lookup table]
  Table --> Select[Disjoint selectors and eligibility]
  Select --> Patch[Native face color change]
  Select --> Skip[Protected counts]
  Patch --> Undo[One Undo]
```

## Data models

Only standard AnimationClip, AnimationTrack, PoseKey and existing face colors persist. Plan metadata and interval samples are ephemeral. A batch-local repeat ledger records source and target ids, claimed node ids, cumulative counts and generated bounds. A palette ledger records selector ranges by part. Both are discarded on rejection, cancellation and completion. MCP queries follow current pagination and generation rules. Keep command, discovery, compact and full tool schemas, examples, generated catalogs and [role permissions](../../../../src-tauri/crates/modler-mcp/src/specialist.rs) consistent. Do not broaden unrelated roles.

## Error handling

Use existing errors for invalid fields, unknown node or clip, scope, size, permission, stale revision and stale cursor. Add specific reasons for a repeat seam mismatch, track collision, unsafe expansion and overlapping palette ranges. Include indexed paths, bounded offending ids and limits, with no private project content. Failed preflight, rejected last chunk, cancellation before commit and stale apply must leave project, selection and undo unchanged. On a lost reply inspect current generation, revision and target before any new user action. A changing session is never a reason to replay edits automatically.

## Testing strategy

Start each increment with a failing executable example and finish with a working demo. Run focused Vitest suites, typecheck, existing schema consistency checks and applicable Rust MCP and desktop checks. Keep UI fixture work isolated from the live document. Compare the original and new pose evaluator at all integer frame samples, half frames adjacent to seams, boundaries and final loop. Verify archive reopen, independent camera keys, paint and material hashes, exact undo/redo and bounded compact receipts. Exercise one variant that exceeds each cap. For timing, use a fake monotonic clock and a live harness with provenance. Missing host evidence stays explicitly open. Verify old JSON and compact response behavior and avoid broad unrelated snapshots.

## Appendices

### Technology choices

Use existing TypeScript immutable editor operations, strict DSL, native session planner, Rust MCP discovery and current tests. No dependency or archive format changes are required by this design.

### Research findings

[Clip extension](../research/animation.md), [playback](../research/playback.md) and [surface and reuse review](../research/authoring.md) distinguish observations from estimates. The [session brief](../rough-idea.md) contains the full improvement list.

### Alternative approaches

Persistent clip references could reduce retained keys but introduce versioning, cycles, dependency invalidation and new export semantics. Evaluate them after profiling the bounded bake. Raising ordinary transaction limits would leave repetitive generation and retries. Polling last-frame counters aliases slow frames and misses pauses. Global tint would also modify rope and timber. Broad new physics or rendering systems need an explicit quality benchmark and a separate design before implementation.
