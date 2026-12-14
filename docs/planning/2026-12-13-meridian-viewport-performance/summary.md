# Meridian viewport performance

Epic `lowpoly-modler-l5j` covers four viewport improvements. Start with `lowpoly-modler-l5j.1`, which replaces per-face draw groups with adjacent material runs. Its 34,814 to 1,827 group target comes from a CPU-side count. The WebGL comparison will establish the effect on frame times.

GPU instancing (`.2`) depends on the coalesced baseline. Texture sharing (`.3`) and animated ancestor reuse (`.4`) are independently actionable. The design preserves per-face editing, linked-copy identity, rest-space lighting and animation. Hardware timing budgets remain open until the viewport measurements establish a reference.

## Artifacts

- [Original request](rough-idea.md) and [scope decision](idea-honing.md)
- [Evidence and reproduction protocol](research/viewport.md) and [1,592-part benchmark colony](research/meridian-colony.lowpoly)
- [Detailed design](design/detailed-design.md)
- [Implementation sequence and demos](implementation/plan.md)

Use `bd show lowpoly-modler-l5j.1` for the first implementation contract. Beads holds the authoritative work status.
