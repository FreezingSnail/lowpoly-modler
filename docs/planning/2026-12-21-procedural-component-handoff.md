# Build locally and insert through MCP

Proposed implementation plan, 21 December 2026

An agent writes a local TypeScript generator, builds an editable Modler component, and inserts it into the open project in one undoable operation. The model sees a short artifact receipt and a placement request. The desktop receives only native project data. The generator runs in the agent's existing workspace with its existing permissions.

## Why start with component insertion

The existing `build_assembly` compiler supports 64 steps and 64 native commands. [Edit batch limits](../../src/scripting/editBatchDeclarations.ts) include 8,192 generated faces per batch. The [desktop protocol](../../src-tauri/crates/modler-scene-ipc/src/lib.rs) caps each request at 524,288 bytes. Ordinary edits keep those limits.

Measurements from the standalone BIT miner give us a concrete first target.

| Measurement | Value |
| --- | ---: |
| Parts / groups / polygon faces | 162 / 7 / 8,944 |
| Decoded document serialized as JSON | 2,365,572 bytes |
| Native archive | 285,126 bytes |
| Base64 archive before envelope | 380,168 bytes |

A local feasibility check used `remapComponentDocument`, `appendImportedModel` and `EditorSession` to insert BIT into another copy of itself. The merged document passed validation. Apply, undo and redo produced 324, 162 and 324 parts at revisions 1, 2 and 3. This covers ID collisions and history in memory. Live transport, latency and token savings still need measurement.

## First release contract

Ship static, solid-color meshes with named parts, nested groups, transforms, pivots and per-face colors. Support a parent group and parent-local placement. Preserve the source hierarchy under one new wrapper. Defer texture assets, clips, cameras, shared rigs, project metadata, persistent recipes, replacement of previously inserted geometry and multi-frame uploads. Reject unsupported content explicitly. Retain the existing native file picker for manual component insertion.

### Agent workflow

1. Inspect the scene summary. Record project identity, generation and revision. Query only the bounds or anchors needed for placement.
2. Build a fragment in a blank local document. Use functions, loops and ordinary math for geometry. Validate it locally, write a native archive and publish a short receipt to stdout.
3. Call the proposed `insert_generated_component` tool with `mode: "preflight"` to check the exact artifact against the live target. This read is optional. Apply always validates independently.
4. Call the same tool once with `mode: "apply"`. Use the returned root ID and revision for scoped inspection and front and rear previews. Use normal MCP edits for small corrections. Leave saving to the existing save workflow.

Proposed request shape, with illustrative values. The tool accepts a receipt ID, never a path, source program or archive bytes from the model.

```json
{
  "mode": "apply",
  "artifactId": "a91e6dcd5a0f49f080f95c7c20f49472",
  "digest": "<sha256 from local receipt>",
  "baseRevision": 12,
  "generation": "<generation from summary>",
  "parentGroupId": null,
  "position": { "x": 3.7, "y": 0, "z": 0 }
}
```

Require mode, ID, digest, revision and generation. Default the parent to scene root and position to zero. Bind the operation to the inspected project through the current attachment and generation. Use finite coordinates in meters, +Y up and +Z forward. Position translates the wrapper origin. The generator chooses the origin and preserves child pivots. Preflight reports counts, world bounds, warnings and target revision. Apply adds the actual root ID and new revision. Report bounded errors with the failed field and limit. Discover descendants by scoped inspection instead of returning thousands of IDs.

## Implementation order

### 1. Extract one component planner and prove atomic history

Start in [liveEditorApi.ts](../../src/scripting/liveEditorApi.ts), [componentInsert.ts](../../src/editor/componentInsert.ts) and [modelImport.ts](../../src/import/modelImport.ts). Extract the pure candidate-building portion of `insertComponent` into a typed function shared by picker and generated inserts. Keep picker state, animated insertion policy and permission handling at their existing boundaries. Remove the need for a double cast when constructing the imported model.

Have the planner check the parent, remap identifiers, place the wrapper, append the fragment and validate the candidate document. Return candidate, actual root ID, counts and bounds. Do not allocate persistent IDs, modify selection, consume history or publish state in preflight. Apply builds against the current committed document and calls `session.apply` exactly once. Test name and ID collisions, nested transforms, nonzero pivots, undo, redo, invalid parent and unchanged picker behavior.

**Exit condition** — A synthetic miner-sized fragment inserts into an occupied scene in one revision. One undo restores the complete prior document and redo restores the same remapped IDs.

### 2. Add a local builder and artifact publisher

Build a small TypeScript module under `src/scripting/` and a CLI under `scripts/headless/`, following the existing [headless host](../../scripts/headless/session.mjs). Provide typed helpers for group creation, primitives, indexed face loops, per-face colors and transforms. Reuse native document constructors, mesh checks, validation and archive encoding. Start with one example generator for rounded armor, repeated tread shoes and a helical bit. Keep generator code and parameters local for reproducible iteration.

