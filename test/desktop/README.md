# Packaged Tauri WebDriver smoke

The smoke runs inside the packaged WKWebView through the official embedded
WebDriver server. It needs no screen-capture or Accessibility permission.

```sh
npm run desktop:test:build
npm run desktop:test
```

`desktop:test:build` produces a test-only release binary at
`src-tauri/target/wdio/release/lowpoly-modler`. It enables the
`wdio-webdriver` Cargo feature, the `@wdio/tauri-plugin` frontend bridge, and a
test-only `TAURI_CONFIG` capability. None of that is enabled by
`npm run build` or `npm run desktop:build`.

`desktop:test` runs four sessions:

- `success` drives the fixture through drawing, picking, shape pull, paint,
  undo, animation scrub, save/reopen, and GLB export.
- `cancel` checks Open/Save/Export cancellation keeps the document.
- `fail` checks Open/Save/Export failures keep the document.
- `invalid` checks invalid project bytes do not replace the open scene.

The test-only file branch in `src-tauri/src/files.rs` substitutes deterministic
paths for the native file pickers so the packaged app can run headlessly. The
production dialog commands and the same read/write helpers remain the default.
The native picker selection itself is not automated because it is outside the
webview.

Artifacts are written to `evidence/lowpoly-modler-300.6/wdio/`.

## Local ACP session panel smoke

`test/desktop/specs/acp-session.e2e.mjs` drives the visible agent-session panel
in the packaged WKWebView. The test-only desktop binary reads
`LOWPOLY_ACP_FIXTURE_EXECUTABLE` (feature-gated) and points the OpenCode profile
at the scripted ACP v1 fixture. `normal` covers start, streamed reply, tool
status, reject and allow, restart and project replacement. It also connects and
disconnects a standalone MCP host. The fixture advertises two model values, so
`normal` also covers model selection, the 1024 × 768 layout, Agent-tab attention
badges, draft/session preservation across Parts and Agent, and opening Agent for
pending tool requests. `cancel` covers a partial reply
followed by turn cancel, then child stop.

```sh
npm run desktop:test:build
npm run desktop:test:acp
```

Artifacts land under `evidence/lowpoly-modler-duv.2/`.

## ACP panel StrictMode DOM probe

`test/desktop/dom/run-agent-session-strictmode.mjs` mounts the real
`AgentSessionPanel` in the Vite development server under React StrictMode with
a mocked ACP service. It uses the installed Chrome through DevTools, so it needs
no additional packages:

```sh
node test/desktop/dom/run-agent-session-strictmode.mjs
```

The probe checks that profiles load after effect replay, the Allow checkbox and
its label toggle consent, Start stays disabled without consent, project and
harness changes clear consent, Start forwards the current binding and explicit
consent, and unmount stops the active child. Set `CHROME_PATH` if Chrome is not
at the standard macOS location. Evidence is written to
`evidence/lowpoly-modler-3ge/dom-strictmode.json`.

## Resizable sidebar layout probe

`test/desktop/dom/sidebar-resize-layout.mjs` runs the real app in headless
Chrome and checks the right sidebar at 1440 × 900, 1280 × 800, 1024 × 700 and
360 × 700. It measures panel-wide overflow in Object, Shape, Paint and Animate,
drives the separator with pointer and keyboard input (limits, drag ending
outside, cancellation, window shrink/grow), and loads a long parts list, a
selected part with a long name, and a populated Agent transcript at the minimum
sidebar width. The desktop Agent tab is mocked with the same `isTauri` flag
Tauri injects; the live ACP session remains covered by the packaged desktop
suite.

```sh
node test/desktop/dom/sidebar-resize-layout.mjs
```

Evidence lands under `evidence/lowpoly-modler-yyl/`.

## Parts tab Join Parts probe

`test/desktop/dom/join-parts-flow.mjs` starts the Vite app in headless Chrome,
opens the painted example project, and drives the Parts-tab Join Parts action.
It covers locked, hidden, mixed-parent and primary-destination rules, the
one-row result, one-step undo/redo, and the neighbouring Group action:

```sh
node test/desktop/dom/join-parts-flow.mjs
```

Placement, paint and GLB persistence are covered by the vitest
`joinPartsRoundTrip.test.ts` suite. Evidence lands under
`evidence/lowpoly-modler-e9g.5/`.

## Parts tab Weld probe

