# Normal maps planning handoff

Beads epic **lowpoly-modler-7t3** contains ten implementation tasks. Planning is complete. Implementation has not started.

## Scope

Give lit surfaces fine relief without adding triangles. Users can import a normal PNG, paint independent grayscale height or seed editable height from existing paint. Projects without maps open normally. Use synthetic fixtures and leave existing examples alone.

## Documents

- [Brief](rough-idea.md) and [requirements discussion](idea-honing.md)
- [Document and paint research](research/document-and-paint.md)
- [Lighting and performance research](research/rendering-and-lighting.md)
- [GLB and Godot research](research/glb-and-godot.md)
- [MCP and workflow research](research/mcp-and-workflow.md)
- [Detailed design and alternatives](design/detailed-design.md)
- [Implementation checklist, dependencies, tests and demos](implementation/plan.md)

## Suggested sequence

Begin with `lowpoly-modler-7t3.1` when implementation is authorized. Demonstrate a normal PNG under moving light and through a native save and reopen. Then add controls and height painting. Parallel work can cover generation, preservation during editing and GLB export. Finish MCP authoring, reverse import and Godot lighting verification before profiling delivery.

## Defaults to review

One optional source per page, matching dimensions, one-time generation from color, explicit replacement and a separate continuously lit preview are design recommendations. Validate the tangent convention and cost early. The proposed MCP scope uses bounded edits with editor-side PNG loading. Godot behavior was researched from source and documentation. Rendering in Godot remains an implementation acceptance check.
