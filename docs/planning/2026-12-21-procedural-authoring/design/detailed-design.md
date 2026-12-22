# Local procedural authoring with native transactions

## Overview

A TypeScript generator runs locally and emits existing Modler commands. The agent passes a short artifact receipt to MCP. A live preflight checks the open scene. One explicit apply creates editable parts in one revision. A later generator run can update the same instance while protecting user edits. This design supersedes the archive transport in the [first proposal](../../2026-12-21-procedural-component-handoff.md) for this backlog.

## Detailed requirements

- Deliver a working offline example first. Expose typed group, mesh, transform, color and repeated construction helpers. Ordinary TypeScript handles loops and math. Execute source only in the caller's workspace. Generated output is data.
- Preserve named hierarchy, local transforms, pivots, ordered loops and face colors. Provide local counts, bounds and actionable diagnostics. Use the existing headless editor for inspection and optional native archive export.
- Support static nested groups and solid geometry first. Existing animation on an unchanged target must survive. Reject unsupported generated textures, material references, clips, arbitrary scripts, external references and unknown fields. Continue supporting ordinary MCP and manual file insertion.
- Keep preflight read-only. Commit all changes in one undoable action or leave the scene untouched. Require current generation, revision, session and write authority. No automatic replay after a lost acknowledgement.
- Support a second iteration with stable keys, durable ownership and explicit conflict handling. Exclude parameter UI, an embedded scripting runtime, cloud transport, unrestricted project replacement and a persistent generator library from this epic.

## Architecture overview

```mermaid
flowchart LR
  TS[Local TypeScript] --> SDK[Native command builder]
  SDK --> Local[Headless editor checks]
  Local --> Stage[Private artifact store]
  Stage --> Helper[MCP helper]
  Helper --> Router[Scene router]
  Router --> Worker[Bounded decode and plan]
  Worker --> Editor[EditorSession]
  Editor --> Review[Scoped previews and ordinary edits]
```

### Component relationships

```mermaid
flowchart TD
  Compiler --> Contract[Versioned command package]
  Contract --> Publisher
  Contract --> Validator[Native validation]
  Publisher --> Resolver[Helper receipt resolver]
  Resolver --> Policy[Role and command checks]
  Policy --> Dispatch[Grant and revision checks]
  Dispatch --> Validator
  Validator --> Planner[Existing addressed transaction planner]
  Ownership[Prior generation record] --> Planner
  Planner --> Preflight[Discarded candidate and report]
  Planner --> Commit[One session apply]
```

## Components and interfaces

### Local builder

Use a small module under `src/scripting/` with examples and a runner in `scripts/headless/`. The agent invokes its own script through Node and tsx. Provide a stable interface for a model key, instance key, generator version, group and part keys, explicit parent-local transforms and indexed mesh loops. No scene globals. Compile in deterministic parent-first order. Map each diagnostic back to a logical key and native command path. Include geometry-only examples of rounded armor, tread repetition and a helical bit. Avoid a new modeling language.

### Command package and ceilings

These are proposed engineering defaults. Measure them in the integration work. Treat smaller inherited limits as binding unless the specific exception below applies.

| Field | Contract |
| --- | --- |
| Format | Version 1 UTF-8 JSON with model key, instance key, generator version, logical key to node ID table, root group ID and native v1 chunks. No executable fields or paths. |
| Identity | Use explicit deterministic IDs scoped by instance. Validate unique keys, collision-free IDs including derived mesh IDs and native length limits. Never silently suffix a conflicting instance. |
| Geometry | Initial allowlist covers create-group, add-mesh in creation mode and native pivot operations on newly created nodes. Primitive helpers can lower to mesh. Exactly one root. Only internal parent references, except the caller-selected existing parent of the root. |
| Placement | Caller passes optional parent group and translation on create. Defaults are scene root and zero. Translate the generated root in parent space, +Y up, +Z forward, meters. Report world bounds using ancestors. Preserve placement on regenerate. |
| Cost | Reuse four chunks of up to 64 commands, per-mesh checks, 512 generated parts and 32,768 aggregate work units. Proposed generated-only face ceiling is 12,288. Count corners and all work across chunks and bound the candidate against project and history limits. Validate before constructing geometry. |
| Transfer | One zlib stream, at most 320 KiB compressed and 4 MiB decoded. Bound output during inflation and reject trailing data. The complete base64-wrapped native request must fit 512 KiB. No automatic splitting. |
| Receipt | Random 128-bit artifact ID as 32 lowercase hex digits, SHA-256 of the exact compressed bytes, length, counts, root ID, format and expiry. Stable instance identity is independent of this temporary ID. |

Pin generation and revision in the request. Bind the validated package to that request when constructing the native transaction. The package cannot supply authority, limits or an unchecked base revision. Keep the generated profile an internal planner option after validation, inaccessible through ordinary `apply_edits`. Use the same code for local and live checks. The ordinary 8,192-face ceiling and existing schemas stay in place.

### Publisher and transport

Use a private owner-controlled staging directory configured at startup on both sides. Make publication atomic and non-overwriting. Resolve only strict receipt IDs relative to the opened directory. Check ownership, regular-file type, link count, size, digest and expiry on securely opened data. Use a proposed 30-minute TTL and remove only expired artifacts owned by the publisher. No model-selected paths. Forward the verified bytes. Avoid logging source, payloads or paths. Disable the new capability when setup is unavailable.

