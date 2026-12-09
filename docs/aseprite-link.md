# Aseprite live texture link

Status: the real two-app round trip, secure desktop endpoint, Paint pairing
panel, extension connect command and one-step apply/undo path are implemented.
Remaining acceptance gaps are listed under Open verification.

## Verified round trip (2026-12-09)

Environment:

- macOS desktop session, Apple silicon.
- Aseprite 1.3.6-arm64 (API version 27), installed at
  `/Applications/Aseprite.app`.
- Development extension from `integrations/aseprite/`, installed into
  `~/Library/Application Support/Aseprite/extensions/lowpoly-modler-aseprite`.
- Loopback WebSocket listener bound to `127.0.0.1` on an ephemeral port.

Command:

```sh
node test/aseprite/roundtrip.e2e.mjs
```

Evidence: `evidence/lowpoly-modler-d1c/roundtrip.json` and `aseprite.log`.

Observed results:

- Extension connected over loopback without a first-connect prompt on this
  machine because the Aseprite `[script_access]` store already allows this
  extension path (SHA-1 key, full-access bitmask 31). A fresh extension path
  shows Aseprite's native script-access dialog; the dialog denies the
  `WebSocket` constructor when the user selects Deny.
- A 64 x 48 asymmetric transparent fixture was seeded into a new RGB sprite.
  The first composite matched byte-for-byte: RGBA channel order, compact
  `rowStride` 256, top-left row origin, and partial/zero alpha all preserved.
- A completed `app.useTool` pencil stroke produced a new composite with only
  the expected 188 changed bytes.
- Stroke dispatch to received composite: 53 ms end to end; extension-side
  debounce plus composition is included. This is well inside the 250 ms target
  for the eventual 256 x 265 atlas, but the atlas itself has not been timed.
- Aseprite undo restored the exact seed bytes. Redo restored the exact stroke
  composite.
- Layer visibility and opacity changes updated the composite. Aseprite 1.3.6
  has no `layervisibility`/`layeropacity` sprite events (added in 1.3.14.3),
  so the extension polls a cheap layer/image-version signature at 10 Hz on
  older builds. Newer builds also attach the dedicated events.
- Closing the sprite stopped the link and reported the document id.
- `Sprite.undoHistory` is unavailable in 1.3.6 API 27; undo/redo counts are
  optional metadata and must not be required for correctness.

## Compatibility notes

- `Sprite.isValid` is also unavailable in 1.3.6; open-state checks use
  `app.sprites` identity.
- A Lua error inside the WebSocket receive callback makes Aseprite stop the
  socket. The extension wraps every receive dispatch in `pcall` and returns a
  protocol error instead of leaving a silent disconnect.
- `Image.bytes` uses RGBA order for RGB sprites and may include row padding;
  the extension inserts/removes padding from `Image.rowStride`.
- `Image(sprite)` / `Image:drawSprite(sprite, 1)` composites frame 1 with
  visible layers and layer opacity. Tests cover both.

## Desktop endpoint (implemented, proof harness not yet wired)

The Tauri core now owns a texture-only loopback WebSocket endpoint in
`src-tauri/src/texture/`:

- `texture_start_pairing` binds `127.0.0.1:0`, creates a 48-hex-character
  single-use token, and returns `ws://127.0.0.1:<port>/texture` plus a compact
  `lpm1:<port>:<token>` connection code. The token expires after 120 seconds
  and is never broadcast in status events.
- The WebSocket upgrade is hand-written against RFC 6455 with no extension,
  compression or fragmentation negotiation. Client frames must be masked.
- The first text frame must be
  `{"type":"hello","protocol":1,"token":"..."}`. A wrong token does not consume
  the pairing session; a second authenticated connection is impossible because
  the listener serves one connection and then stops.
- `texture_send_seed` sends `{"type":"link",...}` plus one binary RGBA seed.
  The extension replies with `linked`. Only then are `frame` metadata and
  binary snapshots accepted.
- Frames must match the linked dimensions and byte length, carry a strictly
  increasing sequence, and fit the 4 MiB first-release bound. Accepted frames
  replace one pending snapshot; `texture_take_update` drains only the newest.
  Every accepted frame is acknowledged after storage.
- Commands: `texture_stop_pairing`, `texture_status`, `texture_set_paused`,
  `texture_take_update`, `texture_subscribe`. App exit stops the listener.
- Rust tests cover token misuse/expiry, one-connection lifecycle, wrong
  size/dimensions, stale sequence, coalescing, pause rejection, 404 upgrades
  and close cleanup.

The Paint panel now exposes Start pairing / Copy connection code / Disconnect,
target name + dimensions + shared-atlas warning, and applies accepted frames
through `EditorSession.apply` with project/texture/UV pinning and transparent
byte preservation. Aseprite-side connect-by-code entry and the full multi-page
and gesture acceptance suite remain open in child beads.

The extension now exposes `Connect to Lowpoly Modler` and
`Disconnect from Lowpoly Modler` in Aseprite's Scripts menu. Connect accepts a
compact `lpm1:<port>:<token>` code, opens the loopback socket with the token in
the first `hello` message, and leaves unrelated documents untouched. The
proof harness still supplies an explicit endpoint through environment
variables and now verifies that the token is present in `hello`.

## Desktop pairing smoke (verified)

`npm run desktop:test:build` then `npm run desktop:test:aseprite` launched the
real packaged app and the real Aseprite 1.3.6 build. The spec added a box,
opened Paint, started pairing, read the `lpm1` code, launched Aseprite with the
same endpoint/token, observed `linked`, let the extension draw a completed
pencil stroke, and verified:

- the linked 256 x 265 sprite was seeded and Modler accepted it;
- the stroke reached Modler as a real one-step edit (201 changed bytes);
- the update reported 5 ms from server receipt to applied status, under the
  250 ms target for this atlas (Aseprite-side composition time is logged
  separately);
- one Modler Undo restored the pre-stroke canvas;
- stopping Aseprite moved the link to `disconnected`.

Evidence: `evidence/lowpoly-modler-d1c/desktop/` (`pairing.json`,
`stroke-applied.json`, `extension-desktop.log`).

The first smoke attempts exposed two protocol mismatches that the unit tests
did not: link metadata did not need to repeat the token, and large Aseprite
binary messages are fragmented (the server now reassembles them). The server
also no longer rejects a harmless `Sec-WebSocket-Extensions` offer. These are
covered by Rust tests and the final smoke.

## Open verification

- The Aseprite `Connect to Lowpoly Modler` dialog is implemented but the
  smoke launches Aseprite with the test env endpoint instead of typing the
  code into the GUI. Wrong-code denial and Save As still need an interactive
  pass.
- Multi-page and shared-page targeting is covered by pure tests, not a
  two-app run with two pages.
- Active Modler gesture deferral, competing local edits, protected parts,
  atlas repack and project replacement are covered by coordinator/Rust tests;
  an interactive edge-case pass is still open.
- Retained undo memory is a byte estimate (~271 KB per applied atlas frame),
  not a heap measurement. Large imported textures and a 1.3.17+ build remain
  unmeasured.

## Original open items

- Aseprite 1.3.17+ is not installed. The design note's minimum supported build
  remains unproven until a stable 1.3.17 or newer build runs this harness.
- First-connect allow, deny and retry still need a GUI run on a clean
  `[script_access]` entry. The current machine already granted this extension
  path.
- Standard 256 x 265 atlas and large imported image latency, retained undo
  memory and Modler-visible/unfocused GPU refresh are not measured yet.
