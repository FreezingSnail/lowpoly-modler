# Lowpoly Modler Aseprite link

Aseprite extension and loopback protocol for editing a Lowpoly Modler texture
page in a real Aseprite document. The extension is a client: the Modler desktop
backend owns the loopback WebSocket listener, pairing token and project state.

## Install (development)

Copy this directory to the Aseprite extensions folder as
`lowpoly-modler-aseprite`, or zip its contents as `.aseprite-extension` and use
*Edit > Preferences > Extensions > Add Extension*:

```sh
cp -R integrations/aseprite \
  "$HOME/Library/Application Support/Aseprite/extensions/lowpoly-modler-aseprite"
```

Aseprite loads every extension directory at startup. Remove older pilot or
duplicate Lowpoly copies before reinstalling; two copies register duplicate
File menu commands and both react to the harness environment variables.
Use *File > Connect to Lowpoly
Modler* (next to *Scripts*), paste the connection code shown in Paint, and
press Connect. The extension opens a new RGB sprite from the active page,
seeds it at the exact page dimensions, and leaves other open documents
untouched. The linked sprite is pinned by document id. Changing the active
tab keeps the same link.
The sprite remains a normal Aseprite document, so *File > Save As* works while
the link is open. *File > Disconnect from Lowpoly Modler* ends the link but
keeps the sprite open for saving.

Connection codes use `LPM1:<port>:<token>` (protocol v1). The token is sent only in the first
`hello` text frame; later metadata never echoes it. A wrong
token, a modified canvas size, a closed linked sprite, a dropped connection or
an Aseprite quit tears down listeners, timers, credentials and the socket while
preserving the working sprite where it still exists.

Aseprite asks for script socket access the first time this extension path
connects. Choosing Deny leaves the sprite alone and makes the connection fail;
run Connect again and allow access to retry. `LOWPOLY_MODLER_WS_URL` and
`LOWPOLY_MODLER_TOKEN` remain only for local fixture harnesses and are never
used by the installed user flow.

## Protocol

This extension implements the public Lowpoly external-texture protocol v1
(`docs/external-texture-protocol.md` in the Modler repo) — the same wire
messages any other editor plugin speaks:

- Extension -> Modler: `hello` (token, supported versions, client
  identity), `ready` (with the session id), `frame` (metadata with
  session id and sequence, immediately before the binary payload),
  `pause` (canvas-size-changed), `disconnect`.
- Modler -> extension: `welcome` (session id, texture metadata, limits)
  immediately followed by one binary seed frame, `frame-ack`
  (`applied`/`unchanged`), `status` (`paused`/`disconnected` + fault),
  `error` (fault code).

Each update carries a strictly increasing sequence number. The extension
keeps at most one frame in flight, paces sends by the announced
`minFrameIntervalMs`, and sends the newest unsent composite after the
outstanding sequence is acknowledged. A `command` message is never sent
by Modler; the harness-only commands below exist only when
`LOWPOLY_MODLER_HARNESS=1` and are not part of the protocol.

## Test-only harness hooks

These environment variables exist only for the two-app proof harness and are
not part of the installed flow:

- `LOWPOLY_MODLER_TEST_CODE`: auto-submits an `LPM1` code through the same
  parser used by the Connect dialog. This is how automation exercises the
  connect-code flow on hosts that block UI scripting.
- `LOWPOLY_MODLER_HARNESS=1`: enables fixed test commands (`stroke`, `undo`,
  `redo`, `layer-visibility`, `layer-opacity`, `save-as`, `new-unrelated`,
  `next-tab`, `resize`, `close`). The socket never evaluates Lua or arbitrary
  commands.
- `LOWPOLY_MODLER_TEST_STROKE`, `LOWPOLY_MODLER_TEST_NO_ALERT`,
  `LOWPOLY_MODLER_TEMP_DIR`, `LOWPOLY_MODLER_DEBUG_LOG`: fixture logging and
  deterministic strokes.

## Proof harness

`node test/aseprite/roundtrip.e2e.mjs` installs this extension, launches the
real app with a native `LPM1` code, and runs the asymmetric RGBA fixture,
unrelated-document, pinning, Save As, stroke, undo/redo, layer
visibility/opacity, wrong-token, wrong-dimension, dropped-connection, close and
quit checks. The packaged desktop smoke (`npm run desktop:test:aseprite`) links
the real Paint page to Aseprite, exercises 3D/2D refresh, undo, local-edit
pause and project replacement, and switches between two shared atlas pages.
Aseprite loads every directory under its extensions folder, so the
harness temporarily moves other Lowpoly extension builds into
`~/Library/Application Support/Aseprite/extension-backup`, then restores them.
It writes evidence under `evidence/lowpoly-modler-d1c/`.

Manual typing into the Connect dialog and the first-connect Deny/retry
permission dialog remain a manual check on this macOS host; Apple Events/UI
scripting and accessibility trust are unavailable to automation. The automated
run exercises the same parser and socket path with `LOWPOLY_MODLER_TEST_CODE`.
