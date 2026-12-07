# Desktop MCP workflow

This is the user-facing workflow for the packaged Modler app and its bundled
stdio MCP helper. The helper exposes two scene tools:

- `inspect_scene` — read-only scene inspection.
- `apply_edits` — one revision-checked batch from the versioned edit DSL.

The installed app does not need Node, npm, Vite or the legacy browser bridge.
The helper is a native sibling executable inside the app bundle and talks to
the open project over a user-private local socket.

For the bundle/build internals see
[desktop-mcp-bundle.md](./desktop-mcp-bundle.md). For the old browser and Vite
development path see [local-bridge.md](./local-bridge.md).

## Supported test host

Verified for this ticket on:

- macOS 27.2.1 (build 26B131), Apple Silicon `arm64`
- Tauri 2.13.0, `Lowpoly Modler.app` built locally with
  `npm run desktop:build`
- OpenCode `v2.3.2`
- The installed app and helper were copied outside the checkout and launched
  with `PATH=/usr/bin:/bin:/usr/sbin:/sbin`; `node` and `npm` were absent.
- No Vite server or legacy bridge listener (`127.0.0.1:1420` / `8787`) was
  running.

Windows and Linux are not verified by this ticket. The local bundle is
ad-hoc-signed for local validation only; it is not a Developer ID-signed or
notarized public release.

## Install

Build or obtain `Lowpoly Modler.app` and copy it outside the source checkout:

```sh
cp -R "src-tauri/target/release/bundle/macos/Lowpoly Modler.app" \
  "$HOME/Applications/Lowpoly Modler.app"
open "$HOME/Applications/Lowpoly Modler.app"
```

The app and helper are separate Mach-O executables inside the bundle:

```text
Lowpoly Modler.app/
  Contents/MacOS/lowpoly-modler   # app
  Contents/MacOS/modler-mcp       # stdio MCP helper
```

Moving the app is supported. The helper path is recomputed from the running
app executable, but any configuration you already pasted into an MCP host still
contains the old absolute path and must be pasted again.

## Open a project and copy the setup

1. Open **Lowpoly Modler**.
2. Open or create a project. The **Agent access** panel is in the editor.
3. The panel reads the bundled helper and shows a copyable OpenCode v2.3.2
   configuration. If the helper is missing or not executable, it shows an
   unavailable message instead of inventing a path.

