# Modler desktop interaction and rigging contracts

## Overview

A laptop author should be able to add a hand, add a handle, orbit around the fit, edit a fingertip repeatedly and pose it. A custom segmented model should support the same posing tools after one assisted rigging operation. Keep existing native project files editable. The planning scope is the reviewed work in `lowpoly-modler-1q80` and the optional comparisons in `lowpoly-modler-c6e1`. This document specifies proposed behavior. [The plan](../implementation/plan.md) maps it to executable increments and demonstrations.

## Detailed requirements

| Area | Required outcome | Proposed interaction |
| --- | --- | --- |
| Camera | Ordinary drag still works after insertion. Shift + primary drag always orbits the current pivot or view target. | Reserve that press early, preserve supported Shift clicks and resume the previous tool after release. |
| Editing | Face and point controls stay in reach across successive actions. | Anchor a persistent tool header and focus, then remap the selection or describe what to select next. |
| Library | A visible way to choose another prop survives insertion. Each model is recognizable. | Fixed Scene entry and global Add share a browser. Offer a retained filter, accurate preview and explicit Add or Place choices. |
| Selection | No prop words over geometry, including during attachment. | Use whole-prop selection by default in Build, a named breadcrumb, explicit component editing and contextual pick targets. |
| Animate | Readable rows, predictable scrolling and an obvious next action. | One active list in Animate, separate view and edit-mode state, visible clip and target, actions attached to the timeline. |
| Prop bones | All 40 catalog items have useful controls without manual setup. | Authored local pivot groups, plus display handles for rigid roots. Preserve independent copies and personal reuse. |
| Auto Bone | Help place poseable bones along a selected body. | Fit, adjust, assign, test and apply a native rigid chain. Explain the limits of continuous geometry. |

## Architecture overview

```mermaid
flowchart TB
  User["Pointer, keyboard and menus"] --> Routes["Stage input and workspace guards"]
  Routes --> Camera["Camera rig"]
  Routes --> Panels["App and workspace panels"]
  Panels --> Catalog["Prop browser and placement"]
  Panels --> Shape["Shape actions"]
  Panels --> Animation["Rig and Pose tools"]
  Animation --> Fit["Auto Bone draft"]
  Fit --> Plan["Rigid hierarchy planner"]
  Assets["Built-in definitions"] --> Plan
  Plan --> Catalog
  Plan --> Candidate["Validated candidate"]
  Catalog --> Candidate
  Shape --> Candidate
  Candidate --> Session["EditorSession"]
  Session --> Project["ProjectDocument and archive"]
  Project --> View["Viewport, rig tree and timeline"]
  Camera --> View
  Fit -. temporary guides .-> View
```

Keep transient navigation, input capture, browser state and Auto Bone previews outside the saved document. Existing Shape, Paint and animation transactions keep their ownership rules. Reuse the current session and document validators. Only the final accepted document operation can add history. A compound action that changes several nodes still publishes once.

## Components and interfaces

Names in this table describe proposed boundaries. Reuse existing services where they already have the desired behavior.

| Owner | Input → output | Invariant |
| --- | --- | --- |
| Stage interaction | pointer facts, target class, active owner → pass, reserve, orbit, additive click or cancel | Exactly one owner for each pointer. Late events cannot complete a newer gesture. |
| Add controller | opener, source, query, scroll anchor, provider and ID → browse, insert, place or explain | Async results recheck their request, workspace, project generation and revision before editing. |
| Inspector | workspace, view, active action, target and result mapping → focus and scroll anchor | Mounting controls never changes the active tool or project. |
| Preview provider | catalog version or stored revision, style, size → disposable image source | Validate decoded project data. No dependency on the current editor camera or shared WebGL scene. |
| Animation controller | edit intent, submode, clip, target and guard state → allowed action or reason | Tree navigation preserves Pose or Rig, staged edits and draft values. |
| Rigid hierarchy planner | immutable baseline, ordered joint definitions, owners → validated candidate or structured refusal | World-space geometry and socket transforms remain fixed at rest. No partial publish. |
| Auto Bone controller | selection stamp, fit, overrides and optional test pose → draft display or final plan | Temporary bend never becomes rest geometry. Apply must match the last accepted unbent draft. |

### Pointer ownership

```mermaid
stateDiagram-v2
  [*] --> Idle
  Idle --> Reserved: eligible Shift press
  Idle --> Existing: ordinary tool or navigation
  Reserved --> Orbit: distance at least 4 CSS px
  Reserved --> Idle: release below threshold
  Orbit --> Idle: release or cancel
  Existing --> Idle: original owner finishes
  Reserved --> Idle: blur or lost capture
```