`test/desktop/dom/weld-parts-flow.mjs` runs the real Vite app in headless
Chrome, encodes the marked camper fixture (Saddle + Seat back) through the
production archive encoder, and opens it through the real file input. It
drives the Weld button beside the selection count: the destination defaults
to the last-selected part, a locked sibling blocks with its reason, the
bundled worker fuses 12 painted faces into one selected 10-face part, an
immediate Cancel Weld either cancels cleanly or loses the race to a completed
weld that is then undone, one undo/redo restores and reapplies the fusion,
and a weld followed immediately by project replacement ends on the fresh
fixture. Deterministic cancel/stale semantics, Shape/Paint edits, and the
save/reopen + GLB round-trip are covered by `src/editor/weldPartsAction.test.ts`.

```sh
node test/desktop/dom/weld-parts-flow.mjs
```

Evidence lands under `evidence/lowpoly-modler-adg.10/`. The packaged-app
equivalent is `npm run desktop:test:weld-parts:packaged` (after
`npm run desktop:test:build`).

## Object viewport Shift-select probe

`test/desktop/dom/part-selection-flow.mjs` runs the real Vite app in headless
Chrome, spaces three boxes along X through the real Transform fields, frames
them, and locates each part with a Shape-mode hover scan. It then drives real
viewport clicks: plain click selects one part, Shift-clicks toggle the same
three parts the Parts list toggles with Cmd/Ctrl, and removing an earlier
member while the last-selected part stays primary redraws the ordered
selection and the per-part viewport outlines (read back from the viewport
host `data-selection-outline-part-ids`). It also checks that a plain click
replaces a multi-selection, empty space clears it, and Shape-mode Shift-click
still toggles faces on a single part. The ordered toggle and outline rules
also have a vitest suite at `src/viewport/partSelection.test.ts`.

```sh
node test/desktop/dom/part-selection-flow.mjs
```

Evidence lands under `evidence/lowpoly-modler-adg.1/`.

## Shared multi-selection Move probe

`test/desktop/dom/multi-move-flow.mjs` runs the real Vite app in headless
Chrome, spaces two boxes along X through the real Transform fields, selects
both from the Parts list, and drags the shared Move gizmo in the viewport.
It checks that one gizmo targets both parts at their combined bounds centre,
both move by the same snapped world delta in one commit, and one Undo/Redo
reverts and restores both. Held-drag trials check that Escape, pointer
cancellation, a selection change, and a tool change each restore the
baseline pose and revision. It also checks that locking one member blocks
the shared gizmo with no single-part fallback, Animate mode shows no shared
gizmo, and single-part and saved-group moves keep their existing behavior.
Independently transformed parents are covered by the vitest suite at
`src/viewport/partTransform.test.ts`.

```sh
node test/desktop/dom/multi-move-flow.mjs
```

Evidence lands under `evidence/lowpoly-modler-adg.2/`.

## Sprite-sheet export dialog probe

`test/desktop/dom/run-turntable-dialog.mjs` mounts the real sprite-sheet dialog
under React StrictMode in headless Chrome at 1024 × 768. A deterministic
capture stub covers modal focus, the full tab order, planner dimensions,
superseded captures finishing late, looping playback, save cancellation and
retry. The export-only WebGL renderer and PNG compositor stay covered by the
vitest `turntable*` suites.

```sh
node test/desktop/dom/run-turntable-dialog.mjs
```

Evidence lands under `evidence/lowpoly-modler-cv6.4/`.

## Sprite-sheet export end-to-end probe

`test/desktop/dom/turntable-export-e2e.mjs` runs the real Vite app in headless
Chrome with SwiftShader, opens the painted animated desktop fixture through the
normal project input, orbits away from the default view, scrubs `DoorSwing`,
and exports from the toolbar. It decodes the downloaded PNG and compares it
with the live preview, checks transparent gaps and a partial last row, and uses
a magenta door marker to prove hidden parts are absent without a pixel golden.

```sh
node test/desktop/dom/turntable-export-e2e.mjs
```

Evidence lands under `evidence/lowpoly-modler-cv6.5/`.

`test/desktop/specs/turntable.e2e.mjs` covers the same flow through the packaged
WKWebView and native save branch. Run it in the success and cancel file modes:

```sh
LOWPOLY_WDIO_FILE_MODE=success npx wdio run wdio.tauri.conf.mjs \
  --spec test/desktop/specs/turntable.e2e.mjs
LOWPOLY_WDIO_FILE_MODE=cancel npx wdio run wdio.tauri.conf.mjs \
  --spec test/desktop/specs/turntable.e2e.mjs
```

