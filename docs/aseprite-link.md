# Aseprite live texture link

Status: proof milestone verified on the development Mac; pairing UI and the
Modler desktop endpoint are not implemented yet.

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

## Open verification

- Aseprite 1.3.17+ is not installed. The design note's minimum supported build
  remains unproven until a stable 1.3.17 or newer build runs this harness.
- First-connect allow, deny and retry still need a GUI run on a clean
  `[script_access]` entry. The current machine already granted this extension
  path.
- Standard 256 x 265 atlas and large imported image latency, retained undo
  memory and Modler-visible/unfocused GPU refresh are not measured yet.
