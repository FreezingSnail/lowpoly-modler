# A beginner-first workspace and reusable prop library

## Overview

A first-time author opens Modler, chooses a cart body and wheels, positions them, changes the colors and saves a model. Later they select a wheel assembly, save it to My Props and use it on another vehicle. The second scene opens on a machine without their library. A more experienced author can edit a single spoke, paint a texture or animate the result.

**First proof of value** is a compact Build workspace that can insert, adjust and undo an editable object. **Core release** adds dependable personal reuse. Broader catalog production, guided customization and sharing have separate exit criteria.

## Detailed requirements

### Workspace and navigation

Preserve the retro palette, beveled controls and readable text. Reduce competing bars and permanent settings. Leave the stage visually dominant. Keep legible labels for common actions, focus indicators and tooltips with shortcuts. Avoid a separate beginner mode.

```text
 File   View   Undo  Redo     Project · saved         Save  Export  Find
 + Add object     Build    Paint    Animate    Render     Panels
 ┌──────┬───────────────────────────────────────────┬─────────────────┐
 │Move  │ View ▾   Frame    Solid ▾                 │ Scene     Find  │
 │Rotate│                                           │ ▾ Cart          │
 │Resize│                                           │   ▸ Wheel       │
 │Snap ▾│                Stage                      ├─────────────────┤
 │      │                                           │ Wheel           │
 │      │                                           │ Color  Size     │
 │      │                                           │ Edit parts      │
 │      │                                           │ Save as Prop    │
 └──────┴───────────────────────────────────────────┴─────────────────┘
 Selected wheel · Drag to move                     Esc cancels placement
```

| Current surface | Proposed home | Behavior to keep |
| --- | --- | --- |
| New Session, Open, Import, simplify on import, checkpoints | File, with options in the relevant dialog | Dirty guards, recovery, native picker errors, pending import retries |
| Orbit, Fly, Pan, orthographic views, cameras, frame and display | Compact viewport strip and View | Discoverable Frame, saved cameras, reversible Clean View, grid and overlays |
| Model / Object / Shape | Build, Edit shape, Done | Existing model submodes, keys 1–6, preview guards, Render return |
| Parts, filter counters, jumps, tools | Scene search and filter disclosure, contextual Properties | Hide, reveal, isolate, lock, multi-selection and named groups |
| Transform, Snap fields | Labeled rail with Snap toggle and settings disclosure | Numeric precision and keyboard resizers |
| Agent, access, bridge | Desktop Tools menu with a visible attention indicator for requests | Session continuity, no desktop-only commands on web |
| Paint, Animate, Render | Keep the existing workspaces and specialized tools | Brush drafts, 2D canvas, rig, dock sizing, camera state, export |

**Space budget.** In default Build at 100% zoom, start with 64 px for the rail, 280 px for the inspector, 14 px for dividers and at most 120 px total vertical chrome including borders. At 1280×800 this leaves about 922×680 before borders. Measure the actual stage minus persistent overlays. Target 60% at 1280×800 and 1440×900, 50% at 1024×700. Keep both panels open. At smaller sizes or high zoom, use overflow menus and dismissible panels before shrinking labels or clipping controls. No area target for open drawers, user-resized panels, Paint or Animate.

**Selection.** With nothing selected, show a quick start or scene summary. A part exposes name, color, size, duplicate, mirror and Edit shape. A group exposes transform, Edit parts and Save as Prop. Multiple roots expose group, align and Save as Prop. Put precision and specialist operations in named disclosures. Maintain current edit guards and surface a short reason when a likely action is unavailable. Support keyboard-only access, explicit Done and Escape for transient actions. Preserve active typing, mode shortcuts and draft state on focus changes.

**Editing a prop.** Click a prop in the viewport to select its root. Edit parts, a tree child or double-click enters the assembly. Show a breadcrumb for returning to the whole. Respect explicitly selected children while inside. Only mark inserted prop roots for this behavior. Leave ordinary groups, shape handles, Paint and Animate picking unchanged. Use validated, versioned group extras for the marker, with no dependency on a library ID. A missing marker falls back to ordinary group selection.

### Add and reuse

