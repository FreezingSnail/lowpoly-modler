# Plan B · Character authoring and animation review in Modler

[Plan A](agent-instructions.md) can start immediately. This plan addresses limitations that guidance alone cannot solve. All new interface names below are proposals. Implement each slice independently and keep the existing project format.

## Scope and sequence

The [animation plan](../2026-12-20-character-animation.md) and Beads epic `lowpoly-modler-o8xz` already cover two-bone IK, planted targets, pose reuse, proportional editing, motion review and camera recall. The corresponding implementation issues are closed. Desktop GIF playback verification remains tracked separately under `.14`. The [MCP guide](../../desktop-mcp.md) already documents profile tools, mirrored copies and multi-frame review. [GIF export](../../gif-export.md) already provides a safe rectangle and seam analysis.

| Order | Deliverable | Dependency | Result the user can observe |
| --- | --- | --- | --- |
| B0 | Capability checks and shared fixtures | None | The running helper accurately describes supported operations. |
| B1 | Target and pose previews through MCP | B0 | Agents can reuse the editor's solver and stored gestures. |
| B2 | Full scheduled-frame subject clearance | B0, independent of B1 | Review locates a cropped weapon or horn even between sheet cells. |
| B3 | Local reference overlay | Independent | Compare a blockout with aligned source artwork in the viewport. |
| B4 | End-to-end verification and documentation | Each feature as it lands | The same example works in the editor and through supported MCP paths. |

Prioritize B0 and B1 for authoring, then B2 for delivery. B3 can proceed independently. Defer new sculpting engines, procedural generators, permanent constraint rigs and automatic camera motion until a fixture demonstrates a remaining need.

## B0 · Establish the actual capability boundary

Compare editor support, the generated schemas, runtime modeling reference and a running desktop helper on the same build. During this session the reference omitted `outputCameraId` for `set-presentation`, although the edit succeeded and the repository schema includes it. Check helper version and generated artifacts first. If a stale installed helper explains it, document the refresh procedure and add a parity check. Otherwise fix the source of the discrepancy and regenerate. Never patch generated JSON by hand.

Extend `src/editor/animationFixtures.test.ts` or extract its reusable builders. Use an asymmetric figure with a three-node limb, mapped hand, rotated parent, offset prop tip, independent backdrop and two cameras. Include one planted interval and a single-frame excursion between review cells. Keep a mechanical-arm counterpart so algorithms depend only on transforms. Use synthetic geometry and reference art with known landmarks.

**Exit criteria** — A fixture test confirms the advertised output-camera field can be applied, inspected and reopened. Record which actions are UI-only, which are exposed to each MCP profile and which require a newer helper. Reuse any equivalent live operation found before adding a new query.

## B1 · Expose existing animation planning through MCP

Start in `src/editor/chainBake.ts`, `animationTargetEdits.ts`, `poseLibrary.ts`, `src/ui/TwoBoneTargetPreview.tsx` and the pose handlers in `src/App.tsx`. Extract shared pure planning from the UI where needed. Wire it through `src/scripting/editDsl.ts`, `liveEditorApi.ts` and the desktop MCP schema and dispatch in `src-tauri/crates/modler-mcp`.

1. Add a revision-pinned read-only target preview query using the existing ChainRequest fields. Accept clip, ordered root/joint/tip IDs, inclusive frame range, world target or null for a plant, pole, local offset and optional aim. Return affected nodes, replacements, achieved errors, worst frames and ordinary set-key commands within the edit budget.
2. Validate the entire range before offering an edit. Reject singular transforms, invalid chains, stale revisions and unreachable samples with node and frame diagnostics. For oversized plans return a clear limit and no partial commands. Commit through one existing `apply_edits` batch at the preview revision. Preserve scale, unrelated tracks and undo behavior.
3. Add saved pose listing and preview by pose ID, clip, frame and optional explicit counterpart mapping. Share binding validation and conversion with the editor. Use existing pose storage. Add capture through the edit path only if absent and needed for the fixture. Leave unpaired attachments alone. A hand gesture requires compatible finger bindings. Report missing bindings rather than claiming a rigid glove can articulate.
4. Update discovery, examples, role checks and schema snapshots together. Keep default responses unchanged when the feature is unused. Do not infer authoring permissions from read-only query access.