The success run writes and decodes `success-sprites.png`; the cancel run proves
the dialog keeps its preview, writes nothing, and reopens from the toolbar.
Evidence lands under `evidence/lowpoly-modler-cv6.5/wdio/`.

## ACP scene ticket smoke

The packaged ACP panel smoke now requires the explicit project consent box
before **Start session**. The independent ACP fixture also accepts
`--scene <mode>` / `ACP_FIXTURE_SCENE`, receives the standard `session/new` MCP
entry, presents the one-use ticket over the real scene socket, and inspects
through the same handler as the standalone helper. Tickets are redacted from
the fixture log.

Rust coverage (`cargo test --test acp_scene_ticket`) covers lazy claim, a
too-early `agent-starting` result, replay rejection, failed `session/new`
cleanup and project replacement. The fixture entry name is `lowpoly-modler`,
the command is the injected absolute helper path, args stay empty and the only
environment variable is `MODLER_MCP_ATTACH_TICKET`.

## Real OpenCode ACP smoke

`test/desktop/specs/acp-opencode-flow.e2e.mjs` uses the real installed OpenCode
profile (no `LOWPOLY_ACP_FIXTURE_EXECUTABLE`) in the packaged app. One prompt
must `inspect_scene` → one `apply_edits` → `inspect_scene`; the spec records
canonical revisions and stable ids, verifies one Undo restores the scene, stops
the session and reopens the project to prove the old grant is gone. It is
skipped unless `LOWPOLY_ACP_OPENCODE_EVIDENCE` is set.

```sh
LOWPOLY_WDIO_APP="$INSTALLED.app/Contents/MacOS/lowpoly-modler" \
OPENCODE_CONFIG_CONTENT='{"model":"opencode-go/deepseek-v4.1-flash"}' \
npx wdio run wdio.tauri.conf.mjs --spec test/desktop/specs/acp-opencode-flow.e2e.mjs
```

Use an app bundle outside the checkout whose binaries are the `.3` test build;
the native file branch substitutes the deterministic fixture project.

## Project access panel smoke

`test/desktop/specs/agent-access.e2e.mjs` drives the installed project-access
panel through a real Unix-socket MCP hello. It is skipped unless both
`LOWPOLY_AGENT_ACCESS_EVIDENCE` and `MODLER_SCENE_SOCKET` are set, so the
normal `desktop:test` suite is unchanged. The socket parent must be an
owner-only directory. The smoke checks that the packaged app connects the
first local host automatically, returns `busy` to a second host, serves repeated
inspect calls, and disconnects when requested or when the project changes.

```sh
npm run desktop:test:build
mkdir -p -m 700 evidence/lowpoly-modler-300.3/runtime
MODLER_SCENE_SOCKET="$PWD/evidence/lowpoly-modler-300.3/runtime/scene.sock" \
LOWPOLY_AGENT_ACCESS_EVIDENCE="$PWD/evidence/lowpoly-modler-300.3/ui-smoke.json" \
npx wdio run wdio.tauri.conf.mjs --spec test/desktop/specs/agent-access.e2e.mjs
```

For an installed-app run, point `LOWPOLY_WDIO_APP` at a bundle copied outside
the checkout after replacing its `Contents/MacOS/lowpoly-modler` and
`modler-mcp` with the test build. Set `LOWPOLY_AGENT_ACCESS_SCREENSHOTS` to
also save connected and disconnected screenshots.

## Real OpenCode flow

`test/desktop/specs/opencode-flow.e2e.mjs` spawns OpenCode v2.3.2 against a
scratch project whose `opencode.json` launches the installed helper. The spec
connects to the packaged app on the first scene call, verifies one real
`inspect_scene` / `apply_edits` / `inspect_scene` flow, and checks that exactly
one Undo restores the scene. It is skipped unless all paths are supplied:

```sh
LOWPOLY_WDIO_APP="$INSTALLED.app/Contents/MacOS/lowpoly-modler" \
LOWPOLY_OPENCODE_HELPER="$INSTALLED.app/Contents/MacOS/modler-mcp" \
LOWPOLY_OPENCODE_SCRATCH="$SCRATCH_PROJECT" \
LOWPOLY_OPENCODE_EVIDENCE="$PWD/evidence/opencode-flow.json" \
npx wdio run wdio.tauri.conf.mjs --spec test/desktop/specs/opencode-flow.e2e.mjs
```

