# General-purpose animation and asset authoring

Revised 2026-12-20 for Beads epic `lowpoly-modler-o8xz`. Issue suffixes below identify the implementation tasks. Beads tracks their status and acceptance criteria.

Modler authors geometry, paint, rigs, clips and shots. Consuming engines own hit detection, damage windows, audio triggers and gameplay callbacks. A named frame can describe an impact without firing an event. A named pivot can hold any component.

## Delivery order

| Priority | Work | Dependencies |
| --- | --- | --- |
| P0 | Synthetic fixtures (.1), two-bone IK (.4), point targets and planted intervals (.5), offset and orientation constraints (.6) | .1 → .4 → .5 → .6 |
| P0 | Motion trails and onion skins (.7), pose capture and mirroring (.8) | Each needs .1 |
| P0 | Live saved-camera recall and restore through MCP (.3) | Independent |
| P1 | Visual intersection diagnostics (.2), stepped texture variants (.9), named timeline markers (.10) | Each needs .1 |
| P1 | Proportional vertex editing (.13), desktop verification of the existing GIF fix (.14) | Independent |
| P2 | Reusable animated components (.12) | Needs .1 |
| P2 | Evaluate whether existing recovery tools suffice (.11) | Independent decision, no storage changes planned |

## First demonstration

Start with .1 and .3. Use a synthetic 24 fps rig inspired by Mika's jump thrust, with two saved cameras, mirrored limbs, a planted interval, rotated and scaled ancestors and an offset tip that reaches a known point at frame 14. Add a small mechanical arm with a tool tip. Keep tests independent of the live project and earlier Mika archive.

Recall a saved shot, preview a planted foot, aim the attached tip, inspect its trail, bake ordinary keys and undo. Repeat the target operation on the mechanical arm using the same controls. Mirror a stride without moving unpaired attachments. Restore the previous editor view. Geometry diagnostics can ship independently of this demonstration.

## P0 authoring contracts

**Pose solver and key baking (.4–.6).** Use `src/editor/animationPose.ts` to sample and `animationEdits.ts` to commit. Accept an ordered two-segment chain, world target, bend direction and frame or bounded range. For an attached node, accept a local point and optional local axis paired with a desired world direction. Expose preview in the Rig pane and scripting interface. Show achieved point, distance and angular error, affected tracks and replacement count.

Solve in a common chain space and check the result by recomposing world transforms with original pivots and scales. Preserve the previous bend plane near ambiguity. Report a degenerate first sample, singular transforms, unsupported shear or unreachable goals. Avoid stretching or silently baking partial solutions. Capture a planted point once at range start. Commit approved absolute parent-local pose keys in one revision-checked transaction. Preserve attachments, unrelated tracks and scales. Check adjacent interpolation, cancellation, undo, redo and reopening. Proposed reachable fixture tolerances are 1 mm and 0.5 degrees at sampled frames.

**Motion review (.7).** Draw opt-in trails for a pivot or local offset and bounded previous and next poses. Reuse evaluated geometry and dispose of overlays on disable. Keep overlays out of picking, clean capture and project data. Check trail positions against fixture coordinates after scrubbing, undo and clip changes.

**Pose reuse (.8).** Capture named subsets against shared rig bindings. Reflect in rig space using explicit counterpart mappings, then convert back to parent space. Exclude unpaired attachments. Preview and apply as one edit. Verify double reflection, incompatible bindings and archive round trips.

**Camera direction (.3).** Share `handleRecallNamedCamera` in `src/App.tsx` and local view restoration hooks. Provide desktop MCP recall by saved ID and one-level restore for camera, lens, orbit and picker. Preserve helper visibility, startup and output cameras, playhead, selection and history. Reject stale, busy, unknown and unsupported requests without changing the view. Clear restore state on project replacement. Test both projection types.

## P1 modeling and presentation

**Intersection diagnostics (.2).** Reuse `inspectMotionAnalysis` in `src/scripting/liveEditorApi.ts` and the [motion-analysis contract](../live-editor-api.md#motion-analysis). Select stored part pairs, an inclusive range and optional clearance. Sample every frame by default. Highlight affected geometry and jump to measured samples. Share an internal sample collector if the existing summary lacks frame locations. Preserve MCP reply defaults. Show the known off-key overlap, separate bounds candidates from triangle intersections, and label incomplete coverage and containment uncertainty. Respect budgets and cancellation. Discard stale results on revision or clip changes. Do not infer intent or continuous clearance.

**Paint and markers (.9–.10).** Stepped keys select painted variants for a stable region with unchanged UVs. Show base paint before the first key and hold each variant until the next. Test both facial expressions and a changing sign across viewport, monitor and native rendering. Markers store a name, integer frame and stable identity. Allow editing, inspection and navigation. Playback and rendering ignore them. For new records validate legacy loading, clip duplication, trimming, undo and archive round trips through `src/storage/projectManifest.ts` and archive tests. Report unsupported output features.

**Shape editing (.13).** Combine connected vertex falloff, a radius and optional local symmetry with existing vertex edits. Preview a jaw adjustment in profile and front view. Preserve disconnected hair, topology, UVs and paint. Flag unmatched vertices and verify undo.

**Desktop reliability (.14).** Run the existing GIF playback regression in `test/desktop/specs/gif-export.e2e.mjs` with a disposable project on a host permitting WebDriver. Desktop verification remains outstanding after a local port restriction.

## P2 workflow decisions

**Component reuse (.12).** Extend `src/editor/componentInsert.ts` for self-contained animated assemblies placed at named pivots. Preflight references, remap IDs and rig namespaces and commit once. Reject unsupported lanes before changing anything. Insert two independent copies and verify paint, clip and pose isolation, undo and reopening.

**Recovery (.11).** Compare session checkpoints and Save As across project replacement, restart and unsaved edits. Document what can be recovered. Only propose a separate persistence feature if a reproducible gap justifies it.

For each implementation slice run focused Vitest suites, the production build and applicable desktop flows. Verify editor-only operations leave the saved document unchanged.

## Recovery evaluation (.11)

Retain the current tools. For a reversible experiment, create a session checkpoint, make an edit and restore it. Undo can reverse the restore. New or Open clears these named checkpoints. For a durable named version, save a separate .lowpoly file and reopen that file after replacement or restart. Saving pins the committed snapshot, so later edits remain dirty. A failed or cancelled save leaves the baseline intact.

For an unexpected restart after a committed edit, a fresh session can recover the last persisted dirty document, its saved baseline and selection from local storage. This excludes preview gestures and undo history. Save, discard and replacement clear the recovery entry. Expiry is seven days and the serialized payload limit is 3,500,000 characters. Unavailable or full storage can prevent recovery. A pending write can also be lost on abrupt exit. For large scenes use explicit project saves. No additional persistent checkpoint format is recommended.

Verification used sessionCheckpoints, projectLifecycle, saveSnapshot, projectArchive and unsavedRecovery suites. Fresh-session restoration was tested programmatically.
