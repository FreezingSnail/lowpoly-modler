# Modler desktop usability proposal

**Planning only · 22 December 2026 · `lowpoly-modler-3s3k`**
This follows the [beginner workspace design](detailed-design.md). The evidence comes from the user's desktop screenshots, feedback and a source review. No interactive reproduction or participant results are claimed. Beads holds work status. Short IDs below use the prefix `lowpoly-modler-`.

## The first review

**Can someone assemble and pose a hand without losing their place?** Choose a left support hand by sight, add a handle, orbit to check the fit, adjust a fingertip three times, then animate it. At every step the author should be able to tell what will change, move the camera safely and find the next action.

| Review order | User feedback | Proposed result |
| --- | --- | --- |
| 1 · Keep working | Camera drag fails after insertion (`7g93`). Shift + drag should always orbit (`u4me`). The Add button disappears from Scene (`ck2k`). Edit shape tools disappear (`frgx`). | Add a second object, inspect both and make three consecutive edits without a workaround. |
| 2 · Make Animate usable | Labels, scrolling and tools are difficult to use (`a3a3`). | A visible target, one active list and a short path to the first two keyframes. |
| 3 · Recognize and select props | Identical cards (`490b`), text on the model (`iygl`), request for detailed Medusa hands (`vakp`). | Recognize each hand before insertion and select the intended object afterward. Model sourcing can proceed independently. |
| 4 · Pose every prop | Every prop should come with bones (`hlgz`). | Select a bone and pose the prop immediately. [See the proposed controls for all 40 props](prop-bones.md). |
| 4 · Rig a custom body | A basic Auto Bone tool should place bones along a model (`ury9`). | [Preview a chain](#auto-bone-for-custom-models), test a bend and apply it in one edit. |
| 5 · Test refinements | Review suggestions below are hypotheses. | Compare task completion, wrong targets and recovery with the current UI. Keep changes that help. |

## 1. Keep the camera independent of the tool

**Confirmed choice** — Shift + left drag orbits around the chosen pivot, falling back to the current view target. This works in Build, Edit shape, Paint, Animate and Render, even if Pan or Fly is selected. Keep the pivot fixed. Starting on a different object never changes the orbit center.

| Input in the 3D view | Expected behavior |
| --- | --- |
| Shift held on primary press | Reserve the gesture before any tool acts. Give an orbit cursor. A click has yet to be distinguished from a drag. |
| Movement reaches the existing 4 CSS pixel threshold | Orbit only. This includes faces, point handles, transform arrows, lights in the scene, rig controls, camera guides, attachment points and the placement preview. |
| Release below threshold | Preserve Shift-click selection of parts, faces and rig targets where supported. Empty space preserves selection. With a placement or paint tool armed, do nothing destructive. |
| Release Shift first, release the pointer outside the stage, lose capture or switch windows | Finish or cancel the gesture once. Never feed the release into an edit. Clear the cursor and restore normal controls. A tool drag already underway keeps ownership if Shift is pressed late. |
| Ordinary drag after insertion | In default Orbit, dragging the grid or body immediately orbits. A plain click still selects and dragging a transform handle still edits. Test this separately with no Shift. |

Keep middle drag for orbit, right or Alt + left drag for pan, and wheel or pinch for zoom. Scope the override to the 3D view and its model handles. A timeline scrub, texture canvas stroke, number field or panel resize keeps its own interaction. Respect existing modal and active-edit guards.

**Critical check.** During placement, hold the pending prop in world space through the orbit. Resume following the pointer only on the next intentional placement move. During painting or animation, a navigation gesture leaves no first dab or automatic key. Compare the target, transforms, painted pixels, keys, saved camera, revision, dirty state and undo depth before and after. Only the working view should move.

**Where to investigate.** [Placement](../../../../src/ui/usePropPlacement.tsx) handles presses during window capture. The [viewport](../../../../src/viewport/Viewport.tsx) has separate shape handles, transform controls and early picks before the [camera resolver](../../../../src/viewport/cameraGesture.ts). A resolver change alone misses those paths. For the post-insertion failure, first identify which control receives the next press after immediate Add, Place, Attach and Cancel. Compare the hand with a plain box. Distinguish a captured pointer, a still-active placement handler, an overlapping control and a missed camera update. The cause remains unverified.

## 2. Keep Edit shape open after each action

The user identified **the Inspector after a face or point edit**. Treat its lifetime separately from a Cut or Bevel preview, the current selection and the Add browser.

Proposed layout at a narrow Inspector width

```text
Scene ▸                  [ + Add prop ]
Left support hand / Little tip
Edit shape                       Done
[ Faces ] [ Points ]        Snap  On
1 face selected
[ Inset ]   [ Cut ]      [ Pull ]
[ Shrink ]  [ Grow ]     [ Join ]
────────────────────────────────────
Cut position                [ 50 % ]
[ Apply ]  [ Cancel ]
```

The heading, active Faces or Points choice and common actions stay in reach. Allow the Scene list to expand without replacing the tool. Keep the active control in view when the content above changes. A compact Pull control should explain or focus the existing viewport arrow. Keep the handle itself free of text.

| Action | What remains in the Inspector |
| --- | --- |
| Inset, shrink, grow or join | Keep Faces, select the valid result and leave follow-up actions in place. If Join needs more faces, show “Select two adjacent faces” beside it. |
| Move a point or change edge length | Keep Points and surviving vertices. Retain the field and its units for the next adjustment. |
| Apply Cut or Bevel | End the preview and return focus to its tool. Keep the result selected when valid. If an edge was replaced, explain “Choose another edge” and offer access to the new faces. Never reuse stale point IDs. |
| Cancel or Escape | Cancel the innermost preview, restore the prior valid selection and keep editing. A second Escape follows existing selection behavior. |
| Undo, redo or invalid selection | Restore a valid target when possible. Otherwise keep the tool visible with a short instruction. A locked target gives a reason and an unlock path. |
| Done, explicit workspace change or collapse | Respect the author's choice. Keep preview guards. Reopening restores the relevant tool section without reviving an obsolete draft. |

**Reproduce precisely.** Record the workspace, selected IDs, Faces or Points state, visible controls, focus and pane scroll before and after each action. [App](../../../../src/App.tsx) conditionally shows actions and leaves point editing after a successful Bevel. The [split Inspector](../../../../src/InspectorSplit.css) can also scroll a mounted section out of view. Check both effects before deciding what needs repair.

## 3. Make adding the next prop as clear as adding the first

**Confirmed problem.** The author could no longer find a button to pick another prop. The empty scene's **Add your first object** invitation disappears after insertion. The separate top **+ Add** button requires Build. Prioritize the missing entry point. The report leaves insertion itself untested.

Keep **+ Add prop** in the fixed Scene header before and after insertion, outside the scrolling rows and independent of selection or search. Open the prop library directly, with Basic shapes still available. Keep the global **+ Add** entry reachable with the Inspector collapsed. Reuse the same browser. At 280 px wide, put search on the next line and fold Selected, Hidden and Locked under Filters.

```text
Scene              [ + Add prop ]
[ Search parts…       ] [Filters]
▸ Left support hand      18 parts
▸ Handle                  3 parts
─────────────────────────────────
Left support hand      Whole prop
[ Edit parts ] [ Animate ]
[ Save as Prop ] [ Attach ]
```

| Where progress stops | Proposed response |
| --- | --- |
| Cannot find the catalog again | In addition to the persistent button, let Find resolve “props”, “library”, “compendium” and “premade”. |
| Outside Build | Allow browsing. Offer **Switch to Build and add** with the chosen card retained. Close the browser before the guarded transition. If an active edit, staged pose or preview blocks switching, explain what needs finishing. Cancel returns to the unchanged tool. Never discard an edit to insert. |
| Repeating an insertion | Remember category, search, focused card and scroll within the session. Offer **Keep open** for quick additions. Place temporarily gets the stage and returns to the same list on confirm or cancel when pinned. Each activation adds at most one independent copy. |
| A click appears to do nothing | Check whether a new group exists. The [insertion planner](../../../../src/editor/propInsert.ts) can offset a second copy outside the view. Select and reveal the new whole prop. If off-screen, offer **Frame added prop** in the confirmation. On failure keep the card, show a local reason and allow retry. |
| Results seem exhausted | Pin search and the active filter above a scrolling grid. Show the result count and **Clear filters**. Separate the source, such as Built-in, from the category, such as Hands. Keep the last row reachable at laptop height. |

**Choosing visually.** Use accurate shaded previews with a consistent scale within each card, enough surrounding space and an angle chosen to expose the important difference. Show the thumb, palm and finger curl of the three hands. Keep their names and visibly distinguish **Add now** from **Place**. Test an enlarged view on keyboard focus as well as hover. Browsing previews must leave the scene and history untouched.

The [catalog](../../../../src/editor/propCatalogAssets.ts) supplies individual SVGs that the built-in mapping in App currently drops. The [card](../../../../src/ui/PropBrowser.tsx) then shows the same fallback shape. The [personal library](../../../../src/storage/propLibrary.ts) returns SVG markup while the card expects an image source. Check both paths, including a missing or invalid preview. Existing silhouettes may serve while a model preview loads. Verify the real Medusa source before offering **Detailed** hand variants alongside the originals. The Manta study is unconfirmed.

**Selection and assembly.** Both Add and Place request the whole prop on success. The screenshot shows a later state with Grip contact selected. Trace which click causes the change. Propose the following behavior.

* A normal pick selects the whole hand. **Edit parts** exposes the fingers. Selecting a named child in Scene is an explicit shortcut. **Back to whole prop** restores the parent. Show “Left support hand · 18 parts” or “Left support hand › Little tip” in the Inspector.
* Present redundant same-name wrappers as a single row only when the omitted level has no independent editing meaning. Preserve real pivots, transforms, rig bindings, tracks and the saved hierarchy. Distinguish genuinely different same-name objects by path or copy number.
* **No text on any prop**, including during hover, selection, placement or attachment. Show attachment names in the Inspector. Offer small non-text markers only while choosing attachments. Remove inactive hit targets along with hidden guides. Keep the existing docking and compatibility checks and a keyboard path to the same targets.

## 4. Give Animate one clear place to work

The screenshot shows a Parts list, another hierarchy in Properties, an internal joint ID and repeated status text competing for the same height. [Rig tree styles](../../../../src/ui/RigTree.css) give the messages and rows their own scrolling areas inside Properties. The [rig display model](../../../../src/viewport/rigDisplayModel.ts) classifies the shared-pivot message as information.

**Proposed laptop layout** with a clip open

```text
   3D view                              Inspector
                                        [Pose] [Rig]
                                        Left support hand › Little tip
                                        [Scene] [Rig tree] [Properties]
                                        Search joints…
                                        ▾ Left support hand
                                            Glove
                                            Little
                                          ■ Little tip       ⋯
                                        1 rig note      Details
   ─────────────────────────────────────────────────────────────────
   Grip test ▾    Play    Loop    Frame 12    Add Keyframe   Auto Key off
   Little tip      ◆──────────────◆──────────────────────────
```

* **One hierarchy at a time.** Make Scene, Rig tree and Properties destinations in Animate. Switching views preserves selection, expansion, scroll and the active clip. Keep Pose and Rig as explicit editing modes. Opening Rig tree for navigation must never change which edits are legal. Show the actual animation target or why it cannot be keyed.
* **One vertical scroll area per active view.** Keep the target and mode visible. Use the same scroll area for rows and expanded notes. Give long names the row width. Keep visibility and lock states legible, with less frequent actions like Isolate in a keyboard-accessible row menu. Keep independent timeline scrolling within the timeline.
* **Start with a clip.** With no clips, offer **Create clip** and a sentence about selecting a target. Once created, keep Play, frame, Add Keyframe and Auto Key state within reach. Put rename, repeat and delete under the clip menu. Keep Keys, Motion and Cameras reachable from the timeline. Use the existing [edit policy](../../../../src/ui/animationEditPolicy.ts) for every shortcut and button.
* **Make unsaved pose edits obvious.** With Auto Key off, show “Pose changed · Add Keyframe or Discard” next to the timeline. Explain what scrubbing will do before a staged pose can be lost. Retain explicit rig editing and existing undo boundaries.
* **Use readable messages.** Example wording for the screenshot is “Left support hand shares its parent’s pivot. No connector is drawn.” Put the full identifier in Details. Keep genuine blocking errors next to the relevant action.

### Readability targets

The [panel palette](../../../../src/App.css) and rig CSS yield these approximate contrast ratios using solid colors on putty `#c7bfa9`. These are calculations from source colors. Verify the actual composited states, including stripes, focus and selected rows, in the running app.

| Surface | Current color and ratio | Proposed color and ratio |
| --- | --- | --- |
| Geometry names | `#a8b5c6` · 1.14 to 1 | Ink `#1b1a16` · 9.50 to 1 |
| Secondary text | `#8794a6` · 1.68 to 1 | Soft ink `#3d3a31` · 6.20 to 1 |
| Rig notes | `#f2b15c` · 1.02 to 1 | Ink for notes, dark rust `#833006` for warnings · 4.79 to 1 for rust |

Keep the existing navy and putty style. Use cream on navy for selected rows, plus a marker and a visible focus ring. Trial 13–14 px labels, 28–32 px rows, at least 4.5 to 1 for regular text and 3 to 1 for essential control outlines. Check keyboard focus, hidden and locked states without relying on color alone.

## Auto Bone for custom models

**Proposed first version.** Select a body or a set of parts and choose **Animate → Rig → Auto Bone**. Start with one continuous chain, useful for a spine, tail, neck or tentacle. A whole character can have multiple branches, so let the author isolate a region for each pass. Keep the original selection intact while previewing.

1. **Suggest a path.** Fit a line along the selection's longest direction. Sample the center of the body in slices across that line to follow gentle curves. Mark ambiguous gaps or branches for review. Let the author drag the root and tip, reverse them, or add a bend point for a curved tail.
2. **Set the count.** Try four bones by default. Four segments span five points, with the last point showing the tip. Space the joints along the path and favor nearby seams between moving parts. Keep manually placed points fixed. Show handles in the viewport and names in the Inspector. Shift + drag orbits without moving joints.
3. **Check what moves.** Suggest one bone per rigid part based on its location along the path. Highlight the parts for the selected bone and allow reassignment. Flag ambiguous parts spanning several bones. **Test bend** temporarily rotates a joint so the author can spot a misplaced fin or a stationary tail. Restore the resting pose before applying.
4. **Apply or cancel.** Create native [pivot groups](../../../../src/editor/rigEdits.ts) in parent order with the assigned parts in their original world positions. One Undo restores the previous hierarchy. Cancel leaves no edit or keys. If the selection already has a rig, offer its existing controls first. Prevent silent changes to animated, locked or bound branches.

**Single mesh limit.** A continuous mesh can have a chain laid out, but rigid parenting moves it as one piece. Explain this before applying. Offer a single whole-body control or a bones-only layout for later attachment. Smooth bending would need mesh deformation or a separate step to divide the body into movable pieces.

**Review case.** Select four tail sections with a fin, fit four bones, orbit to check depth and bend the second joint. The base should stay fixed while the rest of the tail and its fin follow. Check cancellation, one-step undo, save and reopen, and the single-mesh explanation. Full-body recognition and automatic limb branching can be evaluated later.

## 5. Other improvements to test

These are proposals. Start with the first two since they address confusion already visible in the screenshots.

| Decision | Trial | What would justify keeping it |
| --- | --- | --- |
| What mode am I in? | Use **Build** and **Edit shape** consistently in buttons, status, Render return, manual and help. Keep Object and Model as search aliases. Label the global panel toggle **Tool rail** and the local destination **Part actions**. | An author follows the on-screen wording back to Build and reaches Part actions without hiding the rail. |
| What did my action do? | Show one operation message in the shared status area, available with Agent open. Keep project save state in the title. Show a blocked action's remedy beside its control. Announce each change once to assistive technology. | Inserting a prop yields one confirmation. Save errors remain recoverable even with a collapsed Inspector. |
| Where is my model? | Promote **Frame selection** to the viewport strip with **Frame scene** available when nothing is selected. Keep explicit pivot reset in View. Trial a compact Lighting button that expands the sun dial beside the monitor controls. | Recover an off-screen prop in one action. Opening the monitor leaves the light handle usable. |
| Why won't this small part move? | Put the active step next to Snap, e.g. 0.25 m, 15° or 10%. Offer coarse and fine settings, numeric entry and an explicit off state. Display the live delta outside the model. | Place a finger accurately without accidentally moving the whole hand. Changing precision alone leaves history untouched. |
| What will I recolor? | In Paint, show the active part, Color or Height channel, and affected surface count. Give shared pages a scope warning. Separate an assembly theme from painting a face. | Change one finger and verify an independent copy is unchanged. Test the [Solid Palette panel](../../../../src/ui/SolidPalettePanel.tsx) separately under `oxt0`. |
| What will I export? | In Render, show camera, frame or clip range and output format together. Keep **Return to Animate** and other destination names explicit. | Return to the same frame, target and working view without changing saved camera settings. |

## 6. Review protocol

Use the [existing study plan](../research/validation.md) and separate host checks (`l5f1`) from first-time author observations (`wie7`). Compare the current build to one proposed change at a time. Record the first hesitation, help needed, unintended edits, panel reopenings and time to recover. Keep the existing proposed goal of four unassisted completions out of five and median time to first object under one minute.

| Prompt for the author | Observer checks |
| --- | --- |
| “Put a left support hand and a handle in the same scene. Look behind them.” | Author recognizes the pose and finds the second Add without help. The model stays clear of words. Ordinary orbit works immediately. Separately test Shift over every type of handle. |
| “Make three changes to a fingertip, then undo the last one.” | Try Inset → Shrink → Cut. Repeat with two point drags and an edge length edit. Zero forced panel reopenings or scroll resets. Undo affects one edit. Cancel a preview with no undo entry. |
| “Make the little finger curl and play it back.” | Starting without a clip, choose a built-in bone, key its resting pose and a changed pose, then play. No manual rig setup or panel resizing. Check the wrist and other fingers remain still. |
| “Make a cart with four wheels. Save one wheel and reuse it twice.” | Reopen the project, pose one wheel and inspect the other copies. No missing controls, linked changes or extra props from a camera gesture. |

For future verification use a mouse and trackpad on desktop and web at 1024×700, 1280×800 and 1440×900. Repeat at 125% zoom and with keyboard navigation. Check long names, collapsed panels, filters, locked targets, invalid previews and project changes. Compare Build's usable area with the existing 50% and 60% size targets. The proposed changes should require no manual resizing to complete the first three journeys.

Extend the existing [camera](../../../../test/desktop/dom/viewport-camera-flow.mjs), [toolbar](../../../../test/desktop/dom/toolbar-layout-flow.mjs), [workspace layout](../../../../test/desktop/dom/build-workspace-layout.mjs) and [rig](../../../../test/desktop/dom/workspace-rig-flow.mjs) checks in a later implementation pass. Use isolated projects. No review above has been run as part of this proposal.