**Acceptance** — Compare editor and MCP world points at every planted frame using the existing solver tolerances. Check the first and last free frames, wrong pole, unreachable target, stale revision, budget overflow, cancel, undo, redo and reopen. Apply a V pose only to mapped fingers and verify the prop and lower-body tracks remain identical. Preview must leave history, selection and playhead untouched.

## B2 · Report subject clearance across the output schedule

Add a pure `src/export/shotClearance.ts` beside `gifPlan.ts`, `shotResolution.ts` and `shotSeam.ts`. Reuse scheduling, posed geometry and resolved camera matrices. The seam report measures target behavior. This check measures the selected subject's outer extent throughout the shot.

- Take the output settings, explicit subject group or part IDs and a safe inset, defaulting to the existing 5% guide. Expand descendants once and remove duplicate IDs. Include the held prop and exclude the set. Report hidden or empty selections explicitly.
- For each displayed sample resolve the actual camera, lens, shift, aspect and cuts. Transform visible subject mesh vertices into clip space. Check eye and depth planes before dividing. For valid points compute signed distances to all four output edges in pixels. Distinguish outside the image, inside the image but outside the safe area, and inside the safe area. Geometry coverage is conservative for transparent surfaces and does not measure occlusion.
- Return worst margin per edge with node, source frame and output index, first failing sample, examined and scheduled counts, and incomplete reasons. Reuse identical evaluations only when pose and camera match. Bound work by transformed vertex count, support cancellation and discard stale results. Never report complete clearance after a truncated scan.
- Add an opt-in check and jump-to-frame action in `src/ui/GifExportDialog.tsx` using `gifDialogModel.ts`. Expose the same report as a revision-pinned inspection query. Pass worst frames to existing contact sheets. Keep guides out of pixels and leave the camera unchanged.

**Acceptance** — A single off-key sword excursion fails at the known frame even when a nine-cell sheet misses it. Verify a passing square shot, a failing portrait crop, a safe-area-only warning, perspective near-plane crossing, animated camera cuts, repeated schedules, reverse, ping-pong and omitted loop boundary. Include a large backdrop that would fail if mistakenly selected. Check export bytes with analysis disabled and enabled.

## B3 · Align local reference art in the viewport

Add a transient reference layer to `src/viewport/Viewport.tsx` with controls in `src/ui`. Start with one user-selected still per orthographic front, side or rear view. Use local file selection, validate image type and decoded dimensions, and provide opacity, visibility, translation, uniform scale, reset and lock. Align two image landmarks to two projected model points, preserving aspect ratio. Reject coincident points. Keep the calibration attached to the view plane through pan, zoom and resize. Hide it in unmatched views.

Keep images, paths and calibration session-local. Release decoded resources on replacement, clear and project change. The layer must ignore pointer events outside alignment mode and stay out of picking, project archives, undo, clean captures, GIFs, MCP renders and exports. Reference transfer to agents is outside this slice. Agents can still compare user-supplied images with clean renders.

**Acceptance** — Align crown and sole on a synthetic figure. Require both anchors to remain within one CSS pixel after pan, zoom and resize. Verify independent side calibration, a rejected bad image, project switching, unchanged selection and pixel-identical clean renders with the layer toggled.

## B4 · Release checks

Run focused Vitest suites for each touched module, then `npm run typecheck`, `npm test`, `npm run mcp:schema:check` and `cargo test --manifest-path src-tauri/Cargo.toml -p modler-mcp`. Exercise the desktop GIF dialog on a WebDriver-capable host, recording any environment block separately. Document public changes in the MCP and GIF guides and refresh Plan A's examples. Keep new diagnostics opt-in so a failing UI integration can be withdrawn without migrating saved projects.

Demonstrate one clean run from a neutral fixture through a planted crouch, prop lift, gesture and landing. Intentionally crop the prop, locate the failing sample, correct the shot and rerun. Record fixture revision, helper version, coverage and achieved margins. Reopen the saved project and check the output camera and untouched tracks. No personal model or Desktop files are required.
