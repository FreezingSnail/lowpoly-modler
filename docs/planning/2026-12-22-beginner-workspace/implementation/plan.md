# Implementation plan

[Design contracts](../design/detailed-design.md) · [Asset brief](catalog.md) · [Validation protocol](../research/validation.md)

## Delivery index

Epic `lowpoly-modler-ydco` is the progress record. Each row maps to one Bead and one demo below. Waves describe user outcomes. The Requires column and Beads edges define actual blockers, allowing independent work to overlap. S means localized UI, M spans a controller and integration, L has geometry, persistence or cross-host failure modes. These are relative scope estimates, not dates.

| Step | Bead | Deliverable | Size | Requires |
| --- | --- | --- | --- | --- |
| A1 | `lowpoly-modler-ydco.1` | Give Build a compact laptop layout | M | None |
| A2 | `lowpoly-modler-ydco.2` | Make Scene and selection properties predictable | M | A1 |
| A3 | `lowpoly-modler-ydco.3` | Make common actions discoverable by name | S | A2 |
| B1 | `lowpoly-modler-ydco.4` | Replace the primitive dropdown with a visual Add browser | M | A1 |
| B2 | `lowpoly-modler-ydco.5` | Insert the first editable built-ins as independent groups | M | B1, A2 |
| B3 | `lowpoly-modler-ydco.6` | Ship a pilot kit with grip and support hands | M | B2 |
| C1 | `lowpoly-modler-ydco.7` | Capture a selection as a reusable local prop | L | B2 |
| C2 | `lowpoly-modler-ydco.8` | Make personal libraries reliable on web and desktop | M | C1 |
| C3 | `lowpoly-modler-ydco.9` | Organize, replace and remove personal props safely | M | C2 |
| C4 | `lowpoly-modler-ydco.10` | Add a second curated set for everyday modeling | M | B3 |
| D1 | `lowpoly-modler-ydco.11` | Preview and place props on the ground or a surface | L | B2 |
| D2 | `lowpoly-modler-ydco.12` | Offer compatible attachment points during placement | M | D1, B3 |
| D3 | `lowpoly-modler-ydco.13` | Bring the shipped library to 40 distinct props | M | C4, D2 |
| E1 | `lowpoly-modler-ydco.14` | Recolor an entire assembly with coordinated palettes | M | C1, B3 |
| E2 | `lowpoly-modler-ydco.15` | Expose beginner actions with safe previews | M | A3, D1 |
| E3 | `lowpoly-modler-ydco.16` | Offer editable starters and an optional guided first build | M | C3, D2, E1 |
| E4 | `lowpoly-modler-ydco.17` | Finish palettes and starters across the launch catalog | M | D3, E3, E2 |
| F1 | `lowpoly-modler-ydco.18` | Pilot configurable wheels without destructive regeneration | M | E4 |
| F2 | `lowpoly-modler-ydco.19` | Move collections between installations with prop packs | L | E4 |

```mermaid
flowchart LR
  A1 --> A2
  A2 --> A3
  A1 --> B1
  B1 --> B2
  A2 --> B2
  B2 --> B3
  B2 --> C1
  C1 --> C2
  C2 --> C3
  B3 --> C4
  B2 --> D1
  D1 --> D2
  B3 --> D2
  C4 --> D3
  D2 --> D3
  C1 --> E1
  B3 --> E1
  A3 --> E2
  D1 --> E2
  C3 --> E3
  D2 --> E3
  E1 --> E3
  D3 --> E4
  E3 --> E4
  E2 --> E4
  E4 --> F1
  E4 --> F2
```

## Integration and release strategy

