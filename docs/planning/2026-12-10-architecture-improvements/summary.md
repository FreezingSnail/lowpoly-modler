# Architecture improvements planning summary

The plan keeps `ProjectDocument` and `EditorSession` at the center of the editor. It adds atomic desktop saves and saved-state tracking, gives project replacement one owner, shares lock rules across edit paths, reuses viewport resources on transforms, and derives MCP discovery metadata from the TypeScript edit contract.

## Artifacts

- [Initial scope](rough-idea.md)
- [User directions](idea-honing.md)
- [Research summary and source notes](research/README.md)
- [Detailed design](design/detailed-design.md)
- [Implementation plan and Beads issue map](implementation/plan.md)

## Implementation order

Epic `lowpoly-modler-7iz` contains eight implementation increments. Atomic saves, project replacement, shared deletion rules, viewport transforms, and initial MCP schema generation can start independently. Dirty-project protection follows atomic saves and project replacement. Broader lock coverage follows delete, and full schema generation follows the initial command family.

The filed increments use the design's proposed defaults for dirty Open and New, browser download initiation, and shared lock protection. Project replacement and external paint work are related to `lowpoly-modler-61z`.

The planning baseline passed 225 tests across eleven focused suites. Packaged overwrite behavior and viewport frame timing and retained paint memory are implementation acceptance checks.
