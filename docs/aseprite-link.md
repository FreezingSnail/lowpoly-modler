# Aseprite live texture link

Status: the real two-app round trip, secure desktop endpoint, Paint pairing
panel, extension Connect/Disconnect commands, native connect-code handshake,
seed staged before Aseprite connects, Save As, wrong-token and wrong-dimension
teardown, dropped-connection teardown, unrelated-document isolation, close/quit
cleanup, multi-page/shared-page pinning, the update apply coordinator with
pause/coalesce protections, and a 1024 x 1024 texture at the exact 4 MiB
protocol cap are implemented. Remaining acceptance gaps are listed under Open
verification.

## Public protocol v1 (61z)

The d1c wire (`/texture`, `hello`, `hello-ack`, `link`, `linked`) has been
replaced by the published transport in
[external-texture-protocol](external-texture-protocol.md): endpoint
`ws://127.0.0.1:<port>/lowpoly-texture/v1`, code `LPM1:<port>:<token>`,
`hello → welcome + seed → ready → frame/frame-ack → status/error`, with
session binding, ack-after-apply routing, terminal pause, and the same
4 MiB / 120 s / 100 ms / 15 s limits. The host and extension were updated
together (coordinated release; extension 0.2.0), and every proven harness
case above was re-run against v1 (`npm run test:aseprite` 44/44). An
independent reference client lives in `integrations/reference-client/` so
plugin authors can validate without Aseprite. Coordinator decisions are
reported back as the frame's final `frame-ack` (`applied`/`unchanged`);
pause reasons map to the published faults (`protected-part` →
`protected-texture`, UV changes → `layout-changed`, project replacement →
`project-changed`). The sections below keep the d1c evidence narrative;
message names there refer to the pre-v1 development wire.

## Verified round trip (revalidated 2026-12-11 at 13fb65d)

2026-12-11 revalidation after the 7iz lifecycle/locks/dirty-guard, b0w, kbu
and mgu epics: `npm run test:aseprite` still passes 44/44 on Aseprite
1.3.6-arm64, and the packaged desktop smoke passes 9/9 recorded cases. Two
spec adaptations were needed, both in `test/desktop/specs/aseprite-link.e2e.mjs`:
opening a replacement project over the dirty scratch project now stops in the
7iz.3 `DirtyProjectDialog`, so the spec discards it before the fixture commits
(link ends `idle`, as before); and viewport captures blur the focused control
first, so the undo before/after hash compares scene pixels rather than a
texture-page tab focus ring. No product code changed. Targeted vitest
(aseprite coordinator/link/panel/client) 34/34, full vitest 1698/1698, Rust
texture tests 17/17, typecheck pass. Manual GUI cases remain blocked on this
host (see Open verification).

Environment:

- macOS desktop session, Apple silicon.
- Aseprite 1.3.6-arm64 (API version 27), installed at
  `/Applications/Aseprite.app`.
- Development extension from `integrations/aseprite/`, installed into
  `~/Library/Application Support/Aseprite/extensions/lowpoly-modler-aseprite`.
  The harness quarantines any other Lowpoly extension directory for the run so
  duplicate menu registrations and auto-connect timers cannot interfere, then
  restores it.
- Loopback WebSocket listener bound to `127.0.0.1` on an ephemeral port.

Command:

```sh
node test/aseprite/roundtrip.e2e.mjs
```

Evidence: `evidence/lowpoly-modler-d1c/roundtrip.json`,
`aseprite-*.log` and the older `roundtrip.json`-adjacent fixture files.

The harness now speaks the native v1 protocol. It launches Aseprite with a
test code parsed by the same `LPM1` parser used by the Connect dialog and
acts as the host side of `hello`, `welcome` + one binary seed, `ready`,
`frame` + `frame-ack` (`applied`), plus the extension's harness-only
`command` backdoor (gated by `LOWPOLY_MODLER_HARNESS=1`, not part of the
public protocol). Manual typing into the dialog is not automated because
this host blocks Apple Events/UI scripting
(`AXIsProcessTrusted() == false`). See Open verification.

Observed results:

- The extension connected through the native `LPM1:<port>:<token>` code path
  and sent the token only in its first `hello` frame.
- Modler stages the seed while the pairing is still `pairing` and sends the
  `welcome` metadata plus binary seed immediately after a valid `hello`. This
  closes the manual-pilot gap where an already-connected session had no seed
  queued. Rust coverage:
  `authenticated_peer_receives_the_atlas_staged_before_pairing`; the packaged
  desktop smoke also starts pairing before it launches Aseprite.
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
- Dropping the Modler socket while linked logged
  `link stopped: connection-closed`, closed the client socket and left the
  seeded Aseprite document open and usable.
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

