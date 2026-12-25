/**
 * C-R12-3 (`lowpoly-modler-5pss.7.7`): version-pinned named-host parity profile.
 *
 * All pins are transcribed from published headless evidence:
 *   - docs/planning/2026-12-24-cinematics/evidence/7.4.md (I3 C-R12-3 table,
 *     static caps, foreground/haze pins, CPU cost table)
 *   - docs/planning/2026-12-24-cinematics/evidence/3.12.md (R12 CPU pins and
 *     rollback/presentation contract)
 *
 * This module is pure data plus small helpers. A pin or threshold here is a
 * *contract target*, never a measured host observation. No GPU or host pixel
 * claim is made until a real named host runs the probe.
 */

export const HOST_PARITY_ADAPTER_VERSION = 'modler-host-parity@1'
export const HOST_PARITY_SCHEMA_VERSION = 1
export const HOST_PARITY_BEAD = 'lowpoly-modler-5pss.7.7'
export const HOST_PARITY_CRITERION = 'C-R12-3'

export const EXIT_CODES = Object.freeze({
  PASS: 0,
  FAIL: 1,
  UNAVAILABLE: 2,
  ERROR: 3,
  USAGE: 4,
})

/** Sequence and differencing contract from 7.4.md / 3.12.md. */
export const SEQUENCE_CONTRACT = Object.freeze({
  clipId: 'cinematic-i0-flight',
  fps: 24,
  endFrame: 816,
  width: 1280,
  height: 720,
  cueDigest: '574383fe908c033a',
  dressRevision: 9,
  enabledLabel: 'i3-dressed-enabled',
  disabledLabel: 'i3-dressed-effects-disabled',
  disabledRecipe: Object.freeze([
    'set-presentation { orderedFog: null, localFogVolumes: null, seededParticles: null, contactAO: null, cinematicTone: null }',
    'patch-lamp { enabled: false }',
  ]),
  retainedOnDisable: Object.freeze([
    'parts', 'groups', 'materials', 'lights', 'propertyTracks', 'cameraCuts',
    'markers', 'cameraRigs',
  ]),
  pixelSource: 'host-webgl-capture',
})

/** Exact published headless C-R12-3 pins (7.4.md lines 87-97; 3.12.md). */
export const HEADLESS_PINS = Object.freeze([
  Object.freeze({
    frame: 239,
    beat: 'dark-pre-roll',
    enabledSpotIntensity: 0,
    enabledTypedUniformX: 0,
    disabledTypedUniformX: 0,
    uOrderedFogActiveEnabled: 1,
    uOrderedFogActiveDisabled: 0,
    uLocalFogActiveEnabled: 1,
    uLocalFogActiveDisabled: 0,
    uCinematicActiveEnabled: 1,
    uCinematicActiveDisabled: 0,
    cpuDiffusePlusSpecular: 0,
    fogDensity: 0,
    source: '7.4.md C-R12-3 headless pin; 3.12.md lamp contribution 0 before ignition',
  }),
  Object.freeze({
    frame: 240,
    beat: 'ignition-and-panel-relief',
    enabledSpotIntensity: 3,
    enabledTypedUniformX: 3,
    disabledTypedUniformX: 0,
    uOrderedFogActiveEnabled: 1,
    uOrderedFogActiveDisabled: 0,
    uLocalFogActiveEnabled: 1,
    uLocalFogActiveDisabled: 0,
    uCinematicActiveEnabled: 1,
    uCinematicActiveDisabled: 0,
    cpuDiffusePlusSpecular: 3.6877,
    fogDensity: 0.0000138504,
    source: '7.4.md C-R12-3 headless pin; 3.12.md flat vs angled relief > 1.5x',
  }),
  Object.freeze({
    frame: 360,
    beat: 'rib-termination-and-shaft-occlusion',
    enabledSpotIntensity: 3,
    enabledTypedUniformX: 3,
    disabledTypedUniformX: 0,
    uOrderedFogActiveEnabled: 1,
    uOrderedFogActiveDisabled: 0,
    uLocalFogActiveEnabled: 1,
    uLocalFogActiveDisabled: 0,
    uCinematicActiveEnabled: 1,
    uCinematicActiveDisabled: 0,
    cpuDiffusePlusSpecular: 3.6877,
    fogDensity: 0.0016759003,
    source: '7.4.md C-R12-3 headless pin; R08/R07 rib termination',
  }),
  Object.freeze({
    frame: 816,
    beat: 'silhouette-haze-and-amber-hold',
    enabledSpotIntensity: 3,
    enabledTypedUniformX: 3,
    disabledTypedUniformX: 0,
    uOrderedFogActiveEnabled: 1,
    uOrderedFogActiveDisabled: 0,
    uLocalFogActiveEnabled: 1,
    uLocalFogActiveDisabled: 0,
    uCinematicActiveEnabled: 1,
    uCinematicActiveDisabled: 0,
    cpuDiffusePlusSpecular: 3.6877,
    fogDensity: 0.005,
    source: '7.4.md C-R12-3 headless pin; 3.12.md steady amber hold',
  }),
])

