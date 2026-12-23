# Rig inventory and fitting decisions

## Scope and reuse

[The motion table](../../2026-12-22-beginner-workspace/design/prop-bones.md) defines the part-level behavior. The [catalog test](../../../../src/editor/propCatalog.test.ts) pins the current 40 IDs. These disjoint sets own the baseline. Each set adds a working calibrated hierarchy and its regression cases.

| Step | Count | Catalog IDs |
| --- | --- | --- |
| R1 | 4 | `left-support-hand`, `wheel`, `hinge`, `crate` |
| R3 | 8 | `right-grip-hand`, `open-hand`, `fist`, `forearm`, `torso`, `helmet`, `boot`, `backpack` |
| R4 | 11 | `handle`, `cart-chassis`, `axle`, `seat`, `bolt`, `headlamp`, `gear`, `pipe-elbow`, `vent`, `thruster`, `control-lever` |
| R5 | 12 | `radio-case`, `tuning-knob`, `antenna`, `speaker-grille`, `push-button`, `dial`, `shop-wall`, `window`, `door`, `awning`, `hanging-sign`, `planter` |
| R6 | 5 | `stool`, `rock`, `tree`, `barrel`, `fence-segment` |

Configured wheels are variants of `wheel`. R9 adds separate detailed hand variants only after confirming the actual Medusa source, group IDs, scale and permission to include the asset. The [original inventory review](../../2026-12-22-beginner-workspace/research/editor.md) describes a separate Manta study. It is insufficient evidence of the requested asset.

## Evidence and proposed integration

```mermaid
flowchart LR
  Assets["Authored pivots"] --> Plan["Rigid hierarchy plan"]
  Fit["Auto Bone fit"] --> Plan
  Plan --> Local["Convert to parent space"]
  Local --> Rest{"Rest and ownership checks"}
  Rest -->|Pass| Candidate["Native project candidate"]
  Rest -->|Fail| Report["Explain and keep baseline"]
  Candidate --> Add["Insert a library copy"]
  Candidate --> Existing["Apply to selected nodes"]
  Add --> View["Rig display and picking"]
  Existing --> View
```

* [Catalog assets](../../../../src/editor/propCatalogAssets.ts) currently place pieces under a common group with optional empty socket groups. The [grip and support hands](../../../../src/editor/propCatalogB3.ts) have three segments per curled digit. The open hand has one piece per non-thumb finger. The [configured wheel](../../../../src/editor/configurableWheel.ts) already uses the axle axis. Check the [radio and storefront](../../../../src/editor/propCatalogC4.ts), [mechanical and character](../../../../src/editor/propCatalogD3.ts) and [stool template](../../../../src/editor/projectTemplates.ts) against real mesh seams. Keep the project starter separate from its catalog use.
* [Rig display](../../../../src/viewport/rigDisplayModel.ts) derives control joints from existing non-socket groups, eligible animation targets and declared controls. Coincident parent and child pivots retain identity but lose the line between them. Make existing meaningful roots reusable before remapping. Never fake a zero-length bone to populate the tree.
* [Insertion](../../../../src/editor/propInsert.ts) already collapses a sole marked root under specific conditions. [Remapping](../../../../src/editor/componentInsert.ts) supplies fresh IDs. Check the wrapper for direct parts and independent semantics. Reuse the resulting root from the planner instead of trusting array order or duplicate display names. Preserve existing documents on load.
* [Rig edits](../../../../src/editor/rigEdits.ts) and [scene math](../../../../src/scene/sceneMath.ts) handle pivot compensation, reparenting, shear and invertibility. Compose immutable candidate documents first. Test parent changes by comparing world matrices for every affected owner and socket. Restore snapshots through [EditorSession](../../../../src/editor/session.ts).
* [Prop capture](../../../../src/editor/propFragment.ts) keeps selected descendants and required ancestor transforms. It removes clips and the project-level Shared Rig. [Prop packs](../../../../src/storage/propPacks.ts) must preserve local native groups without importing foreign project state. Test full and partial captures, including a branch whose parent has a nonzero pivot.

## Distinguishing geometry from control placement

For a four-piece tail, use four movable owners at the starts of four spans. The fifth endpoint defines the last span and has no independent moving geometry. Give its handle to the final owner. A fin follows its chosen segment as a whole. Rotate the second control and compare all descendant samples to the expected rigid transform. Confirm the first segment, unrelated prop and other scene branches retain their baseline transforms.

An unsplit continuous mesh cannot flex just because a skeleton guide is visible. Test the difference between a whole-body root and an empty native chain before promising motion. Splitting geometry, weight painting, deformable skinning and automatic recognition of a branched humanoid are separate research questions. The initial tool uses manual corrections for ambiguous paths.

## Approved detailed hands

The user identified and authorized the hand assemblies in `railgun test.lowpoly` under `Manta / mock-hands`. The two ancestors and the hand roots had identity transforms. The extraction retains native units, the original face colors, all mesh vertices and the left glove’s nested finger controls. The library creates additional digit pivots at the proximal vertex rings and positions the wrist pivots at the palm seams.

| Variant | Source root | Parts | Vertices |
| --- | --- | --- | --- |
| Detailed right grip | hand-R | 8 | 392 |
| Detailed left support | hand-L | 11 | 584 |

[Rest pose checks](../../../../src/editor/detailedHands.test.ts) compare every hand mesh and world matrix. [Socket checks](../../../../src/viewport/propPlacementSockets.test.ts) verify placement at a compatible handle. The socket solver preserves scale. The original 0.04 m grip and the catalog handle’s 0.13 m span differ, so inspect physical clearance and adjust the handle size for a close fit.
