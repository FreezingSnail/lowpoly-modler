# Implementation plan for GPT Luna

## Delivery checklist

This is the implementation sequence for epic `lowpoly-modler-yd8v`. Beads owns status and claims. Check `bd ready --parent lowpoly-modler-yd8v` before claiming a task. Each link below corresponds to one demo and one Bead.

| Step | Bead | Priority | Depends on |
| --- | --- | --- | --- |
| [A1 Compile typed procedural models to native command chunks](#a1) | `lowpoly-modler-yd8v.1` | P0 | Ready at filing |
| [A2 Validate generated geometry locally and export editable previews](#a2) | `lowpoly-modler-yd8v.2` | P0 | A1 |
| [A3 Support miner-sized geometry in one bounded editor transaction](#a3) | `lowpoly-modler-yd8v.3` | P0 | A2 |
| [A4 Publish compressed command artifacts with short local receipts](#a4) | `lowpoly-modler-yd8v.4` | P0 | A1 |
| [A5 Resolve receipts and carry bounded native requests through the scene router](#a5) | `lowpoly-modler-yd8v.5` | P0 | A4 |
| [A6 Commit generated components safely from the live desktop](#a6) | `lowpoly-modler-yd8v.6` | P0 | A3, A5 |
| [A7 Expose the opt-in generated component tool and runnable agent workflow](#a7) | `lowpoly-modler-yd8v.7` | P0 | A6 |
| [A8 Persist logical ownership for repeatable component generation](#a8) | `lowpoly-modler-yd8v.8` | P1 | A6 |
| [A9 Plan conflict-aware regeneration by logical key](#a9) | `lowpoly-modler-yd8v.9` | P1 | A8 |
| [A10 Apply and recover live regeneration as one undoable update](#a10) | `lowpoly-modler-yd8v.10` | P1 | A7, A9 |
| [A11 Add a comparative authoring harness and first-build examples](#a11) | `lowpoly-modler-yd8v.11` | P1 | A7 |
| [A12 Deliver second-iteration recipes and publish measured rollout guidance](#a12) | `lowpoly-modler-yd8v.12` | P1 | A10, A11 |

Read the [shared contract](../design/detailed-design.md). Start each increment with a failing test, run it against the changed path and deliver the demo. Include test commands, evidence and remaining limitations in the Bead. A skipped live check is an open gate. Keep examples reproducible without personal project files.

```mermaid
flowchart LR
  A1 --> A2 --> A3 --> A6
  A1 --> A4 --> A5 --> A6
  A6 --> A7 --> A11 --> A12
  A6 --> A8 --> A9 --> A10 --> A12
  A7 --> A10
```

## A1

**Compile typed procedural models to native command chunks** · `lowpoly-modler-yd8v.1`

Give local TypeScript authors a deterministic builder for editable static geometry. Use the existing native DSL and editor as the foundation.

Own the builder under src/scripting/ and a runnable crate example in scripts/headless/. Emit the versioned package with explicit model and instance keys, parent-first groups, mesh loops, colors, transforms and pivots. Use existing declarations, stable derived IDs and logical paths. Reject unsupported data, collisions and excess chunks. No embedded script runtime.

**Tests and demo**

Test repeatability, parent order, invalid keys, mesh ID length, nested transforms and command boundaries. Rebuild a colored crate in a blank native session, inspect bounds and show that reordering unrelated declarations does not rename existing keys.

## A2

**Validate generated geometry locally and export editable previews** · `lowpoly-modler-yd8v.2`

Catch geometric errors before publishing and provide a useful offline workflow. Integrate A1 before this step.

Add a headless runner using scripts/headless/session.mjs patterns, EditorSession, generatedMesh.ts and edit-batch-preflight. Report counts, world bounds and logical key plus native path. Offer explicit offline export to a fresh archive, retain the source unchanged and keep the initial ordinary limits until A3.

**Tests and demo**

Test a repeated vertex, zero area, folded or nonplanar loop, unsupported fields, transformed parent, invalid final chunk and output collision. Demonstrate a valid crate saved and reopened with matching winding and colors, plus a rejected broken loop with no output.

## A3

**Support miner-sized geometry in one bounded editor transaction** · `lowpoly-modler-yd8v.3`

Allow the measured miner to preflight and commit once while keeping ordinary edit limits. Integrate A2 before this step.

Own the generated-only planning profile in src/scripting/liveEditorApi.ts and editPreflight.ts. Share native addressed planning, geometry checks and accounting between local and live paths. Enforce the restricted create allowlist, internal parent references, wrapper placement and whole-package budgets before work. Generate a portable rounded hull, tracks and helical drill example. Keep ordinary callers unable to select this profile.

**Tests and demo**

Demonstrate a 169-command, 8,944-face workload or equivalent deterministic fixture in three chunks. Ordinary preflight still fails above 8,192 faces. Generated preflight and apply agree, the last invalid command leaves history untouched, one apply adds one revision, and undo/redo restore geometry and identity. Exercise exact and over-limit work, faces, corners and commands.

## A4

**Publish compressed command artifacts with short local receipts** · `lowpoly-modler-yd8v.4`

Keep large geometry and scripts out of model messages while supporting a local handoff. Integrate A1 before this step.

Own the Node publisher and shared wire fixtures. Serialize the versioned package as bounded UTF-8 JSON and one zlib stream. Use an explicitly configured private root, atomic no-overwrite publication, random ID, digest, TTL, bounded counts and owner-only cleanup. Include valid and invalid interoperability vectors. Expose publication only on locally validated output when wired in A7.

**Tests and demo**

Test repeatable content, digest verification, expiry, concurrent publication, wrong directory ownership, links, collisions, bounded sizes and cleanup isolation. Demonstrate writing a crate receipt and consuming its bytes in a local reader with no mesh, source or absolute path in stdout.

## A5

**Resolve receipts and carry bounded native requests through the scene router** · `lowpoly-modler-yd8v.5`

Connect a verified artifact to an authorized project in one native frame. Integrate A4 before this step.

Own src-tauri/crates/modler-scene-ipc, helper socket and receipt resolver, and src-tauri/src/scene. Add an opt-in capability and distinct read/write classification. Securely read one staged file, validate the same bytes and inner commands, and enforce limits before dispatch. Account for the complete encoded frame. Preserve grant, lease, unknown-write and timeout recovery semantics. Provide a test sink while the renderer is built.

**Tests and demo**

Exercise Node-to-Rust vectors, unsafe files, wrong digest, stale receipts, decompression bounds, trailing data, exact frame size, unsupported peer, revocation and late timeout. Show the sink receiving the exact verified package, with preflight read-only, lost apply acknowledgement marked unknown and no replay.

## A6

**Commit generated components safely from the live desktop** · `lowpoly-modler-yd8v.6`

Turn one authorized native request into one undoable live edit or a read-only report. Integrate A3 and A5 before this step.

Own desktopSceneClient.ts, worker integration and liveEditorApi.ts publication. Recheck all pins, document identity, active edits, deadline and authority at commit. Use A3 for local/live parity. Report root, counts, world bounds and revision. Store a bounded instance marker and fingerprint for recovery, reject duplicate creates, and keep unrelated scene state intact. Expose the marker through scoped inspection.

**Tests and demo**

Use a real editor session with a test channel. Exercise transformed parents, same-revision project replacement, cancellation, busy edits, grant loss, duplicate instance and lost acknowledgement. Show a miner beside another object, unchanged by preflight, with one undo and redo and a recoverable receipt after reopening.

## A7

**Expose the opt-in generated component tool and runnable agent workflow** · `lowpoly-modler-yd8v.7`

Give GPT Luna and other authorized clients a concise end-to-end create workflow. Integrate A6 before this step.

Wire validated local publication to apply_generated_component. Own helper tool declarations, compact/full catalogs, specialist policy, setup guidance and generated schema outputs. Check capability and role against decoded commands. Deny unsupported roles. Document shared directory setup, CLI usage, stale recovery and scoped review for Codex and OpenCode. Keep the picker and ordinary tools working.

**Tests and demo**

Test stdio discovery with capability on and off, role checks, invalid request fields, old peers and schema parity. Demonstrate summary, publish, optional preflight, one explicit apply and two scoped previews. Capture the helper identity and prove tool arguments stay below 1 KiB for the miner without leaking payloads.

## A8

**Persist logical ownership for repeatable component generation** · `lowpoly-modler-yd8v.8`

Preserve generator identity across sessions and distinguish generated fields from user changes. Integrate A6 before this step.

Extend A6's marker with versioned logical bindings and bounded generator baselines in document, clone, archive and inspection paths. Use the annular recipe precedent. Define create, duplicate, import and unmanaged legacy behavior. Keep source scripts, machine paths and arbitrary metadata outside the document.

**Tests and demo**

Test round-trip, clone, undo and redo, duplicate and imported instances, missing baselines, corrupt signatures and generator version mismatch. Show two instances with independent identities and scoped ownership inspection after save and reopen. No name-based adoption.

## A9

**Plan conflict-aware regeneration by logical key** · `lowpoly-modler-yd8v.9`

Let a generator revise geometry while retaining safe user edits and references. Integrate A8 before this step.

Build a pure three-way planner for previous generated signatures, live values and desired values. Infer a bounded internal delta using native replacement checks. Preserve stable IDs, overrides, external placement and unaffected tracks. Report conflicts by key and field. Reject risky painted, bound, manually changed or externally referenced removals. Keep user-supplied deletes and arbitrary replacement commands outside the package.

**Tests and demo**

Test generator-only, manual-only, identical concurrent and divergent changes, key insertion/reordering/removal, paint, animation, changed pivots and references. Show a local preview increasing drill radius and retaining a manual cab color, then show an incompatible topology change blocked with zero document mutation.

## A10

**Apply and recover live regeneration as one undoable update** · `lowpoly-modler-yd8v.10`

Ship the second-iteration workflow for an existing managed instance. Integrate A7 and A9 before this step.

Extend the existing tool, capability, router and desktop handler to regenerate an explicit target. Bind identity and baseline to the target, reuse A9 for preview and commit, recheck drift after asynchronous planning, and advance generated baselines with the document. No-op identical runs. Document conflict resolution through ordinary edits and explicit reruns.

**Tests and demo**

Demonstrate a wider drill, shorter body and changed tracks after manual edits and a save/reopen. Verify preserved IDs, manual overrides, placement and unaffected animation, exact undo/redo including metadata, no-op history, stale conflict handling, two-instance isolation and recovery from a lost reply without duplication.

## A11

**Add a comparative authoring harness and first-build examples** · `lowpoly-modler-yd8v.11`

Measure which workflows help agents on small, procedural and articulated models. Integrate A7 before this step.

Own scripts/benchmark/ examples and a repeatable comparison runner. Use deterministic crate, miner and articulated vehicle fixtures. Include compact tools, legal native batches, local generation and the live handoff. Normalize geometry and capture quality, input/output tokens including source and repairs, bytes, calls, time to preview, latency, UI stalls, memory and undo counts. Keep cold and warm runs distinct.

**Tests and demo**

Test parity checks by deliberately altering a face, transform and color. Demonstrate a reproducible first-build comparison on the crate and miner with the same review views and report missing metrics or unsupported baselines explicitly. No dependence on local BIT files or untracked generators.

## A12

**Deliver second-iteration recipes and publish measured rollout guidance** · `lowpoly-modler-yd8v.12`

Help agents choose ordinary MCP or procedural authoring using measured results. Integrate A10 and A11 before this step.

Extend the example library and runner with repeat-edit scenarios, intentional conflicts and recovery. Ship a quickstart, host configuration and rollback guidance in the manual and docs/desktop-mcp.md. Collect native desktop evidence for Codex debug and OpenCode release, with configured helper identity, host permissions and versions recorded.

**Tests and demo**

Publish one cold and five warm runs per supported case for all three models, separating initial authoring and revision. Show matched previews, one undo, save/reopen, conflicting manual edits protected and preserved vehicle animation. Quantify token savings or report inconclusive results and keep opt-in. Mark unavailable live gates as outstanding rather than passing them.

## Verification routes

Run focused Vitest cases for changed editor and scripting behavior, including `src/scripting/editBatchTransaction.test.ts` and `src/scripting/addMesh.test.ts`. Use Node tests for the publisher and CLI, Rust tests for framing, policy and recovery, and a desktop test for real publication. Run `npm run mcp:schema:check` when schemas change and `npm run build` for integrated editor changes. Distinguish sandbox restrictions from product failures. Record the live helper executable and profile for both hosts.