Proposed MCP tool `apply_generated_component` takes `mode` (preflight or apply), `operation` (create initially, regenerate later), `artifactId`, `digest`, `generation`, `baseRevision` and creation placement or a regeneration target. Require explicit mode and operation. Reject extraneous fields. Return bounded counts, root ID, bounds, revision, generation, warnings and issue paths. Resolve descendants through existing scoped inspection.

The helper bounds and inspects decoded commands before role checks. Pass the compressed data over a negotiated native action, with preflight and mutation classified separately end to end. Enforce write ownership at dispatch and again at commit. Deny unsupported specialist roles by default. Keep legacy peers on existing tools. Both catalogs must accurately report availability. Scope initial integration to opted-in standalone clients.

### Data flow and publication

```mermaid
sequenceDiagram
  participant A as Agent
  participant H as Helper
  participant D as Desktop
  participant S as EditorSession
  A->>H: Receipt plus pins and mode
  H->>H: Verify bytes, policy and frame bound
  H->>D: One classified request
  D->>D: Decode, validate and plan on isolated state
  alt Preflight or conflict
    D-->>H: Report without publication
  else Explicit apply
    D->>S: Recheck pins, grant, busy state and deadline
    S->>S: Apply candidate once
    S-->>H: Root, revision and counts
  end
  H-->>A: Compact result
```

Use the current addressed chunk planner, preflight and history implementation. Keep expensive decoding and geometry work off the UI thread where necessary. Honor cancellation and the existing timeout. Compare the current document identity, generation, revision, active edit, grant, ownership lease and deadline immediately before publication. Preflight reserves no IDs or writes. Apply revalidates the target independently.

## Data models

**Creation.** Reserve one stable root per requested instance. Create only within that hierarchy. Keep generator keys independent from labels and order. Record a bounded package fingerprint and instance identity on the root for recovery. A duplicate create must produce an explicit existing-instance result without changing history. A second copy requires a distinct instance key.

**Regeneration.** Extend versioned ownership metadata with logical-key bindings and per-field signatures of the last successfully generated state. Persist through clone, undo, redo, save and reopen. Treat absent or inconsistent baselines as unmanaged. Do not infer ownership by name. Duplicating or importing a managed hierarchy must clear ownership or mint an isolated identity. Provide a scoped inspection of ownership and conflict status. Store no source or staging location in the scene.

**Merge.** Compare previous generated signatures, current live values and desired output by logical key and field. Keep manual-only changes, accept matching changes and apply generator-only changes. For incompatible simultaneous changes report the key, field and reason and abort the whole update. Advance the baseline to desired generator state after commit, keeping manual overrides distinguishable. An identical rerun creates no history. Keep stable node IDs, sibling order where possible, user placement and unaffected animation. Validate native mesh replacement eligibility. Reject unsafe topology changes involving paint, bindings, face references or authored pivots. Reject removal of edited, referenced or externally parented children. Never delete unrelated nodes. The regeneration API accepts desired geometry, never arbitrary delete or replace commands. Derive the vetted delta inside the editor and charge it against the same budgets.

## Error handling

- Missing staging, incompatible peer, expiration, digest mismatch, malformed payload or over-limit data fail before publication. Report the relevant size or field without exposing content.
- Unsupported commands, duplicate keys, invalid loops, cycles, ID collisions and conflicts return bounded logical-key and native-path diagnostics. Preserve underlying editor error codes when available.
- Stale generation, revision, ownership loss, user edit or cancellation invalidates the candidate. A fresh inspection and explicit new decision are required.
- A lost apply reply is `edit-outcome-unknown`. Require a fresh summary and inspect the stable instance root and fingerprint. A pending preflight never clears an unknown-write barrier. A late timeout cannot poison the next attachment. Never resubmit automatically.

## Testing strategy

Start each increment with a failing test and finish with its observable demo. Use [transaction tests](../../../../src/scripting/editBatchTransaction.test.ts), [generated mesh tests](../../../../src/scripting/addMesh.test.ts), archive round trips, CLI fixtures, Rust socket pairs, stdio, desktop integration and the existing schema checks. Exercise malformed data, exact and over-limit inputs, a failed last command, revocation during planning, lost replies and undo fidelity. Validate both preflight and apply on equivalent pins. Live evidence requires real configured helper binaries and a running desktop. Keep unavailable checks explicit.

Compare ordinary MCP, local generation and the combined path on a crate, miner and articulated vehicle. Separate initial authoring from a second change. Match visual inspection and output quality. Include script tokens, repair attempts, time to first useful preview, actual host tokens where available, bytes, calls, latency, memory, UI stalls and history entries. Record one cold and five warm trials per supported case. Separate local-only timing from live timing. Report the strongest existing baseline, including compact tools and chunking. Demonstrate lower model-facing costs for miner-scale work and intact edits on the second iteration before recommending rollout. Keep the workflow opt-in if evidence is inconclusive.

## Appendices

### Technology choices

Use the repository's TypeScript editor, Node/tsx, existing native DSL, bounded zlib encoding and Rust MCP transport. Reuse existing validators and approved libraries. The SDK should work even when no socket is accessible.

### Research findings

[Native commands](../research/native-commands.md) documents the miner measurements and the rejection in the current planner. [Live workflow](../research/live-workflow.md) identifies integration boundaries and related shipped Beads.

### Alternative approaches

The manual archive picker remains useful for existing assets. Direct raw geometry in model messages adds payload cost. Separate ordinary applies are a useful baseline but split history and can leave a partial build. A general in-app script evaluator would add a runtime and a second execution boundary. Revisit multi-frame transfer only with evidence from larger models.