export const PIN_FRAMES = Object.freeze(HEADLESS_PINS.map((p) => p.frame))

/**
 * Candidate host pixel-differencing thresholds. These are contract targets
 * derived from the published headless beats, not host-calibrated measurements;
 * the first real named-host run may calibrate them only by publishing a new
 * evidence revision with the host's exact renderer string and raw frames.
 * `changed` means any RGB channel differs by > 12/255 from the disabled frame.
 */
export const PIXEL_DIFF_THRESHOLDS = Object.freeze({
  239: Object.freeze({
    beat: 'dark-pre-roll',
    meanAbsDiff: Object.freeze({ min: 0, max: 0.02 }),
    changedPixelFraction: Object.freeze({ min: 0, max: 0.05 }),
    enabledMeanLumaMax: 0.08,
    rationale: 'Pre-ignition darkness: no flash or light leak; enabled/disabled may agree where tone is black.',
  }),
  240: Object.freeze({
    beat: 'ignition-and-panel-relief',
    meanAbsDiff: Object.freeze({ min: 0.015, max: 1 }),
    changedPixelFraction: Object.freeze({ min: 0.02, max: 1 }),
    reliefRatioMin: 1.2,
    rationale: 'Spot ignition at frame 240; same-albedo flat vs angled relief must exceed 1.2x (7.4.md pin 1.2231x).',
  }),
  360: Object.freeze({
    beat: 'rib-termination-and-shaft-occlusion',
    meanAbsDiff: Object.freeze({ min: 0.012, max: 1 }),
    changedPixelFraction: Object.freeze({ min: 0.015, max: 1 }),
    blockedShaftOcclusionRatioMax: 0.95,
    behindRibVisibilityMax: 0.35,
    stepFaceVisibilityMin: 0.8,
    rationale: 'Beam terminates at step-04 ribs; blocked/clear shaft ratio < 0.95 (7.4.md pin 0.9127).',
  }),
  816: Object.freeze({
    beat: 'silhouette-haze-and-amber-hold',
    meanAbsDiff: Object.freeze({ min: 0.02, max: 1 }),
    changedPixelFraction: Object.freeze({ min: 0.03, max: 1 }),
    foregroundCoverage: Object.freeze({ min: 0.0001, max: 0.65 }),
    transmittanceMin: 0.35,
    lumaToFogTintRatioMax: 0.85,
    amberStrength: 1,
    relayCount: 9,
    relayStrength: 1,
    rationale: 'Ordered haze keeps foreground silhouette (< 0.65 coverage, transmittance > 0.35, luma < 0.85x [118,118,112]); amber strip and nine relays at 1.',
  }),
})

/** Static, performance and sampling contract @ 1280x720. */
export const PERFORMANCE_CONTRACT = Object.freeze({
  width: 1280,
  height: 720,
  targetFps: 60,
  frameBudgetMs: 16.7,
  missedFrameThresholdMs: 25.05,
  maxDrawCalls: 128,
  maxMissedFrames: 0,
  maxFrameTimeP95Ms: 16.7,
  warmupFrames: 3,
  sampleFrames: 15,
  minFrameTimeSamples: 18,
  staticCaps: Object.freeze({
    parts: 130,
    textures: 2,
    fanTriangles: 2268,
    drawCalls: 128,
  }),
  source: '7.4.md I0 budget cap (draw calls 128, 16.7 ms @ 1280x720) and 3 warmup + 15 samples protocol',
})

