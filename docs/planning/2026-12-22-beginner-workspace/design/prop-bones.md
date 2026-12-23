# Built-in bones for the prop library

**Design proposal · `lowpoly-modler-hlgz` · [Desktop usability review](desktop-usability.md)**

The user wants bones included with every prop. A first-time author should be able to add a hand, choose **Animate**, select **Little finger**, rotate it and set a key without opening Rig setup. The same route should let someone spin a wheel, swing a door or move a rock.

## Author experience

1. The prop card describes its motion in plain language, for example **Wrist and fingers**, **Spins at hub** or **Moves as one**. Keep the actual model preview visible.
2. Adding a prop selects the whole object in Build. Its bones are already present. In Animate, open Pose with that prop selected and expose its controls in the Rig tree. Preserve the user's Bones visibility preference. The tree must work even when guides are hidden.
3. Group controls by name. Show the wrist and five digits first, with segment controls available on expansion. Picking a joint highlights the geometry it drives and the matching track. Keep names, axes and instructions in the Inspector. No words on the model.
4. Provide a pose reset for a selected branch with clear scope. Preview before keying. Follow the existing Auto Key and staged-pose rules. Reset must never delete an entire track. Changing targets, orbiting and showing bones must never create keys.

## What counts as a usable bone

Use [Modler's rigid animation hierarchy](../../../../src/editor/rigEdits.ts). Every prop gets a **named, keyable root** with a deliberate pivot. A rigid prop needs one obvious control that moves the entire object. For a lone root, offer a short selectable bone handle along the intended axis, drawn only as a guide. Avoid adding a second coincident group to create a line. Articulated props also get joints at the real moving seams. Each control owns a meaningful set of parts. Decorative pieces follow their owner.

The current [rig display](../../../../src/viewport/rigDisplayModel.ts) derives joints from pivot groups and other authored targets. Attachment sockets are excluded from ordinary group joints. Keep a grip socket with the palm and wheel mounts with the axle. An attachment point remains available for fitting and must never substitute for a missing pose control.

Example for a curled hand

```text
Wrist                    moves palm, cuff and all digits
├─ Thumb                 moves both thumb pieces
│  └─ Thumb tip
├─ Index finger          same pattern for middle and ring
├─ Middle finger
├─ Ring finger
└─ Little finger
   └─ Little knuckle
      └─ Little tip
```

Rotate the little knuckle and the tip should follow, with no movement of the palm or other fingers. The current open hand has one solid piece per finger. Give each a base joint. Bending the middle of a solid finger would require additional geometry. Preserve the distinct left support and right grip poses and verify their fit on the existing handle. Apply the same interaction to the detailed Medusa variants once their actual source is identified.

## Catalog coverage

Each row specifies a proposed control and a motion to inspect. Root motion is implicit on rows with child controls. The scope follows the [catalog inventory](../../../../src/editor/propCatalog.test.ts) and the existing [starter](../../../../src/editor/propCatalog.ts), [hands and transport](../../../../src/editor/propCatalogB3.ts), [electronics and storefront](../../../../src/editor/propCatalogC4.ts) and [character, mechanical and environment](../../../../src/editor/propCatalogD3.ts) geometry.

| Catalog ID | Proposed bone behavior | Motion check |
| --- | --- | --- |
| `right-grip-hand` | Wrist, four segmented fingers and two thumb controls | Curl one finger around the bar. |
| `left-support-hand` | Wrist and mirrored digit chains | Lift one fingertip with the palm fixed. |
| `open-hand` | Wrist, four finger bases and two thumb controls | Spread fingers independently. |
| `fist` | Wrist and thumb | Turn the fist and adjust the thumb separately. |
| `forearm` | Elbow root and wrist | Roll the wrist without twisting the sleeve. |
| `torso` | Waist and independent shoulders | Raise one shoulder with belt fixed. |
| `helmet` | Neck root and visor hinge | Lift visor clear of shell. |
| `boot` | Ankle root | Tilt sole, toe and upper together. |
| `backpack` | Back mount and flap hinge | Open lid with straps fixed. |
| `wheel` | Hub on the axle axis | Spin tire and rim without wobble, including configured wheels. |
| `axle` | Shaft center | Roll both caps with the shaft. |
| `cart-chassis` | Deck with front and rear axle controls | Turn one axle without moving the rails. |
| `handle` | Grip center | Rotate bar and end grips together. |
| `headlamp` | Bracket and lamp tilt | Aim housing and lens together. |
| `bolt` | Shaft axis | Turn the fastener about its centerline. |
| `gear` | Bore axis | Spin teeth and hub concentrically. |
| `pipe-elbow` | Inlet mount | Turn the outlet about the inlet. |
| `vent` | Frame with one tilt pivot per slat | Tilt a slat without displacing the frame. |
| `thruster` | Casing and nozzle | Tilt nozzle and core together. |
| `hinge` | Fixed leaf with moving leaf at the pin | Move the correct screws with each leaf. |
| `control-lever` | Base and lever pivot | Swing grip and stem with base fixed. |
| `radio-case` | Case base | Move shell, feet and front panel together. |
| `tuning-knob` | Fixed base and dial spindle | Turn the index mark with the dial. |
| `antenna` | Mount, mast tilt and upper extension | Slide tip along the tilted mast. |
| `speaker-grille` | Frame center | Perforations follow the frame. |
| `push-button` | Socket base and cap travel | Press indicator and cap along the same axis. |
| `dial` | Plate with needle at center pin | Sweep pointer over a fixed scale. |
| `shop-wall` | Base center | Move trim and piers together. |
| `window` | Sill and sash | Move glass and crossbar within frame. |
| `door` | Hinge edge and handle spindle | Open leaf with panels, then turn handle. |
| `awning` | Wall mount and canopy hinge | Tilt canopy, stripes and valance together. |
| `hanging-sign` | Arm and suspension point | Swing board and chains with arm fixed. |
| `planter` | Pot and foliage base | Sway stems and leaves together. |
| `stool` | Floor center | Tilt all four legs with the seat. |
| `seat` | Floor center | Lift cushion and frame as one. |
| `crate` | Base center | Lift all slats with the base. |
| `rock` | Stone center | Tumble facets together. |
| `tree` | Trunk base and crown | Sway foliage with roots fixed. |
| `barrel` | Body center and lid | Roll hoops with barrel and lift lid independently. |
| `fence-segment` | First post base | Swing whole section around one end. |

## Insertion, reuse and animation

* **Preserve the resting model.** Author control positions in local space and compensate child transforms. Compare rest vertices, bounds, ground contact, materials and socket frames before and after. Keep every mesh editable. Avoid duplicate whole-prop joints when the [insertion path](../../../../src/editor/propInsert.ts) wraps a source group. Group names alone cannot establish equivalence.
* **Keep copies independent.** Remap the whole hierarchy for each insertion, including configured variants. Add and Place use the same rig. Each insertion takes one undo step. Avoid silently changing existing project hierarchies or reassigning old animation tracks.
* **Distinguish alignment from following.** The [current fit operation](../../../../src/viewport/propPlacementSockets.ts) positions the root. Say **Align to grip** for a one-time fit. Offer **Attach to follow** only when a parent relationship can actually be created safely. A parent moves its attached prop, and the child retains local animation. Avoid double rotation when an axle and wheel are both animated. Respect locks, cycles and existing keys.
* **My Props.** [Capture](../../../../src/editor/propFragment.ts) retains the group hierarchy and omits clips and the project-wide Shared Rig. Keep local bones portable through save and reuse. For an unrigged personal prop, propose a single keyable root on insertion and an explicit way to add joints in Rig. Preserve authored joints and leave the library original untouched. Imported basic shapes outside the library retain their current behavior.
* **Keep a clean output.** Bone guides and attachment markers are editor overlays. Verify native save and reload, playback and a future animated GLB round trip using node motion. A deforming skin or a separately exportable Shared Rig would be a distinct capability.

## Evidence for the next review

Begin with the **left support hand**, **wheel**, **hinge** and **crate** to exercise a chain, axial rotation, a moving child with a fixed parent and a rigid object. Then cover all 40 catalog IDs with the same checks.

For each prop, insert twice, pose and key one control on the first copy at two frames, scrub, undo, redo, save and reopen. Verify that the intended parts follow, unrelated parts and the second copy stay fixed, the starting pose is recoverable and the named joints remain selectable. Repeat through My Props and with Bones hidden. In Build, confirm selection stays on the whole prop and there are no text labels or invisible bone hit targets. In Animate, Shift + drag over the active bone must orbit without creating an Auto Key.
