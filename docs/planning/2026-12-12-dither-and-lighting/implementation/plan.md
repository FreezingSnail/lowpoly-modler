# Implementation plan for GPT Luna

## Implementation checklist

Beads owns all status and assignment. This is a one-to-one static index in a valid implementation order. Use [dispatch](dispatch.md) for shared file reservations and the [design](../design/detailed-design.md) for contracts. Each estimate is a scheduling hint for one implementer. F tasks belong to lowpoly-modler-5sr. All others belong to lowpoly-modler-krs.

| Step | Bead | Deliverable | Blocked by | Minutes |
|---|---|---|---|---:|
| [P01](#p01) | `lowpoly-modler-krs.3.1` | Consolidate the existing lighting toolbar into an accessible panel | — | 90 |
| [D01](#d01) | `lowpoly-modler-krs.1.1` | Ship a reproducible legacy versus flat grain comparison | — | 90 |
| [L01](#l01) | `lowpoly-modler-krs.2.1` | Correct point-light orbit math and decouple local fill from the sun | — | 75 |
| [P02](#p02) | `lowpoly-modler-krs.3.2` | Persist an optional shading profile with exact legacy fallback | — | 115 |
| [P03](#p03) | `lowpoly-modler-krs.3.3` | Preview continuous light edits with one undo step | P01 | 120 |
| [D02](#d02) | `lowpoly-modler-krs.1.2` | Align grain on painted and solid surfaces in a common rest frame | D01, P02, L01 | 115 |
| [D03](#d03) | `lowpoly-modler-krs.1.3` | Blend stable grain scales across zoom and pixel densities | D02 | 115 |
| [L02](#l02) | `lowpoly-modler-krs.2.2` | Place point lights numerically and add them near the current view | P03 | 80 |
| [L03](#l03) | `lowpoly-modler-krs.2.3` | Orbit a draggable sun with a keyboard-accessible angle editor | P03, L01, L02 | 105 |
| [L04](#l04) | `lowpoly-modler-krs.2.4` | Move a selected point with a viewport gizmo and range sphere | L02, L03 | 120 |
| [L05](#l05) | `lowpoly-modler-krs.2.5` | Lock the sun to the camera without a brightness jump | L03, D03 | 90 |
| [D04](#d04) | `lowpoly-modler-krs.1.4` | Match saved shading in PNG, turntable, sheets and GIF | D03, L05 | 110 |
| [P04](#p04) | `lowpoly-modler-krs.3.4` | Expose grain size, strength, bands and five shading looks | P03, D03, L05 | 90 |
| [L06](#l06) | `lowpoly-modler-krs.2.6` | Apply five editable light rigs independently of shading | L05, P04 | 65 |
| [P05](#p05) | `lowpoly-modler-krs.3.5` | Default new projects to Balanced after visual comparison | D04, P04, L06 | 80 |
| [M01](#m01) | `lowpoly-modler-krs.4.1` | Read a compact lighting snapshot before editing lights | P02 | 100 |
| [M02](#m02) | `lowpoly-modler-krs.4.2` | Extend set-presentation with grain and camera-relative direction | M01, D04 | 110 |
| [M03](#m03) | `lowpoly-modler-krs.4.3` | Publish a reproducible mixed-scale MCP lighting recipe | M02, L04, P05 | 90 |
| [F01](#f01) | `lowpoly-modler-5sr.1` | Reuse immutable render keys for meshes with no material records | — | 55 |
| [F02](#f02) | `lowpoly-modler-5sr.2` | Invalidate material-bound render keys only for relevant appearance changes | F01 | 120 |
| [F03](#f03) | `lowpoly-modler-5sr.3` | Limit texture replacement and preview invalidation to consumers | F01 | 105 |
| [F04](#f04) | `lowpoly-modler-5sr.4` | Refresh changed outlines and index vertices once per mesh | — | 105 |
| [F05](#f05) | `lowpoly-modler-5sr.5` | Keep selection and hover changes off the full document sync path | F03, F04 | 110 |
| [F06](#f06) | `lowpoly-modler-5sr.6` | Share one group lookup per geometry and intersection query | — | 70 |
| [F07](#f07) | `lowpoly-modler-5sr.7` | Bound intersection page allocation and skip unrelated scoped pairs | F06 | 105 |
| [F08](#f08) | `lowpoly-modler-5sr.8` | Compute inspection summary totals and group counts in one pass | F06 | 50 |
| [F09](#f09) | `lowpoly-modler-5sr.9` | Reduce unchanged bounds and pose bookkeeping on playback | F02, F04 | 115 |

## Working increments

Begin with the failing observation, then the smallest working change and demo. Every step runs `npm run typecheck` and the stated focused tests. Use real desktop interactions for controls and rendering. Newly named test files are part of the deliverable. M steps also run the schema and Rust gates in the dispatch guide. F steps record the measurement gate in [performance research](../research/performance.md).

### P01

**Consolidate the existing lighting toolbar into an accessible panel** · `lowpoly-modler-krs.3.1` · [contract](../design/detailed-design.md#p)

**Ownership.** src/App.tsx, src/App.css, new src/ui/LightingPanel.tsx, src/ui/lightingControls.ts. Include corresponding tests.

**First failing example.** Mount with a custom rig and eight points. The existing toolbar has no single keyboard-accessible panel or focus return.

**Implementation.** Extract the Light group, glow and dither toggle into one disclosure. Preserve existing data hooks, aria labels, stable IDs, color/brightness/range limits, disabled states and patchPresentation. Keep open state local. Group Shading, Sun, Ambient and Points. Add a session-only Helpers toggle when L03 lands.

**Integration.** Independent entry point. At 1024×768 and a narrow layout every input is reachable by keyboard. Escape closes and returns focus. Opening, collapsing and tabbing are clean. Add/remove, reset, glow and undo retain existing values.

**Check.** `npm test -- src/ui/lightingControls.test.ts src/ui/lightingPanel.test.ts`

**Demo.** Open the panel, recolor one point, undo once and reopen. Attach keyboard and narrow-layout evidence.

### D01

**Ship a reproducible legacy versus flat grain comparison** · `lowpoly-modler-krs.1.1` · [contract](../design/detailed-design.md#d)

**Ownership.** new test/desktop/dom/lighting-comparison.mjs and its fixture, using test/desktop/dom/run-turntable-dialog.mjs conventions. Include corresponding tests.

**First failing example.** Show that painting half of a uniformly colored coplanar pair with unequal UV density changes the measured grain in legacy mode.

**Implementation.** Build a repeatable render tool using the real DocumentScene and a fixed camera, plus a CPU region sampler. Include solid, two mapped densities, thin trim, rotated/scaled parent, static and moving parts. Capture identical Legacy and Off frames, camera JSON, pixel ratio, projected cell spacing and mean luminance. Keep actual legacy differences as characterization, not a future new-mode requirement.

**Integration.** Independent entry point. A clean checkout produces the two images and machine-readable region measurements without a live MCP session, the ship or an absolute path. Use an oblique midtone light and exclude edges. Detect a missing WebGL context as a skipped environment, never a pass.

**Check.** `npm test -- src/viewport/ditheredLighting.test.ts`

**Demo.** Run the comparison at whole-object and close views. Show the mismatched control and the flat reference.

### L01

**Correct point-light orbit math and decouple local fill from the sun** · `lowpoly-modler-krs.2.1` · [contract](../design/detailed-design.md#l)

**Ownership.** src/viewport/ditheredLighting.ts and focused tests. Include corresponding tests.

**First failing example.** With a matte panel and fixed point lamp, orbit 90 degrees at a fixed surface point. The current dot product combines a world vector and a view normal.

**Implementation.** Normalize world offset and rotate by mat3(viewMatrix) before the dot for all lit point paths. Retain world-space range and zero-distance guard. Preserve legacy factor and attenuation here. D02 will separate point energy from the sun only for new grain profiles. Preserve point slot reuse.

**Integration.** Independent entry point. At equal world points and view-independent materials the point term is invariant under orbit, reaches zero at range and remains finite at the origin. A zero point intensity leaves directional-only legacy fixtures unchanged. Verify two colored points and removal.

**Check.** `npm test -- src/viewport/ditheredLighting.test.ts src/viewport/sceneObjects.test.ts`

**Demo.** Show an orbit pair and an intensity-zero control. Explain the intentional correction for saved point-lit scenes.

### P02

**Persist an optional shading profile with exact legacy fallback** · `lowpoly-modler-krs.3.2` · [contract](../design/detailed-design.md#p)

**Ownership.** src/editor/document.ts, src/storage/projectManifest.ts, src/storage/projectArchive.test.ts, src/export/lightingLimitations.ts. Include corresponding tests.

**First failing example.** A profile-only document should round-trip and clearing it should restore its former minimum manifest version.

**Implementation.** Add the complete optional grain record and optional camera light space specified in P. Implement clone, value equality, patch, clear, empty elision and validation. Update version type, explicit loader cases, writer priority and old version guards. Record native-only effects in GLB limitations. No authoring defaults yet.

**Integration.** Independent entry point. Version 23 retains new fields alongside v20 points, v21 camera and v22 glow. Versions 1–22 still load and reject injected new fields. Round-trip deep copies, equal patches preserve identity, invalid paths are exact. Old untouched files retain their version.

**Check.** `npm test -- src/storage/projectManifest.test.ts src/storage/projectArchive.test.ts src/export/lightingLimitations.test.ts src/editor/session.test.ts`

**Demo.** Round-trip one profile-only archive and one fully lit archive via the native codec. Clear both additions and show downgrade.

### P03

**Preview continuous light edits with one undo step** · `lowpoly-modler-krs.3.3` · [contract](../design/detailed-design.md#p)

**Ownership.** src/ui/LightingPanel.tsx, new src/ui/lightGesture.ts, src/App.tsx, src/viewport/Viewport.tsx and sceneObjects.ts preview entry. Include corresponding tests.

**First failing example.** Simulate 60 intensity samples then release. Existing patch-per-input behavior can record many edits and resync all geometry.

**Implementation.** Use a baseline snapshot, generation and revision token plus one active gesture owner. Stage preview patches outside the document and pass the latest rig to a uniform-only DocumentScene method once per requested frame. On release flush latest value then session.apply one patch. Numeric entry commits on Enter/blur. Cancel on Escape, blur of window, pointercancel, lost capture, stale revision, replacement and unmount.

**Integration.** After [P01](#p01). 60 samples produce at most one preview per frame, zero per-move document commits/scene syncs and one final undo item. Returning to start or cancelling produces none. Restore current committed settings on abort. Reject conflicts with session.isEditing and suppress competing gestures.

**Check.** `npm test -- src/ui/lightGesture.test.ts src/viewport/sceneObjects.test.ts src/editor/session.test.ts`

**Demo.** Drag brightness, cancel, then repeat and undo once. Capture revision and sync counters.

### D02

**Align grain on painted and solid surfaces in a common rest frame** · `lowpoly-modler-krs.1.2` · [contract](../design/detailed-design.md#d)

**Ownership.** src/viewport/ditheredLighting.ts, src/viewport/sceneObjects.ts, comparison fixture. Include corresponding tests.

**First failing example.** With the same explicit grain profile, repaint or repack the adjacent half of the test panel. The threshold lattice must not change.

**Implementation.** Add shared profile uniforms and per-part rest transform and geometric plane projection described in D. Use fixed 1/64 spacing as the first profile implementation. Wire saved bands and strength. Keep existing UV sampling for paint. Refresh rest transforms on committed changes and retain them through pose-only updates, turntable pivots and lighting edits.

**Integration.** After [D01](#d01), [P02](#p02), [L01](#l01). A profile-bearing fixed-scale fixture has the same phase across a coplanar join and unchanged coordinates after UV edits, smooth lighting, camera orbit, or a light change. Legacy and disabled results remain available. Negative/nonuniform scale and parent transform tests pass.

**Check.** `npm test -- src/viewport/ditheredLighting.test.ts src/viewport/sceneObjects.test.ts src/viewport/meshGeometry.test.ts`

**Demo.** Capture the test panel before and after painting and rotating its parent in animation. Compare an identical lighting mask away from seams.

### D03

**Blend stable grain scales across zoom and pixel densities** · `lowpoly-modler-krs.1.3` · [contract](../design/detailed-design.md#d)

**Ownership.** src/viewport/ditheredLighting.ts, src/viewport/sceneObjects.ts, src/viewport/Viewport.tsx, comparison fixture. Include corresponding tests.

**First failing example.** At 880 px across a 110-unit model the fixed 64 cells/unit pitch is subpixel. Show loss of readable grain and a scale-boundary zoom case.

**Implementation.** Implement D’s projection-derived pitch, octave selection and smooth blend of two already shaded levels. Use logical viewport height and real camera projection. Set frame data after resize, camera switch and zoom. Handle near-zero depths, orthographic views, oblique surfaces and inactive profiles without allocating materials per frame.

**Integration.** After [D02](#d02). At matched depth and orientation, UV density and part size never change pitch. A 2 px setting targets 2 logical pixels nominally. Verify at DPR 1 and 2, continuous transition endpoints, finite near-plane values, and no threshold motion at fixed camera when lights move.

**Check.** `npm test -- src/viewport/ditheredLighting.test.ts src/viewport/viewportCameraScene.test.ts`

**Demo.** Record a slow zoom across two scale boundaries, pan and orbit at three distances and attach measured pitch and phase data.

### L02

**Place point lights numerically and add them near the current view** · `lowpoly-modler-krs.2.2` · [contract](../design/detailed-design.md#l)

**Ownership.** src/ui/LightingPanel.tsx, src/ui/lightingControls.ts, src/App.tsx, src/viewport/Viewport.tsx camera context. Include corresponding tests.

**First failing example.** Two added points currently start at (2,2,2) and their positions cannot be edited in the toolbar.

**Implementation.** Expose labeled XYZ inputs by stable point ID. Use the view target and bounds-based offset in L, with a deterministic empty fallback. Retain the existing world range, intensity, color, positive range and count limits. Draft incomplete numeric text locally and update one point against the latest list.

**Integration.** After [P03](#p03). Editing point B never changes A, even after removal and ID reuse. Reject NaN, infinity and nonpositive range without mutation. Disable at eight and permit add after removal. Numeric commits round-trip with a single undo.

**Check.** `npm test -- src/ui/lightingControls.test.ts src/ui/lightingPanel.test.ts`

**Demo.** Create a point at a distant focus, change Z and range, save/reopen and remove it.

### L03

**Orbit a draggable sun with a keyboard-accessible angle editor** · `lowpoly-modler-krs.2.3` · [contract](../design/detailed-design.md#l)

**Ownership.** new src/ui/SunControl.tsx and sunDirection.ts, src/ui/LightingPanel.tsx, src/viewport/Viewport.tsx, src/App.css. Include corresponding tests.

**First failing example.** A numeric XYZ vector does not let the artist sweep a light around the ship directly. Test cardinal azimuths and elevation at the poles first.

**Implementation.** Mount a viewport overlay for the sun tied to the same spherical editor in the panel. Route horizontal and vertical drag deltas through L’s angle math and P03. Show the active direction, reset and helper visibility. Prevent pointer bubbling, preserve model selection and support keyboard steps.

**Integration.** After [P03](#p03), [L01](#l01), [L02](#l02). 0°, ±90° and 180° aim correctly. Pole drags preserve azimuth, zero vectors are rejected, reset restores the default. No orbit, painting, select or transform side effect. Helpers never enter scene bounds, screenshots or exports.

**Check.** `npm test -- src/ui/sunDirection.test.ts src/ui/lightGesture.test.ts`

**Demo.** Sweep across the bow, turn off helpers, then change elevation by keyboard and undo.

### L04

**Move a selected point with a viewport gizmo and range sphere** · `lowpoly-modler-krs.2.4` · [contract](../design/detailed-design.md#l)

**Ownership.** new src/viewport/pointLightGizmo.ts, src/viewport/Viewport.tsx, src/ui/LightingPanel.tsx. Include corresponding tests.

**First failing example.** Select a point while an object is selected. Dragging its X axis must move only the light and produce one undo step.

**Implementation.** Attach translation controls to a viewport-only proxy while the lighting tool owns input. Reconcile marker, non-pickable range wireframe and selected ID separately from model selection. Freeze orbit/model actions during drag. Use P03 and clean up on deletion, hidden helpers, mode change and renderer recreation.

**Integration.** After [L02](#l02), [L03](#l03). World XYZ agrees with numeric position under transformed groups in both projections. Radius equals range. Escape, cancel and loss of focus reset without dirtying. Repeated toggle/add/remove leaks no listeners or GPU resources. No helpers in framing, ID pass or export.

**Check.** `npm test -- src/viewport/pointLightGizmo.test.ts src/ui/lightGesture.test.ts src/viewport/partTransform.test.ts`

**Demo.** Place a cool lamp at the engine, move it on two axes, cancel one gesture and show the clean capture.

### L05

**Lock the sun to the camera without a brightness jump** · `lowpoly-modler-krs.2.5` · [contract](../design/detailed-design.md#l)

**Ownership.** src/ui/sunDirection.ts, src/ui/LightingPanel.tsx, src/viewport/Viewport.tsx, src/viewport/ditheredLighting.ts, src/viewport/sceneObjects.ts. Include corresponding tests.

**First failing example.** Enabling camera-relative lighting at an oblique camera should preserve the first frame, then follow orbit without editing the project.

**Implementation.** Use P02 directionSpace and L’s conversion. Convert with camera rotation only on toggle, store the converted vector and space atomically. In the shader transform a world direction exactly once and use camera coordinates directly for a locked direction. Maintain direction in saved basis when dragging. Keep points world based.

**Integration.** After [L03](#l03), [D03](#d03). Round-trip space switches preserve the resolved angle within 1e-5. Translation and zoom do not rotate the light. Orbit has no document writes, points stay fixed. Reset clears lock and vector. Test non-default up and both projections.

**Check.** `npm test -- src/ui/sunDirection.test.ts src/viewport/ditheredLighting.test.ts src/storage/projectManifest.test.ts`

**Demo.** Lock, orbit, unlock and orbit again. Show unchanged revision during orbit and the same light basis after reopening.

### D04

**Match saved shading in PNG, turntable, sheets and GIF** · `lowpoly-modler-krs.1.4` · [contract](../design/detailed-design.md#d)

**Ownership.** src/export/turntableRenderer.ts, src/export/gifRenderer.ts, src/scripting/sceneRender.ts, src/viewport/sceneObjects.ts. Include corresponding tests.

**First failing example.** An offscreen capture currently lacks the new per-view pitch inputs. Compare the exact same camera and output dimensions against the editor.

**Implementation.** Supply frame state from the actual raster camera and individual cell height, including orthographic legacy, fixed and physical camera, clip and contact-sheet paths. Keep explicit render toggles above saved values. Use pre-palette GIF pixels for comparisons. Keep ID masks and helper visibility independent.

**Integration.** After [D03](#d03), [L05](#l05). At 1:1 logical/output scale, opaque interior samples match within 2 RGB byte levels with AA and glow disabled. Compare dimensions, phase and lock behavior. Sheet layout changes do not alter a cell. GLB limitations report native-only shading and guides are absent.

**Check.** `npm test -- src/export/turntableRenderer.test.ts src/export/gifRenderer.test.ts src/scripting/sceneRender.test.ts src/export/lightingLimitations.test.ts`

**Demo.** Export one posed frame in the editor, MCP, sheet and GIF input and attach the aligned crops and mask comparison.

### P04

**Expose grain size, strength, bands and five shading looks** · `lowpoly-modler-krs.3.4` · [contract](../design/detailed-design.md#p)

**Ownership.** src/ui/LightingPanel.tsx, src/ui/lightingControls.ts, src/App.tsx, src/App.css. Include corresponding tests.

**First failing example.** Pick Balanced on a legacy file, adjust one parameter, undo and return to Legacy without losing unrelated lighting.

**Implementation.** Wire P’s presets to full grain values and enabled flag, add size in logical px, strength in percent and band count. Display Custom on divergence. Keep a distinct legacy reset and preserve authored profile on Off. Use P03 for sliders and immediate atomic preset changes.

**Integration.** After [P03](#p03), [D03](#d03), [L05](#l05). Keyboard and sliders agree at endpoints. Cel has hard bands with no grain, Flat has no stepped diffuse, Retro differs from Legacy. Invalid text, same preset and cancelled edits do not add history. Values survive round trip.

**Check.** `npm test -- src/ui/lightingControls.test.ts src/ui/lightingPanel.test.ts src/viewport/ditheredLighting.test.ts`

**Demo.** Switch through Flat, Retro, Balanced, Fine and Cel on the same camera. Capture the close fitting and distant hull.

### L06

**Apply five editable light rigs independently of shading** · `lowpoly-modler-krs.2.6` · [contract](../design/detailed-design.md#l)

**Ownership.** src/ui/lightingControls.ts, src/ui/LightingPanel.tsx and matching tests. Include corresponding tests.

**First failing example.** Apply a preset to a custom scene with eight points, edited shading, camera lock and glow. Assert only the documented sun, space and ambient change.

**Implementation.** Implement L’s concrete rig table as pure fresh patch builders. Compute selected preset from values, mark edits Custom, reset only sun/ambient/space. Keep light Retro distinct from shading Retro. Use one history entry per selection.

**Integration.** After [L05](#l05), [P04](#p04). All presets produce valid nonzero directions and legal colors. No point, grain, glow, background or camera loss. Undo/redo and save/reload restore values. Existing legacy reset returns its ambient floor.

**Check.** `npm test -- src/ui/lightingControls.test.ts src/ui/lightingPanel.test.ts`

**Demo.** Show five comparable images at fixed grain, edit Rim light manually, undo back to the preset.

### P05

**Default new projects to Balanced after visual comparison** · `lowpoly-modler-krs.3.5` · [contract](../design/detailed-design.md#p)

**Ownership.** src/editor/session.ts, src/editor/projectTemplates.ts, relevant template tests, comparison fixture and user docs. Include corresponding tests.

**First failing example.** Opening a previously saved project without grain must retain its appearance while a fresh editor project should start Balanced.

**Implementation.** Compare D01 reference pairs against edited profiles on the fixed fixture first. Set explicit Balanced only in fresh editor and blank/prop starter construction paths. Keep generic createProject, imported documents and decoder free of default injection. Document reset and presets.

**Integration.** After [D04](#d04), [P04](#p04), [L06](#l06). UI New, initial blank and MCP templates share the profile at clean revision zero. Legacy and saved Off files do not become dirty or gain fields. Preserve prior template IDs, camera and transforms. Attach measured comparison before making Balanced the default.

**Check.** `npm test -- src/editor/session.test.ts src/storage/projectManifest.test.ts src/scripting/liveEditorApi.test.ts`

**Demo.** Create new and reopen an older project side by side. Include the ship if available and report observed scale and transition tradeoffs.

### M01

**Read a compact lighting snapshot before editing lights** · `lowpoly-modler-krs.4.1` · [contract](../design/detailed-design.md#m)

**Ownership.** src/scripting/editDsl.ts, src/scripting/liveEditorApi.ts, src-tauri/crates/modler-mcp/schema/scene-tools.schema.json inspect branch, src-tauri/crates/modler-mcp/src/lib.rs reference. Include corresponding tests.

**First failing example.** After an artist adds two points, an MCP client needs both IDs and their authored values to move one without deleting its sibling.

**Implementation.** Add inspect_scene query kind lighting per M. Use committed state and copy nested arrays. Restrict to lighting fields, report the effective profile and key basis. Register the strict query schema, reference recipe and live query dispatch. Check any allowlists in transit.

**Integration.** After [P02](#p02). Empty, custom and eight-point replies are bounded by the light list and independent of geometry size. Reject extra scope/cursor fields. Mutating the returned object cannot mutate the scene. Existing summary and query-free inspect shapes remain stable.

**Check.** `npm test -- src/scripting/liveEditorApi.test.ts src/scripting/sceneToolsSchema.test.ts`

**Demo.** Read a two-light project from a public MCP call, including revision and effective defaults.

### M02

**Extend set-presentation with grain and camera-relative direction** · `lowpoly-modler-krs.4.2` · [contract](../design/detailed-design.md#m)

**Ownership.** src/scripting/editBatchDeclarations.ts, src/scripting/editDsl.ts, src/scripting/liveEditorApi.ts, generated edit/catalog artifacts and schema tests. Include corresponding tests.

**First failing example.** Send an invalid nested strength and a valid point move in one batch. The entire batch must reject at the correct nested field and keep revision unchanged.

**Implementation.** Extend existing set-presentation fields and atLeastOneOf declaration. Validate complete profile/null and space/clear semantics per P and M, keep existing point replacement semantics. Use shared patching and check changes/no-op behavior. Regenerate, inspect drift and check Rust catalog tests.

**Integration.** After [M01](#m01), [D04](#d04). MCP and TypeScript accept identical legal input. Invalid sizes, bands, missing fields, unknown space, invalid point entries and stale revisions are atomic. Re-read after setting, null clear, undo and reload. Old commands and dslVersion 1 continue to work.

**Check.** `npm test -- src/scripting/editBatchSchemaGeneration.test.ts src/scripting/sceneToolsSchema.test.ts src/scripting/liveEditorApi.test.ts`

**Demo.** Move the second of two lights and change shading with a single revision-pinned edit. Show sibling unchanged and one undo.

### M03

**Publish a reproducible mixed-scale MCP lighting recipe** · `lowpoly-modler-krs.4.3` · [contract](../design/detailed-design.md#m)

**Ownership.** docs/desktop-mcp.md, new example and bounded replay under test/desktop, existing modeling-examples registration if used. Include corresponding tests.

**First failing example.** Start from a clean fixture and demonstrate a client can discover, move and compare a light without hardcoded revision or IDs from a real project.

**Implementation.** Ship a runnable example using M01 read, M02 edit, fixed-camera PNG and native snapshot round trip. Publish rig/shading tables and effective override rules. Use a disposable session and rebuild the fixture locally. Include stale handling, no blind writes, and a guide-free matched editor capture.

**Integration.** After [M02](#m02), [L04](#l04), [P05](#p05). An independent run preserves sibling point, look and framing across reopen. Archive, before/after PNGs, command transcript and regression results are recorded. Full gates and visual criteria in design pass. Report actual environmental skips.

**Check.** `npm test -- src/scripting/sceneToolsSchema.test.ts src/scripting/sceneRender.test.ts`

**Demo.** Run the recipe on the small reference. Optionally show the recovered vessel using a disposable copy. Record evidence in the epic.

### F01

**Reuse immutable render keys for meshes with no material records** · `lowpoly-modler-5sr.1` · [contract](../design/detailed-design.md#performance)

**Ownership.** src/viewport/sceneObjects.ts partRenderKey, src/viewport/denseSceneProfile.test.ts. Include corresponding tests.

**First failing example.** On the 836-part ship a warm empty-material key pass took 6.44 ms median against 0.02 ms with undefined. createProject supplies an empty list and the WeakMap is bypassed.

**Implementation.** Treat omitted and empty material arrays identically when determining the immutable mesh-only cache path. Check all callers and retain unresolved-ID fallback and the uncached nonempty path. Compare pre/post on the same host and compact grids. Do not cache a material-bound result under mesh alone.

**Integration.** Independent entry point. Second pass over unchanged meshes with [] performs zero full fingerprints. Replacing one mesh computes one. Empty→bound→edited→empty, undo, transform and rename preserve correct colors, picking and disposal.

**Check.** `npm test -- src/viewport/sceneObjects.test.ts src/viewport/denseSceneProfile.test.ts`

**Demo.** Show F01 counters and warmed time distribution, then edit one face and confirm the update.

### F02

**Invalidate material-bound render keys only for relevant appearance changes** · `lowpoly-modler-5sr.2` · [contract](../design/detailed-design.md#performance)

**Ownership.** src/viewport/sceneObjects.ts, src/viewport/meshGeometry.ts, matching material tests. Include corresponding tests.

**First failing example.** Two materials differing in metallic, roughness and emissiveStrength produced the same partRenderKey. Independently vary each on a bound face with the same mesh and observe stale reuse.

**Implementation.** Include all resolved appearance inputs used by derivePartGeometry in the fingerprint. Index material records once per immutable list, reuse a lookup per face, and cache by immutable mesh and relevant record identities with bounded weak ownership. Ensure replaced arrays with unchanged records stay cheap. Retain existing precedence and unresolved ID behavior.

**Integration.** After [F01](#f01). Editing one of many named materials refreshes only affected part objects and updates all three physical fields independently. No full per-face fingerprints on unchanged bound sync. No stale outputs across deletion, rebind, undo or redo. Benchmark many materials against a linear resolver oracle.

**Check.** `npm test -- src/viewport/sceneObjects.test.ts src/viewport/meshGeometry.test.ts src/viewport/emissivePreview.test.ts src/viewport/tintPreview.test.ts`

**Demo.** Change only surface roughness, then emission strength. Show dependent object identities and unaffected siblings.

### F03

**Limit texture replacement and preview invalidation to consumers** · `lowpoly-modler-5sr.3` · [contract](../design/detailed-design.md#performance)

**Ownership.** src/viewport/sceneObjects.ts TextureCache, DocumentScene.setPreviewOverrides and sync, src/viewport/sceneObjects.test.ts. Include corresponding tests.

**First failing example.** In the ship probe one override for a page referenced by 8 parts replaced all 836 objects. Use two pages plus solid parts and capture identities.

**Implementation.** Track the IDs added, resized, removed or rebound since last sync, including old/new preview overrides. Preserve TextureCache.sync boolean callers if present. Use a cached mesh texture-ID set to test effective binding changes. Preserve caller ownership of preview textures and same-size in-place updates.

**Integration.** After [F01](#f01). An override change rebuilds at most the eight consumers on the probe and zero unrelated objects. Same-size pixel update rebuilds none. Test preview start/replacement/clear, multiple changes before sync, hidden/revealed parts, page resize, removal and dispose counts.

**Check.** `npm test -- src/viewport/sceneObjects.test.ts src/viewport/tintPreview.test.ts`

**Demo.** Toggle a single atlas preview, paint and cancel. Compare part identities, upload/rebuild counts and the restored image.

### F04

**Refresh changed outlines and index vertices once per mesh** · `lowpoly-modler-5sr.4` · [contract](../design/detailed-design.md#performance)

**Ownership.** src/viewport/sceneObjects.ts collectOutlineSegments and refreshOutlines, matching viewport and turntable tests. Include corresponding tests.

**First failing example.** An x2 local X mesh edit with unchanged transforms left the 288-coordinate outline buffer unchanged. A 32-sided cylinder incurred 10,400 vertex predicate checks for 320 lookups.

**Implementation.** Resolve each mesh through one vertex map. Cache local boundary/crease endpoint pairs by immutable mesh with weak ownership. Invalidate on mesh identity, visible membership and pose transforms, including same-ID replacements. Preserve edge order, crease angle, nonmanifold and missing-vertex behavior. Share the extractor with capture.

**Integration.** Independent entry point. No vertex array scans inside corner/endpoint loops. A same-transform mesh edit changes outline points to match cold construction. Unchanged sync and pose-only changes do not recompute local adjacency. Hide/show, undo, disposal and fixed capture agree.

**Check.** `npm test -- src/viewport/sceneObjects.test.ts src/export/turntableRenderer.test.ts`

**Demo.** Show the outline following a shape edit, then scrub a transformed group and report lookup and topology-build counts.

### F05

**Keep selection and hover changes off the full document sync path** · `lowpoly-modler-5sr.5` · [contract](../design/detailed-design.md#performance)

**Ownership.** src/viewport/Viewport.tsx sync effects, test/desktop/dom viewport integration fixture. Include corresponding tests.

**First failing example.** Source inspection shows one effect syncs the document on selection, tools, snapping and shape preview changes. Instrument actual calls before splitting it.

**Implementation.** Separate structural scene inputs, pose, bounds, transform widgets, selection and overlays. Maintain current data before redraw, including antialias recreation. Keep genuine geometry/texture previews on the structural path. Coalesce duplicate requests only after confirming counters. Preserve hook dependency correctness.

**Integration.** After [F03](#f03), [F04](#f04). With stable document, pose, visibility and textures, 100 selection/snap changes perform no document sync or geometry builds after mount. Selection, hover, intersections and transforms stay accurate. Test an edit and pose in one frame and fresh renderer initialization.

**Check.** `npm test -- src/viewport/viewportCameraScene.test.ts src/viewport/partSelection.test.ts src/viewport/shapeVisibility.test.ts`

**Demo.** Replay keyboard selection, tool switching and point hover in a dense fixture with before/after sync counts and p95 interaction time.

### F06

**Share one group lookup per geometry and intersection query** · `lowpoly-modler-5sr.6` · [contract](../design/detailed-design.md#performance)

**Ownership.** src/scripting/sceneIntersections.ts worldPart, src/scripting/liveEditorApi.ts geometryWorldPart, src/scene/sceneMath.ts existing counters. Include corresponding tests.

**First failing example.** Each of geometry and intersections built 836 parent lookups on the ship. Verify the counts independently with nested rotations, scales and a root part.

**Implementation.** Reuse the existing group index in inspectGeometry where compatible. Build one in inspectIntersections. Thread it through every world helper into createPartWorldMatrix as the fourth argument. Avoid changing ancestry, rest pose semantics, pair caps or the document between pages.

**Integration.** Independent entry point. At most one sceneMathStats.parentLookupBuilds increment per query including scoped and later pages. Deep equality of bounds, ordering, candidate warnings, precision, penetration, revision and cursors with the previous implementation on fixture controls.

**Check.** `npm test -- src/scripting/liveEditorApi.test.ts src/editor/intersectionFeedback.test.ts src/viewport/denseSceneProfile.test.ts`

**Demo.** Run both queries at 100/1000/5000 parts with groups. Report build counts, baseline and candidate medians.

### F07

**Bound intersection page allocation and skip unrelated scoped pairs** · `lowpoly-modler-5sr.7` · [contract](../design/detailed-design.md#performance)

**Ownership.** src/scripting/sceneIntersections.ts inspectIntersections and new src/scripting/sceneIntersections.test.ts. Include corresponding tests.

**First failing example.** Source materializes all overlapping pairs before slicing one page. A one-part scope still visits n(n−1)/2 loop positions. Build a dense overlapping fixture and a separated grid first.

**Implementation.** Preserve first-index/second-index order. For unselected first indices only enumerate sorted selected seconds greater than first. For selected firsts enumerate all later seconds. Stop after offset plus page and one extra qualifying hit. Count skipped rows without retaining them or computing penetration. Keep the current offset validity rule, page caps and exact narrow phase on returned rows.

**Integration.** After [F06](#f06). Store at most a page plus one qualifying pair. One selected index tests at most n−1 pairs. Compare every page to a brute force oracle for empty, single, multiple, all, touching and transformed cases, stale and out-of-range cursors. State remaining worst-case cost for dense later pages.

**Check.** `npm test -- src/scripting/sceneIntersections.test.ts src/editor/intersectionFeedback.test.ts src/scripting/liveEditorApi.test.ts`

**Demo.** Capture first, middle and last-page counts and peak retained rows for overlapping boxes. Show unchanged ordered results.

### F08

**Compute inspection summary totals and group counts in one pass** · `lowpoly-modler-5sr.8` · [contract](../design/detailed-design.md#performance)

**Ownership.** src/scripting/liveEditorApi.ts inspectSummary and sceneTotals, src/scripting/liveEditorApi.test.ts. Include corresponding tests.

**First failing example.** inspectSummary counts mapped faces and calls sceneTotals which scans them again. Count visits using a fixture with painted, dangling, root and nested faces.

**Implementation.** Accumulate scene totals alongside direct-child counters in the first traversal, including ungrouped parts. Keep sceneTotals usable for changes queries. If sharing helpers, avoid unnecessary group work in changes. Do not memoize live selection.

**Integration.** After [F06](#f06). Each summary call visits each face once at most. Output deep-equals reference for selection, roots, nested groups, textures, empty projects and byte-limited cursors. No full rows or new unbounded revision cache.

**Check.** `npm test -- src/scripting/liveEditorApi.test.ts`

**Demo.** Report visits on the ship or synthetic equivalent. Compare page two after a selection change.

### F09

**Reduce unchanged bounds and pose bookkeeping on playback** · `lowpoly-modler-5sr.9` · [contract](../design/detailed-design.md#performance)

**Ownership.** src/viewport/sceneObjects.ts refreshPartObject, refreshPartBoundsCache and applyPose, src/viewport/denseSceneProfile.test.ts. Include corresponding tests.

**First failing example.** The pose loop builds matrix strings and concatenates full mesh keys again for bounds on every frame. Establish counts and allocation profiles on sparse and fully animated scenes before changing code.

**Implementation.** Use stable geometry identity and exact numeric matrix comparison for unchanged entries. Track changed IDs, update only affected world boxes and handle removals separately. Avoid composing fingerprint strings for bounds. Preserve public transform keys where consumed and retain a simple fallback if timings do not support more complexity.

**Integration.** After [F02](#f02), [F04](#f04). No mesh-sized string concatenation for unchanged pose bounds. Zero unchanged box transforms. Sparse and all-moving playback, nested groups, hidden parts, empty meshes, geometry changes and boundsVersion agree with a cold rebuild. Preserve 4yi.4 lookup limit.

**Check.** `npm test -- src/viewport/denseSceneProfile.test.ts src/viewport/viewportCameraScene.test.ts src/viewport/sceneObjects.test.ts`

**Demo.** Replay 120 fixed poses on a grouped fixture with 1% and 100% moving. Report timing distributions, allocation indicators and box transforms.
