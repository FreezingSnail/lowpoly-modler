# From the GIF dialog to bytes

Terra export investigation with source checks.

```mermaid
flowchart LR
  App -->|frozen snapshot| Dialog --> Plan
  Plan --> Bounds[Union of posed bounds]
  Bounds --> Fit[Ortho fit and pivot rotation]
  Fit --> Palette[Sampled palette pass] --> Frames[Streaming frame pass]
  Frames --> Bytes --> Preview --> Save
```

[handleOpenGifExport](../../../../src/App.tsx) freezes the document, visibility, generation, revision, clip and shading. getCaptureCamera retains heading and tilt. [GifExportDialog](../../../../src/ui/GifExportDialog.tsx) and [request identity](../../../../src/ui/gifDialogModel.ts) protect save against stale results. Only encoded bytes currently give a preview. Keep those bytes authoritative for saving while adding a fast separate scrub view.

[Planning](../../../../src/export/gifPlan.ts) already provides width and height downstream but accepts a single square size of 256, 512 or 1024. Keep the 1,048,576 pixel bound. Loop output excludes the terminal pose, one-shot output includes it even on an uneven step. Frame step reduces capture work while preserving elapsed time. The current delay helper assumes ascending frame indices. For reverse and ping-pong, use elapsed presentation time independently of source pose.

[withGifCaptureSession](../../../../src/export/gifRenderer.ts) visits every sampled pose for bounds, rotates the scene through GifCapturePivot and fixes one orthographic camera. This explains loss of zoom, target and perspective. Explicit views can skip that fit. Preserve private rendering, hidden parts and cleanup. [setLightingFrame](../../../../src/viewport/sceneObjects.ts) currently needs one call for a fixed GIF. Refresh it for moving shots with the actual camera and logical height, including palette pass and scrub. Avoid double rotation of camera-relative lights.

[GIF encoder](../../../../src/export/gifEncoder.ts) uses global quantization, binary alpha threshold 128 and LZW. Palette sampling is limited to 64 frames and 16 million pixels. Compressed bytes still accumulate. Keep batch jobs serial, bound preview caches and revoke stale URLs. Preserve [desktop file chooser](../../../../src-tauri/src/files.rs), [web download](../../../../src/ui/gifFile.ts) and [packaged flow](../../../../test/desktop/specs/gif-export.e2e.mjs). Existing long-clip and frame-step work is recorded in lowpoly-modler-42a and lowpoly-modler-2t4.

## Format decisions

Keep a rational presentation clock until each encoder. [GIF89a](https://www.w3.org/Graphics/GIF/spec-gif89a.txt) uses hundredths of a second. [PNG animation frame controls](https://www.w3.org/TR/png-3/) encode a fractional delay. [Animated WebP](https://developers.google.com/speed/webp/docs/riff_container) uses millisecond durations. Compare cumulative boundaries after conversion. [WebCodecs](https://developer.mozilla.org/en-US/docs/Web/API/WebCodecs_API) needs a separate muxing step to turn encoded chunks into a playable file. The [current dependencies](../../../../package.json) include fflate and fast-png. Verify encoder support per target. No new codec dependency was chosen or installed.
