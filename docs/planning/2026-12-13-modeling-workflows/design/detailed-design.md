# Modeling workflow contracts

## Overview

Five independent delivery areas cover group editing, desktop MCP reliability, radial modeling, texture authoring and modular construction. The [implementation plan](../implementation/plan.md) defines acceptance by Bead. Use the [session evidence](../research/session.md) for reproduction.

## Common edit path

```mermaid
flowchart LR
  UI[Editor action] --> Plan[Shared planner]
  MCP[Revision-pinned request] --> Schema[Generated contract]
  Schema --> Plan
  Plan --> Read[Cost or impact report]
  Plan --> Work[Detached working document]
  Work --> Validate[Recheck generation and revision]
  Validate --> Commit[One session edit]
  Commit --> Refresh[History, selection and viewport]
```

Use the established [editor session](../../../../src/editor/session.ts), [edit policy](../../../../src/editor/editPolicy.ts) and [scene math](../../../../src/scene/sceneMath.ts). Build operations against a consistent snapshot. Preserve exact IDs, references and transforms for unaffected nodes. Busy, stale, unsupported and invalid operations return actionable errors without partial edits. Confirm the current document identity before publishing asynchronous work. A repeated request against an old pin must never apply again.

For every changed MCP surface, update declarations, validation, TypeScript planners, generated schema, Rust discovery and transport bindings as applicable. Include a public-tool example, a malformed request and compatibility coverage. Retain existing calls and defaults. Check editor actions through normal selection and undo paths.

## Hierarchy and animation

Use an explicit empty-only group operation by default. Preview descendant and dependency impacts before a recursive removal. Reuse subtree collection and cleanup. Support animated hierarchy moves by converting the moved root from old-parent space into new-parent space. Under a static positive uniform-scale frame conversion, preserve local pivots, quaternion continuity and implicit scale. Validate world poses across time. Preserve descendant-local keys. Reject unsupported conversions before changing parentage. Keep view visibility distinct from authored edits.

## MCP, checkpoints and delivery

Use one planner for preflight and commit. A dry run reports costs, limits and unavailable estimates. Multi-chunk transactions share a working document, revision and aggregate accounting, with addresses unique across chunks. Bound bytes, total work, timeout and pending state. Keep command paths meaningful by including the chunk index. Retain existing single-batch semantics. The desktop save flow owns destination selection and handles large payloads locally. Checkpoints use named session snapshots with bounded retention and generation-scoped IDs, restoring as undoable edits while the active save baseline stays authoritative.

## Radial assembly data

Persist versioned, declarative generator parameters, owned IDs, stable slot correspondence and a drift signature in opt-in project records. The resolved ordinary geometry is the source for display and downstream assets. Validate backward compatibility, clone, serialization, undo and redo. Planning compares the proposed layout with existing slot ownership before allocating geometry. Surviving slots retain overrides and references. Removed slots with dependent authored edits require explicit resolution. Baking drops recipe ownership while preserving the resolved model. The first persistent family is an annular assembly with districts and spoke attachments.

```mermaid
flowchart LR
  Params[Validated profile and layout] --> Mesh[Annular builder]
  Params --> Slots[Stable radial placements]
  Slots --> Fit[Spoke endpoint fitting]
  Mesh --> Diff[Ownership and cost check]
  Fit --> Diff
  Overrides[Paint and material overrides] --> Diff
  Diff --> Preview[Preview or conflict details]
  Preview --> Apply[Commit resolved geometry]
```

## Detail and paint

Seeded presets use deterministic iteration and bounded surface selection. Report rejected placements and keep clearances explicit. Per-copy paint is keyed by source identity, retained through refresh and detached as ordinary paint on make-unique. Retain existing appearance precedence for mapped surfaces. Packing is an explicit editable operation using the sheet planner. GPU backing reuse belongs to the separate performance epic. Protect linked ownership and external consumers when repacking.

## Modular assembly

Compose socket frames in world space, solve for the moving root, then convert through its parent frame. A fit preview reports angular, position and clearance differences. Reject unrepresentable transforms. Connectivity diagnostics use candidate bounds followed by contact checks. Indicate tolerance, scope, frame, anchor assumptions and search truncation so moving or intentionally free objects can be reviewed in context.

## Verification and handoff

Start each increment with a small failing regression. Use normal editor and public MCP entry points for demonstrations. Run affected Vitest suites and typecheck, plus `npm run mcp:schema:check` for public schema changes, relevant Rust tests for transport changes, and a desktop interaction test for UI work. Check archive round trips where state persists. Run the build for integrated changes. Match before and after scenes for visual and animation comparisons. Attach results to the owning Bead.
