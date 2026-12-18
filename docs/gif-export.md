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
  poses), keeps the perspective vertical FOV or orthographic height, and
  derives clip planes from the scene bounds with the same rule as fixed
  single-frame renders. Missing ids fail before GPU allocation with a message
  naming the camera. A record without `projection` resolves as perspective
  when only `fovDegrees`/nothing is present, and as orthographic when
  `orthoHeight` is present; inactive lens fields are discarded.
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
framing. Every frame comes from the frozen snapshot in world space with hidden
parts and shading preserved; the live viewport, editor playhead, selection,
helpers and history are never touched. Preview pixels are the clean
pre-encode RGBA frame, shown through a temporary PNG object URL with no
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

The encoded GIF preview remains authoritative for color and timing checks.
**Save GIF** is enabled only when fresh encoded bytes match the current
settings key; changing any capture setting, cancelling or superseding an
encode clears it, and draft scrub pixels can never be saved as the final GIF.
The displayed encoded preview URL and the saved file are the same bytes.

## Current limits

- Normalized framing offsets and cropping/revealed-area labels follow in
  separate work.
- Named cameras are static records; keyed camera motion and camera light
  binding follow in later increments.
- The scrub preview shows one planned source frame per request; smooth
  playback caps and larger interactive monitors are not part of this
  increment.
- Packaged desktop save flows use the existing native file chooser; browser
  builds download the encoded GIF. The displayed preview bytes and saved bytes
  are the same encoded payload.