The Tauri core owns the protocol-v1 loopback WebSocket endpoint in
`src-tauri/src/texture/` (`protocol.rs` is the pure codec and fault
vocabulary; `wire.rs` is RFC 6455 framing, including fragmented-message
reassembly with interleaved control frames):

- `texture_start_pairing` binds `127.0.0.1:0`, creates a 48-hex-character
  single-use token, and returns `ws://127.0.0.1:<port>/lowpoly-texture/v1`
  plus an `LPM1:<port>:<token>` connection code. The token expires after
  120 seconds and is never broadcast in status events.
- The first text frame must be a v1 `hello` with a `versions` array and a
  `client` identity. A wrong token, unsupported versions, or malformed
  JSON does not consume the pairing; a second authenticated connection is
  impossible because the listener serves one connection and then stops.
- `texture_send_seed` may stage the seed while pairing is waiting or
  already connected. The worker sends `welcome` plus one binary RGBA seed
  only after a valid `hello`, so a seed staged before the app connects is
  not lost. The client replies `ready` with the session id. Only then are
  `frame` metadata and binary snapshots accepted.
- Frames must match the seeded dimensions and byte length, carry the
  session id and a strictly increasing sequence, and fit the 4 MiB bound.
  One frame may await its acknowledgment: the worker emits the frame to
  the webview and sends `frame-ack` only when the webview reports the
  final disposition via `texture_ack_update` (`applied`/`unchanged`),
  within the announced 15 s bound. A second frame first is `editor-busy`.
- Pause is terminal in v1: `texture_set_paused` (or a coordinator
  layout/project invalidation via `texture_end_session`) sends `status`
  with the published fault and closes the socket; a fresh pairing resumes.
- Commands: `texture_stop_pairing`, `texture_status`, `texture_send_seed`,
  `texture_take_update`, `texture_set_paused`, `texture_ack_update`,
  `texture_end_session`, `texture_subscribe`. App exit stops the listener.
- Rust tests cover token misuse/expiry, unsupported versions, malformed
  hellos, the asymmetric seed/update fixture over a raw-socket client,
  wrong size/dimensions, stale sequences, second-frame editor-busy,
  ack-before-apply silence and ack timeout, missing-ready timeout,
  terminal pause faults, wrong-session frames, 404 upgrades, oversized
  close 1009, second-peer and token-reuse rejection, and close cleanup
  (41 tests, including one that spawns the shipped reference-client script
  against this real host).

## Desktop pairing smoke (verified)

`npm run desktop:test:build` then `npm run desktop:test:aseprite` launched the
real packaged app and the real Aseprite 1.3.6 build. The spec adds eleven boxes
so the shared project atlas has two 256 x 265 pages (66 allocated faces), opens
Paint on the last box, starts pairing (which stages the seed while still
`pairing`), reads the `LPM1` code, launches Aseprite with the test-only native
code auto-submit (same parser/dialog path), observed `linked`, let the extension
draw a completed pencil stroke, and verified:

- the linked 256 x 265 page was seeded from a seed staged before Aseprite
  connected and Modler accepted it;
- switching Paint's Page 1/2 tabs while linked left the pin on `project-atlas`
  and the panel reported the eleven shared parts; page 2's 2D hash stayed
  byte-identical, so the stroke updated only the linked page;
- the stroke reached Modler as a real one-step edit (605 changed bytes in the
  2026-12-10 revalidation);
- the update reported 7-8 ms from server receipt to applied status, under the
  250 ms target for this atlas (Aseprite-side composition time is logged
  separately);
- one Modler Undo restored the pre-stroke canvas and viewport hashes;
- a local Modler stroke paused the link, project replacement ended it before
  the replacement project was editable, and the later Aseprite quit left the
  link idle. Since 7iz.3 the replacement first pauses in the dirty-project
  confirmation (`Unsaved changes · confirm replacement`); the spec clicks
  Discard changes there, after which the fixture opens
  (`Opened example-project.lowpoly · fresh edit history`) and the link is
  `idle` in Paint on the new project.

Evidence: `evidence/lowpoly-modler-d1c.3/apply-cases.json`,
`evidence/lowpoly-modler-d1c/desktop/` (`pairing.json`,
`stroke-applied.json`, `extension-desktop.log`).

## Apply coordinator and protections (verified 2026-12-11)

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

Deterministic coverage lives in `src/paint/asepriteCoordinator.test.ts` (17
cases): unchanged-byte preservation, duplicate/stale sequences, one undo per
coalesced group, same-page local edit and local undo pauses, unrelated-page
edits, shared-page protected parts, real `packTextureSheet` repack invalidation,
UV/dimension invalidation, project replacement, wrong-size pause, multi-page
targeting, transparent-RGB preservation, queued-work teardown and retained
undo-buffer accounting.