- **First useful demo** follows A1 → A2 and B1 → B2. A3 search can follow. Keep the existing primitive handler callable throughout.
- **Core release** joins A1–A3, B1–B3 and C1–C3. Ship it without waiting for 40 objects, placement, starters or packs. Treat C4 as independently releasable content.
- **Expanded release** ends at E4 with the first five waves complete. F is optional follow-on scope. If resources tighten, defer additional assets, palette variants and procedural controls before compromising independent copies or safe storage.
- **Integration ownership** keeps shared App.tsx, workspace event routing, global CSS and manual navigation changes serial. Isolate document planning, storage, catalog data and placement math in their own modules. Merge changes to shared remapping after checking existing component behavior. Do not gate the human UI on desktop agent availability.
- **Recovery** keeps primitive insertion callable if catalogs fail. Disable a broken provider independently. Retain the previous library schema reader through migration. If placement regresses, keep quick insertion and ordinary transforms. If a pilot item fails, remove its manifest entry without invalidating already inserted geometry.

## Per-step quality gates

Start with a failing targeted test, implement the smallest functional route, integrate with the previous demo and run that route again. Use `npm run typecheck`, `npm test` and `npm run build` for integrated source changes. Use `npm run manual:check` for help changes. Exercise relevant toolbar, sidebar, workspace, socket and archive tests, then real host journeys with disposable profiles. Keep existing behavior assertions when replacing obsolete layout selectors. Record commands, results and gaps on the individual Bead. No automated test substitutes for the [participant protocol](../research/validation.md).

## Wave 1 · Reclaim the workspace

A1 is the first change. A2 and B1 can then proceed independently. A3 is useful but can ship after the library pilot.

**Exit criteria.** Default Build meets the laptop area budget. A keyboard and trackpad user can still reach the existing commands and leave Shape safely.

### A1 · Give Build a compact laptop layout

**Implementation.** Measure the existing shell before changing it. Compress the header into project actions and workspaces, expose File and View menus, keep Save, Undo, Redo and Add visible. Move Snap values into a disclosure. Set the labeled Build rail and inspector defaults to 64 and 280 px. Preserve workspace-specific sizes for Paint and Animate. Route Add to the current primitive menu until B1.

**Tests.** Start with workspaceLayout and toolbar containment tests at all three sizes. Measure the unobscured drawing area, keyboard separator restoration, menu clipping, zoom reflow and access to import, simplify, camera, display, automation and export.

**Integrated demo.** With default panels open at 1280×800, at least 60% of the window is usable stage. Add a cylinder, orbit, frame, save and recover collapsed panels using only visible controls.

### A2 · Make Scene and selection properties predictable

**Implementation.** Split the inspector into independently scrolling Scene and Properties with a draggable divider. Move file recovery and checkpoints into File. Show selection-specific actions using current edit guards. Display Build for Model and Edit shape for Shape, with a clear Done action. Preserve internal mode IDs, keyboard commands, and restore behavior.

**Tests.** Exercise empty, part, group, mixed, locked and hidden selections, tall trees, lost selection, shape preview cancellation, paint drafts, timeline scrub, Render return and both hosts’ agent entry points.

**Integrated demo.** Find a part in a 100-node tree, change its color, pull a whole face, return to its group and undo without losing the tree position. Update the workspace tour.

### A3 · Make common actions discoverable by name

**Implementation.** Add a visible Find command action and keyboard shortcut checked against existing bindings. Search a shared registry of labels, synonyms, availability reasons and existing callbacks. Start with frame, group, mirror, duplicate, ground, bevel, snap, save, and workspace switches. Show one relevant next gesture in the status area.

**Tests.** Test alias ranking, unavailable reasons, focus return, text input isolation, empty results and keyboard-only invocation. Match the actual guards of each underlying action.

**Integrated demo.** Find Round edges by typing bevel or round. On a box, learn how to select an edge, preview a bevel and cancel. No duplicate action implementation.

## Wave 2 · Prove the visual library

Integrate B1 with A2 before editing selection behavior. B2 is the earliest editable prop demo. Use the first three items to validate the format before authoring nine more.

