# Desktop usability review

The first pass should make the active mode, target, and preview state visible while keeping the 3D viewport usable at laptop widths. The review uses current editor code, checked-in desktop screenshots, and read-only inspection of the live frigate. The frigate provides a scale reference of 905 parts, 46 groups, and 42 paint pages across the project.

## P1 · Keep the camera and mode controls reachable

The 1024 px desktop capture cuts the camera row off at the right edge. Quick views and framing share a nonwrapping group with camera creation, replacement, deletion, background, lighting, and Undo. The mode group exposes Shape, Paint, and Animate. Returning to Object requires toggling the current mode or selecting a transform tool, which can also change the active tool. [1024 px capture](../../evidence/lowpoly-modler-z50/z50-point-light-panel-open.png) · [Toolbar code](../../src/App.tsx#L7499) · [Toolbar layout](../../src/App.css#L157)

Give Object, Shape, Paint, and Animate explicit mode buttons. Keep framing, quick views, and Undo reachable. Move saved-camera management behind the camera picker and consolidate export formats under Export. Keep the existing shortcuts and make them visible in the corresponding controls. At 1024 × 700, 1280 × 800, and 1440 × 900, all actions should remain reachable by keyboard and pointer with no horizontal page scroll. Test with a long saved-camera name and both Paint and Animate controls visible in their respective modes.

## P1 · Give temporary lighting preview a visible exit

Paint's Lit view changes the 3D viewport through App-level state. Leaving Paint unmounts the texture panel that owns the toggle. The viewport still receives the preview flag, and the mode transitions do not clear it. This creates a path to temporary lighting persisting in Object, Shape, or Animate with its controls hidden. [Preview state and rig](../../src/App.tsx#L865) · [Mode transitions](../../src/App.tsx#L3934) · [Paint-only preview controls](../../src/ui/TextureCanvas.tsx#L1922)

Show an unmistakable **Lighting preview** indicator and exit control in the 3D viewport while the preview is active. Restore the saved rig on mode exit, project replacement, or Escape when no more specific editor action owns Escape. In the Light panel, distinguish display helpers and temporary comparison controls from settings that modify the project. Test both pointer and shortcut exits and assert that they leave project revision and dirty state unchanged. The planned normal bake can reuse this comparison surface.

## P2 · Make the Paint target and channel visible

The floating texture panel combines page selection, paint navigation, UV controls, height tools, normal import and lighting comparison. Its page buttons wrap inside the fixed-width panel, and shared-page scope is written as a full part-name list. The no-texture state tells users to add a primitive even though the toolbar can make an existing solid face paintable. Height mode is indicated in the texture panel while the global paint toolbar still presents a color input. [Texture panel layout](../../src/App.css#L880) · [Page picker and empty state](../../src/ui/TextureCanvas.tsx#L1330) · [Shared page scope and height controls](../../src/ui/TextureCanvas.tsx#L1539) · [Paint toolbar](../../src/App.tsx#L7788)

Put the selected part or face, page name, and **Color / Height** channel in a persistent Paint header. Add **Reveal face's page** and offer a searchable page picker when multiple pages are available. Put relief and UV controls in distinct sections in a resizable, collapsible panel. Summarize shared scope with the number of affected parts and make the list expandable. Offer **Make face paintable** in context when a solid face is selected, and show the appropriate input for the active channel. Validate switching between a solid face, a mapped face, and a shared page in the frigate while keeping the 3D comparison visible at 1024 × 700.

## P2 · Make large selections manageable in Parts

Parts already has name search, Reveal, and a restore action for the last hidden subset. It has no visible filter for selected, hidden, or locked parts. The hierarchy is rendered as nested lists with focusable controls for each row. Users seeking a group or checking a multi-selection have to use names, disclosure, and individual rows. [Hierarchy rendering](../../src/App.tsx#L6744) · [Search and selection actions](../../src/App.tsx#L8282)

Add selected, hidden, and locked filters, show the primary target and its group path, and keep the selection count visible above the list. Support arrow-key tree navigation and range selection with the existing selection semantics. When a filter excludes the target, Reveal can temporarily show its path while preserving the active filter. Validate locating a named part, inspecting a multi-selection spanning groups, and exposing hidden or locked members on the frigate. Measure expanding the largest relevant group before choosing whether to virtualize rows.

## P2 · Put operation state beside its controls

Global messages for imports, exports, and other operations are rendered at the end of the scrollable Parts tab. That body is hidden when the desktop Agent tab is active. The visible Parts footer always says Ready. Save exposes its dirty state in a tooltip, and the title strip does not identify the open project. Weld configuration appears above the list while Join is in the lower Tools section, so it is hard to compare the two when working with a long selection. [Title and file controls](../../src/App.tsx#L7159) · [Weld controls](../../src/App.tsx#L8343) · [Join controls](../../src/App.tsx#L8987) · [Status and footer](../../src/App.tsx#L9204)

Put the project name, unsaved state, and current operation in persistent chrome shared by Parts and Agent. Show recoverable errors beside the action and keep blocked reasons visible. Put Join and Weld beside each other with an explanation of what happens to geometry and paint, and show the destination before running either action. Validate import failure, save state, and canceled or blocked mesh operations while the Parts list is scrolled and with Agent active.

## Verification during review

The existing sidebar width, parts tree, texture canvas geometry, and lighting panel suites passed 61 tests. This environment could not capture the running desktop window or start the headless browser, so the current build's layout and pointer behavior still need interactive verification. The toolbar clipping is visible in the linked checked-in capture. The preview persistence is traced from current source and should be reproduced in the packaged app as part of the fix.
