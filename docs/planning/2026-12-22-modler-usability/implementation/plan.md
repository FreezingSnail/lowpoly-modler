# Modler usability implementation plan

[Design](../design/detailed-design.md) · [Source audit](../research/interaction.md) · [Rig inventory](../research/rigs.md) · [Verification](../research/verification.md) · [Summary](../summary.md)

## Delivery checklist

This index links one step to one Bead. Use Beads for live status, claims and completion. A step needs all listed prerequisites. Order within each section is a suggested review sequence. S is one localized change, M spans a controller and its UI, and L crosses gesture, geometry or persistence boundaries. Sizes describe scope only.

Core work belongs to `lowpoly-modler-1q80`. The R and B steps sit under its existing catalog and Auto Bone issues, now subepics `lowpoly-modler-hlgz` and `lowpoly-modler-ury9`. X steps are independent proposals in `lowpoly-modler-c6e1`. They do not gate the core experience.

| Step | Bead | Outcome | Priority | Size | Requires |
| --- | --- | --- | --- | --- | --- |
| [A1](#a1) | `lowpoly-modler-7g93` | Recover ordinary camera drags after inserting a prop | P1 | M | None |
| [A2](#a2) | `lowpoly-modler-u4me` | Give Shift-drag first claim on viewport orbit | P1 | L | None |
| [A3](#a3) | `lowpoly-modler-frgx` | Keep Edit shape tools in reach through repeated edits | P1 | M | None |
| [A4](#a4) | `lowpoly-modler-ck2k` | Keep the catalog reachable after the first object | P1 | S | None |
| [A5](#a5) | `lowpoly-modler-1q80.1` | Browse from other workspaces and return safely to Build | P2 | M | [A4](#a4) |
| [A6](#a6) | `lowpoly-modler-a3a3` | Restore legibility and predictable scrolling in Animate | P1 | M | None |
| [A7](#a7) | `lowpoly-modler-iygl` | Remove prop text without breaking attachments | P2 | M | None |
| [L1](#l1) | `lowpoly-modler-490b` | Show recognizable built-in models in Add | P2 | M | None |
| [L2](#l2) | `lowpoly-modler-1q80.2` | Keep My Props previews valid and inexpensive | P2 | M | [L1](#l1) |
| [L3](#l3) | `lowpoly-modler-1q80.3` | Retain catalog context and support repeated insertion | P2 | M | [A4](#a4) |
| [L4](#l4) | `lowpoly-modler-1q80.4` | Make whole prop, component and attachment selection explicit | P2 | M | [A7](#a7) |
| [M1](#m1) | `lowpoly-modler-1q80.5` | Give Animate a focused Inspector and a first-key path | P1 | L | [A6](#a6) |
| [R1](#r1) | `lowpoly-modler-hlgz.1` | Ship the first four usable native prop rigs | P1 | L | None |
| [R2](#r2) | `lowpoly-modler-hlgz.2` | Make built-in controls easy to find and pose | P1 | M | [R1](#r1), [A7](#a7) |
| [R3](#r3) | `lowpoly-modler-hlgz.3` | Complete hand and character articulation | P1 | M | [R1](#r1) |
| [R4](#r4) | `lowpoly-modler-hlgz.4` | Rig transport, fittings and machines | P1 | M | [R1](#r1) |
| [R5](#r5) | `lowpoly-modler-hlgz.5` | Rig the radio and storefront kits | P1 | M | [R1](#r1) |
| [R6](#r6) | `lowpoly-modler-hlgz.6` | Complete furniture and environment rigs | P1 | M | [R1](#r1) |
| [R7](#r7) | `lowpoly-modler-hlgz.7` | Retain poseable controls across personal prop reuse | P1 | L | [R1](#r1) |
| [R8](#r8) | `lowpoly-modler-hlgz.8` | Reset a selected bone branch without erasing tracks | P2 | M | [R1](#r1) |
| [R9](#r9) | `lowpoly-modler-vakp` | Offer verified detailed Medusa hand variants | P2 | L | [R3](#r3), [L1](#l1), verified Medusa source |
| [B1](#b1) | `lowpoly-modler-ury9.1` | Apply a simple chain to a segmented body | P2 | L | [R1](#r1) |
| [B2](#b2) | `lowpoly-modler-ury9.2` | Edit the chain in the 3D view | P2 | M | [B1](#b1), [A2](#a2) |
| [B3](#b3) | `lowpoly-modler-ury9.3` | Fit gentle curves and respect part boundaries | P2 | L | [B2](#b2) |
| [B4](#b4) | `lowpoly-modler-ury9.4` | Review and correct which parts follow each bone | P2 | M | [B1](#b1) |
| [B5](#b5) | `lowpoly-modler-ury9.5` | Test a bend before committing Auto Bone | P2 | M | [B4](#b4), [B2](#b2) |
| [B6](#b6) | `lowpoly-modler-ury9.6` | Offer an explicit bones-only layout for continuous meshes | P2 | M | [B1](#b1) |

All X steps inherit the prerequisite `lowpoly-modler-ncvw` through their parent epic. The table lists additional requirements for each trial. See the [post-performance roadmap](#post-performance-roadmap) for dispatch order.

| Step | Bead | Outcome | Priority | Size | Additional requirements |
| --- | --- | --- | --- | --- | --- |
| [X1](#x1) | `lowpoly-modler-c6e1.1` | Use consistent names, relevant tools and one operation message | P3 | M | None |
| [X2](#x2) | `lowpoly-modler-c6e1.2` | Put framing and temporary solo within one reach | P3 | M | None |
| [X3](#x3) | `lowpoly-modler-c6e1.3` | Reduce permanent viewport controls and restore panel layout | P3 | M | None |
| [X4](#x4) | `lowpoly-modler-c6e1.4` | Show tool-specific snap steps and offer fine adjustments | P3 | M | None |
| [X5](#x5) | `lowpoly-modler-c6e1.5` | Offer safe contextual actions, drill-down and predictable Escape | P3 | M | [A2](#a2) |
| [X6](#x6) | `lowpoly-modler-c6e1.6` | Repeat a compatible modeling action | P3 | M | None |
| [X7](#x7) | `lowpoly-modler-c6e1.7` | Adjust a recent operation and preview risky geometry changes | P3 | L | [A3](#a3) |
| [X8](#x8) | `lowpoly-modler-c6e1.8` | Preview alignment and evenly distribute selected parts | P3 | M | None |
| [X9](#x9) | `lowpoly-modler-c6e1.9` | Duplicate along an axis or create a mirrored counterpart | P3 | M | None |
| [X10](#x10) | `lowpoly-modler-c6e1.10` | Show the difference between aligning and attaching a prop | P3 | L | None |
| [X11](#x11) | `lowpoly-modler-c6e1.11` | Clarify painting scope and connect related recoloring actions | P3 | M | `lowpoly-modler-oxt0` |
| [X12](#x12) | `lowpoly-modler-c6e1.12` | Summarize the actual export camera and frame range | P3 | S | None |
| [X13](#x13) | `lowpoly-modler-c6e1.13` | Expose recovery health and named history entries | P3 | M | None |
| [X14](#x14) | `lowpoly-modler-c6e1.14` | Make saved poses and mirroring discoverable | P3 | M | None |
| [X15](#x15) | `lowpoly-modler-c6e1.15` | Copy poses between frames and close a selected loop | P3 | M | None |
| [X16](#x16) | `lowpoly-modler-c6e1.16` | Grab a hand or foot to pose a two-joint chain | P3 | L | [A2](#a2) |
| [X17](#x17) | `lowpoly-modler-c6e1.17` | Preview common motion presets on a selected target | P3 | M | None |
| [X18](#x18) | `lowpoly-modler-c6e1.18` | Evaluate reusable chain presets and symmetric limb placement | P3 | L | [B3](#b3), [B5](#b5) |

## Integration sequence

**First demonstration.** Start with A1 and A4. From a new scene add a hand, immediately orbit, add a handle and undo only the handle. A2 must also pass on its own. It cannot mask the A1 failure. A3, A6, A7, L1 and R1 have their own independent starting points. Coordinate edits to App and Viewport so changes to the same event handlers are integrated serially.

**Editing demonstration.** Combine A2, A3 and A7 with L1 and L4. Recognize the hand without reading the caption, orbit over its handle, enter the fingertip, complete three changes and return to the whole hand. Repeat from a populated filtered tree via A4. L2, L3 and A5 extend this path to personal assets, repeated additions and guarded workspace transitions.

**Animation demonstration.** Combine A6 and M1 with the first four R1 rigs and R2. A first-time author can set two keys and play without opening Rig setup. R3 through R6 expand independently after R1. Keep the original 40-item inventory separate from R9. R7 covers personal reuse and R8 covers reset. R9 requires source confirmation and can remain outstanding without delaying any other step.

**Custom model demonstration.** B1 delivers an initial straight rig using the R1 planner. B2 and B4 can proceed independently after their prerequisites. Combine B3 and B5 for the bent tail with a fin. B6 demonstrates an honest path for a continuous mesh. No motion presets or full-body recognition are required for this cut.

## Post-performance roadmap

Start the usability trials after the [runway performance pass](../../2026-12-23-runway-playback/performance/implementation/plan.md#integration-order) closes with desktop and web measurements. Carry forward its build identity, workload and results. The performance epic blocks the entire usability epic in Beads. Waves 4–7 give the suggested order within that epic. Use `bd ready --label runway-wave-4` and substitute the wave number as work progresses.

| Wave | Trial sequence | Demonstration |
| --- | --- | --- |
| 4 · Character animation | [X14](#x14) saved poses and mirroring, [X15](#x15) copy poses and close loops, [X16](#x16) two-joint posing, [X18](#x18) reusable chains | Pose a foot, mirror the limb and close the selected tracks. Check that other tracks stay unchanged and playback remains responsive. |
| 5 · Asset reuse | [X9](#x9) mirrored parts, [X10](#x10) alignment and attachment, [X11](#x11) paint scope, [X17](#x17) motion presets | Mirror and attach a prop, check which surfaces share paint, then preview a motion and undo it. X11 also needs `lowpoly-modler-oxt0`. Continue other work if it is pending. |
| 6 · Precision modeling | [X4](#x4) snapping, [X6](#x6) repeat, [X7](#x7) operation adjustment, [X8](#x8) alignment and distribution | Snap a part, repeat the operation, adjust its result and distribute the selection. Verify cancellation and undo. |
| 7 · Workspace and delivery | [X1](#x1) tool naming, [X2](#x2) framing and solo, [X3](#x3) panel layout, [X5](#x5) contextual controls, [X12](#x12) export summary, [X13](#x13) recovery | Isolate a part, drill down and return to the assembly. Restore the layout, check camera and range, and identify a recovery point. |

Compare each trial independently with the existing interaction, using the combined demonstrations where applicable. Preserve expert commands. Record elapsed time, wrong targets, inadvertent edits and the author's explanation. For changes affecting playback, compare the same host and workload against the accepted performance baseline. Record a retain, revise or drop decision for each trial. An inconclusive demo leaves the default unchanged.

## Dependency map

An arrow goes from a prerequisite to its consumer. The index above includes independent steps. Related research and prior fixes appear in the verification guide.

### Interaction and catalog

```mermaid
flowchart LR
  A4 --> A5
  A4 --> L3
  A6 --> M1
  L1 --> L2
  A7 --> L4
  R1 --> R2
  A7 --> R2
  R1 --> R3
  R1 --> R4
  R1 --> R5
  R1 --> R6
  R1 --> R7
  R1 --> R8
  R3 --> R9
  L1 --> R9
  SOURCE["Verified Medusa source"] --> R9
```

### Custom rigs and optional comparisons

```mermaid
flowchart LR
  R1 --> B1
  B1 --> B2
  A2 --> B2
  B2 --> B3
  B1 --> B4
  B4 --> B5
  B2 --> B5
  B1 --> B6
  A2 --> X5
  A3 --> X7
  PALETTE["oxt0"] --> X11
  A2 --> X16
  B3 --> X18
  B5 --> X18
```

## How to deliver a step

Before touching runtime code, claim the corresponding Bead in a separately authorized implementation session. Reproduce the stated failure or write the failing contract against the real entry point. Ship the smallest connected change that makes that test and the named demo pass. Keep interface details in the design. Run the relevant regression lane and update the visible help and manual in the same increment. Record observed results separately from planned checks, especially on blocked hosts.

### Reading a step

Each anchor below links back to its prerequisites and the delivery index. Verify the demo together with the test cases. Check the live issue for any additional original acceptance criteria.

## Viewport and editing

### A1

**Recover ordinary camera drags after inserting a prop** · `lowpoly-modler-7g93` · [Index](#delivery-checklist)

Prove where the first ordinary drag is lost and restore immediate Orbit after Add, Place, Attach or Cancel.

**Integration.** Use the current editor as the baseline. Instrument pointer target, capture owner, active draft and camera delta in viewport-camera-flow.mjs. Compare card insert, canvas confirmation and button confirmation. Fix the observed owner in usePropPlacement, Viewport or the guide pick path. Retire only the matching draft and release stale gesture state on cancellation or replacement.

**Tests first.** First reproduce on a box and a hand, on empty grid, body and the gap near the grip socket. Compare Orbit and Pan, mouse and trackpad. Assert the next real Move drag still commits once. Record a non-reproduction with host details rather than guessing at a cause.

**Demo.** Add a hand, immediately orbit with a plain grid drag, then move the hand once. Undo removes only that move. Repeat after Place and Cancel.

### A2

**Give Shift-drag first claim on viewport orbit** · `lowpoly-modler-u4me` · [Index](#delivery-checklist)

Reserve Shift plus primary press before any stage edit can begin. Orbit the current pivot independently of the selected camera mode.

**Integration.** Use the current editor as the baseline. Share an input classifier between cameraGesture, the window capture in usePropPlacement, Viewport DOM handles and both TransformControls. Use one owner token, the existing 4 CSS pixel threshold and the original pointer ID. Freeze placement during orbit. Resolve supported additive clicks on release. Update viewport help and shortcuts.

**Tests first.** Test 3.9 and 4 px, modifier release order, late Shift, cancel, lost capture, blur, custom pivot, Fly, Pan and Render return. Exercise paint, Auto Key, socket, helper, gizmo, shape, rig and placement hits. Exclude fields, dock and 2D paint canvas. Preserve touch pinch and middle, right and Alt gestures.

**Demo.** Orbit over a selected handle in every workspace, including while placing. No edit, stray dab, key, selection change or placement. A subsequent ordinary gesture still works.

### A3

**Keep Edit shape tools in reach through repeated edits** · `lowpoly-modler-frgx` · [Index](#delivery-checklist)

Give the Edit shape Inspector a stable lifetime distinct from its selection, preview and conditional controls.

**Integration.** Use the current editor as the baseline. Compare the dock in App with InspectorSplit and the face action handlers. Preserve the active section and focus anchor during layout changes. Keep Faces and Points choices mounted. Restore valid remapped IDs after edits. When bevel removes an edge, show a next-edge prompt with access to the resulting faces. Cancel closes only the active preview.

**Tests first.** Add a real interaction sequence to toolbar-layout-flow.mjs and focused selection tests. Check successive point edits, edge length, inset, shrink, cut, bevel, join, invalid, locked, Escape and Undo. Measure the focused control rectangle relative to the pane and sticky heading.

**Demo.** Make three face edits and three point edits without reopening or scrolling back. Undo the last and cancel a preview. Done returns to Build.

### A4

**Keep the catalog reachable after the first object** · `lowpoly-modler-ck2k` · [Index](#delivery-checklist)

Keep a labeled Add prop action in a populated Scene as well as the empty state, with a second route through the global toolbar.

**Integration.** Use the current editor as the baseline. Place the entry outside the scrolling list. Reuse App addOpen and one PropBrowser with an explicit initial source and opener for focus return. Offer the same action through CommandSearch for library, props, premade and compendium. Keep basic shapes available.

**Tests first.** Extend build-workspace-layout.mjs and CommandSearch tests at 280 px Inspector width. Cover a long filtered tree, collapsed Inspector, keyboard activation and Escape. Check independent IDs, one undo per addition and the state of the original copy.

**Demo.** Starting empty, add a hand, a handle and another hand without clearing selection to find Add. Reach the catalog again after scrolling.

### A5

**Browse from other workspaces and return safely to Build** · `lowpoly-modler-1q80.1` · [Index](#delivery-checklist)

Keep the catalog findable in Edit shape, Paint, Animate and Render while guarding scene writes.

**Integration.** Build on [A4](#a4). Open the shared browser in browse mode. Present Switch to Build and add or place explicitly. Stage the choice by provider and ID, close the drawer before reduceWorkspace evaluates the transition, then recheck the current generation and active edit before resolving the choice once. Preserve the card when blocked.

**Tests first.** Drive workspaceState and App integration with a staged pose, camera pilot, brush gesture, shape draft, dialog and project replacement during personal-prop load. Cancel and refusal must leave the previous context intact.

**Demo.** Browse from Edit shape, cancel without losing the target, then intentionally switch and add once. A staged pose gets a useful remedy and no lost changes.

### A6

**Restore legibility and predictable scrolling in Animate** · `lowpoly-modler-a3a3` · [Index](#delivery-checklist)

Make rig rows readable on putty and keep navigation inside the intended pane.

**Integration.** Use the current editor as the baseline. Use paired foreground and background colors in RigTree.css and the Inspector. Format structured diagnostics by kind and display path in RigTree, retaining raw IDs in Details. Put nonblocking notes in a disclosure. Remove nested diagnostics and row scrollers inside Properties and keep a single focus reveal path.

**Tests first.** Use the coincident-pivot fixture, long names and the 18-part hand. Check normal, selected, hidden, focused and locked text contrast, keyboard reveal, trackpad scroll ownership, clipped heads and supported masks at 1024×700 and 125% zoom. Preserve diagnostic severity and node IDs in model tests.

**Demo.** Read the note, find Little tip, isolate, unlock when appropriate and navigate back to the wrist without resizing or scrolling the viewport.

### A7

**Remove prop text without breaking attachments** · `lowpoly-modler-iygl` · [Index](#delivery-checklist)

Keep prop and attachment names in UI controls and remove floating text across modes.

**Integration.** Use the current editor as the baseline. Separate the socketLabelSprite path from non-text guides and hit proxies in sceneObjects. Suppress RigOverlay labels for descendants of a marked prop even when general labels are enabled. Scope socket picks to explicit attachment work. Keep keyboard access through the Inspector and preserve non-prop rig preferences.

**Tests first.** Test sceneObjects, rigOverlay, rigPicking and socket-dock-flow with hover, selection, attach, Clean View, hidden and nested props. Assert zero prop text draws, no invisible hit interception and unchanged socket data.

**Demo.** Inspect a hand from both sides and attach a handle through a named control. No words appear on the hand and ordinary selection still works.

## Catalog and selection

### L1

**Show recognizable built-in models in Add** · `lowpoly-modler-490b` · [Index](#delivery-checklist)

Let the author distinguish silhouettes and poses before writing to the scene.

**Integration.** Use the current editor as the baseline. Pass catalog thumbnail metadata into the App entry mapping immediately as fallback. Use isolated geometry-derived stills for each built-in, curated camera directions and a bounded cache keyed by catalog revision. Keep preview generation outside the editor session. Reserve card dimensions and preserve labels, keyboard actions and Place.

**Tests first.** Extend PropBrowser and catalog tests to all 40 IDs. Test safe fallback, failed image, keyboard preview and no scene or history changes. Compare cold and warm Add, retained resources after 20 opens and distinguishing all three Hands poses without captions.

**Demo.** Identify grip, support and open palm by the models alone. Insert one and verify it matches its card and two others remain available.

### L2

**Keep My Props previews valid and inexpensive** · `lowpoly-modler-1q80.2` · [Index](#delivery-checklist)

Display personal thumbnails without eagerly decoding every saved project or passing raw markup as an image URL.

**Integration.** Build on [L1](#l1). Move preview demand out of MyProps metadata refresh into visible PropBrowser cards. Normalize trusted generated output to image sources. Reuse the isolated renderer with bounded concurrency and keys including provider, ID, revision and preview format. Discard stale results and retire object URLs.

**Tests first.** Test transformed multipart assets, malformed payloads, untrusted backup fields, session-only storage, replacement during render, cache invalidation, cancellation and reopening. Count payload decodes at launch and release temporary resources.

**Demo.** Save a modified wheel, reopen Add and recognize the changed wheel. A damaged neighboring preview keeps the remaining library usable.

### L3

**Retain catalog context and support repeated insertion** · `lowpoly-modler-1q80.3` · [Index](#delivery-checklist)

Reduce the work to insert several copies without losing the filtered list.

**Integration.** Build on [A4](#a4). Store source, category, query, focus key and grid scroll above PropBrowser. Pin search and Clear filters and support Keep open for quick copies. Temporarily hide the browser during Place and restore on finish when pinned. Resolve actions by provider and ID. Offer Frame added prop when the new bounds are outside the view.

**Tests first.** Drive mixed items, duplicate names and IDs, a large filtered list, rapid clicks, failed asynchronous loads, Recent, keyboard Escape and last-row reachability. Verify one independent group and one undo per confirmed activation.

**Demo.** Place two matching wheels and a different prop, cancel the next preview and reopen at the same card. Recover an off-screen copy without automatic camera jumps.

### L4

**Make whole prop, component and attachment selection explicit** · `lowpoly-modler-1q80.4` · [Index](#delivery-checklist)

Remove ambiguity between moving an entire prop and editing one piece.

**Integration.** Build on [A7](#a7). Align immediate Add and Place root selection with propRootFor, Scene reveal and activeProp. Present a breadcrumb, Edit parts and Back to whole prop. Collapse visually redundant wrappers only when they have no separate semantics. Preserve real groups and node IDs. Show group membership instead of zero selected when appropriate.

**Tests first.** Cover nested props, same-name siblings, keyed parents, sockets, search filters, lock state, direct row picks and additive selection. Compare graph, camera and history before and after UI navigation.

**Demo.** Insert a hand, move the whole hand, edit only Little tip and return to the hand. The target stays clear in the tree, Inspector and tool readout.

## Animation workflow

### M1

**Give Animate a focused Inspector and a first-key path** · `lowpoly-modler-1q80.5` · [Index](#delivery-checklist)

Allow authors to pose and play without competing hierarchy lists or always-visible clip management.

**Integration.** Build on [A6](#a6). Keep Pose and Rig as independent edit modes. Reuse one mounted controller and present Scene, Rig tree or Properties as the active pane. Preserve target and per-view scroll. Move clip management into a menu, prioritize Create clip when empty and keep frame, Play, Auto Key and Add Keyframe visible. Surface staged-pose discard and key actions before a scrub.

**Tests first.** Extend animationDock, rig sync and workspace-rig-flow. Exercise hidden targets, no clip, clip drafts, denied mode switches, staged poses, track scroll, keyboard actions, animation-to-Render round trip and tight dock heights. Keep Keys, Cameras and Motion reachable.

**Demo.** Create a clip, set two keys on an existing rig, play and return from Render at the same frame without resizing panels, losing a pose unexpectedly or switching into Rig by accident.

## Bones for library props

### R1

**Ship the first four usable native prop rigs** · `lowpoly-modler-hlgz.1` · [Index](#delivery-checklist)

Deliver a visible proof on the left support hand, wheel, hinge and crate. Establish one reusable path for catalog bones and Auto Bone.

**Integration.** Use the current editor as the baseline. Build a pure pivot and membership planner over propCatalogAssets, groupNodes, sceneMath and rigEdits. Author each root directly and mark it for reuse by propInsert. Express each descendant in its parent frame. Include manual finger pivots, hub, hinge leaf and one rigid crate handle. Place and Add must share the result. Use the existing rig tree and pose controls.

**Tests first.** Start with rest-vertex, part ID, material, socket frame and ancestry comparisons. Insert twice per fixture, key two frames, check unrelated siblings, undo and reopen. Verify rejection for shear, cycle, duplicate ownership or moved rest geometry. Keep unrigged entries insertable during expansion.

**Demo.** Pose Little tip without moving the palm, spin a wheel, swing a single hinge leaf and move a crate as a unit. No manual rig setup and no duplicate coincident prop roots.

### R2

**Make built-in controls easy to find and pose** · `lowpoly-modler-hlgz.2` · [Index](#delivery-checklist)

Show what will move when a catalog joint is picked and keep helper graphics quiet.

**Integration.** Build on [R1](#r1), [A7](#a7). Wire a motion description from catalog metadata to PropBrowser, expose Animate for the selected root through guarded workspace transitions and reveal the matching rig branch. In rigOverlay and rigPicking give a solitary rigid root a selectable display handle without adding a fake child. Keep sockets separate. Respect masks and clean view.

**Tests first.** Exercise rigTreeModel, rigOverlay and rigPicking with a lone root, nested props, same-name copies, occlusion, locked and hidden geometry and Bones off. Match tree, selected joint and track. Check no label or invisible hit in Build.

**Demo.** Enter Pose on a crate or hand, pick via a handle and then via the tree with overlays off. Only the intended control and dependent parts respond.

### R3

**Complete hand and character articulation** · `lowpoly-modler-hlgz.3` · [Index](#delivery-checklist)

Cover right grip, open hand, fist, forearm, torso, helmet, boot and backpack with controls matched to their actual pieces.

**Integration.** Build on [R1](#r1). In propCatalogB3 and D3 use mirrored digit bases and two thumb pieces. Rigid open fingers rotate from their bases. Place the shoulder, wrist, visor and flap pivots at their actual seams. Keep the grip contact with the palm. Use the motion inventory for individual checks.

**Tests first.** Compare left and right rest poses with the handle. Test every listed control on two copies and after reload. Verify digit descendants, isolated siblings, no synthesized mid-finger bend on a solid finger and preserved socket fit.

**Demo.** Curl the right grip around the handle, fan the open hand and lift the visor. Pose one shoulder without moving the belt and demonstrate the remaining controls.

### R4

**Rig transport, fittings and machines** · `lowpoly-modler-hlgz.4` · [Index](#delivery-checklist)

Cover handle, cart chassis, axle, seat, bolt, headlamp, gear, pipe elbow, vent, thruster and control lever. Apply the wheel rig to configured wheel output.

**Integration.** Build on [R1](#r1). Author axes in the builders including qX90 and qZ90 rotations. Parent end grips, screws, indicators, fins and nozzles to the correct controls. Keep axle hitches with the right assembly. Derive configured wheel pivots from its bore without requiring a regeneration feature.

**Tests first.** Test all eleven entries plus minimum and maximum valid wheel variants. Rotate a hub by a quarter turn and check its center. Compare hitch frames, stationary rail and independent slats. Test builder defaults without changing existing projects.

**Demo.** Pose a chassis axle, tilt a headlamp and rotate the lever grip about the base. Configured wheel spokes turn concentrically and neighboring controls remain fixed.

### R5

**Rig the radio and storefront kits** · `lowpoly-modler-hlgz.5` · [Index](#delivery-checklist)

Cover radio case, tuning knob, antenna, speaker grille, push button, dial, shop wall, window, door, awning, hanging sign and planter.

**Integration.** Build on [R1](#r1). In propCatalogC4 attach index marks to knobs and indicators to caps, pair upper mast and tip, parent door panels and handle correctly, and keep the sign arm fixed. Author single rigid roots for the case, grille and wall. Keep the original parts selectable.

**Tests first.** Run all twelve cases through rest, two-copy, motion and archive checks. Validate nested motion by extending the antenna after tilting its base. Ensure bounds and color annotation stability. Check child offsets under rotation.

**Demo.** Open the door, turn its handle, swing the sign, press a radio button and move the pointer independently of the printed scale.

### R6

**Complete furniture and environment rigs** · `lowpoly-modler-hlgz.6` · [Index](#delivery-checklist)

Cover stool, rock, tree, barrel and fence segment and preserve the separate starter experience.

**Integration.** Build on [R1](#r1). Wrap the stool template only in the catalog build path. Place rigid pivots at the base, stone center and fence end. Attach crown and lid groups for independent movement. Preserve existing part names and deterministic output.

**Tests first.** Exercise all five entries twice through Add and Place, compare the standalone template unchanged, verify reopen, optional masks, group names, palette roles and child motion. Keep the coverage table total at 40 across R1 and R3 through R6.

**Demo.** Tilt the stool, sway only the tree crown, tip a barrel and lift its lid. Reusing a starter does not inherit a different document setup.

### R7

**Retain poseable controls across personal prop reuse** · `lowpoly-modler-hlgz.7` · [Index](#delivery-checklist)

Keep native controls when saving a complete prop and give unrigged personal assets one useful whole-object root on insertion.

**Integration.** Build on [R1](#r1). Use propFragment, componentInsert, propInsert, propLibrary and propPacks. Preserve ancestor transforms and valid attachment groups. Reuse an equivalent marked root only. Remap references per copy. Explain omitted clips and Shared Rig declarations. Keep stored originals intact and fail closed on stale content.

**Tests first.** Save a full hand, a nested finger subset, an unrigged mesh and a legacy prop. Reinsert twice through durable and session paths. Verify IDs, body-relative pivots, textures, no foreign clips or shared rig, no growing wrapper stack after two generations and reload on fresh storage.

**Demo.** Save a hand to My Props, open a new project and key only the second copy. Confirm the original and first copy remain at rest. Repeat with a single personal mesh.

### R8

**Reset a selected bone branch without erasing tracks** · `lowpoly-modler-hlgz.8` · [Index](#delivery-checklist)

Let authors recover a bad pose without losing other animation.

**Integration.** Build on [R1](#r1). Add Reset branch to AnimationRigPanel using animationEditPolicy and animationWorkspace. Summarize affected controls, stage their authored rest locals against the current sample and retain existing Auto Key policy. Restrict writes to approved nodes at the current frame. Discard must restore the sample.

**Tests first.** Test parent and child rotations, hidden or locked descendants, staged poses, Auto Key on and off, existing frame keys, unchanged sibling and camera tracks, playback guards and stale revision.

**Demo.** Bend two fingers, reset one branch, discard then apply the reset at one frame. One Undo restores that pose and no keys outside the branch are touched.

### R9

**Offer verified detailed Medusa hand variants** · `lowpoly-modler-vakp` · [Index](#delivery-checklist)

Add the original detailed pair alongside the three existing hands when the source and permission are known.

**Integration.** Build on [R3](#r3) and [L1](#l1) once the Medusa source is verified. Record the verified project identity, group paths and provenance. Preserve the two hand groups in world space during extraction. Remove unrelated gun geometry and unrelated assets. Author wrist and digit pivots to actual seams, check grip alignment and provide distinct model previews. Keep original names and IDs for existing presets.

**Tests first.** Compare extracted geometry, transforms and materials with the source, check independent insertions, mirrored fit, targetability and native reload. Extend catalog count assertions to include variants without losing the 40 baseline IDs. Do not substitute the Manta study.

**Demo.** Choose either detailed hand by sight, fit it to a handle and pose its fingers independently of an original hand. Delivery waits on the verified Medusa project.

## Auto Bone for custom models

### B1

**Apply a simple chain to a segmented body** · `lowpoly-modler-ury9.1` · [Index](#delivery-checklist)

Deliver an end-to-end Auto Bone command in Animate Rig on an uncomplicated segmented selection.

**Integration.** Build on [R1](#r1). Use the R1 pivot planner. Snapshot the current committed selection, form an ordered straight path along the dominant body direction and partition it into editable segments. Preview explicit ownership in the Inspector with count and Reverse. Wire Apply to a validated single session edit. Include the single-piece explanation and whole-root option now.

**Tests first.** Test a straight four-section tail plus fin, reversed order, offset and rotated inputs, zero extent, nested duplicates, one solid mesh and locked, keyed or bound targets. Compare world vertices, untouched branches, cancel, one undo, redo, native reload and an ordinary keyed pose.

**Demo.** Select the tail, accept the suggested four segments and rotate the second control. Only its descendants follow. Undo the rig as one edit and retain the original resting shape.

### B2

**Edit the chain in the 3D view** · `lowpoly-modler-ury9.2` · [Index](#delivery-checklist)

Give the author direct control of start, tip and manual bend locations with reliable depth and navigation.

**Integration.** Build on [B1](#b1), [A2](#a2). Render temporary markers with the viewport overlay conventions, outside document picking and export. Drag along a view plane through the picked world point. Offer axis constraints and numeric equivalents. Preserve pinned points when changing count. Resolve Shift before handle presses and clean up on every exit.

**Tests first.** Test projection under perspective and orthographic views, transformed parents, changing count with too many pins, blur, Escape, lost capture, Shape return, project replacement and late release. Verify no history, label or stale hit after cancel.

**Demo.** Adjust tip depth, pin a bend and orbit over a joint to inspect alignment. Reverse twice, change the count and cancel with no scene mutation.

### B3

**Fit gentle curves and respect part boundaries** · `lowpoly-modler-ury9.3` · [Index](#delivery-checklist)

Follow a curved spine or tail while surfacing ambiguous geometry.

**Integration.** Build on [B2](#b2). Compute robust slice centers from selected geometry only, smooth spans between fixed handles and resample by arc length. Prefer nearby seams while retaining positive segment lengths. Flag gaps, branching and low-confidence axes. Offer manual points instead of silently connecting different limbs.

**Tests first.** Check a curved tail, detached fin, duplicate vertices, tessellation bias, mirrored orientation, equal extents and a forked body. Verify deterministic order, pinned-point invariants, no zero-length segments and bounded work on a large selection.

**Demo.** Compare straight and fitted chains on a curved tail. Correct a bad suggestion by pinning a point. A forked model asks which branch to use.

### B4

**Review and correct which parts follow each bone** · `lowpoly-modler-ury9.4` · [Index](#delivery-checklist)

Make every assignment visible and correctable before changing the hierarchy.

**Integration.** Build on [B1](#b1). Project part samples onto the path, combine by selected movable unit, show a grouped member list and highlight only the chosen bone’s geometry. Allow reassignment with keyboard and pointer. Mark uncertain spans. Keep accessories with their owner, accept deliberate unassigned items and invalidate obsolete mappings after count or selection changes.

**Tests first.** Test a fin near a boundary, crossing units, nested roots, disconnected groups, repeated reverse, manual override and stale member IDs. Verify each assigned unit has one owner and unselected branches, sockets and hidden locks remain untouched.

**Demo.** Move the fin from one segment to another, inspect both memberships and apply. Posing the chosen joint carries the fin while the base stays fixed.

### B5

**Test a bend before committing Auto Bone** · `lowpoly-modler-ury9.5` · [Index](#delivery-checklist)

Let an author see a rigging error without creating a permanent key or entering ordinary posing.

**Integration.** Build on [B4](#b4), [B2](#b2). Evaluate a bounded temporary joint rotation against the candidate rest document using the existing pose transform path. Show affected descendants, Reset test and Cancel. Final Apply uses the unbent plan and rechecks the snapshot. Invalidate test motion on assignment or geometry changes.

**Tests first.** Compare document, keys, camera, undo and dirty state across test, reset, repeated tests, stale replacement, cancel and apply. Include Auto Key enabled, a single continuous mesh, hidden controls and conflicting previews. Assert no posed frame leaks into the rest model.

**Demo.** Test a bend on a four-part tail, spot and fix the fin assignment, then commit at rest and key the same joint through Pose. Cancel or a failed validation leaves the starting model unchanged.

### B6

**Offer an explicit bones-only layout for continuous meshes** · `lowpoly-modler-ury9.6` · [Index](#delivery-checklist)

Help an author who selects one unsplit body understand the limits of rigid animation and still lay out future controls.

**Integration.** Build on [B1](#b1). In the Auto Bone Inspector distinguish Move as one from Create bones only. Explain the lack of skin weights before Apply. Keep the original continuous mesh attached to its current owner in layout mode. Persist the empty named chain as native groups. Allow deliberate attachment of a rigid accessory through existing Rig controls.

**Tests first.** Check no false bending in preview, initial and reopened chain visibility, no duplicate attachment groups, no key creation and one Undo. Verify a subsequently attached part follows only its chosen joint.

**Demo.** Select one long mesh. Compare a single rigid root to a bones-only chain and attach a separate tail tip. The tip moves while the unsplit body keeps its shape.

## Optional usability trials

### X1

**Use consistent names, relevant tools and one operation message** · `lowpoly-modler-c6e1.1` · [Index](#delivery-checklist)

Reduce confusion between Build and Object and the two Tools buttons while retaining existing keyboard navigation.

**Integration.** Use the current editor as the baseline. Update WorkspaceBar, WorkspaceStatusHints, WorkspaceToolRail, App and command aliases. Use Build, Edit shape, Tool rail and Part actions consistently with Render return. Expose blocked reasons on focus, tuck advanced sections away, and keep one operation live region with durable errors beside the remedy.

**Tests first.** Test display labels against actual transitions, agent/parts switches, panel collapse, text-field shortcuts, concurrent errors, keyboard help, 125% zoom and one announcement per operation. Update the workspace tour and manual examples in the same change.

**Demo.** A new author uses Find for Object, opens Part actions and returns from Render. A confirmed action appears once and an unavailable action explains the next step.

### X2

**Put framing and temporary solo within one reach** · `lowpoly-modler-c6e1.2` · [Index](#delivery-checklist)

Make it easy to recover an off-screen selection or inspect one assembly.

**Integration.** Use the current editor as the baseline. Expose the existing frameSelection and frameScene paths in ViewportDisplayStrip with clear fallback. Add reversible Solo using a separate transient visibility layer, preserving explicit masks, hidden members and Clean View. Restore on exit or project replacement.

**Tests first.** Test nested targets, hidden or deleted selections, return from Render, camera pivot reset, keyboard routes, clean captures, rig isolation and no dirty changes. Compare 1024 and 1280 stage space.

**Demo.** Find a lost hand in one action, inspect it alone, then restore the original visible set and verify unrelated hidden items stay hidden.

### X3

**Reduce permanent viewport controls and restore panel layout** · `lowpoly-modler-c6e1.3` · [Index](#delivery-checklist)

Keep the light dial and monitor available without crowding the stage and remember the preferred workspace.

**Integration.** Use the current editor as the baseline. Trial a Lighting disclosure in View with the existing stacked dial and monitor. Reuse Clean View and panel toggles for focus. Save only versioned per-workspace panel sizes and collapse states locally. Re-clamp on restore and expose Reset workspace layout. Preserve manual choices across temporary focus mode.

**Tests first.** Test unavailable storage, corrupt preferences, different window sizes, sun reset, open monitor, keyboard resize and focus return. Compare usable areas at all three study sizes and verify unchanged document.

**Demo.** Collapse the dial, work in a clear view, reopen both corner widgets, restart with a different window size and recover the default layout.

### X4

**Show tool-specific snap steps and offer fine adjustments** · `lowpoly-modler-c6e1.4` · [Index](#delivery-checklist)

Make fingertip edits possible without guessing the global snap increment.

**Integration.** Use the current editor as the baseline. Use snapSettings and TransformFields. Show the relevant translation, angle or scale increment and live delta in the rail. Suggest a reversible precision step from visible target bounds on request, preserve explicit settings and freeze increments for a gesture. Keep Off available.

**Tests first.** Test a tiny finger and large scene, invalid and zero fields, multiple selection, changing targets mid-drag, numeric input and canceled previews. Verify no undo entries for settings.

**Demo.** Move a fingertip by a small measured amount and then rotate the whole prop using the previous angle preference.

### X5

**Offer safe contextual actions, drill-down and predictable Escape** · `lowpoly-modler-c6e1.5` · [Index](#delivery-checklist)

Give experienced users faster paths without sacrificing right-drag pan or Shift orbit.

**Integration.** Build on [A2](#a2). Share action definitions with CommandSearch. Resolve right-click on a stationary release only, preserving pan at threshold. Provide keyboard invocation. Double activation of a prop enters Edit parts without accidental selection edits. Route Escape from menu to preview to component scope to selection.

**Tests first.** Exercise click versus drag thresholds, double activation with different targets, modifier conflicts, secondary touch, focus return, text fields and Escape while a draft is staged. No automatic commit or duplicate command.

**Demo.** Right-drag pans, right-click opens relevant actions, double-click enters a hand, and Escape returns to the whole prop.

### X6

**Repeat a compatible modeling action** · `lowpoly-modler-c6e1.6` · [Index](#delivery-checklist)

Expose Repeat last action with a concise label and explicit applicability.

**Integration.** Use the current editor as the baseline. Record typed parameters for a small allowlist starting with duplicate and numeric move. Resolve current target and guard via the original action, allocate new IDs, and reject stale or incompatible targets. Offer through Find before assigning a new shortcut. Clear on project replacement.

**Tests first.** Test locked and mixed targets, new generation, interrupted previews, accidental key repeat, nested copies and redo branching. Never capture an arbitrary callback or obsolete face index.

**Demo.** Duplicate three independent parts with Repeat, then undo just the last action. Unsupported selections explain why Repeat is unavailable.

### X7

**Adjust a recent operation and preview risky geometry changes** · `lowpoly-modler-c6e1.7` · [Index](#delivery-checklist)

Let authors tune an edit before accepting it and trial adjustment after commit without stacking geometry.

**Integration.** Build on [A3](#a3). Start with a numeric face operation using its original baseline. Show the affected count and Apply or Cancel, extending the same pattern to one destructive join. For post-commit changes allow replacement only at a proven unchanged history tip with one consistent undo record and a new revision. Otherwise offer a fresh preview.

**Tests first.** Exercise repeated numeric changes, canceled previews, selection changes, stale history, recovery cache, external edits, blocked operations, texture preservation and undo/redo. Never rewind silently past later edits.

**Demo.** Adjust a cut twice, undo to its original face in one step, then inspect and cancel a join without changing either part.

### X8

**Preview alignment and evenly distribute selected parts** · `lowpoly-modler-c6e1.8` · [Index](#delivery-checklist)

Make the anchor and affected objects visible before re-spacing a set.

**Integration.** Use the current editor as the baseline. Reuse alignParts and world bounds. Preview X, Y or Z alignment to the primary target and offer equal center spacing with fixed endpoints for three or more compatible parts. Use stable ordering and preserve existing lock and hierarchy checks.

**Tests first.** Test equal coordinates, different widths, nested rotated parents, mixed visibility, singular transforms and cancel. Verify one undo and no movement of fixed endpoints.

**Demo.** Line up three wheels, distribute them, switch axis and undo the operation once.

### X9

**Duplicate along an axis or create a mirrored counterpart** · `lowpoly-modler-c6e1.9` · [Index](#delivery-checklist)

Make repeated wheels, legs and paired assemblies quick to construct.

**Integration.** Use the current editor as the baseline. Use duplicateGroup, mirrorGroup and part equivalents in copyPart. Build a bounded count and signed spacing preview or a reflected copy across a chosen plane. Show the copy count, maintain handedness and use independent IDs and buffers. Apply the batch once.

**Tests first.** Check negative spacing, invalid counts, nonuniform parents, symmetric axes, named sides, textures, control IDs, protected branches, one undo and no source mutation. Explicitly reject unsupported rig copying.

**Demo.** Create a spaced row, mirror it to the other side, and edit one copy without changing its source.

### X10

**Show the difference between aligning and attaching a prop** · `lowpoly-modler-c6e1.10` · [Index](#delivery-checklist)

Make assembly behavior predictable for objects expected to follow a moving parent.

**Integration.** Use the current editor as the baseline. Extend propPlacementSockets and SocketDockingPanel. Preview the existing one-time fit as Align. Offer Attach to follow only when a legal owning group can be used. Compose the solved placement and rigid reparent operation into one edit. Preserve child pose controls and refuse animated or cyclic conflicts with a reason.

**Tests first.** Test free and surface-aligned placement, undo, locked sockets, wrong fit, negative scaling, reparent failure, independent copies and local wheel spin. Check an axle does not apply motion twice.

**Demo.** Align a handle, then attach another to a hand. Rotate the palm. Only the explicitly attached item follows.

### X11

**Clarify painting scope and connect related recoloring actions** · `lowpoly-modler-c6e1.11` · [Index](#delivery-checklist)

Show whether an edit will affect one face, a shared page or a whole assembly.

**Integration.** Build on `lowpoly-modler-oxt0`. In the Paint header expose target, channel, page owner and affected count. Offer existing make-paintable and reveal-page commands in context. Route eligible solid-color changes to the Solid Palette integration tracked by lowpoly-modler-oxt0. Keep assembly-wide themes distinct from texture painting.

**Tests first.** Test part switch during draft, mapped and protected faces, shared pages, independent props, Color and Height changes and invalidated target. Verify a preview is discarded before writing to a new target.

**Demo.** Explain the affected scope before recoloring one finger, undo once, then compare a theme across an entire assembly.

### X12

**Summarize the actual export camera and frame range** · `lowpoly-modler-c6e1.12` · [Index](#delivery-checklist)

Make the current Render output understandable before an export.

**Integration.** Use the current editor as the baseline. Derive a compact summary adjacent to WorkspaceRenderBar from the same resolved camera, gate, format and clip settings as the selected exporter. Show only fields used by that format. Keep the explicit return destination visible and preserve the current frame.

**Tests first.** Verify still versus clip, named camera fallback, GLB model-only versus animation, range changes, disabled reasons, dialog cancellation and return to Animate. Compare resolved settings in tests without producing files.

**Demo.** Select a camera and a clip, review the intended output, cancel and return to the same paused frame and target.

### X13

**Expose recovery health and named history entries** · `lowpoly-modler-c6e1.13` · [Index](#delivery-checklist)

Make it obvious what can be undone and whether crash recovery is current.

**Integration.** Use the current editor as the baseline. Attach bounded human-readable labels to existing EditorSession history transitions and show recent actions in the checkpoint UI. Use the UnsavedRecoveryCoordinator result for a separate recovery indicator. Keep explicit Save, backup and checkpoint restoration semantics. Never report an unsaved change as saved.

**Tests first.** Test undo/redo labels and branches, no-op and canceled actions, replacement, oversize and unavailable storage, pending writes, recovery load and clean save. Avoid additional project snapshots or write amplification.

**Demo.** Undo a named change and redo it, then demonstrate the correct unavailable-recovery message in an isolated profile.

### X14

**Make saved poses and mirroring discoverable** · `lowpoly-modler-c6e1.14` · [Index](#delivery-checklist)

Simplify saving, reusing and flipping a pose with the existing rig compatibility rules.

**Integration.** Use the current editor as the baseline. Reuse poseLibrary, resolvePoseBindings and AnimationRigPanel. Expose a few compatible starting poses on a known rig, select subsets, show matched counterpart pairs, and preview before staging. Explain how to set up Shared Rig when required. Preserve stored pose originals.

**Tests first.** Test missing counterparts, stale namespace, locked branch, incomplete mappings, mirrored handedness, preview discard and single-commit keys. Ensure project-specific poses stay in their project.

**Demo.** Choose a saved hand pose, preview a mirrored side, discard, then apply a subset on a compatible rig.

### X15

**Copy poses between frames and close a selected loop** · `lowpoly-modler-c6e1.15` · [Index](#delivery-checklist)

Give authors explicit scope before reusing a frame or closing a loop.

**Integration.** Use the current editor as the baseline. Use the timeline controller and animationEdits. Store a generation-scoped local pose clipboard with target IDs. Preview replacement at a destination frame. Offer range loop closure on selected node tracks using sampled start values without altering unrelated end keys. Keep full-clip Close loop intact.

**Tests first.** Check invalid range, missing starting key, collisions, out-of-scope cameras and tracks, stale targets, interpolation and exact undo. A second closure on a matching range is a no-op.

**Demo.** Copy a wrist pose to a later frame, close one track over the selected range and leave an unrelated animation unchanged.

### X16

**Grab a hand or foot to pose a two-joint chain** · `lowpoly-modler-c6e1.16` · [Index](#delivery-checklist)

Let an author position an endpoint directly in the stage.

**Integration.** Build on [A2](#a2). Route a viewport target drag through TwoBoneTargetPreview and twoBoneSolver with an explicit bend direction and rigid chain eligibility. Show unreachable limits, use existing Pose permissions, preserve Shift orbit and apply through staged transforms or Auto Key once.

**Tests first.** Check a straight limb, mirrored chain, impossible target, canceled drag, rotated parents, wrong submode and locked joints. Verify both segment lengths, finite rotations and no transient keys.

**Demo.** Drag a wrist to a reachable point, orbit for inspection, preview an unreachable point and cancel without changing the clip.

### X17

**Preview common motion presets on a selected target** · `lowpoly-modler-c6e1.17` · [Index](#delivery-checklist)

Offer short editable motions such as spin, bob, idle, swing and shake with predictable key ownership.

**Integration.** Use the current editor as the baseline. Generate bounded local transforms from the current pose for a chosen duration, axis, strength and repeat mode. Start with spin and bob. Use timeline collision summaries and key edits, explicit overwrite and cancellation. Sample rotations in intervals short enough to retain direction.

**Tests first.** Test no clip, frame bounds, deterministic shake, full rotations, seam continuity, existing key collisions, locked branches, Auto Key and unaffected targets. Restoring or canceling leaves no keys.

**Demo.** Preview a wheel spin and a bob, adjust duration, apply one motion and edit its ordinary timeline keys.

### X18

**Evaluate reusable chain presets and symmetric limb placement** · `lowpoly-modler-c6e1.18` · [Index](#delivery-checklist)

Explore quicker setup for a spine, neck, limb, tail or tentacle once basic Auto Bone works.

**Integration.** Build on [B3](#b3), [B5](#b5). Use saved fitting parameters and optional manual landmarks to preview one chain at a time. Mirror a confirmed chain in an explicit plane with new IDs and independent assignment review. Treat a humanoid template as user-placed landmarks. Record failures before considering automatic full-body recognition or mesh skinning.

**Tests first.** Exercise symmetric and asymmetric characters, swapped sides, missing limbs, bent tails, count changes, branched ambiguity and accidental cross-body assignments. Preserve the original rig and allow rejection per side.

**Demo.** Fit one limb, preview its mirror and correct a single counterpart. Compare time and errors with fitting the second side manually.
