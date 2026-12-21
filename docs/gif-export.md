# GIF export framing

Animated GIF export captures a committed animation clip at 24 fps into a
private WebGL renderer, so the live viewport, selection, overlays and history
are never touched. The **View** selector in the export dialog chooses what
camera frames the clip:

- **Current view** freezes the full rendered viewport camera when the dialog
  opens: position, orientation (including exact axial views such as Top),
  effective up vector, active lens, active clip planes and viewport aspect.
  Deliberate pans, zooms and off-center subjects are preserved; the capture
  does not recenter the model.
- **Saved camera** resolves the named camera record from the open project by
  id. It uses the record's position, target and up vector (including rolled
  poses), keeps the perspective vertical FOV or orthographic height, applies
  the optional normalized framing shift (full frame widths/heights, positive
  moving the subject right/up), and honors manual finite `0 < near < far`
  clip planes before deriving them from the scene bounds with the same rule
  as fixed single-frame renders. Missing ids fail before GPU allocation with a
  message naming the camera. A record without `projection` resolves as
  perspective when only `fovDegrees`/nothing is present, and as orthographic
  when `orthoHeight` is present; inactive lens fields are discarded. When the
  selected clip carries `cameraTracks` for that camera, the saved-camera
  source becomes an animated source: every captured frame samples the lane
  at its source frame (holding outside the keyed range, shortest-arc
  quaternion rotation, outgoing hold and linear/eased interpolation) and
  resolves eye, focus, framing shift, lens, manual depth and clip planes
  through the same shared shot resolver. The palette pass, draft scrub/play
  preview and encoded frames all use the per-frame camera and its matching
  camera-relative lighting; a camera without a lane for the selected clip
  stays frozen at its record pose. Timeline **Camera Move** presets (dolly,
  truck, orbit, crane and looping drift), **Camera Follow** ride/aim bakes and
  **Flythrough Path** spline bakes write ordinary camera keys through the same
  lane, so their previewed motion, including sampled short rotation arcs,
  stabilized-up spline samples and closed loop endpoints, plays in GIF scrub,
  playback and encoding without a separate export path. Path control-point
  editing and its preview polyline live on the editor's camera helper layer,
  never in the document scene or clean capture. Saved camera records are inspectable scene
  objects in the editor's saved-camera manage panel
  (capture/replace/remove, startup, explicit output and lock); when
  `presentation.outputCameraId` names an existing camera, the View selector
  defaults to that output camera, otherwise it keeps offering the current
  view first.
- **Camera sequence (cuts)** appears when the selected clip carries a
  non-empty `cameraCuts` lane (FL8.19). Each cut names a saved camera and an
  integer frame; the lane must start at frame 0 and keep strictly ascending
  distinct frames inside `[0, endFrame]`, with every camera id resolving to an
  existing saved record (unknown ids, duplicates, unsorted, non-zero first
  cuts and out-of-range frames reject). Playback, scrub, palette sampling and
  encoding resolve the last cut at or before each authored **source** frame
  before camera evaluation, so reverse and repeat schedules switch by source
  frame and never by presentation order. The chosen camera's clip lane and
  node bindings are sampled when present (otherwise its saved pose is used),
  and locked camera records are valid selections without being mutated. A
  fixed saved-camera or viewport override ignores the cut lane entirely.
- **Fit whole animation (legacy)** keeps the previous behavior: one fixed
  orthographic camera fitted to the union of visible posed bounds across every
  sampled frame, rotated through the export pivot using the editor heading and
  tilt. It remains the default for callers that supply no frozen viewport
  snapshot.

Explicit viewport and saved-camera shots render in world space. They bypass
the legacy union fit and capture pivot, retain the snapshot's hidden parts and
shading, use the actual capture camera for camera-relative lighting and grain,
and keep the selected source in the dialog's request/settings identity so a
stale encoding is never shown for another view selection.

## Output dimensions

The **Size** selector offers landscape `960 × 540`, portrait `540 × 960`, and
the existing square presets `256`, `512` and `1024` px. The width and height
fields accept custom integer sides, **Swap width / height** flips the
orientation, and **Match viewport aspect** rounds the frozen viewport aspect to
supported dimensions and shows the actual result in the plan summary before
capture.

Each side is validated as an integer from 1 to 1024 px with a maximum frame
product of 1,048,576 pixels before any renderer resource is allocated. Explicit
`width`/`height` settings normalize alongside the legacy square `size` input
(legacy callers keep the `256/512/1024` squares and default `512 × 512`).
Conflicting or half-specified dimensions fail with a readable message.

Changing the output aspect holds perspective vertical FOV or orthographic
height and recomputes the horizontal extent, so circles stay round and pixels
are never stretched. The frozen viewport/saved-camera shot is resolved in world
space through the shared shot resolver; the legacy **Fit whole animation**
branch keeps its independent union-bounds orthographic fit for the selected
rectangular cell. Capture buffers, render target size, logical lighting height,
grain, palette sampling and the GIF logical screen and per-frame image
descriptors all carry the chosen width and height.

## Output schedule: range, rate, speed and direction

The planner separates monotone presentation time from authored source frame
indices, so reverse and ping-pong playback can still be encoded with ascending
timestamps. `gifSampleSchedule` produces a format-neutral schedule of
`{ sourceFrame, startTicks, holdTicks, startSeconds, durationSeconds }`
samples plus a rational presentation clock (source ticks per second, exact
speed rational, total ticks, exact duration). Codec adapters quantize the
cumulative boundaries in their own time base.

- **Range** — Start and End trim the source range and must satisfy
  `0 ≤ start < end ≤ clip.endFrame` as integers. Legacy callers that omit the
  range keep the full clip `[0, clip.endFrame)`.
