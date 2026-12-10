# Aseprite live texture link

Status: the real two-app round trip, secure desktop endpoint, Paint pairing
panel, extension Connect/Disconnect commands, native connect-code handshake,
Save As, wrong-token and wrong-dimension teardown, unrelated-document isolation,
close/quit cleanup, and the update apply coordinator with pause/coalesce
protections are implemented. Remaining acceptance gaps are listed under Open
verification.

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

Evidence: `evidence/lowpoly-modler-d1c/roundtrip.json`,
`aseprite-*.log` and the older `roundtrip.json`-adjacent fixture files.

The harness now speaks the native protocol. It launches Aseprite with a test
code that is parsed by the same `lpm1` parser used by the Connect dialog and
speaks `hello`/`hello-ack`, `link` + one binary seed, `linked`, `frame` +
`frame-ack`, `paused` and `command`. Manual typing into the dialog is not
automated because this host blocks Apple Events/UI scripting
(`AXIsProcessTrusted() == false`). See Open verification.

Observed results:

- The extension connected through the native `lpm1:<port>:<token>` code path
  and sent the token only in its first `hello` frame.
- A 64 x 48 asymmetric transparent fixture was seeded into a new RGB sprite at
  exact dimensions. The first composite matched byte-for-byte: RGBA channel
  order, compact `rowStride` 256, top-left row origin, and partial/zero alpha
  all preserved.
- A pre-opened 7 x 5 unrelated PNG document stayed open and unmodified.
  Creating a 19 x 11 third document and switching to it did not redirect the
  link; the pinned 64 x 48 document id stayed the target and still produced
  composites.
- `sprite:saveAs` wrote `evidence/lowpoly-modler-d1c/save-as.aseprite` while
  the link stayed on the same document (7668 bytes observed).
- A completed `app.useTool` pencil stroke produced a new composite with only
  the expected 188 changed bytes. Stroke dispatch to received composite was
  52-62 ms end to end in these runs, inside the 250 ms target for the eventual
  256 x 265 atlas. The atlas itself is timed by the desktop smoke.
- Aseprite undo restored the exact seed bytes. Redo restored the exact stroke
  composite.
- Layer visibility and opacity changes updated the composite. Aseprite 1.3.6
  has no `layervisibility`/`layeropacity` sprite events (added in 1.3.14.3),
  so the extension polls a cheap layer/image-version signature at 10 Hz on
  older builds. Newer builds also attach the dedicated events.
- Closing the linked sprite was detected by the poll fallback: the extension
  sent `disconnected` with `reason=sprite-closed`, closed the socket and left
  the unrelated document open.
- A wrong connection-code token made the server reject `hello`; the extension
  reported `modler-error:invalid-token`, sent `disconnected`, closed the socket
  and created no sprite.
- Resizing the linked canvas stopped the link with `wrong-dimensions`, sent
  `disconnected` and closed the socket.
- Quitting Aseprite while linked closed the socket.
- A socket command shaped like Lua (`run-script`) was rejected as
  `unknown-command`; no marker file was produced. The extension has no
  `load*`/`os.execute` path from socket data.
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
- `app.command.NewFile { ui=false }` can create a document without taking
  focus in an unfocused app; the harness explicitly switches tabs with
  `app.command.GotoNextTab` to exercise pinning.

## Desktop endpoint

The Tauri core owns a texture-only loopback WebSocket endpoint in
`src-tauri/src/texture/`:

- `texture_start_pairing` binds `127.0.0.1:0`, creates a 48-hex-character
  single-use token, and returns `ws://127.0.0.1:<port>/texture` plus a compact
  `lpm1:<port>:<token>` connection code. The token expires after 120 seconds
  and is never broadcast in status events.
- The WebSocket upgrade is hand-written against RFC 6455 with no extension,
  compression or fragmentation negotiation. Client frames must be masked;
  fragmented large binary messages are reassembled.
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

## Desktop pairing smoke (verified)

`npm run desktop:test:build` then `npm run desktop:test:aseprite` launched the
real packaged app and the real Aseprite 1.3.6 build. The spec added a box,
opened Paint, started pairing, read the `lpm1` code, launched Aseprite with the
test-only native code auto-submit (same parser/dialog path), observed `linked`,
let the extension draw a completed pencil stroke, and verified:

