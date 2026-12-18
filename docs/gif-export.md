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

## Current limits

- Output dimensions are still the square presets 256, 512 and 1024 px. The
  frozen snapshot records the viewport aspect, while the encoded gate uses the
  selected square aspect and holds vertical FOV or orthographic height;
  portrait/landscape/custom gates and normalized framing offsets are separate
  work.
- Named cameras are static records; keyed camera motion, a clean scrub
  preview, framing guides and camera light binding follow in later increments.
- Packaged desktop save flows use the existing native file chooser; browser
  builds download the encoded GIF. The displayed preview bytes and saved bytes
  are the same encoded payload.