- **FPS presets and frame steps** — Supported FPS presets are the divisors of
  the 24 fps source: `24, 12, 8, 6, 4, 3, 2, 1`. Each maps to an equivalent
  frame step (`24 / fps`: `1, 2, 3, 4, 6, 8, 12, 24`). Legacy `frameStep`
  inputs keep working; supplying both requires agreement. A step of N samples
  every Nth authored frame and holds each sample for N source intervals, so
  range duration is independent of step. The dialog shows the **effective
  output cadence after speed scaling** (`fps × speed`).
- **Speed** — Positive rational presets from `0.25×` through `2×` scale
  presentation time without changing sampled poses. `2×` halves duration and
  doubles effective cadence; `0.25×` quadruples duration and quarters cadence.
  Timing uses exact rational arithmetic, not accumulated floating point.
- **Forward endpoints** — Repeating output samples `[start, end)` and never
  duplicates the loop boundary. Play-once output appends `end` even when the
  step does not land on it and holds the terminal pose for one source tick.
- **Reverse** — Reverses the ordered forward samples together with their
  holds, so source frames decrease while presentation time stays ascending.
- **Ping-pong (bounce)** — Walks to the inclusive far endpoint then back
  without adjacent duplicate turn frames. Repeating output omits the duplicate
  return start; play-once keeps the terminal start and holds it one source
  tick. Each leg's holds come from its traveled source intervals. For range
  `0–4` at step 1 the repeating bounce is `0,1,2,3,4,3,2,1` over eight ticks.
- **Delays** — Holds are built before speed scaling. Cumulative elapsed
  boundaries are quantized as `round(elapsedTicks * 100 / (24 * speed))` and
  each delay is the subtraction of consecutive boundaries, so totals do not
  drift. A zero/negative delay or one beyond the 16-bit GIF limit is rejected
  explicitly instead of clamped; duration never depends on the frame step.

The range, FPS/frame-step cadence, speed and direction are part of the dialog
settings key and plan summary; encoding and draft preview both consume the
same saved sample schedule (`sampleFrames`, `holdsTicks`, `delaysCs`). Both
the palette-sampling pass and the encode pass walk the scheduled source
frames in order. Legacy full-clip defaults (0..end, step 1, forward, 1×)
produce the existing timing and summary text.

## Loop seam and boundary-motion report

The pure `planShotSeamReport` in `src/export/shotSeam.ts` reads the resolved
shot and the frozen presentation schedule without mutating the document,
clip, source or schedule, without adding an output sample and without
closing or repairing any key. It reports over output time, so uneven frame
steps, speed and uneven holds are measured from the schedule's presentation
timestamps and durations instead of raw sample indices.

- **Sample roles and source IDs** — The report evaluates the actual
  **last displayed** sample, the authored **boundary** frame (`endFrame`), the
  **first displayed** sample, the authored start frame and, when available,
  the adjacent displayed samples. Every sample carries its source frame,
  displayed/schedule index, shot source identity (`camera:<id>` or
  `camera:<id>:animated` for animated saved cameras, `viewport`), an exact
  `<sourceId>@frame:<frame>` sample ID and its projected target state. A
  repeating forward range intentionally omits the authored boundary from the
  schedule (`boundaryDisplayed: false`, `boundaryOmitted: true`); play-once
  ranges append and display it; reverse and ping-pong follow their schedule
  order without duplicating turn frames.
- **Comparisons** — `startToBoundary` compares the authored range start and
  boundary camera eye, look target, shortest-arc rotation (sign-equivalent
  `q` and `-q` are the same orientation), magnitude lens/projection changes
  (FOV, orthographic height and normalized framing shift) and projected
  target displacement. `displayedSeam` compares the last displayed and first
  displayed samples, which is the wrap a viewer actually sees. `motion`
  computes incoming, wrap and outgoing eye/angular/target velocities from the
  schedule's presentation durations and reports velocity jumps.
- **Projected target** — The default target is the center of the visible
  posed subject bounds at each sampled frame; callers can instead pass a
  fixed world point or a part ID. Projection uses the resolved view and
  projection matrices and reports normalized/pixel coordinates with an
  explicit state when a target is behind the camera, outside the clip range
  or hidden. Explicit point/part targets also test line-of-sight against
  posed visible geometry, so an occluded target is reported as missing
  coverage instead of a fabricated displacement.