**Exit criteria.** Twelve built-ins and nine shapes are browsable. Insert twice, edit one hand, undo, save and reopen. Run the cart observation before expanding the kit.

### B1 · Replace the primitive dropdown with a visual Add browser

**Implementation.** Implement the searchable Add drawer and Basic Shapes provider with all nine current choices. Use labeled silhouettes, category filters, a single keyboard focus model and a dismissible empty-scene invitation. Keep segment count and smooth shading inside round shape options. Retain handleAdd, paint allocation and selection behavior.

**Tests.** Start with catalog search and keyboard tests, then DOM checks for click, Escape, no results, narrow screens, all nine choices, and paint-ready fallback. No empty categories or inert controls.

**Integrated demo.** From a blank project add a tube by search, adjust its sides, undo, then add a box without opening technical settings. Restore focus to the opener on cancel.

### B2 · Insert the first editable built-ins as independent groups

**Implementation.** Add a built-in provider with stool, crate and wheel. Derive the stool from projectTemplates. Use the static fragment contract and the component remapper through a typed native editor operation. Place at a predictable visible ground point, select one named root, expose Edit parts and return to group. Load only the chosen payload.

**Tests.** Test twice-inserted ID collisions, tree depth after reinsertion, bounds, busy and stale session rejection, immutable material edits, project state preservation, one-step undo and redo, native archive round trip and current MCP behavior.

**Integrated demo.** Insert a stool twice, resize one leg, move its parent and reopen the scene with both groups intact. Undo a separate insertion in one step.

### B3 · Ship a pilot kit with grip and support hands

**Implementation.** Author the 12-item pilot manifest in the design. Verify hand provenance, normalize pivots, orientation and scale, and tag searchable names. Bundle thumbnails and payloads separately. Record source and permission per item. Include an illustrated-in-text quick start in the manual.

**Tests.** Validate the manifest, duplicate IDs, missing assets, search aliases, clean archive round trips, meaningful names, compatible dimensions and both hand poses against the handle. Run the first-build observation in the research guide.

**Integrated demo.** Search hand, add both poses and adjust one finger. Assemble a small cart with a body and wheels. Record actual source attribution and usability findings or an explicit evidence gap.

## Wave 3 · Make personal reuse dependable

C1 is the shortest route from the B2 demo to My Props. C2 and C3 harden it. C4 advances independently after the pilot. If capacity is limited, protect C1–C3 before adding content.

**Exit criteria.** Personal props survive real restarts on both hosts. A changed or deleted record cannot change prior scenes. The catalog reaches 24 items with a second coherent assembly.

### C1 · Capture a selection as a reusable local prop

**Implementation.** Add Save as Prop for part, group or multiple roots. Preview included parts, static scope, shared textures and omitted features. Extract a self-contained fragment, encode and validate, then atomically store metadata and bytes in IndexedDB. Expose My Props with name, tags, placeholder and insert using B2. Keep private or unavailable storage errors clear.

**Tests.** Start with nested transformed parents, shared pages owned outside selection, unsupported shear, locked or hidden children, stale revisions, quota abort and document immutability. Exercise actual reload and new project on the web.

**Integrated demo.** Save a customized wheel, create another project, add it twice and edit one copy. Saving to the library leaves scene history, dirty state and project identity unchanged.

### C2 · Make personal libraries reliable on web and desktop

**Implementation.** Add storage health and recovery, migration handling, versioned compare-and-swap edits and lazy thumbnail generation from isolated fragments. Validate real Tauri WebView persistence across relaunch on supported hosts. Keep an in-session fallback clearly labeled and offer native fragment download and reimport for recovery.

**Tests.** Test aborted migration, unsupported schema, stale tabs, quota, damaged payload, missing thumbnail, canceled picker and failed decode. Use disposable profiles and real application restarts. Mock tests cannot establish desktop persistence.