/** Exact JS expression the live host must evaluate to observe its WebGL/GPU string. */
export const RENDERER_PROBE_EXPRESSION =
  `(() => { const c = document.querySelector('canvas'); const gl = c && (c.getContext('webgl2') || c.getContext('webgl')); if (!gl) return { status: 'UNAVAILABLE' }; const d = gl.getExtension('WEBGL_debug_renderer_info'); return { status: 'MEASURED', observedFromHost: true, context: gl instanceof WebGL2RenderingContext ? 'webgl2' : 'webgl', vendor: gl.getParameter(gl.VENDOR), renderer: gl.getParameter(gl.RENDERER), unmaskedVendor: d ? gl.getParameter(d.UNMASKED_VENDOR_WEBGL) : null, unmaskedRenderer: d ? gl.getParameter(d.UNMASKED_RENDERER_WEBGL) : null }; })()`

/** Exact MCP/tool and shell commands recorded verbatim in UNAVAILABLE evidence. */
export const HOST_DETECTION_COMMANDS = Object.freeze([
  'modler-mcp --profile compact (stdio JSON-RPC initialize + tools/call inspect_scene {query:{kind:"summary"}})',
  'src-tauri/target/debug/modler-mcp-diagnose --scene-status',
  'src-tauri/target/release/modler-mcp-diagnose --scene-status',
  'ps -Ao pid,comm,args (filter: Lowpoly Modler | lowpoly-modler)',
  'test -S /tmp/lowpoly-modler-<uid>/scene-v1.sock',
  'src-tauri/target/debug/lowpoly-modler --version',
  'src-tauri/target/release/lowpoly-modler --version',
  'node -p "JSON.stringify({node:process.version,platform:process.platform,arch:process.arch,osRelease:require(\'node:os\').release()})"',
  RENDERER_PROBE_EXPRESSION,
])

/** Host invocation that promotes C-R12-3 from UNAVAILABLE to measured. */
export const REQUIRED_HOST_INVOCATION = Object.freeze({
  prerequisite: 'Open the Lowpoly Modler desktop/WebGL host with the I3 dressed project (cue digest 574383fe908c033a, revision 9).',
  detect: 'node scripts/host-parity/detect.mjs --json --renderer-observation <renderer-observation.json>',
  capture: 'In the live host WebGL context, evaluate RENDERER_PROBE_EXPRESSION (save its JSON output as renderer-observation.json) and record enabled/disabled 1280x720 RGBA captures + DocumentScene uniform readbacks + draw calls + 3 warmup + 15 sequential frame intervals at frames 239, 240, 360, 816 into host-capture.json (schema in scripts/host-parity/README.md).',
  evaluate: 'node scripts/host-parity/runner.mjs --out <evidence-dir> --renderer-observation <renderer-observation.json> --capture <host-capture.json> (or pass --host <detected-host.json>)',
  test: 'npx vitest run scripts/host-parity',
})

export const PROMOTION_CRITERIA = Object.freeze([
  'Named host detected AVAILABLE by MCP inspect_scene summary + scene-status + observed binary version + live WebGL renderer/GPU string (exact strings recorded).',
  'Real measured host RGBA frames for both enabled and disabled variants at all four pins 239/240/360/816 at 1280x720, with observedFromHost=true and digests not matching any headless reference echo.',
  'DocumentScene uniform readback on the host matches published headless pins for spot intensity, uOrderedFogActive, uLocalFogActive, uCinematicActive and fogDensity at every pin frame.',
  'Enabled-vs-disabled pixel diffs satisfy each beat threshold (dark pre-roll no flash; 240 relief; 360 occlusion; 816 silhouette/haze + amber hold).',
  'Draw calls <= 128 and 60 Hz @ 720p frame time p95 <= 16.7 ms with 0 missed frames over 3 warmup + 15 measured samples per beat.',
  'Evidence written by runner.mjs with status PASS and exit code 0 on that exact named host; only then may I3/R12 cross-host quality and 16.7 ms claims be promoted.',
])