- **Classifications vs advisory findings** — The report's `seamKind`
  separates a normal repeating `loop` from a `one-shot` range, a deliberate
  `ping-pong-turn`, a `deliberate-cut` (source frames supplied in `cuts`, or
  every cut in a sequence source's clip `cameraCuts` lane) and
  `missing-coverage` (no seam samples, a single repeating sample, legacy Fit
  framing without a resolved shot camera, or an unavailable/occluded target).
  Sequence cuts are reported as intentional hard cuts with their frames and are
  never treated as missing coverage, velocity jumps or camera closure
  failures; explicit camera overrides ignore clip cuts.
  Ping-pong velocity reversals and cuts are not reported as velocity jumps
  or camera closure failures. Loop findings are separate advisory codes:
  `camera-position-jump`, `camera-rotation-jump`, `lens-discontinuity`,
  `projected-target-shift` and `velocity-jump`. Lens discontinuity and
  velocity jump are independent checks, so a lens-only change is identified
  separately from equal endpoints with mismatched tangents.
- **Visible tolerances, no repair** — Default tolerances are exported as
  `DEFAULT_SHOT_SEAM_TOLERANCES` and overridable per call; every report
  includes the resolved tolerances and every issue is marked `advisory:
  true`. The GIF dialog preview shows the last-displayed, boundary and first
  sample rows with their source IDs (marking the intentionally omitted loop
  endpoint), the measured deltas, any findings and the advisory tolerances.
  The panel is read-only: it never captures an extra frame, triggers an
  encode, edits the project, or closes a seam automatically. The MCP read-only
  paths reuse these exact semantics: `render_scene.seam` (including animated
  saved-camera renders) and `review_model.visibilityChecks` seam evidence report
  the same sample IDs, classifications, issues and advisory caveats with
  honest coverage over sampled frames only.

## Clean scrub preview and framing guides

Before encoding, the dialog shows a clean draft of the composition from the
current plan. The **Source frame** slider scrubs the planned sample schedule
(source frames from the same `sampleFrames` used for capture), the readout
names the current source frame and sample index, and **Play/Pause** advances
through the same schedule at its planned per-sample delays (looping only when
the plan repeats). Scrubbing never triggers a full encode.

Draft previews render through the same private capture path, frozen shot
resolution and output gate as the encoded GIF, with the legacy Fit union
cached per plan so repeated previews and the final encode reuse one fixed
framing. For an animated saved-camera source, scrubbing or playing requests
the planned source frame from the shared capture session, which resolves that
frame's camera pose/optics and refreshes camera-relative lighting before
rendering; repeated scrub requests in any order reproduce identical matrices
and pixels. Every frame comes from the frozen snapshot in world space with
hidden parts and shading preserved; the live viewport, editor playhead,
selection, helpers and history are never touched. Preview pixels are the
clean pre-encode RGBA frame, shown through a temporary PNG object URL with no
overlays burned in.

The preview controller keeps at most one active capture and one latest pending
sample request, so rapid drags coalesce, superseded or stale results are
discarded, and each replaced URL is revoked. The private session and URLs are
released on settings change, cancel, dialog close and project replacement.
Guides are drawn above the preview as UI-only SVG overlay elements:

- **Thirds** draws the rule-of-thirds lines at 1/3 and 2/3 of each axis.
- **Safe area** draws a 90% safe rectangle inset 5% from every edge.

Toggling guides never changes the settings identity, triggers no capture or
encode, and is never baked into draft pixels, the encoded GIF, its displayed
preview or saved bytes.

For an explicit current view, saved camera or camera sequence, open **Subject
clearance** under the scrubber. Select a group or multiple parts, including
props that move separately. Leave out the scenery. Choose **Check displayed
frames**. The check projects each selected mesh vertex through the resolved
camera for each scheduled sample, including cuts, reverse playback and repeated
frames. A loop's omitted boundary stays omitted. The first warning and worst
margin for each edge are buttons that pause and scrub to that output sample.

**Clear** means the selected geometry stays within the 5% safe inset.
**Unsafe** means it leaves that inset but stays in the frame. **Clipped**
means it leaves the frame or crosses the camera depth limits. Negative margins
are pixels outside the image. Transparent and occluded geometry counts, so
inspect the flagged samples for intent. The check does not change the camera,
output settings or encoded pixels. It has an eight-million-vertex work limit
across samples. **Incomplete** means clearance could not be verified, for
example because of hidden subjects or exhausted budget. Narrow the selection
or trim the range to investigate. Changing the shot or selection discards
the prior analysis. **Cancel check** stops the scan.

The editor viewport also offers a collapsible **Output monitor** that reuses
this same private clean capture path and resolved output-camera source. It is
keyed by output camera (or a frozen current view), output gate, committed
revision, project generation and playhead; orbit/pan/zoom of the editor leaves
a saved-camera monitor fixed. Interactive monitor frames render through a
proportional lower-resolution gate capped at 384 pixels on the long side and
at 12 Hz, keeping one active request plus one latest pending request, skipping
work while hidden/closed and releasing the private session, preview URL and
helper resources on close or project replacement. Framing guides remain
UI-only; saved-camera frusta, aim lines and editable target handles live on a
separate viewport helper layer that never enters monitor pixels, scene bounds
or ordinary picks. Target drags are one undoable `save-camera` edit and are
rejected when the camera is locked or the revision/generation is stale.

The encoded GIF preview remains authoritative for color and timing checks.
**Save GIF** is enabled only when fresh encoded bytes match the current
settings key; changing any capture setting, cancelling or superseding an
encode clears it, and draft scrub pixels can never be saved as the final GIF.
The displayed encoded preview URL and the saved file are the same bytes.

## Palette, dithering, alpha policy and size estimate

The dialog exposes three capture-quality controls alongside the view, size
and timing settings:

- **Palette budget** selects the global palette color budget including the
  reserved transparency slot. `Low · 32 colors` and `High · 256 colors` are
  offered; `High` stays the default. The GIF global color table size reflects
  the resulting palette (padded to the next power of two), and the encoder
  still samples at most 64 frames within the 16M-pixel palette-sample budget.
- **Ordered dithering** optionally applies a deterministic 4×4 Bayer
  threshold in image space when the global palette is quantized. It is
  separate from authored lighting grain and is never applied to an exact
  palette that already contains every sampled color. Omitted/false keeps
  the existing palette mapping and byte parity.
- **Alpha policy** states the composition rule explicitly: `binary` treats
  alpha below 128 as transparent (index 0) and 128 or above as opaque;
  `composite` blends every pixel onto the selected solid background. The
  legacy `transparent` encoder option still derives the same policy when the
  new field is omitted, and conflicting combinations are rejected.

The encoder still reserves palette index 0 when transparent, writes disposal
method 2 (restore to background) on every full-size frame, and supports
combining consecutive identical frames only when `combineIdenticalFrames` is
explicitly enabled (legacy default remains one encoded frame per captured
frame). Loop metadata (`NETSCAPE2.0` infinite repeat) is emitted only for
repeating output.

### Approximate size estimate

After settings settle for 450 ms the dialog samples up to 8 frames for
the estimate palette. Final exports retain the full palette pass.
At most 8 evenly spaced compressed
sample frames are encoded and their average is extrapolated across all
planned frames, adding the actual header/global table/loop-extension bytes
plus the trailer. The dialog labels this value **Approximate GIF size** and
includes how many compressed frames were sampled and the header/overhead
bytes. It is kept distinct from the raw working RGBA byte count
(`frameCount × width × height × 4`, a throughput/memory figure) and from the
exact encoded byte count.

When a fresh encode completes, its exact `Exact encoded GIF size` replaces
any estimate; the displayed encoded preview and the saved bytes are the same
payload. Changing any setting, cancelling, closing or replacing the project
aborts the estimate and clears stale values; late estimates whose settings key
or request token no longer match are discarded and never displayed.

## Portable export presets

Named **Export presets** in the dialog save reusable output choices in
versioned local preferences (storage key
`lowpoly-modler:gif-export-presets:v1`, library version `1` and per-preset
settings version `1`). A preset stores only portable controls: output
dimensions, timing (range strategy, frame step, speed, direction, repeat),
background and alpha policy, palette budget, ordered dithering and a source
strategy (`current view`, `legacy fit` or `project camera`). It never stores
camera, sequence or clip ids, document data, output paths or credentials;
saved-camera selections are reduced to the portable `project camera`
strategy so the same preset can be reapplied in another project.

- **Saving** captures the currently validated plan, normalizes it through the
  same GIF planner rules (`normalizeGifDimensions`, cadence/FPS, speed,
  range, background/alpha consistency, palette budget and direction) and
  rejects blank or conflicting preset names (case- and whitespace-insensitive)
  with a readable message. The name, not the filename, is the only user text
  stored; at most 32 presets are kept.
- **Applying** resolves the preset against the open project and currently
  selected clip before replacing any form state. The target project's own
  clip stays project-local; a full-clip range adapts to a shorter or longer
  target clip, while an explicit trim that exceeds the target clip (or any
  invalid timing, dimensions, hidden-scene condition or missing clip) fails
  with the planner's explanation and leaves the current form untouched. A
  saved-camera strategy uses the target project's explicit output camera when
  present, otherwise keeps the dialog's valid saved-camera selection, and
  explains unresolved camera choices with a valid fallback (for example
  Current view when the target has no usable saved camera).
- **Validation and supersession**: a successful application produces the same
  normalized controls as the form and the complete candidate is validated
  through `planGifExport` before any setting changes. Replacing the form
  supersedes any displayed or in-flight encoded preview and size estimate
  through the existing settings-key gates, so a stale preview can never be
  saved for the newly applied preset. Applying, saving or deleting a preset
  never changes the project document, revision, selection, undo/redo history
  or live playhead.
- **Storage failures and versions**: unavailable or throwing storage is
  reported with an explanation and disables persistence without preventing
  the dialog from opening. Malformed JSON/envelopes or malformed/future
  preset entries are skipped with warnings; a newer library or preset
  version is never overwritten (save/delete refuse while that data is
  present), so future settings survive. **Delete preset** removes one named
  entry from storage and refreshes the list; missing names explain without
  changing anything.

## Animated PNG (APNG)

The **Format** selector adds a lossless animated PNG output beside the
existing animated GIF choice. **GIF remains the default**; every existing
caller, preset, settings key and queue flow behaves identically unless the
format is changed. APNG reuses the same frozen capture snapshot, private
capture session, shot/source resolution, planned rectangle and format-neutral
rational sample schedule as GIF, so only one scene capture pipeline exists and
both formats share framing and timing.

- **Full RGBA alpha and solid backgrounds** — Transparent APNG exports keep
  the exact captured 8-bit RGBA pixels, including partial transparency at
  moving edges, in full color. A solid background composites every frame onto
  the chosen color and writes fully opaque pixels using the same channel math
  as GIF composition. No palette quantization, dithering or binary alpha
  threshold is applied to APNG.
- **Timing and loop semantics** — Each scheduled sample becomes one
  full-canvas frame with explicit `fcTL` controls (`dispose_op = none`,
  `blend_op = source`), monotonic `fcTL`/`fdAT` sequence numbers and PNG CRCs.
  Delays are exact reduced rationals derived from the shared schedule
  (`apngFrameDelaysFromSchedule`) and stored in seconds; zero/negative/
  unrepresentable delays are rejected before capture. `repeat` writes
  `acTL.num_plays = 0` (infinite loop); play-once writes `1`. Frames are
  emitted in top-left row order without flips.
- **Bounded streaming** — `exportAnimationApng` captures one planned sample
  at a time through `openGifCaptureSession`, composites if needed, pushes it
  to `StreamingApngEncoder` (which retains only compressed payloads), reports
  capture/encode progress and yields between frames. Cancellation rejects with
  `AbortError`, drops buffered frames and disposes the private renderer,
  render target and scene. Invalid dimensions, unrepresentable delays, empty
  schedules, empty projects and all-hidden scenes reject before GPU
  allocation.
- **Preview, MIME and filename** — The dialog preview is an object URL over
  the actual encoded APNG bytes with MIME `image/apng`; the suggested filename
  is the sanitized `<project>-<clip>.apng` (`apngExportFileName`). The format
  is part of the dialog settings/request identity, so switching formats
  aborts in-flight work and prevents a preview encoded for one format from
  being saved as another. The preview bytes and saved bytes are the same
  buffer, and the summary/size copy labels the chosen format.
- **Save adapters** — Browser downloads use MIME `image/apng` and the
  `.apng` filename (`downloadApng`); desktop saves dispatch `.apng` files to
  the native `save_apng_file` command (`saveApngFileDesktop`), which uses the
  shared non-overwriting `write_export_file` route, enforces the APNG
  filter/extension in the picker and returns path-free errors. Dialog cancel
  and native failure semantics match GIF: cancellation keeps the preview
  available and a failure never reports success. Existing `saveGif` callbacks
  keep working unchanged because the filename extension selects the route.
- **Queue scope** — The multi-camera queue remains GIF-only; its fieldset is
  hidden while APNG is selected, and switching formats invalidates queued
  work. Selecting GIF restores the unchanged FL8.20 queue behavior.

## Animated WebP

The **Format** selector also offers **Animated WebP (full color)** beside GIF
and APNG. **GIF remains the default**; existing callers, presets, settings
keys, previews and the GIF queue behave identically unless WebP is selected.
WebP reuses the same frozen capture snapshot, private capture session,
shot/source resolution, planned rectangle and format-neutral rational sample
schedule as GIF and APNG, so only one scene capture pipeline exists and all
formats share framing and timing.

- **Encoder and container** — Individual frames are encoded by the target's
  own canvas WebP encoder (`HTMLCanvasElement.toBlob('image/webp', quality)`
  or `OffscreenCanvas.convertToBlob({ type: 'image/webp', quality })`, libwebp
  in Chromium/WebView, offline, no bundled codec or download). The animated
  container is authored as pure TypeScript RIFF/WEBP: `VP8X` (animation and
  alpha feature flags), `ANIM` (background color and loop `0` infinite /
  `1` once) and one full-canvas `ANMF` per frame carrying the static frame's
  `ALPH` + `VP8 `/`VP8L` chunks. Static `RIFF`/`VP8X`/metadata wrappers are
  validated and stripped safely. Quality defaults to 80; the adapter exposes
  explicit `disposal` (`background` default / `none`) and `blend` (`source`
  default full-frame replacement / `over`) controls.
- **Runtime capability checks before capture** — Selecting WebP probes the
  runtime canvas asynchronously with a real 2×2 semi-transparent frame and
  parses the encoded result. Missing canvas runtime, missing
  `toBlob`/`convertToBlob`, non-WebP/failed encoding and alpha-dropping
  encoders are reported with an actionable message explaining that animated
  WebP (or WebP transparency) is unavailable on this target and suggesting
  GIF export or a WebP-capable browser/WebView. While checking or
  unavailable, **Capture & Encode** is disabled and the message is shown
  before any capture. Transparent backgrounds require alpha support; solid
  backgrounds may use an opaque-only encoder. The renderer probes/re-checks
  capability and validates dimensions, timing, one-frame fallback and job
  bounds before allocating a renderer, so direct callers get the same
  failure without capture.
- **Alpha, backgrounds and timing** — Transparent WebP exports keep the
  captured full-color alpha (including partial transparency at moving edges)
  and advertise the `VP8X` alpha flag; solid backgrounds composite every frame
  onto the chosen color using the same channel math as GIF/APNG composition
  and encode fully opaque pixels. Frame durations are cumulative millisecond
  boundaries derived from the shared rational schedule
  (`webpScheduleDurations`), never floating-point accumulation; zero,
  non-monotone, unrepresentable or 24-bit-overflowing frames are rejected.
  `repeat` writes `ANIM` loop `0` (infinite) or `1` (once). One-frame jobs are
  rejected explicitly instead of falling back to a static WebP image.
- **Bounds and streaming** — The shared capture session streams one planned
  sample at a time; each captured RGBA buffer is released after its static
  frame is encoded and only compressed payloads accumulate. Limits cover
  canvas sides (1–1024 px), per-frame pixels (1,048,576), frame count (4096),
  output bytes (64 MiB) and estimated work (512 M pixel-frames); malformed
  sizes, oversized jobs and output-byte overflow fail clearly before/while
  capturing. Progress reports capture and encode frame counts; cancellation
  rejects with `AbortError`, drops buffered frames and disposes the private
  renderer, render target and scene. Empty projects and all-hidden scenes
  reject before GPU allocation.
- **Preview, MIME and filename** — The dialog preview is an object URL over
  the actual encoded WebP bytes with MIME `image/webp`; URLs are revoked when
  bytes are replaced or the dialog closes. The suggested filename is the
  sanitized `<project>-<clip>.webp` (`webpExportFileName`). Format is part of
  the settings/request identity, so switching formats aborts in-flight work
  and prevents a GIF/APNG/WebP preview from being saved as another format.
  Preview bytes and saved bytes are the same buffer; summary/size copy labels
  WebP (`WebP · …`, `Approximate WebP size`, `Exact encoded WebP size`).
- **Save adapters** — Browser downloads use MIME `image/webp` and the `.webp`
  filename (`downloadWebp`). Desktop saves dispatch `.webp` files to the
  native `save_webp_file` command (`saveWebpFileDesktop`), which uses the
  shared non-overwriting `write_export_file` route, enforces the WebP
  filter/extension in the picker and returns path-free errors. Dialog cancel
  keeps the preview available; native failure never reports success and never
  silently overwrites an existing destination. Existing `saveGif` callbacks
  keep working unchanged because the filename extension selects the route.
- **Queue scope** — The multi-camera queue remains GIF-only and is hidden
  while WebP is selected; switching formats invalidates queued work.

## Playable WebM video (VP8/VP9)

The **Format** selector also offers **WebM video (VP8/VP9)** beside GIF, APNG
and WebP. **GIF remains the default**; existing callers, presets, settings
keys, previews and the GIF queue behave identically unless WebM is selected.
WebM reuses the same frozen capture snapshot, private capture session,
shot/source resolution, planned rectangle and format-neutral rational sample
schedule as GIF/APNG/WebP, so one capture pipeline feeds every format and
timing never depends on scene or source-frame order.

- **Codec, container and licensing** — WebM (Matroska subset, DocType
  `webm`) is paired with WebCodecs `VideoEncoder` VP8 (`vp8`, Matroska
  `V_VP8`) preferred and VP9 (`vp09.00.10.08`, `V_VP9`) as runtime fallback.
  Both codecs are royalty-free (VP8: RFC 6386; VP9: open bitstream
  specification) and both are defined in WebM, so no per-file codec license
  obligation is added. The muxer and adapter are pure TypeScript with **zero
  new package dependencies**; production uses the host/browser WebCodecs
  implementation and never spawns ffmpeg or another external binary (ffmpeg
  and ffprobe appear only in disposable evidence demos). The muxer writes
  EBML header (`webm`), known-size Segment, SeekHead, Info
  (`TimestampScale 1,000,000`, duration), Tracks (`V_VP8`/`V_VP9`, pixel size,
  default duration), Clusters of SimpleBlocks and Cues, and always returns one
  completed `.webm` file — never a raw encoded-chunk stream.
- **Runtime capability checks before capture** — Selecting WebM probes the
  runtime WebCodecs support asynchronously (`VideoEncoder`/`VideoFrame` and
  `isConfigSupported` for VP8 then VP9) at the planned dimensions and cadence.
  Missing WebCodecs globals, missing support for every codec, rejected
  configs and failed probes are reported with the probe's clear reason and
  the fallback **`Export an animated GIF instead.`**; while checking or
  unavailable, **Capture & Encode** is disabled and the message is shown
  before any capture session or renderer is allocated. The renderer probes
  (or accepts an injected capability) and validates dimensions, timing and
  bounds before opening capture, so direct callers get the same failure
  without GPU work.
- **Opaque background and single pass** — WebM video has no alpha channel, so
  every captured RGBA frame is alpha-composited onto an explicit opaque
  background before encoding (`compositeOpaqueRgba`). A solid dialog background
  uses the chosen color; the dialog's transparent choice composites onto fixed
  opaque black (`#000000`), stated in the dialog (`WebM video is always opaque:
  transparent pixels composite onto black (#000000).`) and in the summary.
  Output is one non-looping presentation pass in ascending output time; WebM
  carries no loop metadata and the preview `<video controls>` element is not
  looping or auto-playing. The plan's repeat choice still decides whether the
  loop endpoint is sampled, matching the shared schedule.
- **Timing, streaming and bounds** — Timestamps come only from the shared
  rational schedule (`webmFrameTiming`): cumulative millisecond boundaries
  from `startSeconds`, quantized once and always ascending even for reverse or
  speed-scaled plans. Frame sides must be even integers from 2 to 1024 px and
  at most 1,048,576 pixels per frame (odd sides are rejected before capture);
  jobs are bounded to 14,400 frames, 600 s duration, 256 MiB encoded bytes and
  at most 1–2 outstanding WebCodecs frames (default 2), with one keyframe per
  second by default. Each captured RGBA buffer is consumed one frame at a
  time; `VideoFrame` objects are closed per frame, the encoder queue is
  drained with `flush()` and closed once on success, error or cancellation,
  buffered chunk bytes are zeroed on failure, and the private capture session
  is disposed on every outcome. Cancellation rejects with `AbortError`;
  encoder callbacks, flush failures, missing/extra/wrong-timestamp chunks and
  missing first keyframes fail explicitly with cleanup.
- **Preview, MIME and filename** — The dialog preview is an object URL over
  the actual muxed WebM bytes with MIME `video/webm`, rendered as a `<video
  controls playsinline preload="metadata">` element (no `loop`), with framing
  guides overlaid as UI only. The suggested filename is the sanitized
  `<project>-<clip>.webm` (`webmVideoFileName`). Format is part of the dialog
  settings/request identity, so switching formats aborts in-flight work and
  prevents a GIF/APNG/WebP/WebM preview from being saved or published as
  another format. Preview bytes and saved bytes are the same buffer; summary
  and size copy label WebM (`WebM video · …`, `single pass (non-looping)`,
  `Approximate WebM video size`, `Exact encoded WebM video size`).
- **Save adapters** — Browser downloads use MIME `video/webm` and the `.webm`
  filename (`downloadWebm`). Desktop saves dispatch `.webm` files to the
  native `save_webm_file` command (`saveWebmFileDesktop`), which reuses the
  shared non-overwriting `write_export_file` route, uses the native **WebM
  video** filter/extension, maps to the `LOWPOLY_WDIO_WEBM_PATH` WDIO path in
  test builds, and returns path-free errors. Dialog cancel keeps the preview
  available for retry; native failure never reports success and never
  overwrites an existing destination. Existing `saveGif` callbacks keep
  working because the filename extension selects the route.
- **Queue scope** — The multi-camera queue remains GIF-only and is hidden
  while WebM is selected; switching formats invalidates queued work.

## Multi-camera GIF queue

The dialog's **Multi-camera queue** fieldset can export one GIF per chosen
saved camera from one shared frozen export plan. Selecting cameras never
changes the single **View** selector's defaults or the existing Capture &
Encode / Save GIF flow; with no cameras checked the dialog behaves exactly as
before. Each queued item uses an explicit saved-camera source
(`camera:<id>`, or `camera:<id>:animated` when the selected clip carries a
camera track for it), honors the camera's animated lane and node bindings,
and ignores the clip's hard-cut lane — the same cut-independent override
semantics as the single saved-camera view. The active editor camera, live
playhead, selection and history are never mutated.

- **Shared plan and ordering** — Every item shares one frozen snapshot and
  validated `GifExportPlan`: clip, source range, frame step/FPS, speed,
  direction, repeat, dimensions, palette budget, dithering, alpha policy,
  background and hidden/shaded scene state. Only the per-camera source
  differs. Selection and display order follow saved-camera document order
  (de-duplicated, numbered `1.`, `2.`, …), so ordering is deterministic
  regardless of click order. Each item has a shared timing identity plus a
  per-camera request identity including its source identity.
- **Sanitized unique file names before writing** — Planned names are
  `<project>-<clip>-<cameraName>.gif` with the same filename sanitization as
  single exports (path separators, reserved characters and control
  characters are replaced; leading traversal dots are stripped). Duplicate
  or colliding camera names are disambiguated deterministically with the
  camera id and, if still needed, `-2`, `-3` suffixes; names are shown in the
  queue list before any capture or save starts.
- **Serial render/save and bounded memory** — Items render one at a time
  through the existing isolated capture/encode pipeline, are handed to the
  existing `saveGif` route, and their encoded bytes are released immediately
  after a successful save. The queue retains at most one encoded item
  (only while a cancelled/failed save is waiting for retry) and never keeps
  per-camera preview object URLs. Starting a single encode clears queue
  work, and repeated queue runs create fresh bounded state without leaking
  object URLs or encoder workers.
- **Per-item outcomes and cancellation** — Each row reports `pending`,
  `running`, `encoded`, `saved`, `cancelled` or `failed` (with the error
  message). **Cancel queue** aborts the current render and marks pending
  items cancelled without losing already-saved outcomes. A cancelled save
  chooser (native dialog cancel) or failed save leaves that item retryable
  with its encoded bytes retained so **Retry unfinished** saves it without
  re-rendering; remaining pending/cancelled/failed items are retried in
  order and already-saved items are never rerun or rewritten. Render errors
  fail the current item without retaining bytes. Changing settings, clip,
  camera selection or snapshot identity, or closing/replacing the project,
  invalidates the queue, aborts active work, releases retained buffers and
  discards stale results through the same request-token and freeze guards as
  the single export.
- **Explicit destinations and no silent overwrite** — Queue saves use the
  existing `saveGif` callback: `saveGifFileDesktop` → native `save_gif_file`
  on desktop, or `downloadGif` in browsers. The native save route keeps the
  native file dialog consent, GIF filter/extension enforcement and
  path-free errors, and now creates the destination exclusively: an existing
  file is rejected with a path-free existing-destination error and left
  untouched instead of being silently overwritten. The reusable native
  export writer is shared for later animated formats. Project saves, GLB
  exports and sprite-sheet exports keep their existing overwrite behavior.
  Browser downloads keep their normal browser download semantics while
  queue file names are unique. If native save fails, the dialog keeps the
  item's outcome and encoded bytes available for a later retry.

## Automated shot plans and comparison previews

Agents can configure and compare intended output without saving media or moving
the editor camera. `render_scene` (full) and `render_preview` (compact) accept
explicit view/cameraId + frame cell pairs within the existing 1–9 cell / 1024
px sheet limits; `animated:true` on a saved `cameraId` samples that camera's
clip lane at the cell frame. A single-frame `render_scene` call can sample that
same animated camera lane with `animated:true` plus `clipId`/`frame` and
receives resolved matrices, `animatedCamera` metadata and bounded `seam`
evidence from the shared seam semantics; `review_model.visibilityChecks` can
aggregate moving-camera composition/seam evidence over sampled frames with
exact ids, omitted counts and honest schedule coverage (never inferring
unsampled frames or full coverage). When a `clipId` drives the output clock, the
result adds the revision, per-cell source frames and matrices, effective cell
gate/sheet layout, output-clock timing and centisecond delays, honest coverage
(of only the rendered cells against the schedule) and normalized settings
suitable for the export dialog. The read-only `inspect_scene` `shot-plan`
query returns the same validated plan (including per-cell matrices and
normalized settings) without allocating pixels; stale revision pins, invalid
cell combinations, missing cameras/clips, out-of-range frames, invalid output
settings and oversized sheets reject before work. No file, media, selection,
playhead, revision or history state changes. The dialog can reuse the returned
`settings` through `gifDialogSettingsInputFromShotPlan` /
`gifDialogReuseFromShotPlan`, or pass them to the `GifExportDialog` `shotPlan`
prop to normalize the form controls, replan locally and show equivalent
composition and duration text (`1.00 s (12 frames at 24 fps)` for a 12 fps
repeat plan). Coverage compares cell clip identity as well as frame number so a
cell sampled from another clip never covers the top-level plan clip. Legacy
static preview calls keep their existing shape.

## Current limits

- Normalized framing shifts apply to saved cameras serving GIF output; the
  current frozen viewport and legacy Fit remain unshifted, and cropping /
  revealed-area labels for shifted output follow in separate work.
- Named cameras are static records with optional lock, framing shift, manual
  depth planes and independent startup/output selection; keyed camera motion
  and camera light binding follow in later increments.
- The scrub preview shows one planned source frame per request; smooth
  playback caps remain outside this increment, while the viewport Output
  monitor starts with a 384-pixel long-side cap at 12 Hz and may be tuned
  later after performance validation.
- The size estimate is approximate by construction: it extrapolates the
  average compressed bytes of at most 8 evenly spaced frames from the same
  palette and adds exact container overhead, so frame-dependent LZW changes
  can make it differ from the eventual encode. Exact byte counts are shown
  only after a fresh encode, and the estimate is never used for saving.
- Range, rate, speed and direction affect GIF output timing only; they never
  rewrite authored clip keys or the live playhead. Trimmed/reversed/ping-pong
  schedules capture each scheduled sample (including repeated source poses
  during a bounce) so palette and encode passes stay consistent.
- Portable export presets live only in local preferences for this build; they
  are not embedded in projects or archives, so moving a project file to
  another browser does not carry its preset library. Preset source strategies
  resolve against the target project's own clip and camera selections and
  explain unresolved choices.
- Packaged desktop save flows use the existing native file chooser; browser
  builds download the encoded GIF, APNG, WebP or WebM video. The displayed
  preview bytes and saved bytes are the same encoded payload. Native GIF,
  APNG, WebP and WebM saves refuse an existing destination rather than
  overwriting it; browser downloads cannot check an existing file and keep
  normal download naming/deduplication behavior.
- APNG exports are square/rectangular full frames within the shared
  `1–1024` px / `1,048,576`-pixel gate; delta frames, sub-rectangles and
  per-frame color filtering are intentionally out of scope. The multi-camera
  queue is GIF-only in this increment and is hidden for APNG.
- WebP exports are full-canvas frames within the same `1–1024` px /
  `1,048,576`-pixel gate and require at least two scheduled frames; they rely
  on the runtime canvas WebP encoder (no bundled WASM/JS codec), use
  `ANMF` 24-bit millisecond durations and default full-frame disposal/blend
  (`background` + `source`). WebP quality/disposal/blend options are adapter
  controls not yet exposed in the dialog UI; GIF palette/dither controls do
  not affect WebP output. The multi-camera queue is hidden for WebP.
- WebM video exports use the host WebCodecs runtime for VP8/VP9 encoding and
  require even integer frame sides (2–1024 px, at most 1,048,576 pixels/frame)
  within the shared gate; odd sides, unsupported runtimes, oversized jobs and
  non-representable millisecond schedules are rejected before capture. WebM is
  always opaque (the transparent dialog choice composites onto black), plays
  one non-looping pass and hides the GIF-only queue. Production WebCodecs
  support depends on the host browser/WebView; the pure TypeScript muxer and
  adapter were verified with independently ffmpeg-encoded VP8/VP9 chunks in
  the disposable evidence demo, while live browser/desktop GUI playback is
  outside the automated Node suite.

## Responsive encoding, phase data and bounded handoff

The streaming capture pipeline instruments five phases for every export and
size estimate: palette sampling (capture of the bounded palette sample),
capture (pose + render submission), readback (GPU readback + in-place row
flip), encode (palette build + per-frame palette mapping/LZW) and finish
(header + chunks + trailer concatenation). `exportAnimationGif` and
`estimateAnimationGifBytes` accept `onPhaseMetrics`; fresh dialog encodes show
the compact phase/queue summary in a status line and expose executor/queue
data attributes for evidence. Phase hooks never alter output bytes.

Encoding runs `StreamingGifEncoder` in a bundled module worker
(`src/export/gifEncoder.worker.ts`) when the host supports Workers. Palette
sample frames initialize the worker; each captured frame is transferred as an
owned RGBA buffer with a monotonic sequence number, and the worker replies
with strictly ordered acknowledgments. At most `maxOutstandingFrames`
(default 2) frames are unacknowledged; the renderer waits for capacity before
capturing the next frame so queue depth, queue bytes and peak pixel memory
stay bounded independently of clip length beyond the encoded output itself.
Hosts without Workers (and explicit `encoder: 'main'` callers) use the
canonical main-thread encoder; a worker factory that cannot start falls back
to the main path in `auto` mode before frames are dispatched. Exact bytes,
frame order, timing, disposal, transparency, solid backgrounds, palette and
dither results are identical on every path.

Capture scheduling is also optimized when readback dominates: each frame
reads into a fresh owned buffer and flips rows in place, removing the
persistent bottom-up staging copy and the extra full-frame copy. Cancellation
during palette sampling, queue waiting, encoding or finish rejects with
`AbortError`, terminates the worker exactly once (when used), releases the
private capture session and never publishes partial bytes. Opening a new run,
changing settings, closing the dialog or replacing the project supersedes
stale runs so late completions or phase metrics from an older request are
discarded.

## Reproducible loop-seam evidence (FL8.14)

`npm run evidence:fl8.14` runs the tracked, Node-only demo source at
`scripts/evidence/fl8.14-loop-seam-demo.mjs`. It opens the unchanged real
`example/hadal-garden/Hadal-Garden-Titanium.lowpoly` and
`Hadal-Garden.lowpoly` projects through Vite SSR and headless Chrome, checks
the `abyss-drift` loop seam preview (frames 191 / 192 / 0, boundary 192
omitted from the 192 scheduled samples), isolates lens-discontinuity and
velocity-jump findings on disposable in-memory variants, encodes a 192-frame
64x36 forward-repeat GIF (8 s at 800 cs) against the live app, and samples
CPU usage during encoding. Default Chrome flags use hardware Metal WebGL
(`--use-angle=metal --enable-gpu --ignore-gpu-blocklist`), the document must
be visible, and `LOWPOLY_FL814_GPU_MODE=legacy-swiftshader` remains available
for software rendering. Outputs (`measurements.json`, the GIF and a disposable
Chrome profile) are regenerated only under the ignored
`evidence/lowpoly-modler-fl8.14/` directory; the demo prints
`FL814_DEMO_OK` and exits 0 when all checks pass. `CHROME_PATH`,
`LOWPOLY_FL814_PORT`, `LOWPOLY_FL814_DEBUG_PORT`,
`LOWPOLY_FL814_WIDTH` and `LOWPOLY_FL814_HEIGHT` allow local overrides.