Packaged real-app evidence (`npm run desktop:test:build` then
`npm run desktop:test:aseprite`) is written to
`evidence/lowpoly-modler-d1c.3/apply-cases.json`:

- A real completed Aseprite stroke reached a 256 x 265 atlas with 605 changed
  bytes in the 2026-12-10 revalidation (201 in the earlier run), 7 ms from
  server receipt to applied status, and no Aseprite save.
- Eleven boxes produced two shared atlas pages. Switching the 2D canvas to
  Page 2 while linked kept the pin on `project-atlas`, and page 2 stayed
  byte-identical before and after the page 1 stroke (`multiPageSharedPagePinning`
  and `unlinkedPageUnaffected`).
- The 2D canvas hash changed and the cropped 3D viewport hash changed (the
  embedded driver returns a window screenshot, so the viewport rect is cropped
  before hashing). One Modler Undo restored both hashes exactly.
- A local 3D stroke on the linked page moved the link to `paused` with the
  local-edit status while leaving the pixels visible.
- Opening another project ended the link before the new project was editable
  (via the 7iz.3 dirty-project Discard confirmation; see the smoke section).
- Retained undo memory is accounted from the real committed revision delta and
  the exact buffer: one applied atlas step retains 542,720 bytes (seed plus one
  271,360-byte 256 x 265 RGBA buffer). This is an accounting measurement, not a
  heap profile.

## Large texture at the 4 MiB cap (verified 2026-12-20)

`test/aseprite/large-texture.e2e.mjs` (real Aseprite 1.3.6-arm64, API 27,
installed at `/Applications/Aseprite.app`, development extension 0.2.0) ran a
1024 x 1024 RGBA sprite at the exact protocol cap: 4,194,304 bytes
(`maxPixelBytes == 4 * 1024 * 1024`). It is a permanent harness alongside
`roundtrip.e2e.mjs`; `npm run test:aseprite` remains the separate 64 x 48
suite (44/44 still passing) and package scripts were not changed.

Command and result:

```sh
node test/aseprite/large-texture.e2e.mjs
# 19/19 checks pass; evidence/lowpoly-modler-d1c/large-texture.json
```

Observed results (`evidence/lowpoly-modler-d1c/large-texture.json`,
`large-texture-fixture.json`, `aseprite-large-texture.log`,
`extension-large-texture.log`, `save-as-large.aseprite`):

- The deterministic asymmetric fixture has 1024 x 1024 RGBA bytes
  (sha256 `7180089b95d95725a18042a5775d8aaf49005b34ce04673feffa1e8cbd14d7e4`)
  with corner and mid-edge markers, a partial-alpha gradient, hidden RGB under
  transparent pixels and a 64 x 64 fully transparent block. The seed composite
  matched byte-for-byte: RGBA channel order, compact `rowStride` 4096,
  top-left origin and straight alpha all preserved.
- A completed normal `app.useTool` pencil stroke from `(8,8)` to `(1015,1015)`
  produced a 4,194,304-byte composite with 12,086 changed bytes across 3,026
  pixels (host-measured diff against the seed). Stroke dispatch to received
  composite was 155 ms (155.42 ms precise) end to end, inside the 250 ms target
  for this large atlas; the extension reported `composeMs` 1.49 ms and
  `settleMs` 0 using its `os.clock` timing. On 1.3.6 these frames arrived
  through the extension's 10 Hz poll fallback; the 100 ms poll + 50 ms debounce
  and 4 MiB socket transfer dominate the observed wall latency. This is one
  measured run, not a latency distribution.
- Aseprite undo restored the exact seed bytes; redo restored the exact stroke
  composite. Layer hide produced zero non-transparent alpha bytes; show, and
  layer opacity 128 -> 255, restored the exact stroke composite (opaque
  top-left marker alpha read 128 at opacity 128).
- Save As wrote `save-as-large.aseprite` (2,484,683 bytes, sha256
  `8fd85f8d0a355e45368fc229fd197292621632fd5b8c43a7128a992913795be9`), kept
  the link on the same document, and a `run-script` socket command was rejected
  as `unknown-command` without creating its marker file.
- Closing the linked 1024 x 1024 sprite sent `disconnect`, closed the socket,
  logged `link stopped: sprite-closed`, and the harness stopped the Aseprite
  process. The installed development extension copy was removed and one
  quarantined Lowpoly extension was restored; Aseprite launched with no user
  documents.