1. Add opens a temporary searchable drawer over the stage. Display Basic shapes, Built-in, My Props, Favorites and Recent as providers become available. Keep the last filter during the session. Match normalized names first, aliases and tags second. Show an explicit clear-filter action. Empty projects offer Add and Open without forcing a dialog.
2. A single activation inserts a copy at a predictable ground point near the camera target and selects it. Offset repeat insertions by measured bounds so the second copy is visible. Offer Frame if out of view. A separate Place action or drag enters preview. Keyboard users can choose either path. Avoid accidental commit on a canceled drag.
3. Save as Prop opens a dialog with a suggested editable name, optional tags and collection, included part count, preview and a concise description of what will transfer. Saving affects only the library. Show View in My Props on success. Collision creates a distinct ID. Replace is a separate explicit action.
4. Allow a local library to grow independently of open projects. Deleting, replacing or uninstalling a library entry must never affect copies already inserted. Built-ins can be customized and saved to My Props.
5. New from starter is the only catalog choice that replaces the project. Put it in New and the optional start screen. Preserve recovery and unsaved work prompts. Avoid suggesting unimplemented categories.

## Architecture overview

```mermaid
flowchart TD
  Shell[WorkspaceShell and workspace state] --> Browser[Add browser]
  Shell --> Props[Selection properties]
  Props --> Capture[Selection extraction]
  Capture --> Codec[Native archive codec]
  Codec --> Local[Local library]
  Browser --> Catalog[Catalog index]
  Catalog --> Local
  Catalog --> Bundled[Bundled manifest]
  Catalog --> Basic[Primitive factory]
  Local --> Plan[Validate and plan insertion]
  Bundled --> Plan
  Plan --> Ghost[Optional placement preview]
  Ghost --> Apply[One guarded session edit]
  Plan --> Apply
  Basic --> Apply
  Apply --> Scene[Ordinary editable project]
```

## Components and interfaces

Proposed module boundaries below keep React, persistence and document edits separate. Names are suggestions for implementation.

| Owner | Contract |
| --- | --- |
| src/ui/WorkspaceBar, WorkspaceToolRail, WorkspaceShell, sidebarLayout, workspaceLayout | Presentation, menu placement, panel sizing and focus. Keep workspaceState as the mode authority. |
| src/ui/commandRegistry and SelectionInspector | Derive action labels, aliases, visibility, guard reasons and handlers from existing editor state. Use the same actions for menus and search. |
| src/ui/PropBrowser and SavePropDialog | Query providers, preview metadata, trigger insertion and communicate failures. No filesystem access inside components. |
| src/editor/propFragment | Pure capture(document, rootIds, options) returns a validated static document, summary and warnings or a typed refusal. |
| src/editor/propInsert | planInsert(target, fragment, placement, prefix) returns the candidate document and fresh root. Share remapComponentDocument and appendImportedModel. Avoid parsing agent requests or invoking a desktop dialog. |
| src/storage/propLibrary | list, read, create, replace, rename, move, trash, restore. Require an expected revision for destructive writes. Handle schema upgrades and stale tabs. |
| src/viewport/propPlacement | Reuse picking, transformed bounds, snap and fit math. Own transient ghost lifetime and return placement transforms. |
| src/App.tsx | Compose controllers, supply existing handlers and session guards, dispatch successful selection and status changes. Keep data algorithms out of App. |

```mermaid
sequenceDiagram
  participant U as Author
  participant B as Browser
  participant L as Provider
  participant P as Planner
  participant S as Session
  U->>B: Add or Place
  B->>S: Read document identity and revision
  B->>L: Read selected entry
  L-->>B: Standalone fragment
  B->>P: Validate and remap once
  opt Place
    P-->>U: Preview root transform
    U->>B: Confirm
  end
  B->>S: Check identity, revision and edit guards
  alt Current
    S-->>U: Apply once and select root
  else Changed or canceled
    B-->>U: Discard candidate and offer retry
  end
```

## Data models

- **Catalog entry v1** has stable provider-scoped ID, revision, name, category, aliases, tags, thumbnail reference, payload reference, bounds in meters and optional attachment hints. Bundled entries include source, author and distribution approval. Treat user labels as plain text. Keep favorites and recents keyed by provider and ID.
- **Payload** is a minimal native .lowpoly archive or an equivalent deterministic built-in builder result. Use the existing versioned archive reader and writer. A saved project never fetches library bytes at open. Do not persist custom runtime mesh types.
- **My Props v1** uses an IndexedDB database scoped to app origin and profile. Separate searchable metadata, immutable payload bytes, optional thumbnail cache and preferences. One transaction publishes metadata and bytes. Generate thumbnails later from an isolated copy, keyed by ID and revision, and ignore stale results. Bound decode concurrency and dispose GPU resources. No thumbnails of the user's live scene.
- **Portable collections v1**, deferred to F2, contain a versioned manifest and bounded native payloads. Regenerate thumbnails on import. Reject unknown major versions, unsafe paths, duplicate IDs or entries, excessive expanded sizes and invalid documents before publishing. Never execute embedded content.
- **Color roles** are optional annotation on supported part or group extras, mapping local faces to primary, secondary, metal, accent, glass or emission. Validate against actual faces and existing extras limits. Remap face IDs on insert and duplication. Drop stale annotations after topology changes. Preserve untagged and textured surfaces. Split shared material bindings when needed to protect unselected users.

