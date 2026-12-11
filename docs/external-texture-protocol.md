# Lowpoly Modler external-texture protocol v1

Status: implemented in the desktop app. The Tauri host in
`src-tauri/src/texture/` (`protocol.rs`, `server.rs`, `wire.rs`) speaks this
contract; the Aseprite extension in `integrations/aseprite/` is its first
client, and `integrations/reference-client/` is an independent client that
implements the same messages with no Aseprite dependency.

A plugin author only needs this document: the endpoint and pairing code
below, the message shapes, the pixel format, and the rejection table. No
Modler internals, document ids, texture ids or file paths ever cross the
socket.

## Endpoint and pairing

- Modler (desktop) owns one loopback WebSocket listener per window:
  `ws://127.0.0.1:<port>/lowpoly-texture/v1` on an ephemeral port. Exactly
  one authenticated peer is served at a time; a second peer receives no
  handshake while the first session owns the endpoint.
- In Paint mode, **Edit in External App** pins the currently displayed
  texture page and shows its name, dimensions, a copyable connection code,
  and — once paired — the connected app's display name with status and
  **Disconnect**. Changing the Modler selection or the editor's active
  document never moves the pin. One window links one program to one page.
- The copy code is `LPM1:<port>:<token>`. The token is 24 OS-random bytes
  (48 lowercase hex characters, 192 bits), shown only in Modler and sent by
  the client only in its first `hello`. Surrounding whitespace and the
  prefix's case are ignored by parsers. The plugin builds the loopback URL
  from the decoded port.
- A pairing code lives for **120 s** and is single-use. It is consumed
  atomically only after a `hello` with a valid token **and** a supported
  version; failed hellos (wrong token, unsupported versions, malformed
  JSON) leave the attempt available until expiry. There are no persisted
  grants, no remote scope, and no model/file RPCs — a pairing can only ever
  edit the one pinned page.

## Transport

- Application messages are UTF-8 JSON text messages (metadata) or single
  binary messages (pixels). A metadata message that expects binary binds
  exactly the next data message on that socket; ping, pong and close
  control frames may interleave anywhere, including between fragments.
- Standard RFC 6455 framing: client frames are masked, server frames are
  not. Fragmented messages are reassembled. No extensions or compression
  are negotiated, and pixel payloads are never compressed or base64-coded.
- Limits (announced in `welcome` where client-visible):

  | Limit | Value |
  | --- | --- |
  | Max pixel payload (`maxPixelBytes`) | 4 MiB (4,194,304) |
  | Max JSON message | 16 KiB |
  | Pairing lifetime | 120 s |
  | Hello deadline from upgrade | 5 s |
  | Ready deadline after seed | 10 s |
  | Minimum frame interval (`minFrameIntervalMs`) | 100 ms |
  | Frame-ack bound (`applyTimeoutMs`) | 15 s |
  | Oversized message close code | WebSocket 1009 |

  These values match the transport measured for the original Aseprite link
  (see *Latency baseline*). The 100 ms interval is a client pacing
  obligation: keep the latest unsent composite and replace it while waiting,
  and never send a second frame while one awaits its acknowledgment — the
  host answers that with `editor-busy` and closes the peer.

## Pixel format

`rgba8-srgb-straight`: tightly packed R, G, B, A byte tuples, top-left
origin, row-major, no padding — exactly `width * height * 4` bytes.
Width/height are positive integers and must equal the seeded target;
`byteLength` in frame metadata must equal both the checked
`width * height * 4` and the actual binary length. The host never resizes
or repacks a client's frame. When both the incoming and existing alpha are
zero, Modler preserves the existing hidden RGB (editors commonly zero it),
then compares and commits the replacement through the normal texture edit
path — so 2D canvas, 3D viewport, undo and save all see the same edit.

### Golden fixture

`integrations/reference-client/fixtures/asymmetric-8x4.json` pins an 8×4
texture: an RGB gradient with an alpha staircase (0, 64, 128, 192
repeating), distinct corners (opaque red top-left, half-alpha green
top-right, opaque blue bottom-left, quarter-alpha yellow bottom-right) and
one zero-alpha texel carrying hidden RGB at (2, 1). The accompanying edit
paints (0, 0) magenta opaque and (7, 3) half-transparent cyan.

- Seed SHA-256: `ba633cfd55ca9c7d5669f7e6868a49e20d64abbfad68043885eea60e5d01454b`
- Edit SHA-256: `54b959209dccad04d071b42288f507cd9d7ba7bd3d6cad139abddde1eba73804`