The model defaults to the disposable `opencode/deepseek-v4.1-flash-free`
model; override it with `LOWPOLY_OPENCODE_MODEL`. Use an isolated OpenCode
`XDG_*` setup and restart its service before the run so no stale MCP helper is
reused.

## Independent stdio client

`test/desktop/specs/independent-client.e2e.mjs` launches the bundled helper as
a separate native process with `PATH=/usr/bin:/bin:/usr/sbin:/sbin`. It covers
`initialize`, `tools/list`, automatic local connection, contention between
clients, a real edit, stale and invalid batches, one Undo, revoke, project
replacement, host exit and a fresh grant.

```sh
LOWPOLY_WDIO_APP="$INSTALLED.app/Contents/MacOS/lowpoly-modler" \
LOWPOLY_INDEPENDENT_HELPER="$INSTALLED.app/Contents/MacOS/modler-mcp" \
LOWPOLY_INDEPENDENT_EVIDENCE="$PWD/evidence/independent-client.json" \
npx wdio run wdio.tauri.conf.mjs --spec test/desktop/specs/independent-client.e2e.mjs
```

`evidence/lowpoly-modler-300.4/app-exit.mjs` is the companion installed-bundle
probe for app exit and missing-app errors. It launches the app itself rather
than a WebDriver session.

## Independent weevil workflow

`test/desktop/specs/independent-weevil.e2e.mjs` is the packaged counterpart of
the weevil acceptance flow. It starts from a freshly opened fixture and covers
`inspect_scene`/`apply_edits`/`render_scene`/`export_scene` through the real
stdio helper: one-command solid 32-face body creation and one-command
recolouring with no new mapped faces, nested body/leg/antennae groups, mirrored
limbs, a replaced snout, working pivots, one gait clip with sampled GLB times,
atlas spots, stale and late-failing batch atomicity, one Undo restoring a
successful mixed batch, and consumable revision-pinned PNG/GLB artifacts.

```sh
MODLER_SCENE_SOCKET="$PWD/evidence/lowpoly-modler-43b.9/runtime/scene.sock" \
LOWPOLY_WDIO_FILE_MODE=success \
LOWPOLY_INDEPENDENT_HELPER="$PWD/src-tauri/target/wdio/release/modler-mcp" \
LOWPOLY_INDEPENDENT_EVIDENCE="$PWD/evidence/lowpoly-modler-43b.9/independent-weevil.json" \
npx wdio run wdio.tauri.conf.mjs --spec test/desktop/specs/independent-weevil.e2e.mjs
```

A passing run writes the actual outcome and every stage snapshot to the evidence
path. The older note that a *fresh helper attach after a UI revoke* could defer
the state and request channel events beyond the 10-second scene deadline no
longer reproduces after attachment-scoped request correlation
(`lowpoly-modler-7w9`). The packaged `independent-client.e2e.mjs` run now
verifies the disconnect fresh-helper sequence on its first `inspect_scene`: the
new helper reuses its deterministic first wire id `modler-mcp-1` and succeeds
immediately. After a project replacement the *same* long-lived helper recovers
on its next full `inspect_scene({})` and receives a new grant, while a detail
read before that full inspection reports `project-replaced`. The old grant
remains isolated from the replacement grant.

## Bundled MCP setup probe

`test/desktop/specs/mcp-setup.e2e.mjs` invokes the real `mcp_setup_command`
inside the packaged WKWebView. It is skipped unless an evidence path is set, so
the normal `desktop:test` suite is unchanged. To probe a moved install:

```sh
npm run desktop:test:build
cp src-tauri/target/wdio/release/lowpoly-modler "$MOVED.app/Contents/MacOS/Lowpoly Modler"
cp src-tauri/target/wdio/release/modler-mcp "$MOVED.app/Contents/MacOS/modler-mcp"

LOWPOLY_WDIO_APP="$MOVED.app/Contents/MacOS/Lowpoly Modler" \
LOWPOLY_MCP_EXPECTED_APP="$MOVED.app/Contents/MacOS/Lowpoly Modler" \
LOWPOLY_MCP_SETUP_EVIDENCE="$PWD/evidence/mcp-setup.json" \
npx wdio run wdio.tauri.conf.mjs --spec test/desktop/specs/mcp-setup.e2e.mjs
```
