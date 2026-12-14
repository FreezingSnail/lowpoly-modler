# Native procedural modeling handoff

Epic `lowpoly-modler-d3m` now extends the existing edit DSL and primitive API. It contains 29 current implementation tasks and 42 blocking dependencies. Nine prior runtime tasks were retired without implementation. Native commands produce ordinary editable parts. No application dependencies changed during planning.

| Feature | Tasks | Acceptance |
|---|---:|---|
| `lowpoly-modler-d3m.1` | 5 | Editable indexed meshes, UVs, preview and undo |
| `lowpoly-modler-d3m.2` | 9 | Same-batch part IDs, bounded profile math and a native primitive gallery |
| `lowpoly-modler-d3m.3` | 15 | Interpolated lofts, sampled surfaces, curved sweeps and local modifiers |

Start at the [orchestrator entry point](implementation/dispatch.md). Check live claims before assigning D02, `lowpoly-modler-d3m.2.11`, alongside the current mesh work. Beads owns progress. The [implementation checklist](implementation/plan.md) maps every active-scope task to its contract, tests and demonstration.

## Supporting material

- [Revised request](rough-idea.md) and [scope decisions](idea-honing.md)
- [Mesh baseline](research/geometry.md), [native API inventory](research/runtime.md) and [MCP integration](research/integration.md)
- [Detailed design](design/detailed-design.md) and [proposed hull example](design/detailed-design.md#acceptance-fixture)

The 1,185-byte example is a design fixture pending implementation. Verify shape parity, bounded costs, preview and editability in S07. Early shell, conform and bridge operations have explicit geometric limits. The plan preserves the current Add menu. New interactive tools and persistent generators remain separate.