Hex bytes for both are in the fixture file; the reference client below
reproduces the edit from the seed with its default transform.

## Messages

Types (`Seq` is an integer in 1…2³²−1, strictly increasing;
`SessionId` is an opaque host-generated, connection-bound string):

```ts
type Format = 'rgba8-srgb-straight'
type Fault =
  | 'bad-message' | 'unauthorized' | 'unsupported-version'
  | 'frame-too-large' | 'wrong-size' | 'stale-sequence' | 'unexpected-frame'
  | 'editor-busy' | 'protected-texture' | 'local-edit' | 'layout-changed'
  | 'project-changed' | 'canvas-size-changed' | 'disconnected'

type ClientMessage =
  | { type: 'hello'; token: string; versions: number[];
      client: { id: string; name: string; version: string } }
  | { type: 'ready'; sessionId: SessionId }
  | { type: 'frame'; sessionId: SessionId; seq: Seq;
      width: number; height: number; byteLength: number }
  | { type: 'pause'; sessionId: SessionId; reason: 'canvas-size-changed' }
  | { type: 'disconnect'; sessionId: SessionId }

type HostMessage =
  | { type: 'welcome'; version: 1; sessionId: SessionId;
      texture: { name: string; width: number; height: number;
                 byteLength: number; format: Format; shared: boolean };
      limits: { maxPixelBytes: number; minFrameIntervalMs: number;
                applyTimeoutMs: number } }
  | { type: 'frame-ack'; sessionId: SessionId; seq: Seq;
      outcome: 'applied' | 'unchanged' }
  | { type: 'status'; sessionId: SessionId;
      state: 'paused' | 'disconnected'; reason: Fault }
  | { type: 'error'; code: Fault; sessionId?: SessionId; seq?: Seq }
```

Golden examples:

```json
{"type":"hello","token":"<48 hex chars>","versions":[1],"client":{"id":"my-editor-extension","name":"My Editor","version":"1.2.0"}}
{"type":"welcome","version":1,"sessionId":"<opaque>","texture":{"name":"Texture page","width":64,"height":48,"byteLength":12288,"format":"rgba8-srgb-straight","shared":false},"limits":{"maxPixelBytes":4194304,"minFrameIntervalMs":100,"applyTimeoutMs":15000}}
{"type":"ready","sessionId":"<opaque>"}
{"type":"frame","sessionId":"<opaque>","seq":3,"width":64,"height":48,"byteLength":12288}
{"type":"frame-ack","sessionId":"example-session","seq":3,"outcome":"applied"}
{"type":"status","sessionId":"<opaque>","state":"paused","reason":"local-edit"}
{"type":"error","code":"stale-sequence","sessionId":"<opaque>","seq":3}
```

Required fields must be present and correctly typed; unrecognized optional
fields on known messages are ignored, so later versions may add fields
without breaking v1 peers. The client `name` is display text only.
`texture.name` is a display label (for example `Shared texture page` when
other parts use the page); texture ids stay internal to Modler.

## Session flow

```
Modler                                   Editor plugin
  |  pin page, open pairing (code shown)  |
  |<--------- hello (token, versions) ----|
  |---------- welcome ------------------->|
  |---------- seed bytes (binary) -------->|
  |<--------- ready ----------------------|
  |<--------- frame metadata -------------|
  |<--------- frame pixels (binary) ------|
  |  validate pinned target, apply edit   |
  |---------- frame-ack ----------------->|
  |              ... repeat ...           |
  |<--------- disconnect -----------------|
```

State flow: `idle → pairing → seeding → linked → paused | disconnected`.
Modler's UI shows *Connected* while seeding. Rules:

- After a valid `hello`, the host sends `welcome` followed immediately by
  one binary seed message, only after rechecking the pinned texture
  (generation, dimensions, layout) is unchanged. Seed and `ready` produce
  zero document edits. The first valid frame has `seq ≥ 1`, and every
  later message must carry the same `sessionId`.
- Only one frame may await its final acknowledgment. The host retains at
  most one pending frame while a Modler gesture runs; the acknowledgment
  reports the rendered outcome — `applied` after the webview commits, or
  `unchanged` when the normalized pixels already match (which leaves
  undo/redo and revision untouched). One acknowledgment per accepted
  sequence. Send the next frame only after the ack, replacing any unsent
  composite meanwhile, and respect the 100 ms pacing limit.