**Integrated demo.** Relaunch and find the same prop and thumbnail. Simulate a failed write and recover by saving the fragment locally. Other records and projects still open.

### C3 · Organize, replace and remove personal props safely

**Implementation.** Add Favorites, Recent, collections, rename, tag editing, replace from selection with confirmation, and reversible removal. Use stable IDs and separate preferences for built-ins. Add a visible Save as Prop menu and keyboard path. Handle same-name entries without silent replacement.

**Tests.** Test duplicate names, rename while filtered, replace rollback, restore after delete, cross-tab conflicts, read-only built-ins, recent pruning and missing storage. Repeat the personal library journey with a novice.

**Integrated demo.** Replace a favorite, insert the updated version and verify earlier scene instances are unchanged. Delete and restore the library entry. Document browser storage scope and backup steps.

### C4 · Add a second curated set for everyday modeling

**Implementation.** Expand to 24 distinct props using the second set in the design. Fix pilot friction before repeating it. Provide concise names, synonyms, placement origins, consistent scales, and one recipe for the radio or storefront.

**Tests.** Run manifest and round-trip checks on every item. Check search results for common names, keyboard browsing, thumbnail fallback, cold catalog loading and that opening Add does not decode all payloads.

**Integrated demo.** Build a recognizable radio or shopfront using the catalog plus basic shapes. No asset requires point editing to look usable.

## Wave 4 · Make placement feel natural

D1 may start from B2 while C work proceeds. D2 requires pilot assets. D3 waits for both attachment behavior and the second catalog set.

**Exit criteria.** Click, keyboard and drag placement agree, cancellation is clean, hand and wheel attachments work, and 40 distinct objects meet the asset brief.

### D1 · Preview and place props on the ground or a surface

**Implementation.** Add Place beside the fast Add action. Share one transient placement controller for drag, click-to-place and keyboard use. Project a ghost onto valid surfaces or the ground using transformed bounds. Support rotate, optional align to surface, numeric adjustment, Enter and Escape. Commit once through B2.

**Tests.** Test transformed and sloping surfaces, misses, offscreen targets, hidden geometry, high DPI, pointer capture loss, Escape, focus loss, changed document, keyboard parity and preview disposal. Check orbit still works.

**Integrated demo.** Place a crate on a rotated platform, cancel another placement, then undo and redo the first. Scene history never sees ghost geometry.

### D2 · Offer compatible attachment points during placement

**Implementation.** Add authored sockets to hands, handle, chassis and wheels. Use the existing fit planner in a transient combined document. Present compatible points with names, highlight and an explicit Attach choice. Allow cycling or ignoring suggestions. Keep the precise Dock panel.

**Tests.** Start with incompatible and ambiguous matches, missing metadata, rotated and scaled parents, invalid scale, locked targets, stale previews and solver parity. Verify hand contact and wheel axle orientation.

**Integrated demo.** Attach a grip hand to its handle in one undoable insertion. Choose another target by keyboard. With no match, normal placement still works.

### D3 · Bring the shipped library to 40 distinct props

**Implementation.** Add the final 16 catalog items and retrofit relevant pilot sockets. Review all 40 for stylistic consistency and useful silhouettes. Keep category data and assets out of App. Publish a searchable inventory and two assembly recipes.

**Tests.** Run every asset through insert, edit, undo, reopen and thumbnail checks. Verify category counts, source records, offline bundled desktop lookup, web subpath resolution and bounded thumbnail loading.

**Integrated demo.** Make a small wheeled vehicle and a character accessory from the shipped catalog. All 40 entries are usable offline in the packaged desktop app.

## Wave 5 · Help people finish a model

E1 can start with capture and pilot assets. E2 reuses the command and placement paths. E3 needs reliable personal reuse and attachments. E4 integrates the results.

**Exit criteria.** Six editable starters, six palettes, plain-language operations and the full kit pass technical checks. Report first-build outcomes against the participant targets.

