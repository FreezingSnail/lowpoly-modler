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
Modler* and paste the connection code shown in Paint. `LOWPOLY_MODLER_WS_URL`
and `LOWPOLY_MODLER_TOKEN` override the endpoint for local tests only; the
shipped extension connects only after the user enters a code.

## Protocol (development preview)

Text metadata frames are JSON. Pixel payloads are single binary frames carrying
compact, top-to-bottom, row-major RGBA bytes.

- Extension -> Modler: `hello`, `linked`, `frame` (metadata immediately before
  the binary payload), `state`, `error`.
- Modler -> extension: `link` (metadata immediately followed by one binary seed
  frame), `command` (`stroke`, `undo`, `redo`, `layer-visibility`,
  `layer-opacity`, `state`, `close`).

Each update carries a strictly increasing sequence number. The extension keeps
at most one pending composite while a send is in flight.

## Proof harness

`node test/aseprite/roundtrip.e2e.mjs` installs this extension into an isolated
Aseprite extensions directory, launches the real app, and runs the asymmetric
RGBA fixture, stroke, undo/redo, layer visibility/opacity and cleanup checks.
It writes evidence under `evidence/lowpoly-modler-d1c/`.