- the linked 256 x 265 sprite was seeded and Modler accepted it;
- the stroke reached Modler as a real one-step edit (201 changed bytes);
- the update reported 5 ms from server receipt to applied status, under the
  250 ms target for this atlas (Aseprite-side composition time is logged
  separately);
- one Modler Undo restored the pre-stroke canvas;
- stopping Aseprite moved the link to `disconnected`.

Evidence: `evidence/lowpoly-modler-d1c/desktop/` (`pairing.json`,
`stroke-applied.json`, `extension-desktop.log`).

## Apply coordinator and protections (verified 2026-12-10)

`src/paint/asepriteCoordinator.ts` is the pure renderer-side decision layer. It
pins project id/generation, texture id, dimensions and the sorted UV signature;
keeps one newest pending frame while `EditorSession.isEditing`; revalidates when
the gesture is idle (including gestures that commit or cancel with no document
emission); deduplicates identical composites; rejects stale sequences; and
commits at most one immutable `EditorSession.apply` per frame or coalesced
group. A local paint, shape, resize or undo that changes the linked pixels
pauses the link with `local-edit` instead of being overwritten. Hidden or locked
parts on any referencing page pause with `protected-part`. Wrong-size or
truncated Aseprite frames pause with `wrong-size`; project replacement, texture
removal/resize and UV changes disconnect with an explicit reason. A local edit
on a different page leaves the link running.

Deterministic coverage lives in `src/paint/asepriteCoordinator.test.ts` (16
cases): unchanged-byte preservation, duplicate/stale sequences, one undo per
coalesced group, same-page local edit and local undo pauses, unrelated-page
edits, shared-page protected parts, real `packTextureSheet` repack invalidation,
UV/dimension invalidation, project replacement, wrong-size pause, multi-page
targeting, transparent-RGB preservation, queued-work teardown and retained
undo-buffer accounting.

Packaged real-app evidence (`npm run desktop:test:build` then
`npm run desktop:test:aseprite`) is written to
`evidence/lowpoly-modler-d1c.3/apply-cases.json`:

- A real completed Aseprite stroke reached a 256 x 265 atlas with 201 changed
  bytes, 7 ms from server receipt to applied status, and no Aseprite save.
- The 2D canvas hash changed and the cropped 3D viewport hash changed (the
  embedded driver returns a window screenshot, so the viewport rect is cropped
  before hashing). One Modler Undo restored both hashes exactly.
- A local 3D stroke on the linked page moved the link to `paused` with the
  local-edit status while leaving the pixels visible.
- Opening another project ended the link before the new project was editable.
- Retained undo memory is accounted from the real committed revision delta and
  the exact buffer: one applied atlas step retains 542,720 bytes (seed plus one
  271,360-byte 256 x 265 RGBA buffer). This is an accounting measurement, not a
  heap profile.

## Open verification

- Manual typing/pasting into the Aseprite `Connect to Lowpoly Modler` dialog
  was not performed. The harness auto-submits the same code through the same
  parser because this host blocks Apple Events/UI scripting and accessibility
  trust. Run the steps by hand on an interactive desktop to record typed-code
  and Deny/retry evidence.
- First-connect allow, deny and retry still need a GUI run on a clean
  `[script_access]` entry. The current machine already granted this extension
  path full access; the code now reports a blocked socket and leaves the
  command available to retry.
- Multi-page and shared-page targeting is covered by deterministic tests, not
  a two-app run with two real Aseprite pages.
- Atlas repack, wrong-size canvas and protected-part cases are covered by
  deterministic coordinator tests (and Rust transport tests); the packaged
  real-app run exercised 3D/2D refresh, undo, local-edit pause and project
  replacement. A fully interactive edge-case pass remains open.
- Retained undo memory is an accounting measurement (one immutable RGBA buffer
  per applied step), not a heap profile. Large imported textures and a 1.3.17+
  build remain unmeasured.
- Aseprite 1.3.17+ is not installed. The design note's minimum supported build
  remains unproven until a stable 1.3.17 or newer build runs this harness.