The panel produces this shape:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "lowpoly_modler": {
        "type": "local",
        "command": [
          "/Users/you/Applications/Lowpoly Modler.app/Contents/MacOS/modler-mcp"
        ],
        "codemode": false
      }
    }
  }
}
```

The `command` value is one argv element. Spaces and JSON escaping stay inside
that string; do not split it into a shell command. `args` is always empty.

## Paste the configuration

Put the configuration in your OpenCode project config or global config. From a
project root, `opencode.json` is sufficient:

```sh
$EDITOR opencode.json
```

After editing the file, restart OpenCode or reload its configuration, then
check the server from the project directory:

```sh
opencode mcp list
```

A healthy entry looks like:

```text
✓ lowpoly_modler  connected
```

If OpenCode still reports `No MCP servers configured`, restart the OpenCode
background service or add the server once with `opencode mcp add`; OpenCode
v2.3.2 can cache the server list until it reloads the project config.

### Other MCP hosts

The helper is a plain stdio server. Any host that accepts a local command and
argv should use:

| Field | Value |
| --- | --- |
| Transport | `stdio` |
| Command | absolute path to `Lowpoly Modler.app/Contents/MacOS/modler-mcp` |
| Args | `[]` |
| Env | none required |

Start the host from the project directory only if your host needs a project
context. The helper itself does not read the current directory.

## In-app agent sessions (ACP)

The **Agent session** panel can host a local ACP harness (OpenCode) inside the
app. It passes the same bundled `modler-mcp` executable to the harness through
the standard ACP `session/new` `mcpServers` field, so the embedded session and
the standalone setup above expose the same `inspect_scene` and `apply_edits`
implementations.

1. Open or create a project. The panel shows the selected harness executable.
2. Tick **Allow OpenCode to inspect and edit <project>** for the exact open
   project, then press **Start session**. Consent is required once per project
   generation and is cleared when the project or harness changes.
3. The app reserves a one-use attachment ticket before `session/new`, marks it
   live only after session creation succeeds, and supplies it only through the
   MCP child environment
   (`MODLER_MCP_ATTACH_TICKET`). It is not written to arguments, events,
   configuration files or diagnostics.
4. The MCP helper presents the ticket in its native hello. If the harness calls
   a scene tool while the ACP session is still starting, the call returns the
   actionable `agent-starting` error immediately; it is never queued. A retry
   after the session is ready claims the ticket atomically. Harnesses that start
   MCP lazily can keep the ticket unclaimed until the first tool call.
5. No separate **Allow** click is needed for this live project. Replayed,
   expired, wrong-project or invalid tickets fail closed with `access-denied`;
   they never fall back to the standalone approval prompt.

Use **Stop session** to end the in-app agent. The app closes the scene grant
before stopping the child. **Disconnect** or **Stop session** is also required
when the standalone host already holds a grant, or when an in-app session is
already active; starting another session reports the conflict instead of
silently sharing the project. Tickets and grants are cleared on failed startup,
stop, revoke, project replacement, window close, and abnormal child exit.

If the ACP host restarts the MCP subprocess after it stopped, start a fresh
in-app agent session. The old ticket cannot be reused.

### Verification for ACP sessions

- `cargo test --manifest-path src-tauri/Cargo.toml --test acp_scene_ticket`
  drives the independent ACP fixture through lazy claim, too-early
  `agent-starting`, replay rejection, failed `session/new` cleanup and project
  replacement. It asserts the exact standard MCP entry and that the fixture log
  contains `[redacted]` instead of the ticket.
- `npm run desktop:test:build` and `npm run desktop:test:acp` drive the visible
  consent, start, permission and stop lifecycle in the packaged WKWebView
  against the independent ACP fixture.
- The standalone path remains covered by
  [`test/desktop/specs/independent-client.e2e.mjs`](../test/desktop/specs/independent-client.e2e.mjs)
  and the real OpenCode flow in
  [`test/desktop/specs/opencode-flow.e2e.mjs`](../test/desktop/specs/opencode-flow.e2e.mjs).

The ticket mechanism is scoped to one window registration plus project
generation. It does not add a second tool vocabulary, request format or
authorization path: an in-app attachment uses the same header, request ids,
grant checks, result mapping and one-step Undo behavior as the standalone MCP
workflow above.

## First tool call and approval

Ask the host to call `inspect_scene` (for example: “Inspect the open Modler
scene with `inspect_scene`”). The first scene call creates a pending attachment
and waits for the user:

- Before approval, `inspect_scene` and `apply_edits` return
  `approval-required`. They do not inspect or mutate the project.
- In Modler, the Agent access panel shows the client name, attachment suffix,
  project generation and expiry. Press **Allow** or **Deny**.
- Pending approvals expire after 120 seconds. A denied or expired connection
  cannot be reused.

Nothing is exposed until the user chooses **Allow**.

## Inspect, retry, edit

After approval, call `inspect_scene` again. Read `revision` before editing.

```json
{
  "dslVersion": 1,
  "baseRevision": 3,
  "label": "Resize the sign",
  "commands": [
    { "type": "resize-part", "partId": "part-sign", "axis": "y", "factor": 1.25 }
  ]
}
```

Pass that object to `apply_edits`. `dslVersion` must be the JSON number `1`, not
the string `"1"`. A successful batch is one undo step, returns the new revision
and stable affected ids, and can be undone with one **Undo** in the app.

Common results:

| Result | Meaning | What to do |
| --- | --- | --- |
| `approval-required` | The connection is still pending or expired. | Approve in the panel, then retry `inspect_scene`. |
| `access-denied` | The user denied the request, or it was revoked. | Start a new connection and ask for approval again. |
| `agent-starting` | An in-app ACP session reserved this ticket but is not live yet. | Retry the tool when the session panel shows **Ready**. |
| `session-ended` | The app, project or host closed the connection. | Reopen the project and start a new MCP session. |
| `app-unavailable` | The app is not running or its socket is gone. | Launch Modler, open the project, then retry. |
| `stale-revision` | `baseRevision` no longer matches the scene. | Call `inspect_scene`, then resend the batch with the new revision. |
| `invalid-batch` | The DSL was rejected; scene and undo history are unchanged. | Fix the reported issue paths. |
| `busy` | One request is already outstanding on this attachment. | Wait for it to finish, then retry. |
| `timeout` | The app did not answer in time. | Inspect before editing again. |
| `edit-outcome-unknown` | An apply may have committed but its result was lost. | Inspect successfully before another apply. |

A failed or rejected batch leaves the revision, scene and undo history
unchanged.

## Disconnect and project changes

Use **Disconnect** in the panel to revoke the active session. The MCP client
then gets `access-denied` or `session-ended`.

A grant is also invalidated when:

- the app window closes,
- the MCP host exits,
- the project is replaced with **Open** (the project generation advances),
- the pending approval expires.

Opening a different project never silently reuses the previous grant. Start a
new MCP session and approve it for the new project.

## Recovery

### The app is not running

`inspect_scene` returns `app-unavailable`. Launch **Lowpoly Modler**, open the
project, then run the tool again. `initialize` and `tools/list` still work
without the app; only scene calls need the open project.

### The app bundle was moved

The helper still works inside the moved bundle, but the absolute path in the
MCP host configuration is stale. Open the moved app, copy the new setup JSON
from the Agent access panel, and replace the old configuration. If your host
reports a spawn or `NotFound` error, the configured helper path does not exist.

### The helper is missing

If `Contents/MacOS/modler-mcp` is absent or not executable, the app panel shows
an unavailable state with a recovery message. Reinstall the app bundle; do not
invent a path or run the editor without the helper.

### OpenCode still cannot see the server

1. Confirm `opencode --version` is v2.3.2.
2. Run `opencode mcp list` from the project directory.
3. Restart OpenCode or its background service after editing `opencode.json`.
4. Confirm the configured path ends in `Contents/MacOS/modler-mcp`.
5. Open the app and make a scene call; then approve the pending request.

## Verification evidence

The ticket evidence lives in
[`evidence/lowpoly-modler-300.4/`](../evidence/lowpoly-modler-300.4/):

- `opencode-flow.json` / `opencode-flow.log` — real OpenCode v2.3.2
  `inspect_scene` → approval → one `apply_edits` → `inspect_scene`, revision
  delta `1`, stable part id, exactly one Undo restoring the scene.
- `independent-client.json` — separate stdio client: `initialize`, `tools/list`,
  pre-approval denial for both tools, approval, real edit, stale/invalid batches,
  one Undo, revoke, project replacement, host exit and a fresh grant.
- `app-exit.json` — app exit while a scene attachment exists, and
  `app-unavailable` when the app is absent.
- `wdio-installed-success.log` and `installed-wdio/` — packaged WKWebView draw,
  pick, shape pull, paint/undo, save/reopen and GLB export inside a copied app
  outside the checkout.
- `bundle-inspection.txt`, `rc-launch-check.txt`,
  `opencode-mcp-list.log`, `opencode-stale-config.log` — installed bundle
  hashes, architecture, linkage, minimal-PATH launch, `opencode mcp list`
  connection and stale-path failure.
- `npm-*.log`, `cargo-*.log`, `desktop-test-all.log` — frontend, Rust and
  packaged smoke gates.

The automated file smoke uses the test-only WebDriver build inside a copied app
bundle. It exercises the real bundled editor and native read/write helpers but
substitutes deterministic file paths for the macOS open/save panels. The native
panel selection itself remains a manual check; production dialog commands are
the default in `npm run desktop:build`.

The navigation, graphics, scene and MCP paths above are from the locally
built ad-hoc-signed bundle. They are not a claim of a published or notarized
release.