`src/paint/asepriteCoordinatorLarge.test.ts` (5 tests, run with
`npx vitest run src/paint/asepriteCoordinatorLarge.test.ts`, 5/5 pass) covers
the coordinator at the same 1024 x 1024 cap: exact changed bytes and
changed-pixel preservation, unchanged/stale sequences, deferred and coalesced
gesture frames as one undo step, undo/redo, protected-part and locked-view
policy, local-edit pause, wrong-size/truncated pause, and retained immutable
buffer accounting. Four applied steps retain five snapshot pixel buffers
(seed + 4 steps): 5 x 4,194,304 = 20,971,520 bytes; the coordinator also holds
one 4,194,304-byte baseline clone, so the live accounting is six buffers =
25,165,824 bytes.

A deterministic GC Node measurement was recorded in
`evidence/lowpoly-modler-d1c/large-texture-heap.json` (Node v26.0.0,
darwin-arm64; reproducible with
`LOWPOLY_ASEPRITE_LARGE_HEAP_EVIDENCE=evidence/lowpoly-modler-d1c/large-texture-heap.json npx vitest run src/paint/asepriteCoordinatorLarge.test.ts`).
Method: `v8.setFlagsFromString('--expose_gc')` plus
`vm.runInNewContext('gc')` run three times before each `process.memoryUsage()`
sample. From the linked baseline (seed + coordinator clone) to after four
applied steps, `arrayBuffers` grew by 16,777,216 bytes (exactly four new
4,194,304-byte immutable buffers), `external` by 16,777,216 bytes, `heapUsed`
by 32,872 bytes and RSS by 4,292,608 bytes; from before setup to retained the
`arrayBuffers` growth was 25,165,824 bytes (six buffers). These are
process-wide Vitest-worker measurements; `heapUsed` includes engine/test
overhead, `arrayBuffers` tracks backing stores, RSS includes allocator
retention, and this is not a production heap profile.

No user documents, Aseprite preferences, privacy/security settings or
permissions were changed or bypassed by these runs; the harness used the
existing extension install/quarantine path only.

## Open verification

- Manual typing/pasting into the Aseprite `Connect to Lowpoly Modler` dialog
  and visible File-menu/tab confirmation were not performed. The harness
  auto-submits the same code through the same parser because this host returns
  `Not authorized to send Apple events to System Events (-1743)` and
  `AXIsProcessTrusted() == false`. Run the steps by hand on an
  accessibility-trusted desktop to record typed-code, menu-placement and
  visible-tab evidence.
- First-connect allow, deny and retry still need a GUI run on a clean
  `[script_access]` entry. The current machine already granted both extension
  paths full access (`[script_access]` bitmask 31); the code reports a blocked
  socket and leaves the command available to retry.
- The File menu registrations use the bundled `file_scripts` group next to
  *Scripts*. They were checked against Aseprite 1.3.6's `data/gui.xml`; visual
  menu confirmation after reinstall is part of the manual pass above.
- Multi-page and shared-page targeting now has a real two-app run: the packaged
  desktop spec allocates two atlas pages from eleven boxes, switches Page 1/2
  while linked, and verifies page 2 stays byte-identical after a page 1 stroke.
  Deterministic tests still cover the remaining identity/protection branches.
- Atlas repack, wrong-size canvas and protected-part cases are covered by
  deterministic coordinator tests (and Rust transport tests); the packaged
  real-app run exercised 3D/2D refresh, undo, local-edit pause and project
  replacement. A fully interactive edge-case pass remains open.
- Retained undo memory is an accounting measurement (one immutable RGBA buffer
  per applied step), not a production heap profile. The 1024 x 1024 accounting
  and deterministic-GC Node `memoryUsage()` measurement are now recorded (see
  the 4 MiB cap section); textures above the 4 MiB protocol cap remain outside
  the protocol and unmeasured.
- The 1024 x 1024 large-texture run used the Node protocol-v1 loopback harness
  against real Aseprite, not the packaged Tauri desktop app. Packaged desktop
  IPC and 2D/3D GPU refresh at large imported texture sizes remain unmeasured;
  the packaged desktop smoke covers a 256 x 265 atlas.
- Aseprite 1.3.17+ is not installed on this host; only 1.3.6-arm64 is available
  locally. The design note's minimum supported build remains unproven until a
  stable 1.3.17 or newer build runs this harness. The extension already guards
  the 1.3.6 gaps (`Sprite.undoHistory`, dedicated layer events) and prefers the
  newer event APIs when present, but that path has no local runtime evidence.
  Local build search and the exact blocker are recorded in
  `evidence/lowpoly-modler-d1c/compatibility.json`.
- A frame deferred while a Modler gesture runs now re-arms the settle effect
  even when the gesture cancels without a document change. The pure coordinator
  already covered cancel/defer; the packaged smoke covers the normal commit
  path, not an interactive Escape-cancel during a pending Aseprite frame.