1. Evaluate a shared policy at the earliest 3D stage press, including the placement window capture listener. Resolve the actual composed path. Cover canvas, model-attached DOM handles and gizmos. Exclude menus, the sun dial UI, timeline, resizers, text fields, 2D canvas and dialogs. Existing active owners and touch pinch stay in control. Shift pressed midway cannot steal a stroke.
2. Shift with primary down wins over the saved camera mode and Alt for that press. Middle, right and ordinary Alt + left retain existing bindings. Record pointer ID, start, candidate additive selection, original camera mode, pivot and generation. Do not start a placement, transform, pivot change, key or brush transaction. Prevent the synthesized click from replaying the action.
3. At the existing threshold, orbit from the original press using one delta per event. Keep ownership even if Shift is released first. Retain the existing camera mode, pivot and working tool. An eligible release below threshold uses original additive selection semantics. Empty space, placement and paint produce no change. Freeze the placement transform until the next intentional hover.
4. End idempotently on up, pointer cancel, lost capture, blur, unmount or replacement. Release listeners and cursor state. Suppress clicks after cancellation. Apply existing draft cancellation policy to host interruption. Mere orbit must not dirty the scene, add an undo step, change saved cameras or trigger Auto Key.

### Library and tool continuity

* Keep **+ Add prop** and search reachable before and after insertion. On other workspaces, browsing is read-only. Cancel restores previous focus. On explicit add, close the dialog before evaluating workspace guards, re-resolve the selected card after the transition and execute exactly once. Guard against stale personal loads and duplicate events. Preserve the chosen card on refusal. If the opener disappeared, return focus to the global Add button.
* Use provider plus ID to distinguish duplicate names. Store query, source, category, focused item and scroll anchor per session. Card images should show real transformed geometry, face colors and depth using stable framing per model. Prefer precomputed built-in stills, with a versioned preview cache for user content. Create previews only for the browser, never as a side effect of project loading. Release unnecessary resources on close. A broken image never disables insertion.
* Reconcile legal selection after an operation. Inset returns its center, Cut its retained face, Join its surviving anchor. Keep surviving points on move and edge length edits. After replacement of a beveled edge offer a next-edge prompt and access to its face strip. Never act again using stale IDs. Cancel ends the preview. Keep the dock, current control and focus visible. Explicit Done exits through workspace guards.
* Select and reveal the current whole prop with a corresponding Inspector path. Entry into component editing is explicit. Never infer that two named groups can be merged. Suppress overlay text and inactive hit proxies while retaining accessible socket and joint names. Labels on other assets continue to respect their preferences.
* Keep one scroller per active Animate view and one timeline scroller for tracks. Preserve inactive views’ focus and scroll positions. Put the primary target, mode and active clip in fixed reachable controls. Show the next action for empty or staged states. Put nonblocking shared-pivot diagnostics in Details, with stable IDs for debugging. Keep hard errors next to their remedy. Use the existing animation guard on every command path.

## Data models

**UI only.** A request stamp contains session identity, generation, revision, active workspace, operation sequence and target IDs. Preview drafts also pin relevant editor state such as selection and protected masks. Drop stale responses. Browse-only state and panel preferences do not travel in the project.

**Rig plan.** A stable joint key maps to a display name, a parent key or null, a world-space pivot, a local frame and a set of independently movable nodes. Plan in parent-first order. Require a connected acyclic graph, finite nonsingular frames and one owner per moved unit. Socket groups remain attachment markers. Their authored transforms follow their existing owning assembly. No new serialized skeleton system is required.

**Rest preservation.** Use the hierarchy convention in [rigEdits](../../../../src/editor/rigEdits.ts). The new local matrix is the inverse new parent world matrix multiplied by the saved old world matrix. Preserve the local pivot during decomposition. Recompose and compare each result using the existing representability tolerance. Reject shear or a singular parent. Verify actual transformed vertices, child attachment points and unaffected branches. Use the same validation before applying an inserted library asset or an Auto Bone rig.

**Identity.** Scope joint keys to an asset definition or draft. Allocate fresh document IDs once per independent insertion. Never use display strings as global identity. Reuse a sole marked prop root only if the wrapper has no other semantic content. Preserve independently authored rigs, texture buffers, materials, IDs and keys of unrelated nodes. Act on the new copy. Existing documents must not be silently migrated. Ordinary native groups survive personal capture. Clips and project-level Shared Rig state remain outside personal captures.

### Auto Bone fitting contract

