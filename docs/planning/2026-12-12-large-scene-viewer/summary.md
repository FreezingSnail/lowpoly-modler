# Large-scene viewer planning summary

The Lowpoly Modler viewport stops perspective wheel zoom at 200 units and caps orthographic half-height at 200. On the reproduced 10,000-unit scene, framing exceeded those limits and moved the geometry beyond the clip planes. The next outward scroll jumped back to the wheel limit. The design makes zoom and clipping adapt to cached visible scene bounds, fits the current viewport aspect, and adds a Frame Scene action that preserves selection.

## Planning artifacts

- [Original brief](rough-idea.md)
- [Requirements discussion](idea-honing.md)
- [Camera research and reproduction](research/camera-and-framing.md)
- [Scene performance investigation](research/scene-scale-and-performance.md)
- [Detailed design](design/detailed-design.md)
- [Implementation plan](implementation/plan.md)

## Implementation sequence

1. Release the camera fix through the existing framing and wheel controls.
2. Add Frame Scene and verify existing selection and import framing.
3. Verify desktop camera apply and restore beyond the old cap.
4. Measure compact scenes at 100, 1,000, and 5,000 parts and deliver a targeted improvement against the measured bottleneck.

The 10,000-unit scene is the first camera acceptance target. The 41 existing camera, viewport, and scripting framing tests passed during research. Dense-scene timing targets and the first optimization depend on the profiling baseline. The first implementation increment can start with the camera reproduction and verification at landscape and portrait aspect ratios.

Planning uses `docs/planning` because the sandbox blocked creation under `.agents`. The planning Bead is `lowpoly-modler-dxm` and the implementation Bead is `lowpoly-modler-4yi`.