### Capture and insertion invariants

1. Read the committed rest document and a pinned selection. Exclude animation, cameras, project extras, shared rig, presentation, external links and generator ownership. Explain omissions, especially when the visible pose differs. Include every descendant of a chosen group and disclose hidden or locked counts. Respect read and edit restrictions. Deduplicate descendants of selected ancestors.
2. Preserve relative world geometry, scale, pivots and orientation. Use an authored placement point or bottom center of exact world bounds. Rebase top-level nodes around that point. Preserve representable ancestor transforms for nonuniformly scaled and rotated parents. Verify transformed vertices against the source up to the common offset within 1e-5 m on meter-scale fixtures. Reject nonrepresentable transforms with recovery guidance. Retain authored sockets.
3. Collect only reachable materials, faces, referenced pages and dependent layers. Copy full referenced pages including normal and height data. A shared atlas may include unrelated pixels, so disclose this before saving or sharing. Assign an external texture owner to a deterministic included referencing part. Clone all mutable buffers. Resolve linked copies to self-contained data or block unsupported cases explicitly.
4. Validate, encode and decode before publishing. Use an allowlist of safe extras. Preserve valid sockets, intentional prop metadata and color roles. Keep within archive and extras budgets. Avoid repeated identity wrappers by recognizing and normalizing a previously inserted single prop root without flattening meaningful groups.
5. Remap every dependency into a fresh namespace against the target. Validate the entire candidate. Check session identity, revision, mode, active gestures and current operation token again after async work. Commit one ordinary session edit. Select and reveal the new group. Undo restores the previous scene and a valid selection. Redo restores the copy without rereading the library.

### Placement and customization

Keep scene placement transient. Compute ray hits against visible eligible geometry, excluding the ghost. Fall back to a marked ground target when valid. Keep the default orientation upright, opt into surface alignment, then translate using the extreme vertex along the contact normal. Show rotate and snap controls. A miss with no ground intersection disables commit. For sockets, match authored compatibility hints, use existing socket-fit math and let the user choose when several targets qualify. Never silently rescale or attach. Commit the previewed transform through the same insertion operation.

Apply palettes to annotated solids in the selected assembly only. Preview from the original state on every change. Preserve alpha and lighting flags. Provide Reset, Cancel and Apply. Initial themes are Industrial yellow, Arctic research and Retro science fiction. Add Desert salvage, Pastel toy and Weathered maritime after the pilot. Keep configurable objects experimental until the wheel demonstrates safe handling of manual edits.

## Error handling

| Condition | User outcome and state guarantee |
| --- | --- |
| Selection changed, project replaced, edit active | Discard stale work, explain what changed and allow retry. No history entry. |
| Corrupt entry, missing dependency or invalid transform | Identify the affected item. Keep other entries usable and the current scene unchanged. |
| Storage disabled, private profile or quota exceeded | Explain device-local scope. Offer Save fragment and explicit session-only reuse. Never report durable success on failure. |
| Missing thumbnail or context loss | Named placeholder with retry. Insertion remains available for valid data. |
| Canceled placement, workspace switch or lost pointer capture | Remove preview and listeners, release capture, preserve selection and return focus. |
| Failed migration or conflicting replacement | Keep the old record, offer reload or recovery, never reset the whole library automatically. |

## Testing strategy

Write failing pure tests for each transition, geometric invariant and storage result before UI integration. Pair them with real DOM tests for focus, pointer and keyboard behavior. Use disposable native archives and profiles. Test browser and packaged desktop separately, including restart. Keep current toolbar, workspace, paint, rig, animation, agent and archive regressions. See the [study protocol](../research/validation.md) and [step contracts](../implementation/plan.md).

## Appendices

### Technology choices and alternatives

Reuse the React workspace shell and native documents. A second simplified editor would require duplicating selection, history and mode rules. A browser-only file handle would be unreliable across host profiles. IndexedDB shares one interface across web and Tauri, pending real restart evidence. If a supported WebView fails, adapt the same repository interface to app-local native storage and retain the backup route. Linked instances and arbitrary generated objects would make edit ownership ambiguous in the pilot.

### Research findings

The [source review](../research/editor.md) documents the supported primitives, component behavior, viewport baseline and prior user feedback. The [asset brief](../implementation/catalog.md) governs the proposed inventory and source verification.