The caller runs the generator using Node with `tsx`. The publisher validates the result, round-trips the archive and writes it atomically into a private staging directory shared with the helper. Return only artifact ID, SHA-256 digest, byte size, counts and bounds. Keep a separate local archive export option for offline work. No evaluation of generator code inside the MCP server, Rust router or WebView.

**Exit condition** — The example builds with the desktop closed. A second run with the same seed produces identical normalized geometry and colors. A malformed face produces a useful local error and no published artifact.

### 3. Bridge the receipt to the desktop

Implement an opt-in staging root configured at helper launch and shared with the local publisher. Document setup for both Codex and OpenCode. Require a private, writable, owner-controlled directory accessible to both processes. Do not assume the agent can reach the desktop socket or write to the helper's default temporary directory. Disable the tool when staging is unavailable.

In `src-tauri/crates/modler-mcp`, resolve a fixed-format random ID to one immutable archive within that root. Reject traversal, links, nonregular files, wrong ownership, expired receipts, digest mismatches and over-limit inputs. Open once without following links, check the open handle, read bounded bytes, hash those bytes and forward the same bytes. Use a short configurable lifetime, initially 30 minutes. Clean up only owned expired artifacts. Keep file paths and payloads out of tool results and logs.

Use a dedicated generated-component request in `modler-scene-ipc`, the helper transport, desktop scene router and `desktopSceneClient.ts`. Carry the compressed archive as base64 internally. Keep the 512 KiB request limit. Start with a 320 KiB archive cap and check the complete encoded frame before writing. Return a size error before dispatch if either limit fails. Do not split a component into multiple commits. Preserve older clients' existing actions and reject unsupported peer versions cleanly.

**Exit condition** — A model-facing request remains under 1 KiB for the sample, the native frame fits, and the app receives the verified bytes. Boundary tests cover exact limits, one byte over, tampering, symlinks, expiry and unsupported peers.

### 4. Validate and commit in the live editor

Use the archive worker where practical. Enforce expanded-byte and entry limits before decompression and decoding, then validate the source and the merged candidate. Start with proposed component-specific ceilings of 8 MiB expanded, one project manifest, 512 parts, 128 groups, 16,384 polygon faces and 65,536 vertices. Respect stricter native document, geometry and history constraints. Measure on the benchmark before locking these ceilings.

Require a live read grant for preflight and a valid write grant or delegated write lease for apply. Restrict the tool to authorized roles in both catalogs. Check the revision, generation, target document, active edits, grant, ownership and deadline before work and immediately before commit. Abort pending work on cancellation, revocation or project replacement. Use the same planner for both modes.

Classify apply as a mutation throughout the router and helper. On lost acknowledgement return `edit-outcome-unknown`. Never retry automatically. Require a fresh summary and inspect for the inserted root before another write. Derive a searchable wrapper ID prefix from the artifact ID and report collisions. Preflight cannot release an unknown-write barrier. Cover the late-timeout regression with a socket-pair test.

**Exit condition** — A user edit during decode, rejected input or revoked grant leaves the scene unchanged by this operation. A lost reply after a successful commit cannot cause an automatic duplicate.

### 5. Integrate, benchmark and release

Update compact and full tool schemas, generated catalogs, specialist allowlists, capability discovery, modeling reference and [desktop MCP documentation](../desktop-mcp.md). Exercise the actual configured debug and release helpers with a fresh desktop session. Verify that restarting the helper after a build loads the expected executable. Keep the feature opt-in until the live checks pass.

| Check | Pass condition |
| --- | --- |
| Geometry parity | Compare source-local geometry, hierarchy, pivots, face colors and world bounds after accounting for ID remapping and wrapper placement. |
| Desktop workflow | Insert beside an existing model, render two scoped views, undo, redo, save and reopen. Existing geometry and unrelated scene state survive. |
| Failure isolation | Exercise stale revision, same-revision project swap, corrupt archive, over-budget geometry, cancellation, timeout and disconnect. No partial insertion. |
| Cost comparison | Run the same small assembly and miner-scale geometry through ordinary MCP batches, local construction and the proposed handoff. Record generator authoring and rerun cost separately. |
| Performance | Record model input/output tokens, calls, native bytes, wall time, decode/validate/commit time, peak memory and longest UI stall. Report median and worst of five warm runs plus one cold run per path. |

For an equivalent MCP baseline, partition legal batches and count every commit. Record any geometry that cannot be represented faithfully. Include local script generation in first-run cost and use the same inspection and preview requirements for both live paths. Publish measured results before claiming a speedup.

**Release gate** — The miner fits a single live commit, recovers through one undo, passes the transport and permission tests, and completes inside the existing deadline. Confirm lower model-facing token cost than equivalent ordinary MCP construction on the miner. If the frame is too small for later assets, design bounded staged transfer separately while retaining one final commit.

## Delivery sequence

Land the planner and history tests first. The builder and transport can then progress independently against a shared receipt fixture. Integrate them in the desktop handler, followed by catalog exposure and live benchmarks. The first end-to-end demo should use a locally generated drill and two treads beside an existing scene object before scaling to the full miner.
