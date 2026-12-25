# Named-host GPU/native capture parity harness (C-R12-3)

Bead `lowpoly-modler-5pss.7.7`. Version `modler-host-parity@1`.
Evidence record: `docs/planning/2026-12-24-cinematics/evidence/7.7.md`.

This harness measures whether a **named, running Lowpoly Modler desktop/WebGL
host** reproduces the published headless C-R12-3 pins at frames
**239 / 240 / 360 / 816** using real enabled/disabled pixel captures. It never
fabricates host observations, never executes scene captures/exports itself, and
exits `2` (`UNAVAILABLE`) whenever no live host is detected.

## Files

| File | Role |
| --- | --- |
| `profile.mjs` | Pinned headless values (7.4.md, 3.12.md), pixel thresholds, 720p sampling protocol, exact detection commands, required invocation and promotion criteria. |
| `detect.mjs` | Exact host detection (MCP `inspect_scene` summary, `--scene-status`, app process, socket, binary version, Node/OS, live WebGL renderer/GPU string); injectable seams; CLI. |
| `contract.mjs` | Pure pixel-diff and pin evaluator; fail-closed on missing or reference-echo evidence. |
| `runner.mjs` | Orchestrates detection → optional host capture evaluation; writes `unavailable-evidence.json` / `probe-evidence.json` / `error-evidence.json`. |
| `contract.test.mjs` | Vitest contract tests (pins, detection, UNAVAILABLE, fail-closed, echo rejection, measured PASS). |

## Commands and exit codes

```bash
node scripts/host-parity/detect.mjs --json [--renderer-observation <file|json|->]
node scripts/host-parity/runner.mjs [--out <evidence-dir>] [--capture <host-capture.json>]
                                    [--host <detected-host.json>]
                                    [--renderer-observation <file|json|->]
npx vitest run scripts/host-parity
```

`--renderer-observation` is the documented CLI seam for the live WebGL renderer
string that Node cannot read itself: pass the exact JSON result of evaluating
`RENDERER_PROBE_EXPRESSION` in the host WebView (as a file path, inline JSON,
or `-` for stdin). It must include `status: "MEASURED"`,
`observedFromHost: true` and a non-empty `unmaskedRenderer` (or `renderer`), and
is withheld from any GPU claim unless MCP summary and `--scene-status` also
report the host live. Default is `null`; omitting it keeps UNAVAILABLE unchanged.

| Code | Meaning |
| --- | --- |
| `0` | `AVAILABLE` (detect) / `PASS` (runner) with real measured host frames |
| `1` | `FAIL` — host detected but measured pixel evidence missing or contract violated |
| `2` | `UNAVAILABLE` — no running named host; exact detection reasons recorded, no GPU claim |
| `3` | Probe execution error |
| `4` | Usage error |

## Required host-side capture (operator steps)

1. Open the desktop host with the I3 dressed project (cue digest
   `574383fe908c033a`, revision 9), 24 fps clip `cinematic-i0-flight`, endFrame
   816, at **1280×720**.
2. Evaluate `RENDERER_PROBE_EXPRESSION` (in `profile.mjs`) inside the live host
   WebView and save its JSON result as `renderer-observation.json` (must contain
   `status:"MEASURED"`, `observedFromHost:true`, `unmaskedRenderer`). Then run
   `node scripts/host-parity/detect.mjs --json --renderer-observation <renderer-observation.json>`
   on that machine; it emits `status: "AVAILABLE"`, `hostVerified: true` and the
   exact `gpuClaim`/`renderer.unmaskedRenderer`, which must equal
   `rendererString` in the capture.
3. For each of frames `239, 240, 360, 816`, capture real 8-bit RGBA pixels
   (`gl.readPixels` / WebGL framebuffer readback at 1280×720, flipped to
   top-left row order) for both variants:
   - **enabled** — dressed R12/I3 sequence as authored.
   - **disabled** — `set-presentation { orderedFog: null, localFogVolumes: null,
     seededParticles: null, contactAO: null, cinematicTone: null }` +
     `patch-lamp { enabled: false }` (one undo each to restore; authored fields
     are retained).
4. For the same four frames, record host `DocumentScene` uniform readback
   (`uTypedParams[0].x`, `uOrderedFogActive`, `uLocalFogActive`,
   `uCinematicActive`, `fogDensity`) for both variants, host draw-call counts,
   beat-specific measurements (`reliefRatio`, `blockedShaftOcclusionRatio`,
   `behindRibVisibility`, `stepFaceVisibility`, `foregroundCoverage`,
   `transmittance`, `lumaToFogTintRatio`, `amberStrength`, `relayStrengths`),
   and **3 warmup + 15 measured** sequential 60 Hz frame intervals at 720p with
   host-counted missed frames.
5. Save PNG files (or raw RGBA hex arrays) and write `host-capture.json`:

```jsonc
{
  "source": "host-webgl-capture",
  "hostVerified": true,
  "captureId": "<unique-host-capture-id>",
  "observedAt": "<ISO-8601 timestamp>",
  "rendererString": "<exact WEBGL_debug_renderer_info UNMASKED_RENDERER_WEBGL>",
  "referenceEchoCheck": {
    "checked": true,
    "matched": false,
    "method": "sha256 digest comparison against headless reference frames"
  },
  "performance": { "width": 1280, "height": 720, "fps": 60 },
  "frames": [
    {
      "frame": 239,
      "warmupFrames": 3,
      "sampleFrames": 15,
      "missedFrames": 0,
      "frameMs": [/* 18 measured presentation intervals */],
      "uniforms": {
        "enabled": { "uTypedParams0X": 0, "uOrderedFogActive": 1, "uLocalFogActive": 1, "uCinematicActive": 1, "fogDensity": 0 },
        "disabled": { "uTypedParams0X": 0, "uOrderedFogActive": 0, "uLocalFogActive": 0, "uCinematicActive": 0, "fogDensity": 0 }
      },
      "measurements": {},
      "enabled": {
        "source": "host-webgl-capture", "observedFromHost": true,
        "captureId": "cap-239-enabled", "pngPath": "239-enabled.png",
        "width": 1280, "height": 720, "drawCalls": 96
      },
      "disabled": {
        "source": "host-webgl-capture", "observedFromHost": true,
        "captureId": "cap-239-disabled", "pngPath": "239-disabled.png",
        "width": 1280, "height": 720, "drawCalls": 94
      }
    }
    // repeat for 240, 360, 816 with their beat measurements
  ]
}
```

6. Evaluate (either rerun detection with the same renderer observation, or pass
   the detected report via `--host`):

```bash
node scripts/host-parity/runner.mjs --out <evidence-dir> \
  --renderer-observation <renderer-observation.json> --capture <host-capture.json>
# or, using the saved detect.mjs report:
node scripts/host-parity/runner.mjs --out <evidence-dir> \
  --host <detected-host.json> --capture <host-capture.json>
```

The runner fails closed (`FAIL`, exit `1`) if any frame is missing, any source
is `reference`/`synthetic`/`headless`, `echoOfHeadlessReference` is true, any
pixel digest matches a supplied headless reference digest, draw calls exceed
`128`, p95 frame time exceeds `16.7 ms`, missed frames are non-zero, or any
pin/beat measurement is missing or out of range. `PASS` (exit `0`) is only
possible with measured host frames that satisfy every pin and threshold.
