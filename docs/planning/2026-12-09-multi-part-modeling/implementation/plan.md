# Multi-part modeling implementation plan

Beads epic `lowpoly-modler-adg` holds the implementation work, acceptance criteria, and dependencies. [Detailed design](../design/detailed-design.md)

## Execution order

Selection, Group, and Weld input preparation have independent entry points. Selection precedes Move, which precedes Rotate and Resize. Group and the completed geometry and paint pipeline converge at the Weld action. Coordinate the App and viewport edits when implementing the selection and Group work concurrently.

| Bead | Increment and verification demo | Requires |
| --- | --- | --- |
| `lowpoly-modler-adg.1` | Shift-select from the Object viewport and Parts list. Show that removing an earlier selected part updates its highlight while the primary stays selected. | Existing picking and selection |
| `lowpoly-modler-adg.2` | Move all selected parts with one gizmo and one history entry. Demonstrate equal world translation across different parents, then undo and cancel. | `.1` |
| `lowpoly-modler-adg.3` | Rotate and resize around the combined bounds center. Demonstrate snapping and atomic rejection when a selected part would require shear. | `.2` |
| `lowpoly-modler-adg.4` | Surface the existing Group command by the selection count. Demonstrate creating, revealing, and editing a group after selecting parts in a long list. | Existing Group action |
| `lowpoly-modler-adg.5` | Prepare closed solid operands in destination coordinates with source triangle provenance. Demonstrate valid seat and mirrored inputs and actionable failure for invalid solids. | Existing mesh and transform helpers |
| `lowpoly-modler-adg.6` | Run a local union worker on prepared solids. Demonstrate the closed camper exterior, attributable intersection fragments, and offline browser and packaged desktop loading. | `.5` |
| `lowpoly-modler-adg.7` | Reconstruct editable polygons from the union. Demonstrate 10 exterior polygons with the expected seat silhouette and volume. | `.6` |
| `lowpoly-modler-adg.8` | Retain compatible source face colors and UVs. Demonstrate exact paint probes and identify surviving regions that need baking. | `.7` |
| `lowpoly-modler-adg.9` | Bake mixed surviving paint onto simplified faces. Demonstrate the painted seat seam and untouched neighboring texture pixels, and exercise overflow. | `.8` |
| `lowpoly-modler-adg.10` | Wire Weld into the Parts selection actions and commit one edit. Demonstrate Shape and Paint follow-up, undo and redo, save and reopen, GLB export, and cancellation or stale worker handling. | `.4`, `.9` |

The final editor checkpoint uses the seat fixture and the real browser and desktop entry points, with `npm test` and `npm run build`. Verify the geometry dependency before adoption by checking source attribution at cuts, precision on the fixture, and offline desktop loading. [Verification strategy](../design/detailed-design.md#testing-strategy)
