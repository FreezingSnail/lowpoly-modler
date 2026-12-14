# Requirements discussion

The project brief was confirmed on December 12, 2026. The sandbox denied writes under `.agents/`, so the project uses the repository's existing `docs/planning/` directory.

The first pass started with preliminary research at the user's direction. It traced camera range, framing, clipping, and likely performance costs as part count grows.

The current camera reproduced a wheel-zoom limit at 200 units, clipping after framing a 10,000-unit-wide scene, and horizontal cropping in a narrow viewport. The performance investigation identified code paths to measure on large scenes. [Camera and framing](research/camera-and-framing.md) · [Scene scale and performance](research/scene-scale-and-performance.md)

## Requirements clarification

The user chose to clarify requirements before design.

### Target scene size

What is one representative large scene you want to fit in the viewer? A project name, an approximate world span, or a description of the scene is enough. The 10,000-unit research fixture is available as a starting point if there is no specific target.

The user replied “good enough.” This establishes the 10,000-unit span as the first camera acceptance target. The design proposes the interaction and performance details for review.

The user approved writing the implementation plan after reviewing the scope for adaptive zoom and clipping, Frame Scene, and profiling at 100, 1,000, and 5,000 parts.
