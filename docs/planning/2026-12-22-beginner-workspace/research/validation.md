# How to tell whether the editor got easier

## Baseline and layout

A1 records the existing app and the candidate in the same browser at 100% zoom with default panels visible and clean view off. Use identical blank and populated fixtures. Record viewport CSS pixels, actual unobscured stage rectangle, union area of persistent overlays within it, scroll overflow, visible primary controls and active mode. Divide the usable stage area by window content area. Exclude transient menus and tooltips from the measurement. Retain evidence as numbers and text.

| Build window | Target stage share | Also check |
| --- | --- | --- |
| 1024×700 | ≥50% | No unreachable controls. Search, menus and panels use keyboard and trackpad. |
| 1280×800 | ≥60% | Scene, Properties, Add, transform tools, Save, Undo and Frame discoverable. |
| 1440×900 | ≥60% | Layout grows usefully. No extra empty rail or forced scrolling for common actions. |

Repeat containment checks at increased zoom and in Paint, Animate and Render. Record the dimensions separately from the Build goal. Measure idle launch, opening Add cold and warm, first usable card, number of fetched payloads, commit latency and retained previews after 20 open/cancel cycles. Compare the same fixture and hardware before and after. Require zero eager prop payload decodes on launch, no persistent preview resources after cancel and no new undo entries for browsing. Capture timings before setting a hardware-specific latency budget.

## Human observation

Proposed study size is five people with little or no 3D experience per decision round. Use a laptop and trackpad. Recruit through an authorized channel. Record anonymous observations only. Use fresh participants for the final round where practical. For the baseline, compare common tasks the current build supports, including adding a shape, framing, changing a color, moving a group, saving and reopening. Record unavailable features separately.

Give a goal without pointing to any controls. Start the timer when the app becomes interactive. Record time to first visible object, wrong turns, first assistance, failed attempts, recovery, successful undo, completion and the participant's own description of the result. Mark an assisted task separately. An observer can help after a stall and still learn from later steps.

| Stage | Prompt | Success |
| --- | --- | --- |
| B3 | “Make a cart with a body and four wheels. Give it your own color and save it.” | Recognizable assembly, independent edit, saved model. Also ask them to locate a gripping hand and change one finger. |
| C3 | “Keep that wheel so you can use it in your next project. Start a new scene, add two and change just one.” | The chosen assembly survives relaunch. Copies and source stay independent. |
| E3 and E4 | “Make a vehicle, shop or robot you like. Change two things, save it and reopen it.” | In 15 minutes, an editable result with two intentional changes, including a visual change. Ask what they would improve and whether they would keep it. |

Proposed release target is at least four of five unassisted completions per journey and median time to first object under one minute. Report raw counts and times. These are directional usability checks with a small sample. For repeated friction, identify the first confusing decision, change one interaction and test again before scaling the affected workflow. A missing participant round leaves the usability claim unverified. Continue other engineering work and record the gap in Beads.

## Regression journey

An experienced author opens an existing textured animated project, edits a face, changes a paint setting, scrubs a clip, enters and exits Render, checks the rig selection, opens the desktop agent panel and saves a copy. Verify retained frame, paint, textures, camera, history behavior and native project compatibility. Use isolated fixtures only. Track technical passes, observed novice behavior and host-specific gaps separately.
