# Adaptive lighting and performance handoff

The plan covers two epics, four lighting feature tracks and 27 GPT Luna implementation tasks with 37 blocking dependencies. The [dispatch guide](implementation/dispatch.md) lists shared files and commands for live status. The table records a snapshot from the planning review. Check Beads before assigning work.

| Epic | Scope | Status at review |
|---|---|---|
| lowpoly-modler-krs | 18 tasks for adaptive grain, movable lights, UI, storage and MCP | D01, P01 and P02 in progress. L01 ready. |
| lowpoly-modler-5sr | 9 tasks for viewport and inspector performance | Epic and all nine tasks closed during planning. |

Coordinate L01 with D01 so the comparison fixture records the original shader before the point-light correction. Use one writer per shared file. The separate editor hang is tracked under lowpoly-modler-5qb.

- [Original request](rough-idea.md) and [scope decisions](idea-honing.md)
- [Rendering findings](research/rendering.md) and [editor and protocol findings](research/editor-and-protocol.md)
- [Performance review and runnable probes](research/performance.md)
- [Detailed design and diagrams](design/detailed-design.md)
- [Implementation checklist, tests and demonstrations](implementation/plan.md)
- [Worker dispatch and integration gates](implementation/dispatch.md)

The core design uses one surface grain for painted and solid geometry and blends two fixed scales during zoom. Lighting previews change uniforms and commit one history item on release. Existing projects keep legacy shading, apart from correcting point-light coordinates. The proposed new-project Balanced preset needs the D01/D04/P05 comparison, including a look at the ship if available. Keep existing appearance as a control. The earlier ship is optional in CI.

The performance review identified unnecessary render-key work, full-scene preview replacements, repeated group-map construction and outline lookups. Separate implementation reports for F03 and F06 record a drop from 836 replaced objects to eight for a texture preview and from 836 group-index builds to one for an intersection query. These counts measure CPU work on the recovered ship. Desktop frame rates require a separate measurement.