### E1 · Recolor an entire assembly with coordinated palettes

**Implementation.** Define optional named color regions for solid faces, preserve them through save and insertion, and expose swatches with live preview, reset and Apply. Ship three palettes. Reuse solid palette operations with selection scoping. Add roles to the pilot assets.

**Tests.** Test shared materials outside selection, identical colors in distinct roles, unsupported painted surfaces, alpha, emissive settings, undo, cancel and role survival after archive round trip.

**Integrated demo.** Recolor a hand and handle together, preserving highlights and textured areas. Save the result as a prop and recolor the inserted copy independently.

### E2 · Expose beginner actions with safe previews

**Implementation.** Offer contextual Place on floor, Center, Mirror, Repeat around and Round edges actions through existing transform, alignment, radial and bevel operations. Use plain language, show affected selection and units, and surface the existing advanced controls for precision.

**Tests.** Test disabled reasons, valid and invalid edge selections, point clutter on a cylinder cap, whole-face pull, radial preview cancel, linked paint guards and command search parity.

**Integrated demo.** Build a hub with repeated bolts and rounded edges, recover from an invalid choice and undo the last operation. Update the modeling guide.

### E3 · Offer editable starters and an optional guided first build

**Implementation.** Offer cart, robot and storefront in the dismissible start surface alongside empty scene and Open. Compose editable starter documents from versioned assets. Route replacement through the existing dirty-project lifecycle. Offer short contextual hints and preserve skip preference.

**Tests.** Exercise startup with recovery pending, unsaved work, canceled replacement, missing assets, keyboard navigation, skipped hints, template isolation and export/reopen. Run the timed first-build guide.

**Integrated demo.** Start a robot, swap an accessory, recolor, save and reopen. An experienced user can bypass the chooser. Publish a beginner tutorial with observed friction and outcomes.

### E4 · Finish palettes and starters across the launch catalog

**Implementation.** Add roles where applicable across the 40 assets, document exclusions, expand to six palettes and add aircraft, creature and handheld tool starters. Resolve the highest-impact first-build issues and update help and navigation. Recheck usability after corrections.

**Tests.** Validate every starter, palette isolation, cross-host loading, blank-project path, existing advanced workflows and all three participant journeys. Report task outcomes separately from technical passes.

**Integrated demo.** Demonstrate a 15-minute beginner build, personal reuse in another scene and an expert round trip. Publish release evidence with measured results and unresolved limitations.

## Wave 6 · Extend proven workflows

Post-launch scope. F1 and F2 are independent experiments. Prioritize by observed requests for customization or transfer. Neither blocks the first five waves.

**Exit criteria.** One configurable object protects manual edits. Portable collections round-trip without mutating the active scene or partially importing an invalid pack.

### F1 · Pilot configurable wheels without destructive regeneration

**Implementation.** Use one editable wheel family to expose diameter, width and spoke count. Preview from deterministic geometry, preserve supported material choices and sockets, and detach or create a fresh copy after incompatible edits. Keep ordinary static insertion available.

**Tests.** Test invalid ranges, regenerated dimensions, edited geometry, undo and redo, stale preview, archive reopen and static fallback after Save as Prop.

**Integrated demo.** Configure two different wheels, edit a spoke, then attempt regeneration without losing the manual edit. Record whether the approach warrants more families.

### F2 · Move collections between installations with prop packs

**Implementation.** Add local export and import for selected collections with a versioned data-only manifest and native prop payloads. Preview contents, explain conflicts and allow skip or import as copy. Validate the entire pack before an atomic write. Document limits and portability.

**Tests.** Test oversized, malformed and duplicate entries, invalid paths, unsupported versions, stale library, quota rollback, canceled pickers, round trips between desktop and web and unchanged open scenes.

**Integrated demo.** Move a collection between clean profiles, resolve a name conflict, insert an item, then demonstrate that a broken pack imports nothing.