```mermaid
flowchart LR
  S["Snapshot selection"] --> V{"Eligible?"}
  V -->|No| E["Explain or open existing rig"]
  V -->|Yes| F["Propose start, tip and path"]
  F --> P["Adjust count and anchors"]
  P --> A["Review membership"]
  A --> T["Temporary test bend"]
  T --> P
  A --> C["Rebuild unbent candidate"]
  T --> C
  C --> G{"Same valid baseline?"}
  G -->|Yes| D["Single Apply"]
  G -->|No| E
```

* **Eligibility.** Start in Animate → Rig. Resolve selected roots, deduplicate descendants and preserve intentional groups as units. Offer explicit expansion into children for an unrigged assembly. Treat simple organizational parents separately from keyed or authored controls. Reject ambiguous protected branches. Never detach unrelated siblings. An active clip with unrelated tracks is allowed. Guard against pending IK, staged poses, playback, unsupported parents and out-of-date selection.
* **Fit.** Start with four spans and five points. An adjustable count of 1–32 is a proposed initial UI bound. Estimate the major axis of world samples weighted by surface area or equivalent uniform sampling. Fix sign deterministically using the largest absolute component with stable axis ties. Project bounds onto that axis. If the extent vanishes or the direction is ambiguous, ask for endpoints. Manual start, end and Reverse take precedence over automatic inference.
* **Curvature.** Use bins along the dominant direction to derive robust transverse centers. Handle an empty slice by marking uncertainty. Allow pinned bends, then resample between pinned positions along cumulative path length. Reject zero-length adjacent spans and counts smaller than the pinned intervals. Never force widely separated clusters or a fork into a confident chain. Use the manually corrected path when available. Propose boundaries near physical seams without shifting a pin.
* **Assignment.** Project representative samples of each movable unit onto the nearest point of the polyline. Accumulate support per span. Prefer the highest support with stable tie handling. Flag ties, spanning pieces, ambiguous branches and gaps. Manual reassignment wins until a structural change invalidates it. Confirm any intentionally unassigned part. Highlight ownership and descendants independently. Keep a fin joined to its chosen section. Never split a mesh implicitly.
* **Joints.** Place one control at the start of each span. Use the final point for the last direction and handle. Keep local axes continuous using the previous transverse direction projected onto the new perpendicular plane, with a stable fallback near parallel. Keep handedness consistent and flag a folded-back path. Derive parent-local frames before assigning children.
* **Preview.** Change the view using working overlays and temporary local pose overrides. A bend rotates one joint with descendants. Reset test and Apply always recover the unbent candidate. Preserve pinned endpoints through count changes. New selection, edits and project replacement invalidate pending preview work. For a continuous mesh, explain rigid motion before offering a whole-body control or an independent bones-only guide for later attachment.

## Error handling

| Condition | Response |
| --- | --- |
| Stale placement, fit or preview callback | Discard the result, release resources and offer a fresh start from the current selection. |
| Unknown source or missing thumbnail | Keep the card usable for a preview failure. For a missing payload, show a recoverable load error. Verify Medusa provenance before authoring R9. |
| Invalid rig or transform, animation conflict or protected target | Return the affected display path and actionable reason. Keep the original hierarchy, selection and history. Do not silently fall back to deleting keys. |
| Unresolvable assignment | Keep the draft and show the competing owners. Allow correction or cancellation. |
| Lost host, keyboard focus or interrupted gesture | Cancel the affected owner once. Remove previews, listeners and stale hit targets. Preserve prior committed edits. |
| Blocked transition or incompatible clipboard | Keep the original workspace and draft. Explain what must be resolved beside the attempted command. |

## Testing strategy

Each [implementation step](../implementation/plan.md) includes a failing case, integration target and demo. [Verification lanes](../research/verification.md) define shared invariants and evidence. Exercise both desktop and browser. A source review cannot establish live pointer behavior or first-time usability.

## Appendices

### Technology choices

Use native TypeScript, React, the existing Three scene math, immutable document commands and session guards. Prefer pure geometry and input decisions with thin stage adapters. Keep session-only settings local and versioned. Avoid new renderer instances per card, file migrations and runtime dependencies on external asset paths.

### Research findings

The [interaction review](../research/interaction.md) identifies overlapping input paths, UI state and already available commands. The [rig inventory](../research/rigs.md) maps each baseline asset to one implementation step and records which motions its geometry supports.

### Alternative approaches

A shortcut inside the camera resolver alone misses capture and handle paths. A global key listener that takes over any drag can interrupt painting and text fields. Binding one joint per mesh would produce buttons for screws and perforations. The proposed rigid grouping keeps explicit controls for useful motion. Full skin deformation, automatic human recognition and procedural regeneration are separate capabilities. Optional comparisons remain independent of the core delivery.
