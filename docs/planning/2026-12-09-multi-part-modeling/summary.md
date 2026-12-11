# Multi-part modeling planning summary

The approved design gives temporary part selections one gizmo centered on their combined bounds, keeps persistent grouping available, and adds a solid Weld to reduce the editable face count. The camper seat is the reference case. The expected union is one closed exterior with 10 polygon faces, down from 12, with paint retained on surviving surfaces.

| Artifact | Purpose |
| --- | --- |
| [Rough idea](rough-idea.md) | Original editor workflow and camper example |
| [Requirements decisions](idea-honing.md) | Weld intent, paint expectations and shared pivot choice |
| [Selection research](research/selection-and-transforms.md) | Current selection, gizmo and grouping behavior |
| [Weld research](research/joining-and-simplification.md) | Existing geometry operations and the seat overlap |
| [Detailed design](design/detailed-design.md) | Editor behavior, topology and texture pipeline, and verification |
| [Implementation plan](implementation/plan.md) | Execution order and demos keyed to Beads epic `lowpoly-modler-adg` |
| [DSL and MCP follow-up](../modeling-fidelity/pdd/design/dsl-and-mcp.md) | Scripted shared transforms, grouping, and worker-backed Weld |

The Beads epic and its ten child issues are staged and deferred for dispatch. Selection, Group, and solid input preparation can begin independently. The solid union library remains subject to precision, provenance and offline desktop checks in `lowpoly-modler-adg.6`.
