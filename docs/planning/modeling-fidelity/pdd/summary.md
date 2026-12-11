# Modeling fidelity planning summary

The first release includes trapezoid editing, higher-resolution round primitives, smooth shading, cuts, and bevels. Users can set an edge length about its center, pick 8, 16, or 32 segments at creation, and smooth selected faces while retaining sharp creases and rims. Cut Face supports one planar quad on either a closed mesh or a two-sided flat panel. Bevel Edge supports one convex edge on a closed part. The topology tools preserve affine paint mappings and explain when they cannot preserve a source face's paint.

| Artifact | What it covers |
| --- | --- |
| [Starting brief](rough-idea.md) | User examples and the initial fidelity review |
| [Requirements](idea-honing.md) | First-release scope, recommended boundaries, and workflows |
| [Geometry and paint research](research/geometry-and-paint.md) | Topology, triangulation, UV constraints, and atomic edits |
| [Rendering and archive research](research/rendering-and-archive.md) | Normal handling, two-sided materials, archive compatibility, and primitive creation |
| [Detailed design](design/detailed-design.md) | Interaction, geometry contracts, paint, rendering, failures, and release tests |
| [Implementation plan](implementation/plan.md) | Five Beads issues with dependencies, test-first goals, and demos |
| [DSL and MCP follow-up](design/dsl-and-mcp.md) | Topology inspection and automation for delivered geometry and multi-part tools |

Beads epic `lowpoly-modler-b0w` owns delivery. Edge Length and round primitive resolution can begin independently. Smoothing follows those increments and adds selective archive version 4 support. Cut Face uses the persisted sidedness and shared UV rules. Bevel Edge reuses the selected edge and cut infrastructure. The release is demonstrated with a painted trapezoid, a smooth tube, a two-sided cut sign, a cut-and-pulled box side, and a painted rounded edge.

Multi-face loop cuts, connected-edge bevels, and non-affine paint remapping are candidates for later refinement. The five workflows and archive changes are planned. Browser and GLB acceptance remain part of implementation.

During planning, TypeScript checking and all 1,289 tests outside the bridge suites passed. The two bridge suites require a loopback listener. In this sandbox their 32 tests stopped at `listen EPERM` on `127.0.0.1`.
