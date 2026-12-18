# Camera and animated export planning

Beads epic **lowpoly-modler-fl8** contains 23 implementation tasks. The planning record is lowpoly-modler-8c9. The approved one-pass SlugDD project combines three Terra investigations, repository checks and format research. Implementation and media production are separate work.

## Findings and design

The editor can pan off the origin. The GIF exporter keeps heading and tilt, recomputes a fit from the whole animated scene and uses a square orthographic output. Saving a camera alone cannot preserve a shot through that path. The design passes a frozen viewport or an explicit camera through the same frame evaluator used for clean preview, encoded output and agent review. A dedicated camera lane supports moving shots without adding cameras to model tracks.

## Reading order

- [Original problem](rough-idea.md) and [approved scope and proposed defaults](idea-honing.md)
- [Camera and storage investigation](research/camera.md)
- [Capture, timing and codec investigation](research/export.md)
- [Motion, MCP, role and backlog investigation](research/animation-and-mcp.md)
- [Detailed design, interfaces and verification](design/detailed-design.md)
- [Implementation plan and Beads mapping](implementation/plan.md)

## Delivery

| Priority | Beads under lowpoly-modler-fl8 | Goal |
| --- | --- | --- |
| P0 | .1–.5 | Preserve deliberate framing, support custom dimensions, preview and pilot a camera. |
| P1 | .6–.18 | Monitor output, improve GIF controls, animate cameras and extend native automation. |
| P2 | .19–.23 | Cut and batch shots and add APNG, animated WebP and video. |

Start with **lowpoly-modler-fl8.1** and **lowpoly-modler-fl8.2**. Their combined demo is an off-center rectangular shot in **lowpoly-modler-fl8.3**. Timing and palette work in .7 and .8 can proceed independently. Use `bd ready --parent lowpoly-modler-fl8` for current availability. The moving visibility and specialist tasks reuse lowpoly-modler-4m0.16 and lowpoly-modler-4m0.6 from the earlier work.

The first implementation pass should validate the vertical framing convention, monitor cost and interaction defaults using a disposable Hadal Garden project. Select runtime codecs and a video container only after packaging checks. The current baseline test run exercised existing features. The planned shot and output criteria still require implementation.