- A competing local edit (paint, shape, resize or undo that changes the
  linked pixels), a protection change on any part sharing the page, a
  wrong-size canvas, or an apply that exceeds 15 s **pauses terminally**:
  the host sends `status {state:"paused"}` with the fault, clears pending
  data and closes the socket. Project replacement, texture-layout changes
  (UV/mapping/resize), explicit disconnect, and socket loss **end** the
  session. Continuing always takes a fresh explicit pairing; there is no
  replay of an unacknowledged frame.
- The client signals its own canvas-size change with
  `pause {reason:"canvas-size-changed"}` and ends a session with
  `disconnect`; both must carry the session id.
- Selection changes in either app keep the same link and pin. Plugins own
  document creation/binding, layers and frames; layered source files stay
  in the editor's own format.

## Rejection behavior

The host sends the listed `error` (or `status`) when possible, then closes
that peer. Before authentication the pairing attempt survives a rejected
`hello` (except expiry, which ends it); after authentication every
rejection below ends the session.

| Condition | Response | Token consumed? |
| --- | --- | --- |
| No common version in `versions` | `error unsupported-version`, close peer | No |
| Wrong or expired token | `error unauthorized`, close peer | No (expiry ends pairing) |
| Malformed JSON, unknown type, missing/wrongly-typed required field, `seq` 0 or > 2³²−1 | `error bad-message`, close peer | No (pre-hello only) |
| JSON > 16 KiB or binary > `maxPixelBytes` | WebSocket close 1009 | — |
| Frame dimensions ≠ seeded dimensions, or `byteLength` ≠ width·height·4, or binary length ≠ `byteLength` | `error wrong-size` (+`sessionId`, `seq`), close peer | Session ended |
| `seq` ≤ last accepted sequence | `error stale-sequence`, close peer | Session ended |
| Frame before `ready`, binary without frame metadata, second `hello`, any frame after pause/disconnect | `error unexpected-frame`, close peer | Session ended |
| Wrong `sessionId` on any message | `error bad-message`, close peer | Session ended |
| Second frame while one awaits ack | `error editor-busy`, close peer | Session ended |
| No ack within 15 s of a valid frame | `status paused editor-busy`, close peer | Session ended |
| Client sends `pause` (canvas resized) | `status paused canvas-size-changed`, close peer | Session ended |
| Local Modler edit changed the linked pixels | `status paused local-edit`, close peer | Session ended |
| Locked/hidden part shares the pinned page | `status paused protected-texture`, close peer | Session ended |
| UV/layout changed under the pin | `status paused layout-changed`, close peer | Session ended |
| Project replaced under the pin | `status disconnected project-changed`, close peer | Session ended |
| Second peer while one is authenticated | No handshake until the session ends | — |

## Reference client

No Aseprite (or any editor) is needed to validate an implementation:

```sh
node integrations/reference-client/reference-client.mjs 'LPM1:<port>:<token>'
```

Requires Node ≥ 22 (global `WebSocket`). Copy the code from Modler's Paint
panel, run the command, and it prints one JSON line with the session id,
texture metadata, announced limits, the seed's SHA-256, the frame it sent
and the host's `frame-ack`, then disconnects. Used as a library,
`runReferenceClient({ code, mutate })` accepts a custom
`mutate(seed, width, height)` edit and a custom `WebSocketImpl`. The
conformance test in `scripts/external-texture-reference.test.mjs` drives
the same client against an independent minimal host and the golden fixture
above; the Rust suite in `src-tauri/src/texture/tests.rs` drives the real
host both with a raw-socket client (including the asymmetric fixture) and
by spawning this reference-client script itself against the live host.

## Latency baseline

The v1 limits were carried over from the measured Aseprite link rather
than re-benchmarked here:

- Packaged desktop run (d1c revalidation, 2026-12-10): a stroke on a
  256×265 atlas page reached Modler's *applied* status **7 ms** after
  server receipt. In v1 the `frame-ack` is sent at that same applied point
  (previously it was sent at receipt, before the webview committed), so a
  compliant client's next frame waits at most the apply time longer —
  far inside the 100 ms pacing interval. The first v1 packaged run
  (2026-12-11, `desktop:test:aseprite`) re-measured **8 ms**
  receipt-to-applied for the same 605-byte stroke, with undo, local-edit
  pause, multi-page pinning and project replacement all passing.
- Proof harness (64×48): completed stroke dispatch to composite receipt
  measured **53 ms** end to end, inside the 250 ms target.

The packaged desktop smoke (`npm run desktop:test:aseprite`) re-records
the receipt-to-applied latency on every run in
`evidence/lowpoly-modler-d1c.3/apply-cases.json`.
