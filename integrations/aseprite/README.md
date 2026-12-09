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

Aseprite loads extension scripts at startup. Use *Scripts > Connect to Lowpoly
Modler*, paste the connection code shown in Paint, and press Connect. The
extension opens a new RGB sprite from the active page, seeds it at the exact
page dimensions, and leaves other open documents untouched. The linked sprite
is pinned by document id; changing the active tab does not redirect the link.
The sprite remains a normal Aseprite document, so *File > Save As* works while
the link is open. *Scripts > Disconnect from Lowpoly Modler* ends the link but
keeps the sprite open for saving.

Connection codes use `lpm1:<port>:<token>`. The token is sent only in the first
`hello` text frame; later `link`/`linked` metadata never echoes it. A wrong
token, a modified canvas size, a closed linked sprite, a dropped connection or
an Aseprite quit tears down listeners, timers, credentials and the socket while
preserving the working sprite where it still exists.

Aseprite asks for script socket access the first time this extension path
connects. Choosing Deny leaves the sprite alone and makes the connection fail;
run Connect again and allow access to retry. `LOWPOLY_MODLER_WS_URL` and
`LOWPOLY_MODLER_TOKEN` remain only for local fixture harnesses and are never
used by the installed user flow.

## Protocol (development preview)

Text metadata frames are JSON. Pixel payloads are single binary frames carrying
compact, top-to-bottom, row-major RGBA bytes.

- Extension -> Modler: `hello` (token and protocol), `linked`, `frame`
  (metadata immediately before the binary payload), `state`, `error`,
  `disconnect`.
- Modler -> extension: `hello-ack`, `link` (metadata immediately followed by
  one binary seed frame), `frame-ack`, `paused`, `command`, `error`.

Each update carries a strictly increasing sequence number. The extension keeps
at most one frame in flight; a newer change replaces the unsent composite and
is sent after the outstanding sequence is acknowledged.

## Test-only harness hooks

These environment variables exist only for the two-app proof harness and are
not part of the installed flow:

- `LOWPOLY_MODLER_TEST_CODE`: auto-submits an `lpm1` code through the same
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

`node test/aseprite/roundtrip.e2e.mjs` installs this extension into an isolated
Aseprite extensions directory, launches the real app with a native `lpm1` code,
and runs the asymmetric RGBA fixture, unrelated-document, pinning, Save As,
stroke, undo/redo, layer visibility/opacity, wrong-token, wrong-dimension,
close and quit checks. It writes evidence under
`evidence/lowpoly-modler-d1c/`.
