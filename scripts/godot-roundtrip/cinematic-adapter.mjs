/**
 * D5 versioned Godot cinematic adapter (bead lowpoly-modler-5pss.6.5).
 *
 * Consumes the four portable sidecars produced by the landed D1–D4 planners:
 *   - D1 `cinematic/manifest.json`      (cinematic-delivery-plan / manifest)
 *   - D2 `cinematic/runtime-bake.json`  (runtime-sequence-bake-sidecar)
 *   - D3 `cinematic/shot-camera-light.json` (shot-camera-light-sidecar)
 *   - D4 `cinematic/prefab-family.json` (prefab-family-delivery-plan)
 *
 * Two surfaces:
 *   1. Pure, deterministic contract helpers (parse, event replay, camera-cut
 *      mapping, material/light reconstruction math, ordered fog coverage,
 *      sample comparison, retime) — unit-tested without a Godot install.
 *   2. A real Godot 4 probe runner: stages a clean synthetic fixture, imports
 *      it with `--headless --editor --import`, replays/seeks with the embedded
 *      GDScript adapter, reimports after a four-second retime, verifies
 *      prefab instance reuse, and compares actual engine samples to the
 *      native reference under the I0 tolerances.
 *
 * Missing/unusable Godot binary is reported as explicit UNAVAILABLE evidence
 * with the exact probe command; playback is never claimed without a probe.
 *
 * Run: node --import tsx scripts/godot-roundtrip/cinematic-adapter.mjs [--godot <path>] [--out <report.json>] [--keep]
 */

import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

export const ADAPTER_VERSION = 'godot-cinematic-adapter@1'
export const ADAPTER_CONTRACT_VERSION = 1
export const ADAPTER_GODOT_API = 'godot-4.x (SceneTree / Camera3D / Light3D / StandardMaterial3D)'
export const PROBE_MARKER = 'GODOT_CINEMATIC_JSON:'

export const EXPECTED_SIDECAR_CONTRACT = Object.freeze({
  d1: { schemaVersion: 1, kinds: ['cinematic-delivery-plan', 'cinematic-delivery-manifest'] },
  d2: { schemaVersion: 1, kinds: ['runtime-sequence-bake-sidecar', 'runtime-sequence-bake-plan'] },
  d3: { schemaVersion: 1, kinds: ['shot-camera-light-sidecar'] },
  d4: { schemaVersion: 1, kinds: ['prefab-family-delivery-plan'] },
})

/** I0 probe protocol tolerances plus D2 bake error bounds. */
export const CINEMATIC_TOLERANCES = Object.freeze({
  framingOutputPixels: 1,
  aimDegrees: 0.1,
  eventTimingOutputSamples: 0.5,
  positionMeters: 1e-4,
  angleDegrees: 0.1,
  scale: 1e-4,
  coneDegrees: 0.1,
  fovDegrees: 0.1,
  emission: 1e-4,
  opacity: 1e-4,
})

export const DEFAULT_OUTPUT_WIDTH = 640
export const DEFAULT_OUTPUT_HEIGHT = 360

const EPS = 1e-9

function isObj(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function num(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

function arr(v) {
  return Array.isArray(v) ? v : []
}

function vec3(v) {
  return Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === 'number' && Number.isFinite(n))
    ? [v[0], v[1], v[2]]
    : (isObj(v) && ['x', 'y', 'z'].every((k) => typeof v[k] === 'number' && Number.isFinite(v[k]))
      ? [v.x, v.y, v.z]
      : null)
}

function quat(v) {
  return isObj(v) && ['x', 'y', 'z', 'w'].every((k) => typeof v[k] === 'number' && Number.isFinite(v[k]))
    ? [v.x, v.y, v.z, v.w]
    : (Array.isArray(v) && v.length === 4 && v.every((n) => typeof n === 'number' && Number.isFinite(n)) ? [...v] : null)
}

function dist3(a, b) {
  if (!a || !b || a.length !== b.length || a.length === 0) return Infinity
  return Math.hypot(...a.map((v, i) => v - b[i]))
}

function dot4(a, b) {
  if (!a || !b) return 0
  // Quaternions are XYZW.
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3]
}

/** Shortest-arc angle between two unit quaternions, in degrees. */
export function quaternionAngleDegrees(a, b) {
  const qa = quat(a)
  const qb = quat(b)
  if (!qa || !qb) return Infinity
  const na = Math.hypot(...qa)
  const nb = Math.hypot(...qb)
  if (na < EPS || nb < EPS) return Infinity
  const d = Math.abs(dot4(qa, qb) / (na * nb))
  return (2 * Math.acos(Math.min(1, Math.max(0, d))) * 180) / Math.PI
}

/** Rotate local -Z by an XYZW quaternion (camera/light forward convention). */
export function forwardFromQuaternion(q) {
  const v = quat(q)
  if (!v) return null
  const [x, y, z, w] = v
  // q * (0,0,-1) * q^-1
  return [
    2 * (x * z - w * y),
    2 * (y * z + w * x),
    -(1 - 2 * (x * x + y * y)),
  ]
}

/** Angle between two direction vectors, in degrees. */
export function directionAngleDegrees(a, b) {
  if (!a || !b) return Infinity
  const na = Math.hypot(...a)
  const nb = Math.hypot(...b)
  if (na < EPS || nb < EPS) return Infinity
  const d = (a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) / (na * nb)
  return (Math.acos(Math.min(1, Math.max(-1, d))) * 180) / Math.PI
}

export function angleDegToRad(deg) {
  return (deg * Math.PI) / 180
}

export function radToAngleDeg(rad) {
  return (rad * 180) / Math.PI
}

/** Canonical frame-rate fraction as floating-point fps. */
export function outputFps(sidecars) {
  const rate = sidecars?.d3?.header?.conventions?.outputFrameRate
    ?? sidecars?.d2?.header?.conventions?.outputFrameRate
    ?? sidecars?.d1?.header?.conventions?.outputFrameRate
  if (!isObj(rate) || !num(rate.numerator) || !num(rate.denominator) || rate.denominator === 0) return null
  return rate.numerator / rate.denominator
}

/**
 * Validate and normalize the four D1–D4 sidecars. Strict: missing, wrong
 * kind, wrong schema version or mismatched source fingerprints produce
 * explicit errors and never a silent partial pass.
 */
export function parseCinematicSidecars(input) {
  const errors = []
  if (!isObj(input)) return { ok: false, errors: ['adapter input must be an object'], sidecars: null }
  const out = {}
  for (const key of ['d1', 'd2', 'd3', 'd4']) {
    const doc = input[key]
    const spec = EXPECTED_SIDECAR_CONTRACT[key]
    if (!isObj(doc)) {
      errors.push(`${key}: missing sidecar object`)
      continue
    }
    if (doc.schemaVersion !== spec.schemaVersion) {
      errors.push(`${key}: schemaVersion ${String(doc.schemaVersion)} != ${spec.schemaVersion}`)
    }
    if (!spec.kinds.includes(doc.kind)) {
      errors.push(`${key}: kind "${String(doc.kind)}" not in [${spec.kinds.join(', ')}]`)
    }
    out[key] = doc
  }
  if (errors.length > 0) return { ok: false, errors, sidecars: null }

  // Fingerprint pin check: D1/D2/D3/D4 must all derive from the same source.
  const fingerprints = {
    d1: out.d1.evidence?.sourceFingerprint ?? out.d1.header?.source?.fingerprint,
    d2: out.d2.evidence?.sourceFingerprint ?? out.d2.header?.source?.fingerprint,
    d3: out.d3.evidence?.sourceFingerprint ?? out.d3.header?.source?.fingerprint,
    d4: out.d4.evidence?.sourceFingerprint ?? out.d4.header?.source?.fingerprint,
  }
  const present = Object.entries(fingerprints).filter(([, v]) => typeof v === 'string' && v.length > 0)
  const distinct = [...new Set(present.map(([, v]) => v))]
  if (distinct.length > 1) {
    errors.push(`source fingerprint mismatch across sidecars: ${JSON.stringify(fingerprints)}`)
  }
  if (present.length === 0) errors.push('no source fingerprint found in D1–D4 sidecars')
  if (out.d3.header?.d1PlanFingerprint && out.d3.header.d1PlanFingerprint !== out.d1.evidence?.planFingerprint) {
    errors.push('D3 d1PlanFingerprint does not match D1 planFingerprint')
  }
  if (out.d3.header?.d2PlanFingerprint && out.d3.header.d2PlanFingerprint !== out.d2.evidence?.planFingerprint) {
    errors.push('D3 d2PlanFingerprint does not match D2 planFingerprint')
  }
  // Required D3/D4 geometry data.
  if (!Array.isArray(out.d2.events)) errors.push('D2 events must be an array')
  if (!Array.isArray(out.d2.cuts)) errors.push('D2 cuts must be an array')
  if (!Array.isArray(out.d3.cameras)) errors.push('D3 cameras must be an array')
  if (!Array.isArray(out.d3.lights)) errors.push('D3 lights must be an array')
  if (!Array.isArray(out.d3.materials)) errors.push('D3 materials must be an array')
  if (!Array.isArray(out.d3.atmosphere)) errors.push('D3 atmosphere must be an array')
  if (!Array.isArray(out.d4.instances)) errors.push('D4 instances must be an array')
  if (errors.length > 0) return { ok: false, errors, sidecars: null }

  const events = [...out.d2.events].sort((a, b) =>
    a.outputFrame - b.outputFrame ||
    (a.boundaryOrder ?? 0) - (b.boundaryOrder ?? 0) ||
    String(a.eventId).localeCompare(String(b.eventId)),
  )
  const cuts = [...out.d2.cuts].sort((a, b) =>
    a.outputFrame - b.outputFrame || String(a.cutId).localeCompare(String(b.cutId)),
  )
  const supportedLights = out.d3.lights.filter((l) => l.status === 'exact' || l.status === 'baked' || l.status === 'sidecar')
  const areaLights = arr(out.d3.unsupportedLights).filter((l) => l.kind === 'rectangular')
  if (areaLights.some((l) => l.downgradedToPoint !== false)) {
    errors.push('area light silently downgraded to point (downgradedToPoint !== false)')
  }
  if (errors.length > 0) return { ok: false, errors, sidecars: null }

  return {
    ok: true,
    errors: [],
    sidecars: out,
    normalized: {
      sourceFingerprint: distinct[0],
      events,
      cuts,
      cameraSpans: arr(out.d3.cameraSelection?.spans),
      lensKeys: arr(out.d3.lens?.keys),
      cameras: out.d3.cameras,
      orthographicCameras: arr(out.d3.orthographicCameras),
      lights: supportedLights,
      unsupportedLights: arr(out.d3.unsupportedLights),
      materials: out.d3.materials,
      atmosphere: out.d3.atmosphere,
      nativeOnlyLighting: arr(out.d3.nativeOnlyLighting),
      instances: out.d4.instances,
      families: out.d4.families,
      tracks: arr(out.d2.clips?.[0]?.tracks),
      cameraTracks: arr(out.d2.clips?.[0]?.cameraTracks),
      sampleFrames: arr(out.d2.clips?.[0]?.sampleFrames),
      endFrame: out.d1.sequence?.duration?.outputFrame ?? out.d2.sequence?.duration?.outputFrame ?? null,
      outputFrameRate: outputFps({ d1: out.d1, d2: out.d2, d3: out.d3 }),
    },
  }
}

/**
 * Half-open event ownership [outputFrame, spanEndOutputFrameExclusive);
 * terminal hold owner is emitted once at endFrame. Matches D2 replay order.
 */
export function eventsAtOutputFrame(events, outputFrame) {
  const hits = arr(events).filter((ev) => {
    if (ev.terminalHoldOwner === true) return ev.outputFrame === outputFrame
    const start = num(ev.outputFrame)
    const end = num(ev.spanEndOutputFrameExclusive)
    return start !== null && end !== null && outputFrame >= start && outputFrame < end
  })
  hits.sort((a, b) =>
    (a.boundaryOrder ?? 0) - (b.boundaryOrder ?? 0) ||
    String(a.eventId).localeCompare(String(b.eventId)),
  )
  return hits
}

/** Deterministic event replay log over a sorted set of output sample frames. */
export function replayEvents(events, sampleFrames) {
  const frames = [...new Set(arr(sampleFrames).map(num).filter((n) => n !== null))].sort((a, b) => a - b)
  return frames.map((outputFrame) => ({
    outputFrame,
    cueIds: eventsAtOutputFrame(events, outputFrame).map((e) => e.eventId),
    terminalHoldOwners: eventsAtOutputFrame(events, outputFrame)
      .filter((e) => e.terminalHoldOwner === true)
      .map((e) => e.eventId),
  }))
}

/** Resolve the active half-open camera cut span at an output frame. */
export function mapCameraCut(cuts, outputFrame) {
  const spans = [...arr(cuts)].sort((a, b) => a.outputFrame - b.outputFrame)
  for (const span of spans) {
    const start = num(span.outputFrame)
    const end = num(span.spanEndOutputFrameExclusive)
    if (start === null || outputFrame < start) break
    if (end === null ? outputFrame >= start : outputFrame < end) {
      return {
        cutId: span.cutId,
        cameraId: span.cameraId,
        projection: span.projection ?? null,
        startOutputFrame: start,
        endOutputFrameExclusive: end,
      }
    }
  }
  return null
}

/** Exact or nearest-preceding key on a D2/D3 track at `outputFrame`. */
export function keyAtOutputFrame(keys, outputFrame) {
  const sorted = [...arr(keys)].sort((a, b) => a.outputFrame - b.outputFrame)
  let best = null
  for (const k of sorted) {
    if (k.outputFrame <= outputFrame) best = k
    else break
  }
  return best ?? sorted[0] ?? null
}

/**
 * Material reconstruction math for Godot StandardMaterial3D.
 * D3 linear-rgb emission is `emissive * emissiveStrength`; Godot material
 * stores `emission` as linear Color and `emission_energy_multiplier = 1`.
 * Alpha-blend when opacity < 1, opaque otherwise (no silent blend change).
 */
export function reconstructMaterial(behavior, key) {
  const emission = Array.isArray(key?.emission) && key.emission.length === 3
    ? key.emission.map((v) => Number(v))
    : [0, 0, 0]
  const opacity = num(key?.opacity) ?? 1
  const tint = vec3(key?.tint) ?? [1, 1, 1]
  const emissionEnabled = emission.some((v) => Math.abs(v) > EPS)
  return {
    sourceId: behavior?.sourceId ?? null,
    emission,
    emissiveStrength: num(key?.emissiveStrength) ?? 1,
    albedo: [tint[0], tint[1], tint[2], opacity],
    alpha: opacity,
    opacity,
    emissionEnabled,
    emissionEnergyMultiplier: 1,
    transparency: opacity < 1 - EPS ? 'TRANSPARENCY_ALPHA' : 'TRANSPARENCY_DISABLED',
    colorSpace: behavior?.colorSpace ?? 'linear-rgb',
    blending: behavior?.blending ?? (opacity < 1 - EPS ? 'alpha-blend' : 'opaque'),
    fogOrdering: behavior?.fogOrdering ?? null,
    glowResponse: behavior?.glowResponse ?? null,
  }
}

/**
 * Supported punctual light reconstruction.
 *
 * Measured Godot 4.7.2 API fact: `SpotLight3D.spot_angle` is in DEGREES,
 * while D3 records cone half-angles in degrees and target radians. The
 * adapter consumes `innerConeAngleTarget`/`outerConeAngleTarget` (radians)
 * and converts to Godot degrees, recording the calibration status.
 * `light_energy` uses candidate K_intensity = 1 (unverified calibration).
 */
export function reconstructLight(lightNode, key, options = {}) {
  const kIntensity = num(options.kIntensity) ?? 1
  const kind = lightNode?.kind
  const godotClass = kind === 'spot' ? 'SpotLight3D'
    : kind === 'point' ? 'OmniLight3D'
      : kind === 'directional' ? 'DirectionalLight3D'
        : null
  if (!godotClass) return { ok: false, reason: `unsupported light kind "${String(kind)}"` }
  const targetConeUnit = lightNode?.conversion?.targetConeAngleUnit ?? 'radians'
  const innerRad = num(key?.innerConeAngleTarget)
  const outerRad = num(key?.outerConeAngleTarget)
  const innerDeg = innerRad !== null ? radToAngleDeg(innerRad) : num(key?.innerConeAngleDegrees)
  const outerDeg = outerRad !== null
    ? radToAngleDeg(outerRad)
    : (targetConeUnit === 'radians' && num(key?.outerConeAngleDegrees) !== null
      ? num(key.outerConeAngleDegrees)
      : num(key?.outerConeAngleDegrees))
  const color = vec3(key?.colorLinear) ?? [1, 1, 1]
  return {
    ok: true,
    sourceId: lightNode?.sourceId ?? null,
    godotClass,
    position: vec3(key?.position) ?? [0, 0, 0],
    rotation: quat(key?.rotation) ?? [0, 0, 0, 1],
    forward: vec3(key?.forward) ?? forwardFromQuaternion(key?.rotation),
    energy: (num(key?.intensity) ?? 0) * kIntensity,
    range: num(key?.range),
    colorLinear: color,
    spotAngleDegrees: kind === 'spot' ? outerDeg : null,
    spotInnerDegrees: kind === 'spot' ? innerDeg : null,
    spotAttenuation: kind === 'spot' && innerDeg !== null && outerDeg !== null && outerDeg > innerDeg
      ? 1 - innerDeg / outerDeg
      : null,
    visible: key?.enabled !== false,
    calibrationStatus: lightNode?.conversion?.calibrationStatus ?? 'unverified',
    intensityUnit: lightNode?.conversion?.intensityTargetUnit ?? 'engine Light3D energy (renderer-relative)',
  }
}

/** Ordered fog/atmosphere coverage parameters in D3 sidecar order. */
export function orderedFogParameters(atmosphere) {
  return arr(atmosphere).map((entry, index) => ({
    order: index,
    feature: entry.feature,
    sourceId: entry.sourceId,
    destination: entry.destination,
    status: entry.status,
    authored: entry.authored ?? null,
    reconstruction: entry.reconstruction ?? null,
  }))
}

function deviation(kind, key, expected, actual, error, tolerance) {
  return { kind, key, expected, actual, error, tolerance, pass: error <= tolerance + EPS }
}

/**
 * Compare engine samples against the native sidecar reference.
 * Enforces I0 tolerances: 1 output px framing, 0.1° aim, half output sample
 * event timing, plus D2 transform budgets and cone/material sample values.
 * All deviations are recorded (including passing ones) for the report.
 */
export function compareCinematicSamples(reference, engine, tolerances = CINEMATIC_TOLERANCES) {
  const deviations = []
  const refEvents = arr(reference?.events)
  const engEvents = arr(engine?.events)
  const refByFrame = new Map(refEvents.map((e) => [e.outputFrame, e]))
  const engByFrame = new Map(engEvents.map((e) => [e.outputFrame, e]))
  const frameSet = [...new Set([...refByFrame.keys(), ...engByFrame.keys()])].sort((a, b) => a - b)
  for (const frame of frameSet) {
    const r = refByFrame.get(frame)
    const e = engByFrame.get(frame)
    const rc = r?.cueIds ?? []
    const ec = e?.cueIds ?? []
    const orderOk = rc.length === ec.length && rc.every((id, i) => id === ec[i])
    // Event timing/order deviation measured in output samples (0 = exact,
    // 0.5 = within half an output sample, > 0.5 = mismatch).
    const timingError = orderOk ? 0 : 1
    deviations.push(deviation('event-timing', `frame:${frame}:cues`, rc, ec, timingError, tolerances.eventTimingOutputSamples))
  }

  // Event schedule parity: every emitted cue's outputFrame must agree exactly
  // (half an output sample quantized at integer output frames = exact frame).
  const refCueFrames = new Map()
  for (const ev of arr(reference?.sidecarEvents ?? reference?.events)) {
    if (typeof ev.eventId === 'string' && num(ev.outputFrame) !== null) refCueFrames.set(ev.eventId, ev.outputFrame)
  }
  const engCueFrames = new Map()
  for (const ev of arr(engine?.eventLog)) {
    if (typeof ev.eventId !== 'string' || num(ev.outputFrame) === null) continue
    const prev = engCueFrames.get(ev.eventId)
    if (prev === undefined || ev.outputFrame < prev) engCueFrames.set(ev.eventId, ev.outputFrame)
  }
  for (const [eventId, frame] of refCueFrames) {
    const got = engCueFrames.get(eventId)
    const err = got === undefined ? Infinity : Math.abs(got - frame)
    deviations.push(deviation('event-timing', eventId, frame, got ?? null, err, tolerances.eventTimingOutputSamples))
  }

  for (const sample of arr(engine?.samples)) {
    const ref = arr(reference?.samples).find((s) => s.outputFrame === sample.outputFrame)
    if (!ref) {
      deviations.push(deviation('sample', `frame:${sample.outputFrame}`, 'scheduled', 'unexpected', 1, 0))
      continue
    }
    const tag = `frame:${sample.outputFrame}`
    // Camera cut selection.
    deviations.push(deviation(
      'camera-cut', tag, ref.cutId ?? null, sample.cutId ?? null,
      ref.cutId === sample.cutId ? 0 : 1, 0,
    ))
    // Framing: projected aim point in output pixels.
    const framingErr = ref.framingPx && sample.framingPx
      ? dist3(ref.framingPx, sample.framingPx)
      : (ref.framingPx || sample.framingPx ? Infinity : 0)
    deviations.push(deviation('framing-px', tag, ref.framingPx ?? null, sample.framingPx ?? null, framingErr, tolerances.framingOutputPixels))
    // Aim: angle between Godot camera -Z and native forward (0.1°).
    const aimErr = directionAngleDegrees(ref.forward, sample.forward)
    deviations.push(deviation('aim-degrees', tag, ref.forward ?? null, sample.forward ?? null, aimErr, tolerances.aimDegrees))
    // Camera/light transforms (metres, quaternion shortest arc, scale).
    if (ref.position && sample.position) {
      deviations.push(deviation('position-m', tag, ref.position, sample.position, dist3(ref.position, sample.position), tolerances.positionMeters))
    }
    if (ref.rotation && sample.rotation) {
      deviations.push(deviation('rotation-degrees', tag, ref.rotation, sample.rotation, quaternionAngleDegrees(ref.rotation, sample.rotation), tolerances.angleDegrees))
    }
    if (ref.scale && sample.scale) {
      const err = Math.max(...[0, 1, 2].map((i) => Math.abs(ref.scale[i] - sample.scale[i])))
      deviations.push(deviation('scale', tag, ref.scale, sample.scale, err, tolerances.scale))
    }
    if (num(ref.fov) !== null && num(sample.fov) !== null) {
      deviations.push(deviation('fov-degrees', tag, ref.fov, sample.fov, Math.abs(ref.fov - sample.fov), tolerances.fovDegrees))
    }
    // Spot cone half-angle (degrees) and range (metres).
    for (const key of Object.keys(ref.lights ?? {})) {
      const lref = ref.lights[key]
      const leng = sample.lights?.[key]
      if (!leng) {
        deviations.push(deviation('light', `${tag}:${key}`, lref, null, Infinity, 0))
        continue
      }
      if (num(lref.spotAngleDegrees) !== null || num(leng.spotAngleDegrees) !== null) {
        const err = num(lref.spotAngleDegrees) === null || num(leng.spotAngleDegrees) === null
          ? Infinity
          : Math.abs(lref.spotAngleDegrees - leng.spotAngleDegrees)
        deviations.push(deviation('cone-degrees', `${tag}:${key}`, lref.spotAngleDegrees, leng.spotAngleDegrees, err, tolerances.coneDegrees))
      }
      if (num(lref.range) !== null || num(leng.range) !== null) {
        const err = num(lref.range) === null || num(leng.range) === null
          ? Infinity
          : Math.abs(lref.range - leng.range)
        deviations.push(deviation('light-range-m', `${tag}:${key}`, lref.range, leng.range, err, tolerances.positionMeters))
      }
      if (num(lref.energy) !== null) {
        deviations.push(deviation('light-energy', `${tag}:${key}`, lref.energy, leng.energy, Math.abs(lref.energy - leng.energy), tolerances.emission))
      }
      const aimErrL = directionAngleDegrees(lref.forward, leng.forward)
      deviations.push(deviation('light-aim-degrees', `${tag}:${key}`, lref.forward, leng.forward, aimErrL, tolerances.aimDegrees))
    }
    // Material sampled emission + opacity.
    for (const key of Object.keys(ref.materials ?? {})) {
      const mref = ref.materials[key]
      const meng = sample.materials?.[key]
      if (!meng) {
        deviations.push(deviation('material', `${tag}:${key}`, mref, null, Infinity, 0))
        continue
      }
      const emErr = Math.max(...[0, 1, 2].map((i) => Math.abs(mref.emission[i] - meng.emission[i])))
      deviations.push(deviation('material-emission', `${tag}:${key}`, mref.emission, meng.emission, emErr, tolerances.emission))
      const opErr = Math.abs(mref.opacity - meng.opacity)
      deviations.push(deviation('material-opacity', `${tag}:${key}`, mref.opacity, meng.opacity, opErr, tolerances.opacity))
      deviations.push(deviation(
        'material-transparency', `${tag}:${key}`, mref.transparency, meng.transparency,
        mref.transparency === meng.transparency ? 0 : 1, 0,
      ))
    }
  }

  const failures = deviations.filter((d) => !d.pass)
  const byKind = {}
  for (const d of deviations) {
    const entry = (byKind[d.kind] ??= { checked: 0, failed: 0, maxError: 0 })
    entry.checked += 1
    if (!d.pass) entry.failed += 1
    if (Number.isFinite(d.error)) entry.maxError = Math.max(entry.maxError, d.error)
  }
  return {
    pass: failures.length === 0,
    failures,
    deviations,
    metrics: byKind,
  }
}

/** Retime portable sidecars by `seconds` at `fps` (four-second probe retime). */
export function retimeSidecarsBySeconds(sidecars, seconds = 4, fps = 24) {
  const shiftFrames = Math.round(seconds * fps)
  const shiftSeconds = shiftFrames / fps
  if (!Number.isInteger(shiftFrames) || shiftFrames <= 0) {
    throw new Error(`retime requires a positive frame-aligned seconds value at ${fps} fps`)
  }
  const shiftTime = (p) => isObj(p) ? {
    ...p,
    sourceFrame: num(p.sourceFrame) + shiftFrames,
    sourceSeconds: (num(p.sourceSeconds) ?? 0) + shiftSeconds,
    outputFrame: num(p.outputFrame) + shiftFrames,
    outputSeconds: (num(p.outputSeconds) ?? 0) + shiftSeconds,
  } : p
  const shiftKeys = (keys) => arr(keys).map((k) => ({
    ...k,
    sourceFrame: num(k.sourceFrame) + shiftFrames,
    outputFrame: num(k.outputFrame) + shiftFrames,
    sourceSeconds: (num(k.sourceSeconds) ?? 0) + shiftSeconds,
    outputSeconds: (num(k.outputSeconds) ?? 0) + shiftSeconds,
  }))
  // Frame 0 keys/markers/cuts are held at frame 0 (insert a 4s lead-in), all
  // later frames move by +shiftFrames. Half-open spans end at end + shiftFrames.
  const shiftFrame = (f) => (num(f) === 0 ? 0 : num(f) + shiftFrames)
  const shiftSecondsVal = (s) => (num(s) === 0 ? 0 : num(s) + shiftSeconds)

  const d1 = structuredClone(sidecars.d1)
  if (d1.sequence) {
    d1.sequence.endFrame += shiftFrames
    d1.sequence.duration = shiftTime(d1.sequence.duration)
  }
  d1.events = arr(d1.events).map((e) => ({
    ...e,
    time: shiftTime(e.time),
    spanEndFrameExclusive: shiftFrame(e.spanEndFrameExclusive),
    sourceId: e.sourceId,
  }))
  d1.cuts = arr(d1.cuts).map((c) => ({ ...c, time: shiftTime(c.time) }))

  const d2 = structuredClone(sidecars.d2)
  if (d2.sequence) {
    d2.sequence.endFrame += shiftFrames
    d2.sequence.duration = shiftTime(d2.sequence.duration)
  }
  d2.clips = arr(d2.clips).map((clip) => ({
    ...clip,
    sourceEndFrame: clip.sourceEndFrame + shiftFrames,
    duration: shiftTime(clip.duration),
    sampleFrames: arr(clip.sampleFrames).map(shiftFrame),
    forcedFrames: arr(clip.forcedFrames).map(shiftFrame),
    tracks: arr(clip.tracks).map((t) => ({ ...t, keys: shiftKeys(t.keys) })),
    cameraTracks: arr(clip.cameraTracks).map((t) => ({ ...t, keys: shiftKeys(t.keys) })),
    lensKeys: shiftKeys(clip.lensKeys),
  }))
  d2.events = arr(d2.events).map((e) => ({
    ...e,
    time: shiftTime(e.time),
    spanEndFrameExclusive: shiftFrame(e.spanEndFrameExclusive),
    spanEndSourceFrameExclusive: shiftFrame(e.spanEndSourceFrameExclusive),
    outputFrame: num(e.outputFrame) === 0 ? 0 : num(e.outputFrame) + shiftFrames,
    outputSeconds: shiftSecondsVal(e.outputSeconds),
    spanEndOutputFrameExclusive: shiftFrame(e.spanEndOutputFrameExclusive),
    cutFrame: shiftFrame(e.cutFrame),
    cutStartOutputFrame: shiftFrame(e.cutStartOutputFrame),
    cutEndOutputFrameExclusive: shiftFrame(e.cutEndOutputFrameExclusive),
  }))
  d2.cuts = arr(d2.cuts).map((c) => ({
    ...c,
    time: shiftTime(c.time),
    sourceFrame: shiftFrame(c.sourceFrame),
    spanEndSourceFrameExclusive: shiftFrame(c.spanEndSourceFrameExclusive),
    outputFrame: num(c.outputFrame) === 0 ? 0 : num(c.outputFrame) + shiftFrames,
    spanEndOutputFrameExclusive: shiftFrame(c.spanEndOutputFrameExclusive),
    ownedEventIds: arr(c.ownedEventIds),
  }))

  const d3 = structuredClone(sidecars.d3)
  if (d3.sequence) {
    d3.sequence.endFrame += shiftFrames
    d3.sequence.duration = shiftTime(d3.sequence.duration)
  }
  d3.cameras = arr(d3.cameras).map((c) => ({
    ...c,
    keys: shiftKeys(c.keys),
    focusKeys: shiftKeys(c.focusKeys),
    lensKeys: shiftKeys(c.lensKeys),
  }))
  d3.orthographicCameras = arr(d3.orthographicCameras).map((c) => ({
    ...c,
    keys: shiftKeys(c.keys),
    lensKeys: shiftKeys(c.lensKeys),
  }))
  d3.cuts = arr(d3.cuts).map((c) => ({
    ...c,
    sourceFrame: shiftFrame(c.sourceFrame),
    spanEndSourceFrameExclusive: shiftFrame(c.spanEndSourceFrameExclusive),
    outputFrame: num(c.outputFrame) === 0 ? 0 : num(c.outputFrame) + shiftFrames,
    spanEndOutputFrameExclusive: shiftFrame(c.spanEndOutputFrameExclusive),
    time: shiftTime(c.time),
  }))
  d3.cameraSelection = {
    ...d3.cameraSelection,
    spans: arr(d3.cameraSelection?.spans).map((c) => ({
      ...c,
      sourceFrame: shiftFrame(c.sourceFrame),
      spanEndSourceFrameExclusive: shiftFrame(c.spanEndSourceFrameExclusive),
      outputFrame: num(c.outputFrame) === 0 ? 0 : num(c.outputFrame) + shiftFrames,
      spanEndOutputFrameExclusive: shiftFrame(c.spanEndOutputFrameExclusive),
      time: shiftTime(c.time),
    })),
  }
  d3.lens = { ...d3.lens, keys: shiftKeys(d3.lens?.keys) }
  d3.lights = arr(d3.lights).map((l) => ({ ...l, keys: shiftKeys(l.keys) }))
  d3.materials = arr(d3.materials).map((m) => ({ ...m, keys: shiftKeys(m.keys) }))

  return { d1, d2, d3, d4: structuredClone(sidecars.d4), shiftFrames, shiftSeconds }
}

/** Parse the structured report marker emitted by the GDScript probe. */
export function parseGodotCinematicReport(stdout) {
  let found = null
  for (const line of String(stdout ?? '').split(/\r?\n/u)) {
    const i = line.indexOf(PROBE_MARKER)
    if (i !== -1) found = line.slice(i + PROBE_MARKER.length).trim()
  }
  if (!found) return null
  try {
    const p = JSON.parse(found)
    return isObj(p) ? p : null
  } catch {
    return null
  }
}

/** Exact host probe commands and resolved version (never guessed). */
export function discoverGodotHost({ flag = null, envBin = null, platform = 'darwin', pathExists, commandExists, runCommand }) {
  const candidates = []
  if (flag !== null && flag !== '') candidates.push({ source: 'flag', binary: flag })
  if (envBin !== null && envBin !== '') candidates.push({ source: 'GODOT_BIN', binary: envBin })
  if (platform === 'darwin') {
    const bundled = '/Applications/Godot.app/Contents/MacOS/Godot'
    if (pathExists(bundled)) candidates.push({ source: 'macos-app-bundle', binary: bundled })
  }
  if (commandExists('godot')) candidates.push({ source: 'PATH:godot', binary: 'godot' })
  if (commandExists('godot4')) candidates.push({ source: 'PATH:godot4', binary: 'godot4' })

  const attempted = []
  for (const candidate of candidates) {
    const command = `${candidate.binary} --version`
    const res = runCommand(candidate.binary, ['--version'])
    const stdout = String(res.stdout ?? '').trim()
    const stderr = String(res.stderr ?? '').trim()
    attempted.push({ source: candidate.source, binary: candidate.binary, command, status: res.status, stdout, stderr })
    if (res.status === 0 && stdout !== '') {
      return {
        available: true,
        status: 'AVAILABLE',
        binary: candidate.binary,
        source: candidate.source,
        versionCommand: command,
        editorVersion: stdout.split(/\r?\n/u)[0].trim(),
        importerVersion: stdout.split(/\r?\n/u)[0].trim(),
        attempted,
      }
    }
  }
  return {
    available: false,
    status: 'UNAVAILABLE',
    binary: null,
    versionCommand: 'godot --version (also /Applications/Godot.app/Contents/MacOS/Godot --version, $GODOT_BIN, godot4 --version)',
    editorVersion: null,
    importerVersion: null,
    attempted,
  }
}

export function createSystemRunner() {
  return (bin, args, options = {}) => {
    const result = spawnSync(bin, args, {
      cwd: options.cwd,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      timeout: options.timeout ?? 120000,
    })
    if (result.error != null) {
      return { status: null, stdout: '', stderr: String(result.error.message ?? result.error) }
    }
    return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
  }
}

// ---------------------------------------------------------------------------
// Embedded GDScript adapter + probe (written into the staged Godot project so
// this bead owns only cinematic-adapter.mjs / .test.mjs / evidence/6.5.md).
// ---------------------------------------------------------------------------

export const GODOT_ADAPTER_GD = `extends RefCounted
## D5 versioned Godot cinematic adapter (godot-cinematic-adapter@1).
## Consumes the D1-D4 portable sidecars from res://cinematic/ and reconstructs
## camera cuts, punctual lights, sampled material emissive/opacity and ordered
## fog coverage parameters in Godot 4.x. Runtime logic stays in the game.

const ADAPTER_VERSION := "godot-cinematic-adapter@1"
const CONTRACT_VERSION := 1
const EXPECTED := {
	"d1": {"schema": 1, "kinds": ["cinematic-delivery-plan", "cinematic-delivery-manifest"]},
	"d2": {"schema": 1, "kinds": ["runtime-sequence-bake-sidecar", "runtime-sequence-bake-plan"]},
	"d3": {"schema": 1, "kinds": ["shot-camera-light-sidecar"]},
	"d4": {"schema": 1, "kinds": ["prefab-family-delivery-plan"]}
}

static func load_json(path: String):
	var f := FileAccess.open(path, FileAccess.READ)
	if f == null:
		return null
	return JSON.parse_string(f.get_as_text())

static func load_sidecars() -> Dictionary:
	var files := {
		"d1": "res://cinematic/manifest.json",
		"d2": "res://cinematic/runtime-bake.json",
		"d3": "res://cinematic/shot-camera-light.json",
		"d4": "res://cinematic/prefab-family.json"
	}
	var out := {}
	var errors: Array = []
	for key in files:
		var doc = load_json(String(files[key]))
		if typeof(doc) != TYPE_DICTIONARY:
			errors.append(key + ": missing or unparseable " + String(files[key]))
			continue
		var spec: Dictionary = EXPECTED[key]
		if int(doc.get("schemaVersion", -1)) != int(spec["schema"]):
			errors.append(key + ": schemaVersion mismatch")
		if not (spec["kinds"] as Array).has(String(doc.get("kind", ""))):
			errors.append(key + ": kind mismatch")
		out[key] = doc
	return {"ok": errors.is_empty(), "errors": errors, "sidecars": out}

static func output_fps(sidecars: Dictionary) -> float:
	var conv: Dictionary = sidecars["d3"].get("header", {}).get("conventions", {})
	var rate: Dictionary = conv.get("outputFrameRate", {})
	if rate.is_empty():
		rate = sidecars["d2"].get("header", {}).get("conventions", {}).get("outputFrameRate", {})
	var num_v := float(rate.get("numerator", 24))
	var den_v := float(rate.get("denominator", 1))
	return num_v / maxf(den_v, 0.000001)

static func keys_for(keys: Array, output_frame: int) -> Dictionary:
	var best: Dictionary = {}
	for kv in keys:
		if int(kv.get("outputFrame", -1)) <= output_frame:
			best = kv
		else:
			break
	if best.is_empty() and not keys.is_empty():
		best = keys[0]
	return best

static func active_cut(cuts: Array, output_frame: int) -> Dictionary:
	var sorted: Array = cuts.duplicate()
	sorted.sort_custom(func(a, b): return int(a.get("outputFrame", 0)) < int(b.get("outputFrame", 0)))
	for c in sorted:
		var start := int(c.get("outputFrame", 0))
		var end_v = c.get("spanEndOutputFrameExclusive", null)
		var end := int(end_v) if end_v != null else 2147483647
		if output_frame >= start and output_frame < end:
			return c
	return {}

static func events_at(events: Array, output_frame: int) -> Array:
	var hits: Array = []
	for ev in events:
		if bool(ev.get("terminalHoldOwner", false)):
			if int(ev.get("outputFrame", -1)) == output_frame:
				hits.append(ev)
			continue
		var start := int(ev.get("outputFrame", 0))
		var end := int(ev.get("spanEndOutputFrameExclusive", start + 1))
		if output_frame >= start and output_frame < end:
			hits.append(ev)
	hits.sort_custom(func(a, b):
		var oa := int(a.get("boundaryOrder", 0))
		var ob := int(b.get("boundaryOrder", 0))
		if oa != ob:
			return oa < ob
		return String(a.get("eventId", "")) < String(b.get("eventId", ""))
	)
	var ids: Array = []
	for ev in hits:
		ids.append(String(ev.get("eventId", "")))
	return ids

## Sidecar Vec3/Quaternion may be JSON objects ({x,y,z[,w]}) or arrays.
static func vec3_from(v, fallback := Vector3.ZERO) -> Vector3:
	if typeof(v) == TYPE_DICTIONARY:
		return Vector3(float(v.get("x", fallback.x)), float(v.get("y", fallback.y)), float(v.get("z", fallback.z)))
	if typeof(v) == TYPE_ARRAY and (v as Array).size() >= 3:
		return Vector3(float(v[0]), float(v[1]), float(v[2]))
	return fallback

static func quat_from(v) -> Quaternion:
	if typeof(v) == TYPE_DICTIONARY:
		return Quaternion(float(v.get("x", 0.0)), float(v.get("y", 0.0)), float(v.get("z", 0.0)), float(v.get("w", 1.0)))
	if typeof(v) == TYPE_ARRAY and (v as Array).size() >= 4:
		return Quaternion(float(v[0]), float(v[1]), float(v[2]), float(v[3]))
	return Quaternion(0.0, 0.0, 0.0, 1.0)

static func vec3_to(v: Vector3) -> Array:
	return [v.x, v.y, v.z]

static func quat_to(q: Quaternion) -> Array:
	return [q.x, q.y, q.z, q.w]

static func xform_from_key(key: Dictionary) -> Transform3D:
	var p := vec3_from(key.get("position", null))
	var q := quat_from(key.get("rotation", null))
	var s := vec3_from(key.get("scale", null), Vector3.ONE)
	var basis := Basis(q)
	basis = basis.scaled(s)
	return Transform3D(basis, p)

static func reconstruct_camera(cam: Camera3D, pose_key: Dictionary, lens_key: Dictionary, viewport: Vector2i) -> void:
	cam.global_transform = xform_from_key(pose_key)
	var projection := String(lens_key.get("projection", "perspective"))
	cam.projection = Camera3D.PROJECTION_ORTHOGONAL if projection == "orthographic" else Camera3D.PROJECTION_PERSPECTIVE
	var fov_v = lens_key.get("fovDegrees", null)
	var ortho_v = lens_key.get("orthoHeight", null)
	if fov_v != null:
		cam.fov = float(fov_v)
	if ortho_v != null and cam.projection == Camera3D.PROJECTION_ORTHOGONAL:
		cam.size = float(ortho_v)
	var shift = lens_key.get("shift", null)
	if shift != null:
		cam.h_offset = float(shift.get("x", 0.0)) * float(viewport.x)
		cam.v_offset = float(shift.get("y", 0.0)) * float(viewport.y)
	cam.near = 0.01
	cam.far = 1000.0

static func camera_sample(cam: Camera3D, pose_key: Dictionary, lens_key: Dictionary, focus_key: Dictionary, cut_id: String, viewport: Vector2i) -> Dictionary:
	reconstruct_camera(cam, pose_key, lens_key, viewport)
	var fwd := (-cam.global_transform.basis.z).normalized()
	var framing: Array = []
	if focus_key != null and focus_key.has("aimPoint"):
		var aim := vec3_from(focus_key["aimPoint"])
		var screen: Vector2 = cam.unproject_position(aim)
		framing = [screen.x, screen.y]
	return {
		"cutId": cut_id,
		"position": vec3_to(cam.global_transform.origin),
		"rotation": quat_to(cam.global_transform.basis.get_rotation_quaternion()),
		"scale": [1.0, 1.0, 1.0],
		"forward": [fwd.x, fwd.y, fwd.z],
		"fov": cam.fov,
		"projection": "orthographic" if cam.projection == Camera3D.PROJECTION_ORTHOGONAL else "perspective",
		"framingPx": framing,
		"lights": {},
		"materials": {}
	}

## Reconstruct one supported punctual light (Godot 4.7 spot_angle is degrees).
static func reconstruct_light(light_node: Dictionary, key: Dictionary, k_intensity: float) -> Dictionary:
	var kind := String(light_node.get("kind", ""))
	var light: Light3D
	if kind == "spot":
		light = SpotLight3D.new()
	elif kind == "point":
		light = OmniLight3D.new()
	elif kind == "directional":
		light = DirectionalLight3D.new()
	else:
		return {}
	var p := vec3_from(key.get("position", null))
	var q := quat_from(key.get("rotation", null))
	var xf := Transform3D(Basis(q), p)
	light.transform = xf
	light.light_energy = float(key.get("intensity", 0.0)) * k_intensity
	var col := vec3_from(key.get("colorLinear", null), Vector3.ONE)
	light.light_color = Color(col.x, col.y, col.z)
	light.visible = bool(key.get("enabled", true))
	var range_v = key.get("range", null)
	if light is SpotLight3D:
		var sl := light as SpotLight3D
		if range_v != null:
			sl.spot_range = float(range_v)
		var outer_rad = key.get("outerConeAngleTarget", null)
		var inner_rad = key.get("innerConeAngleTarget", null)
		if outer_rad != null:
			sl.spot_angle = rad_to_deg(float(outer_rad))
		else:
			sl.spot_angle = float(key.get("outerConeAngleDegrees", 45.0))
		if inner_rad != null and sl.spot_angle > 0.001:
			sl.spot_angle_attenuation = 1.0 - (rad_to_deg(float(inner_rad)) / sl.spot_angle)
	elif light is OmniLight3D:
		if range_v != null:
			(light as OmniLight3D).omni_range = float(range_v)
	var fwd := (-xf.basis.z).normalized()
	var sl: SpotLight3D = light as SpotLight3D if light is SpotLight3D else null
	var om: OmniLight3D = light as OmniLight3D if light is OmniLight3D else null
	return {
		"godotClass": light.get_class(),
		"forward": [fwd.x, fwd.y, fwd.z],
		"energy": light.light_energy,
		"range": sl.spot_range if sl != null else (om.omni_range if om != null else null),
		"spotAngleDegrees": sl.spot_angle if sl != null else null,
		"colorLinear": [light.light_color.r, light.light_color.g, light.light_color.b],
		"visible": light.visible,
		"node": light
	}

## Reconstruct one sampled StandardMaterial3D from D3 linear emission/opacity.
static func reconstruct_material(behavior: Dictionary, key: Dictionary) -> Dictionary:
	var mat := StandardMaterial3D.new()
	var em := vec3_from(key.get("emission", null))
	var opacity := float(key.get("opacity", 1.0))
	var tint := vec3_from(key.get("tint", null), Vector3.ONE)
	var emission_enabled := (absf(em.x) + absf(em.y) + absf(em.z)) > 0.0000001
	mat.emission_enabled = emission_enabled
	mat.emission = Color(em.x, em.y, em.z)
	mat.emission_energy_multiplier = 1.0
	mat.albedo_color = Color(tint.x, tint.y, tint.z, opacity)
	mat.transparency = BaseMaterial3D.TRANSPARENCY_ALPHA if opacity < 0.9999 else BaseMaterial3D.TRANSPARENCY_DISABLED
	return {
		"emission": [mat.emission.r, mat.emission.g, mat.emission.b],
		"opacity": mat.albedo_color.a,
		"emissionEnabled": mat.emission_enabled,
		"transparency": "TRANSPARENCY_ALPHA" if mat.transparency == BaseMaterial3D.TRANSPARENCY_ALPHA else "TRANSPARENCY_DISABLED",
		"node": mat
	}

static func ordered_fog_coverage(atmosphere: Array) -> Array:
	var out: Array = []
	for i in range(atmosphere.size()):
		var entry: Dictionary = atmosphere[i]
		out.append({
			"order": i,
			"feature": String(entry.get("feature", "")),
			"sourceId": String(entry.get("sourceId", "")),
			"destination": String(entry.get("destination", "")),
			"status": String(entry.get("status", "")),
			"authored": entry.get("authored", {})
		})
	return out

static func find_by_name(node: Node, want: String) -> Node:
	if node.name == want:
		return node
	for c in node.get_children():
		var r := find_by_name(c, want)
		if r != null:
			return r
	return null

## Verify two D4 instances share ONE loaded PackedScene resource while their
## live nodes, socket names and clip bindings remain distinct and intact.
static func verify_instance_reuse(root: Node, scene_path: String, d4: Dictionary, viewport: Vector2i) -> Dictionary:
	var packed = load(scene_path)
	if not (packed is PackedScene):
		return {"ok": false, "reason": "PackedScene did not load: " + scene_path}
	var ps := packed as PackedScene
	var scene_a: Node = ps.instantiate()
	var scene_b: Node = ps.instantiate()
	root.add_child(scene_a)
	root.add_child(scene_b)
	var info := {
		"packedSceneInstanceId": ps.get_instance_id(),
		"rootAInstanceId": scene_a.get_instance_id(),
		"rootBInstanceId": scene_b.get_instance_id(),
		"sharedResource": scene_a.get_scene_file_path() == scene_b.get_scene_file_path(),
		"distinctRoots": scene_a.get_instance_id() != scene_b.get_instance_id(),
		"instances": []
	}
	for inst in d4.get("instances", []):
		var root_name := String(inst.get("rootId", ""))
		var nodes_found: Array = []
		for entry in inst.get("nodeMap", []):
			var rel := String(entry.get("relativePath", ""))
			var leaf := rel.split("/")[-1] if rel != "" else ""
			var found := find_by_name(scene_a, leaf) if leaf != "" else null
			nodes_found.append({"relativePath": rel, "found": found != null})
		info["instances"].append({
			"instanceId": String(inst.get("instanceId", "")),
			"assetId": String(inst.get("assetId", "")),
			"rootId": root_name,
			"nodeMapChecked": nodes_found.size(),
			"nodeMapResolved": nodes_found.all(func(x): return bool(x["found"])),
			"socketBindings": (inst.get("socketBindings", []) as Array).size(),
			"clipBindings": (inst.get("clipBindings", []) as Array).size()
		})
	info["ok"] = bool(info["sharedResource"]) and bool(info["distinctRoots"])
	scene_a.queue_free()
	scene_b.queue_free()
	return info
`

export const GODOT_PROBE_GD = `extends SceneTree
## D5 cinematic probe (godot-cinematic-adapter@1): clean import verification,
## sequential replay, cut first/last samples, deterministic random seeks,
## retimed reimport, and prefab instance reuse. Prints GODOT_CINEMATIC_JSON.

const Adapter = preload("res://cinematic-adapter.gd")

var sidecars: Dictionary = {}
var fps: float = 24.0
var viewport := Vector2i(640, 360)
var probe_failure: String = ""

func _init() -> void:
	_run.call_deferred()

func _sample_frames(cam_spans: Array, clip_frames: Array, end_frame: int) -> Array:
	var frames := {}
	for span in cam_spans:
		var s := int(span.get("outputFrame", 0))
		var e := int(span.get("spanEndOutputFrameExclusive", end_frame + 1))
		if clip_frames.has(s):
			frames[s] = true
		if clip_frames.has(e - 1):
			frames[e - 1] = true
	# deterministic random seeks (LCG seeded 1337)
	var seed_v := 1337
	var sorted_clip: Array = clip_frames.duplicate()
	sorted_clip.sort()
	for i in range(min(8, sorted_clip.size())):
		seed_v = (seed_v * 1664525 + 1013904223) & 0xffffffff
		var pick: int = int(sorted_clip[seed_v % sorted_clip.size()])
		frames[pick] = true
	var out: Array = frames.keys()
	out.sort()
	return out

func _run() -> void:
	var loaded := Adapter.load_sidecars()
	if not bool(loaded.get("ok", false)):
		print("GODOT_CINEMATIC_JSON:" + JSON.stringify({"ok": false, "phase": "sidecars", "errors": loaded["errors"]}))
		quit(3)
		return
	sidecars = loaded["sidecars"]
	var d1: Dictionary = sidecars["d1"]
	var d2: Dictionary = sidecars["d2"]
	var d3: Dictionary = sidecars["d3"]
	var d4: Dictionary = sidecars["d4"]
	fps = Adapter.output_fps(sidecars)
	get_root().size = viewport

	var errors: Array = []
	var events: Array = d2.get("events", [])
	var cuts: Array = d3.get("cameraSelection", {}).get("spans", [])
	if cuts.is_empty():
		cuts = d2.get("cuts", [])
	var end_frame := int(d1.get("sequence", {}).get("duration", {}).get("outputFrame", 24))
	var clip_frames: Array = []
	for f in d2.get("clips", [{}])[0].get("sampleFrames", []):
		clip_frames.append(int(f))
	var sample_frames := _sample_frames(cuts, clip_frames, end_frame)

	var camera_nodes := {}
	var cam_root := Node3D.new()
	cam_root.name = "CinematicRig"
	get_root().add_child(cam_root)
	for c in d3.get("cameras", []):
		var cam := Camera3D.new()
		cam.name = String(c.get("runtimeName", c.get("sourceId", "Camera")))
		cam_root.add_child(cam)
		camera_nodes[String(c.get("sourceId", ""))] = {"camera": cam, "node": c}
	for oc in d3.get("orthographicCameras", []):
		var ocam := Camera3D.new()
		ocam.name = String(oc.get("runtimeName", oc.get("sourceId", "OrthoCamera")))
		cam_root.add_child(ocam)
		camera_nodes[String(oc.get("sourceId", ""))] = {"camera": ocam, "node": oc}

	# Punctual lights + material surface are built once and re-sampled per frame.
	var light_nodes := {}
	var light_root := Node3D.new()
	light_root.name = "PunctualLights"
	get_root().add_child(light_root)
	for ln in d3.get("lights", []):
		var holder := {"node": ln, "instance": null}
		light_nodes[String(ln.get("sourceId", ""))] = holder
	var mat_root := Node3D.new()
	mat_root.name = "MaterialProbes"
	get_root().add_child(mat_root)
	var mesh := MeshInstance3D.new()
	mesh.name = "MaterialSurface"
	mesh.mesh = BoxMesh.new()
	mat_root.add_child(mesh)
	var material_nodes := {}
	for mb in d3.get("materials", []):
		material_nodes[String(mb.get("sourceId", ""))] = {"node": mb, "instance": null}

	var samples: Array = []
	var event_log: Array = []
	for frame in range(0, end_frame + 1):
		var cues := Adapter.events_at(events, frame)
		for cid in cues:
			event_log.append({"outputFrame": frame, "eventId": cid})
		if not sample_frames.has(frame):
			continue
		var cut := Adapter.active_cut(cuts, frame)
		var cut_id := String(cut.get("cutId", ""))
		var camera_id := String(cut.get("cameraId", ""))
		var entry = camera_nodes.get(camera_id, null)
		if entry == null:
			errors.append("frame " + str(frame) + ": no camera for cut " + cut_id)
			continue
		var cam: Camera3D = entry["camera"]
		var cnode: Dictionary = entry["node"]
		var pose := Adapter.keys_for(cnode.get("keys", []), frame)
		var focus := Adapter.keys_for(cnode.get("focusKeys", []), frame)
		var lens_key := {}
		for lk in d3.get("lens", {}).get("keys", []):
			if String(lk.get("cutId", "")) == cut_id and int(lk.get("outputFrame", -1)) <= frame:
				lens_key = lk
			elif String(lk.get("cutId", "")) == cut_id and lens_key.is_empty():
				lens_key = lk
		if lens_key.is_empty():
			lens_key = Adapter.keys_for(cnode.get("lensKeys", []), frame)
		var sample := Adapter.camera_sample(cam, pose, lens_key, focus, cut_id, viewport)
		sample["outputFrame"] = frame
		for key in light_nodes:
			var holder: Dictionary = light_nodes[key]
			var lk2 := Adapter.keys_for(holder["node"].get("keys", []), frame)
			var rec := Adapter.reconstruct_light(holder["node"], lk2, 1.0)
			if holder["instance"] == null:
				var inst: Light3D = rec["node"]
				light_root.add_child(inst)
				holder["instance"] = inst
			else:
				var inst2: Light3D = holder["instance"]
				var p := Adapter.vec3_from(lk2.get("position", null))
				var q := Adapter.quat_from(lk2.get("rotation", null))
				inst2.global_transform = Transform3D(Basis(q), p)
				inst2.light_energy = rec["energy"]
				inst2.visible = rec["visible"]
				if inst2 is SpotLight3D:
					(inst2 as SpotLight3D).spot_angle = float(rec["spotAngleDegrees"])
				rec["node"] = inst2
			rec.erase("node")
			sample["lights"][key] = rec
		for key in material_nodes:
			var mholder: Dictionary = material_nodes[key]
			var mk := Adapter.keys_for(mholder["node"].get("keys", []), frame)
			var mrec := Adapter.reconstruct_material(mholder["node"], mk)
			var mat: StandardMaterial3D
			if mholder["instance"] == null:
				mat = mrec["node"]
				mholder["instance"] = mat
			else:
				mat = mholder["instance"]
				var ev := Adapter.vec3_from(mrec["emission"])
				mat.emission = Color(ev.x, ev.y, ev.z)
				mat.emission_enabled = bool(mrec["emissionEnabled"])
				mat.albedo_color = Color(mat.albedo_color.r, mat.albedo_color.g, mat.albedo_color.b, float(mrec["opacity"]))
				mat.transparency = BaseMaterial3D.TRANSPARENCY_ALPHA if float(mrec["opacity"]) < 0.9999 else BaseMaterial3D.TRANSPARENCY_DISABLED
			mesh.material_override = mat
			# Read back LIVE material state from Godot, not the sidecar copy.
			mrec["emission"] = [mat.emission.r, mat.emission.g, mat.emission.b]
			mrec["opacity"] = mat.albedo_color.a
			mrec["transparency"] = "TRANSPARENCY_ALPHA" if mat.transparency == BaseMaterial3D.TRANSPARENCY_ALPHA else "TRANSPARENCY_DISABLED"
			mrec.erase("node")
			sample["materials"][key] = mrec
		samples.append(sample)

	# Parse-back of imported GLB + AnimationPlayer sequential replay (real import).
	var glb_state := {"loaded": false, "clips": [], "replayFrames": 0, "tracks": []}
	var packed = load("res://fixture.glb")
	if packed is PackedScene:
		var inst: Node = (packed as PackedScene).instantiate()
		get_root().add_child(inst)
		glb_state["loaded"] = true
		var players: Array = []
		var stack: Array = [inst]
		while not stack.is_empty():
			var n: Node = stack.pop_back()
			if n is AnimationPlayer:
				players.append(n as AnimationPlayer)
			for ch in n.get_children():
				stack.append(ch)
		if not players.is_empty():
			var player: AnimationPlayer = players[0]
			glb_state["clips"] = player.get_animation_list()
			if glb_state["clips"].size() > 0:
				player.current_animation = String(glb_state["clips"][0])
			var node_xforms := {}
			for frame in sample_frames:
				player.seek(float(frame) / fps, true)
				player.advance(0.0)
				glb_state["replayFrames"] += 1
				var snap := {}
				for nm in ["MeterRig", "NamedJoint", "AsymMarker"]:
					var found := Adapter.find_by_name(inst, nm)
					if found is Node3D:
						var x := (found as Node3D).transform
						var q := x.basis.get_rotation_quaternion()
						var sc := x.basis.get_scale()
						snap[nm] = {
							"position": [x.origin.x, x.origin.y, x.origin.z],
							"rotation": [q.x, q.y, q.z, q.w],
							"scale": [sc.x, sc.y, sc.z]
						}
				node_xforms[str(frame)] = snap
			glb_state["nodeTransforms"] = node_xforms
		var names: Array = []
		var stack2: Array = [inst]
		while not stack2.is_empty():
			var n2: Node = stack2.pop_back()
			names.append(String(n2.name))
			for ch2 in n2.get_children():
				stack2.append(ch2)
		glb_state["tracks"] = names
		inst.queue_free()
	else:
		errors.append("fixture.glb did not import as PackedScene")

	var reuse := Adapter.verify_instance_reuse(get_root(), "res://fixture.glb", d4, viewport)
	if not bool(reuse.get("ok", false)):
		errors.append("D4 instance reuse failed: " + str(reuse.get("reason", "detail")))

	var fog := Adapter.ordered_fog_coverage(d3.get("atmosphere", []))
	var ver := Engine.get_version_info()
	var report := {
		"ok": errors.is_empty(),
		"adapterVersion": Adapter.ADAPTER_VERSION,
		"contractVersion": Adapter.CONTRACT_VERSION,
		"engineVersion": String(ver.get("string", "")),
		"engineHash": String(ver.get("hash", "")),
		"engineMajor": int(ver.get("major", 0)),
		"engineMinor": int(ver.get("minor", 0)),
		"enginePatch": int(ver.get("patch", 0)),
		"viewport": [viewport.x, viewport.y],
		"fps": fps,
		"endFrame": end_frame,
		"sampleFrames": sample_frames,
		"samples": samples,
		"events": [],
		"eventLog": event_log,
		"orderedFog": fog,
		"unsupportedLights": d3.get("unsupportedLights", []),
		"nativeOnlyLighting": d3.get("nativeOnlyLighting", []),
		"instanceReuse": reuse,
		"glb": glb_state,
		"errors": errors,
		"sourceFingerprint": String(d1.get("evidence", {}).get("sourceFingerprint", ""))
	}
	print("GODOT_CINEMATIC_JSON:" + JSON.stringify(report))
	quit(0 if errors.is_empty() else 3)
`

// ---------------------------------------------------------------------------
// Synthetic clean fixture built from the landed D1-D4 planners (requires tsx).
// ---------------------------------------------------------------------------

const PROJECT_GODOT = `; Engine configuration file.
config_version=5

[application]
config/name="godot-cinematic-d5"

[rendering]
renderer/rendering_method="gl_compatibility"
renderer/rendering_method.mobile="gl_compatibility"
`

export async function buildSyntheticFixture(options = {}) {
  const [
    { createGroup, createIdentityTransform, createPart, createProject },
    { createBoxMesh },
    { planCinematicDelivery, CINEMATIC_DELIVERY_SCHEMA_VERSION },
    { planRuntimeSequenceBake, RUNTIME_BAKE_SIDECAR_KIND, RUNTIME_SEQUENCE_BAKE_SCHEMA_VERSION },
    {
      GODOT_CINEMATIC_SHOT_PROFILE,
      SHOT_CAMERA_LIGHT_SIDECAR_KIND,
      SHOT_CAMERA_LIGHT_EXPORT_SCHEMA_VERSION,
      planShotCameraLightExport,
      toShotCameraLightSidecar,
    },
    { planPrefabFamilyDelivery, PREFAB_FAMILY_SCHEMA_VERSION },
    { exportProjectGlb },
    { installDomStubs },
  ] = await Promise.all([
    import('../../src/editor/document.ts'),
    import('../../src/editor/primitives.ts'),
    import('../../src/export/cinematicDeliveryManifest.ts'),
    import('../../src/export/runtimeSequenceBake.ts'),
    import('../../src/export/shotCameraLightExport.ts'),
    import('../../src/export/prefabFamilyDelivery.ts'),
    import('../../src/export/exportGlb.ts'),
    import('./pipeline.ts'),
  ])
  installDomStubs()
  const identity = createIdentityTransform()
  const v = (x, y, z) => ({ x, y, z })
  const rotY = (deg) => {
    const h = (deg * Math.PI) / 360
    return { x: 0, y: Math.sin(h), z: 0, w: Math.cos(h) }
  }
  const rotZ = (deg) => {
    const h = (deg * Math.PI) / 360
    return { x: 0, y: 0, z: Math.sin(h), w: Math.cos(h) }
  }
  const part = (id, name, parentGroupId) => createPart({
    id,
    name,
    parentGroupId,
    mesh: createBoxMesh({ idPrefix: id }),
    transform: identity,
  })
  const tf = (position = v(0, 0, 0), rotation = { ...identity.rotation }) => ({
    ...identity,
    position,
    rotation,
  })
  const key = (frame, position, rotation = { ...identity.rotation }, scale = v(1, 1, 1)) => ({
    frame,
    position,
    rotation,
    scale,
  })

  const document = createProject({
    id: 'project-d5-cinematic',
    name: 'D5 Godot cinematic fixture',
    groups: [
      createGroup({ id: 'g-meter', name: 'MeterRig', transform: tf() }),
      createGroup({ id: 'g-joint', name: 'NamedJoint', parentGroupId: 'g-meter', transform: tf(v(0, 0.5, 0)) }),
      createGroup({ id: 'g-prefab-a', name: 'WidgetA', transform: tf(v(-1.5, 0, 0)) }),
      createGroup({ id: 'g-sock-a', name: 'Mount', parentGroupId: 'g-prefab-a', extras: { socket: { version: 1, name: 'Mount', role: 'mount', spanM: 1 } } }),
      createGroup({ id: 'g-prefab-b', name: 'WidgetB', transform: tf(v(1.5, 0, 0)) }),
      createGroup({ id: 'g-sock-b', name: 'Mount', parentGroupId: 'g-prefab-b', extras: { socket: { version: 1, name: 'Mount', role: 'mount', spanM: 1 } } }),
    ],
    parts: [
      part('p-meter', 'MeterBar', 'g-meter'),
      part('p-asym', 'AsymMarker', 'g-joint'),
      part('p-hull-a', 'Hull', 'g-prefab-a'),
      part('p-hull-b', 'Hull', 'g-prefab-b'),
    ],
    materials: [
      { id: 'mat-glow', name: 'Glow', color: [180, 90, 40, 255], emissive: [0.2, 0.1, 0.05], emissiveStrength: 1.5 },
    ],
    cameras: [
      { id: 'cam-wide', name: 'Wide', position: v(0, 1.5, 8), target: v(0, 0.5, 0), up: v(0, 1, 0), projection: 'perspective', fovDegrees: 45 },
      { id: 'cam-close', name: 'Close', position: v(0, 1, 4), target: v(0, 0.5, 0), up: v(0, 1, 0), projection: 'perspective', fovDegrees: 32, shift: { x: 0, y: 0 } },
    ],
    clips: [
      {
        id: 'clip-seq',
        name: 'Sequence',
        endFrame: 24,
        fps: 24,
        loop: false,
        tracks: [
          { nodeId: 'g-meter', keys: [key(0, v(0, 0, 0)), key(24, v(1, 0, 0))] },
          { nodeId: 'g-joint', keys: [key(0, v(0, 0.5, 0)), key(12, v(0.2, 0.6, -0.1), rotY(15)), key(24, v(0.3, 0.5, -0.2), rotZ(20))] },
          { nodeId: 'g-prefab-a', keys: [key(0, v(-1.5, 0, 0)), key(24, v(-1.2, 0, 0))] },
          { nodeId: 'g-prefab-b', keys: [key(0, v(1.5, 0, 0)), key(24, v(1.2, 0, 0))] },
        ],
        cameraCuts: [{ frame: 0, cameraId: 'cam-wide' }, { frame: 12, cameraId: 'cam-close' }],
        cameraTracks: [
          {
            cameraId: 'cam-wide',
            keys: [
              { frame: 0, eye: v(0, 1.5, 8), rotation: { ...identity.rotation }, focus: 8, fovDegrees: 45 },
              { frame: 12, eye: v(0.4, 1.6, 7.6), rotation: rotY(-3), focus: 7.6, fovDegrees: 42 },
            ],
          },
          {
            cameraId: 'cam-close',
            keys: [
              { frame: 12, eye: v(0, 1, 4), rotation: rotY(2), focus: 4, fovDegrees: 32 },
              { frame: 24, eye: v(0.2, 1.1, 3.6), rotation: rotY(4), focus: 3.6, fovDegrees: 28 },
            ],
          },
        ],
        propertyTracks: [
          { targetKind: 'material', targetId: 'mat-glow', property: 'emissiveStrength', keys: [{ frame: 0, value: 1 }, { frame: 12, value: 4 }, { frame: 24, value: 1.5 }] },
          { targetKind: 'material', targetId: 'mat-glow', property: 'opacity', keys: [{ frame: 0, value: 1 }, { frame: 12, value: 0.4 }, { frame: 24, value: 0.9 }] },
          { targetKind: 'material', targetId: 'mat-glow', property: 'emissive', keys: [{ frame: 0, value: [0.1, 0.1, 0.1] }, { frame: 24, value: [0.6, 0.3, 0.05] }] },
        ],
        markers: [
          { id: 'm-start', name: 'start', frame: 0 },
          { id: 'm-cut', name: 'cut', frame: 12 },
          { id: 'm-end', name: 'end', frame: 24 },
        ],
      },
    ],
    lights: [
      {
        id: 'spot-key', kind: 'spot', name: 'KeySpot', parentNodeId: 'g-meter',
        position: v(0.4, 2, 0.3), rotation: { ...identity.rotation }, enabled: true,
        intensity: 3.5, color: [255, 210, 150], aimTargetNodeId: 'p-asym',
        range: 12, innerAngleDegrees: 12, outerAngleDegrees: 34,
      },
      {
        id: 'point-fill', kind: 'point', name: 'FillPoint', parentNodeId: null,
        position: v(-2, 1.5, 1), rotation: { ...identity.rotation }, enabled: true,
        intensity: 1.2, color: [120, 160, 255], range: 8,
      },
      {
        id: 'dir-sun', kind: 'directional', name: 'Sun', parentNodeId: 'g-meter',
        position: v(0, 4, 0), rotation: rotY(-25), enabled: true,
        intensity: 0.8, color: [255, 250, 235],
      },
      {
        id: 'area-panel', kind: 'rectangular', name: 'AreaPanel', parentNodeId: null,
        position: v(1, 2, -1), rotation: { ...identity.rotation }, enabled: true,
        intensity: 2, color: [200, 220, 255], width: 1.2, height: 0.6, range: 10,
      },
    ],
    instanceLinks: [
      {
        sourceGroupId: 'g-prefab-a',
        copyRootId: 'g-prefab-b',
        signature: 'sig-widget-d5',
        nodeIds: { 'g-prefab-a': 'g-prefab-b', 'g-sock-a': 'g-sock-b', 'p-hull-a': 'p-hull-b' },
        faceIds: {},
      },
    ],
    presentation: {
      ditheredLighting: true,
      glow: true,
      orderedFog: { density: 0.06, levels: 4, orderedStrength: 0.9 },
    },
  })

  // Four-second lead-in retime at the authored 24 fps: frame 0 keys/markers/
  // cuts stay at 0 (hold), every later frame moves +96. Replan D1–D4 and
  // re-export the GLB from this retimed source so the reimport probe compares
  // against the corresponding native reference rather than a stale 1s GLB.
  const retimeSeconds = num(options.retimeSeconds) ?? 0
  const shiftFrames = Math.round(retimeSeconds * 24)
  if (shiftFrames > 0) {
    const shiftFrame = (f) => (f === 0 ? 0 : f + shiftFrames)
    for (const clip of document.clips) {
      clip.endFrame += shiftFrames
      for (const track of clip.tracks) {
        track.keys = track.keys.map((k, i) => ({ ...k, frame: i === 0 ? k.frame : shiftFrame(k.frame) }))
      }
      clip.cameraCuts = clip.cameraCuts.map((c, i) => ({ ...c, frame: i === 0 ? c.frame : shiftFrame(c.frame) }))
      for (const ct of clip.cameraTracks) {
        ct.keys = ct.keys.map((k, i) => ({ ...k, frame: i === 0 ? k.frame : shiftFrame(k.frame) }))
      }
      for (const pt of clip.propertyTracks) {
        pt.keys = pt.keys.map((k, i) => ({ ...k, frame: i === 0 ? k.frame : shiftFrame(k.frame) }))
      }
      clip.markers = clip.markers.map((m) => ({ ...m, frame: shiftFrame(m.frame) }))
    }
  }

  const profile = GODOT_CINEMATIC_SHOT_PROFILE
  const sequence = { clipId: 'clip-seq' }
  const d1Plan = planCinematicDelivery({ document, profile: profile.d1, sequence })
  const bake = planRuntimeSequenceBake({ document, sequence, profile: profile.d1 })
  const d3Plan = planShotCameraLightExport({ document, profile, sequence, bake })
  const d4Plan = planPrefabFamilyDelivery({
    document,
    families: [{ familyId: 'widget', sourceRootId: 'g-prefab-a' }],
    deriveShotsFromClipId: 'clip-seq',
  })
  const glb = new Uint8Array(await exportProjectGlb(document, { mode: 'model-with-animations', profile: 'rigid' }))

  return {
    document,
    glb,
    retimeSeconds,
    sidecars: {
      d1: {
        schemaVersion: CINEMATIC_DELIVERY_SCHEMA_VERSION,
        kind: 'cinematic-delivery-manifest',
        header: d1Plan.header,
        sequence: d1Plan.sequence,
        events: d1Plan.events,
        cuts: d1Plan.cuts,
        features: d1Plan.features,
        evidence: d1Plan.evidence,
      },
      d2: {
        schemaVersion: RUNTIME_SEQUENCE_BAKE_SCHEMA_VERSION,
        kind: RUNTIME_BAKE_SIDECAR_KIND,
        destination: bake.sidecarDestination,
        header: bake.header,
        sequence: bake.sequence,
        clips: bake.clips,
        events: bake.events,
        cuts: bake.cuts,
        features: bake.features,
        parity: bake.parity,
        evidence: bake.evidence,
      },
      d3: toShotCameraLightSidecar(d3Plan),
      d4: {
        schemaVersion: PREFAB_FAMILY_SCHEMA_VERSION,
        ...d4Plan,
        kind: 'prefab-family-delivery-plan',
      },
    },
    plans: { d1: d1Plan, bake, d3: d3Plan, d4: d4Plan },
    sidecarKind: SHOT_CAMERA_LIGHT_SIDECAR_KIND,
    sidecarVersion: SHOT_CAMERA_LIGHT_EXPORT_SCHEMA_VERSION,
  }
}

// ---------------------------------------------------------------------------
// Native reference sample derivation (same viewport/projection as the probe).
// ---------------------------------------------------------------------------

/** Project a world aim point through the native camera pose into output px. */
export function projectAimToPixels(pose, aimPoint, fovDegrees, width, height, shift = { x: 0, y: 0 }) {
  const eye = vec3(pose?.position)
  const q = quat(pose?.rotation)
  const aim = vec3(aimPoint)
  const fwd = forwardFromQuaternion(q)
  if (!eye || !aim || !fwd || !num(fovDegrees)) return null
  const view = [aim[0] - eye[0], aim[1] - eye[1], aim[2] - eye[2]]
  // View basis from XYZW quaternion (right=X, up=Y, back=Z = -forward).
  const [x, y, z, w] = q
  const right = [1 - 2 * (y * y + z * z), 2 * (x * y + w * z), 2 * (x * z - w * y)]
  const up = [2 * (x * y - w * z), 1 - 2 * (x * x + z * z), 2 * (y * z + w * x)]
  const vx = right[0] * view[0] + right[1] * view[1] + right[2] * view[2]
  const vy = up[0] * view[0] + up[1] * view[1] + up[2] * view[2]
  const depth = fwd[0] * view[0] + fwd[1] * view[1] + fwd[2] * view[2]
  if (depth <= EPS) return null
  const f = 1 / Math.tan(angleDegToRad(fovDegrees) / 2)
  const aspect = width / height
  const ndcX = (vx * (f / aspect)) / depth + 2 * (shift.x ?? 0)
  const ndcY = (vy * f) / depth - 2 * (shift.y ?? 0)
  return [(ndcX * 0.5 + 0.5) * width, (0.5 - ndcY * 0.5) * height]
}

/** Build native reference samples from parsed sidecars at the engine's frames. */
export function buildNativeReference(parsed, sampleFrames, viewport = [DEFAULT_OUTPUT_WIDTH, DEFAULT_OUTPUT_HEIGHT]) {
  const { d2, d3 } = parsed.sidecars
  const n = parsed.normalized
  const cuts = arr(d3.cameraSelection?.spans).length > 0 ? arr(d3.cameraSelection.spans) : n.cuts
  const [width, height] = viewport
  const samples = sampleFrames.map((outputFrame) => {
    const cut = mapCameraCut(cuts, outputFrame)
    const camera = arr(d3.cameras).find((c) => c.sourceId === cut?.cameraId || c.cameraRecordId === cut?.cameraId)
      ?? arr(d3.orthographicCameras).find((c) => c.sourceId === cut?.cameraId || c.cameraRecordId === cut?.cameraId)
    const pose = keyAtOutputFrame(camera?.keys, outputFrame)
    const focus = keyAtOutputFrame(camera?.focusKeys, outputFrame)
    // D2/D3 emit multiple adaptive keys that may round to one output frame;
    // select the last authored key at or before this output frame (same rule
    // as the GDScript adapter's ordered scan).
    const lensKey = arr(d3.lens?.keys)
      .filter((k) => k.cutId === cut?.cutId && k.outputFrame <= outputFrame)
      .at(-1) ?? keyAtOutputFrame(camera?.lensKeys, outputFrame)
    const fovDegrees = num(lensKey?.fovDegrees) ?? null
    const forward = forwardFromQuaternion(pose?.rotation)
    const framingPx = focus?.aimPoint
      ? projectAimToPixels(pose, focus.aimPoint, fovDegrees, width, height, lensKey?.shift)
      : null
    const lights = {}
    for (const light of n.lights) lights[light.sourceId] = reconstructLight(light, keyAtOutputFrame(light.keys, outputFrame))
    const materials = {}
    for (const behavior of n.materials) {
      materials[behavior.sourceId] = reconstructMaterial(behavior, keyAtOutputFrame(behavior.keys, outputFrame))
    }
    return {
      outputFrame,
      cutId: cut?.cutId ?? null,
      position: vec3(pose?.position),
      rotation: quat(pose?.rotation),
      scale: vec3(pose?.scale) ?? [1, 1, 1],
      forward,
      fov: fovDegrees,
      framingPx,
      lights,
      materials,
    }
  })
  return {
    samples,
    events: replayEvents(n.events, sampleFrames),
    sidecarEvents: n.events,
    orderedFog: orderedFogParameters(n.atmosphere),
  }
}

function stageSidecars(stage, sidecars, glb) {
  const cinematicDir = join(stage, 'cinematic')
  mkdirSync(cinematicDir, { recursive: true })
  writeFileSync(join(cinematicDir, 'manifest.json'), JSON.stringify(sidecars.d1, null, 2) + '\n')
  writeFileSync(join(cinematicDir, 'runtime-bake.json'), JSON.stringify(sidecars.d2, null, 2) + '\n')
  writeFileSync(join(cinematicDir, 'shot-camera-light.json'), JSON.stringify(sidecars.d3, null, 2) + '\n')
  writeFileSync(join(cinematicDir, 'prefab-family.json'), JSON.stringify(sidecars.d4, null, 2) + '\n')
  writeFileSync(join(stage, 'fixture.glb'), glb)
}

function probeCoverage(d3, sampleFrames, endFrame) {
  const cutSpans = arr(d3?.cameraSelection?.spans)
  const boundaries = []
  for (const s of cutSpans) {
    boundaries.push({ span: s.cutId, kind: 'first', outputFrame: s.outputFrame })
    boundaries.push({ span: s.cutId, kind: 'last', outputFrame: s.spanEndOutputFrameExclusive - 1 })
  }
  return {
    sampleFrames,
    cutBoundaryFrames: boundaries,
    cutBoundaryCovered: boundaries.every((b) => sampleFrames.includes(b.outputFrame)),
    randomSeekFrameCount: 8,
    sequentialReplayFrames: endFrame + 1,
  }
}

function evaluatePhase(label, sidecars, godotReport, tolerances) {
  const parsed = parseCinematicSidecars(sidecars)
  if (!parsed.ok) {
    return { ok: false, errors: [`${label}: sidecar contract parse failed`, ...parsed.errors] }
  }
  const sampleFrames = arr(godotReport.sampleFrames)
  const viewport = arr(godotReport.viewport)
  const reference = buildNativeReference(parsed, sampleFrames, viewport)
  const engineEvents = sampleFrames.map((outputFrame) => ({
    outputFrame,
    cueIds: arr(godotReport.eventLog).filter((e) => e.outputFrame === outputFrame).map((e) => e.eventId),
  }))
  const comparison = compareCinematicSamples(reference, { ...godotReport, events: engineEvents }, tolerances)

  const errors = [...arr(godotReport.errors), ...comparison.failures.map((f) =>
    `${f.kind} ${f.key}: error=${Number.isFinite(f.error) ? f.error : 'non-finite'} > tol=${f.tolerance}`
  )]
  const fogExpected = reference.orderedFog
  const fogActual = arr(godotReport.orderedFog)
  const fogOrderOk = fogExpected.length === fogActual.length &&
    fogExpected.every((f, i) =>
      f.order === fogActual[i].order && f.feature === fogActual[i].feature &&
      f.sourceId === fogActual[i].sourceId && f.destination === fogActual[i].destination &&
      JSON.stringify(f.authored) === JSON.stringify(fogActual[i].authored)
    )
  if (!fogOrderOk) errors.push('ordered fog coverage parameters differ from D3 authored order/values')

  const areaLights = parsed.normalized.unsupportedLights.filter((l) => l.kind === 'rectangular')
  const areaSilentDowngrade = areaLights.some((l) => l.downgradedToPoint !== false)
  if (areaSilentDowngrade) errors.push('area light silently downgraded to point')
  const reportedUnsupported = arr(godotReport.unsupportedLights).filter((l) => l.kind === 'rectangular')
  if (reportedUnsupported.length !== areaLights.length) {
    errors.push(`unsupported area lights reported ${reportedUnsupported.length} want ${areaLights.length}`)
  }

  const reuse = godotReport.instanceReuse ?? {}
  const reuseOk = reuse.ok === true &&
    parsed.normalized.instances.length >= 2 &&
    arr(reuse.instances).every((i) => i.assetId === parsed.normalized.instances[0].assetId && i.nodeMapResolved === true)
  if (!reuseOk) errors.push(`D4 instance reuse verification failed: ${JSON.stringify(reuse)}`)

  // Imported-GLB animated node transforms vs D2 baked world TRS tracks.
  const nodeTransformErrors = []
  const tracks = parsed.normalized.tracks
  const nodeXforms = godotReport.glb?.nodeTransforms ?? {}
  for (const [frameKey, snap] of Object.entries(nodeXforms)) {
    const frame = Number(frameKey)
    for (const [name, got] of Object.entries(snap)) {
      const track = tracks.find((t) => t.runtimeName === name || String(t.exportPath ?? '').endsWith(name))
      if (!track) continue
      const ref = keyAtOutputFrame(track.keys, frame)
      if (!ref) continue
      nodeTransformErrors.push({
        frame,
        node: name,
        positionMeters: dist3(vec3(ref.position), vec3(got.position)),
        angleDegrees: quaternionAngleDegrees(ref.rotation, got.rotation),
        scale: Math.max(...[0, 1, 2].map((i) => Math.abs(vec3(ref.scale)[i] - got.scale[i]))),
      })
    }
  }

  // Target-specific deviation: Godot's glTF importer quantizes imported
  // animation keyframe times, so imported node TRS differs slightly from the
  // D2 bake sample schedule. Recorded explicitly rather than folded into the
  // I0 camera/framing/aim tolerances.
  const glbNodeTolerance = { positionMeters: 0.02, angleDegrees: 1.0, scale: 1e-4 }
  const nodeMax = {
    positionMeters: nodeTransformErrors.reduce((m, e) => Math.max(m, e.positionMeters), 0),
    angleDegrees: nodeTransformErrors.reduce((m, e) => Math.max(m, e.angleDegrees), 0),
    scale: nodeTransformErrors.reduce((m, e) => Math.max(m, e.scale), 0),
  }
  const nodeDeviation = {
    source: 'imported-glb-animation-vs-d2-bake',
    cause: 'Godot glTF importer animation keyframe time quantization',
    tolerance: glbNodeTolerance,
    maxPositionMeters: nodeMax.positionMeters,
    maxAngleDegrees: nodeMax.angleDegrees,
    maxScale: nodeMax.scale,
    pass: nodeMax.positionMeters <= glbNodeTolerance.positionMeters &&
      nodeMax.angleDegrees <= glbNodeTolerance.angleDegrees &&
      nodeMax.scale <= glbNodeTolerance.scale,
  }
  if (!nodeDeviation.pass) {
    errors.push(`imported GLB node transform deviation exceeds recorded target tolerance: ${JSON.stringify(nodeDeviation)}`)
  }

  const coverage = probeCoverage(sidecars.d3, sampleFrames, godotReport.endFrame)
  if (!coverage.cutBoundaryCovered) errors.push('missing first/last sample of a camera cut')

  const pass = godotReport.ok === true && errors.length === 0 && comparison.pass
  return {
    ok: pass,
    errors,
    recordedDeviations: [nodeDeviation],
    engineVersion: godotReport.engineVersion,
    engineHash: godotReport.engineHash,
    adapterVersion: godotReport.adapterVersion,
    sourceFingerprint: godotReport.sourceFingerprint,
    coverage,
    comparison: {
      pass: comparison.pass,
      deviationCount: comparison.deviations.length,
      failureCount: comparison.failures.length,
      metrics: comparison.metrics,
      failures: comparison.failures,
    },
    orderedFog: fogActual,
    unsupportedAreaLights: reportedUnsupported.map((l) => l.sourceId),
    nativeOnlyLightingCount: arr(godotReport.nativeOnlyLighting).length,
    instanceReuse: reuse,
    glb: godotReport.glb,
    animatedNodeTransforms: {
      checked: nodeTransformErrors.length,
      ...nodeMax,
      samples: nodeTransformErrors,
    },
    eventDispatchCount: arr(godotReport.eventLog).length,
  }
}

/**
 * Run the full D5 Godot probe (clean import, replay, 4s retime reimport,
 * instance reuse). Injectable runner/discovery for deterministic tests.
 */
export async function runCinematicAdapter(options = {}, deps = {}) {
  const runner = deps.runCommand ?? createSystemRunner()
  const host = deps.host ?? discoverGodotHost({
    flag: options.godot ?? null,
    envBin: deps.envBin ?? process.env.GODOT_BIN ?? null,
    platform: deps.platform ?? process.platform,
    pathExists: existsSync,
    commandExists: (name) => spawnSync('which', [name], { encoding: 'utf8' }).status === 0,
    runCommand: runner,
  })
  const baseReport = {
    bead: 'lowpoly-modler-5pss.6.5',
    adapterVersion: ADAPTER_VERSION,
    contractVersion: ADAPTER_CONTRACT_VERSION,
    godotApi: ADAPTER_GODOT_API,
    tolerances: CINEMATIC_TOLERANCES,
    host,
    unavailable: [],
    phases: {},
    failures: [],
  }
  if (!host.available) {
    baseReport.status = 'UNAVAILABLE'
    baseReport.ok = false
    baseReport.failures = ['Godot runtime unavailable — playback/reimport/engine samples unverified']
    baseReport.unavailable = [
      'clean import (Godot editor/importer)',
      'sequential replay and event dispatch',
      '4s retime reimport',
      'actual camera framing, cone and material samples',
      'prefab instance reuse in Godot',
    ]
    baseReport.contractTestsRequired = true
    return baseReport
  }

  const fixture = deps.fixture ?? await buildSyntheticFixture()
  const parsed = parseCinematicSidecars(fixture.sidecars)
  if (!parsed.ok) {
    return { ...baseReport, status: 'CONTRACT_FAIL', ok: false, failures: parsed.errors }
  }
  const stage = mkdtempSync(join(tmpdir(), 'lowpoly-godot-cinematic-'))
  const keep = options.keep === true
  const probeCommands = []
  try {
    writeFileSync(join(stage, 'project.godot'), PROJECT_GODOT)
    writeFileSync(join(stage, 'cinematic-adapter.gd'), GODOT_ADAPTER_GD)
    writeFileSync(join(stage, 'cinematic-probe.gd'), GODOT_PROBE_GD)
    stageSidecars(stage, fixture.sidecars, fixture.glb)

    const run = (args, label) => {
      const cmd = [host.binary, ...args].join(' ')
      const res = runner(host.binary, args, { cwd: stage })
      probeCommands.push({ label, command: cmd, status: res.status })
      return res
    }

    // Phase 1: clean import + replay.
    let r = run(['--headless', '--editor', '--import', '--path', stage], 'clean-import')
    if (r.status !== 0) {
      return { ...baseReport, status: 'IMPORT_FAIL', ok: false, probeCommands, failures: [`clean import failed: ${(r.stderr || r.stdout).slice(-600)}`], stage: keep ? stage : undefined }
    }
    r = run(['--headless', '--path', stage, '--script', 'cinematic-probe.gd'], 'clean-replay')
    const cleanEngine = r.status === 0 ? parseGodotCinematicReport(r.stdout) : null
    if (!cleanEngine) {
      return { ...baseReport, status: 'PROBE_FAIL', ok: false, probeCommands, failures: [`clean probe failed exit ${r.status}: ${(r.stderr || r.stdout).slice(-600)}`], stage: keep ? stage : undefined }
    }
    baseReport.phases.cleanImport = evaluatePhase('clean-import', fixture.sidecars, cleanEngine, CINEMATIC_TOLERANCES)

    // Phase 2: reimport after a four-second retime (same stage, retimed
    // sidecars AND retimed GLB, both replanned from the retimed native source).
    const retimedFixture = deps.retimedFixture ?? await buildSyntheticFixture({ retimeSeconds: 4 })
    const retimed = retimedFixture.sidecars
    const retimedParsed = parseCinematicSidecars(retimed)
    if (!retimedParsed.ok) {
      return { ...baseReport, status: 'RETIME_CONTRACT_FAIL', ok: false, probeCommands, failures: retimedParsed.errors, stage: keep ? stage : undefined }
    }
    const shifted = retimeSidecarsBySeconds(fixture.sidecars, 4, 24)
    const retimeParity = {
      eventsMatch: JSON.stringify(retimed.d2.events.map((e) => [e.eventId, e.outputFrame])) ===
        JSON.stringify(shifted.d2.events.map((e) => [e.eventId, e.outputFrame])),
      // Cut IDs encode their source frame (`:cut:12` vs `:cut:108`), so
      // compare the resolved output frame + camera selection instead.
      cutsMatch: JSON.stringify(retimed.d2.cuts.map((c) => [c.outputFrame, c.cameraId])) ===
        JSON.stringify(shifted.d2.cuts.map((c) => [c.outputFrame, c.cameraId])),
    }
    stageSidecars(stage, retimed, retimedFixture.glb)
    r = run(['--headless', '--editor', '--import', '--path', stage], 'retime-reimport')
    if (r.status !== 0) {
      return { ...baseReport, status: 'REIMPORT_FAIL', ok: false, probeCommands, failures: [`4s retime reimport failed: ${(r.stderr || r.stdout).slice(-600)}`], stage: keep ? stage : undefined }
    }
    r = run(['--headless', '--path', stage, '--script', 'cinematic-probe.gd'], 'retime-replay')
    const retimedEngine = r.status === 0 ? parseGodotCinematicReport(r.stdout) : null
    if (!retimedEngine) {
      return { ...baseReport, status: 'PROBE_FAIL', ok: false, probeCommands, failures: [`retime probe failed exit ${r.status}: ${(r.stderr || r.stdout).slice(-600)}`], stage: keep ? stage : undefined }
    }
    baseReport.phases.retimeReimport = evaluatePhase('retime-reimport', retimed, retimedEngine, CINEMATIC_TOLERANCES)

    const failures = [
      ...baseReport.phases.cleanImport.errors.map((e) => `clean-import: ${e}`),
      ...baseReport.phases.retimeReimport.errors.map((e) => `retime-reimport: ${e}`),
    ]
    if (!retimeParity.eventsMatch || !retimeParity.cutsMatch) {
      failures.push(`4s retime parity with pure shift rule failed: ${JSON.stringify(retimeParity)}`)
    }
    baseReport.probeCommands = probeCommands
    baseReport.retime = { seconds: 4, fps: 24, shiftFrames: 96, parityWithShiftRule: retimeParity }
    baseReport.failures = failures
    baseReport.ok = failures.length === 0
    baseReport.status = baseReport.ok ? 'TESTED' : 'MISMATCH'
    if (keep) baseReport.stage = stage
    return baseReport
  } finally {
    if (!keep) rmSync(stage, { recursive: true, force: true })
  }
}

const entry = process.argv[1] ? resolve(process.argv[1]) : null
if (entry && entry === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2)
  const opts = { godot: null, out: null, keep: false }
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--godot') opts.godot = argv[++i] ?? null
    else if (argv[i] === '--out') opts.out = argv[++i] ?? null
    else if (argv[i] === '--keep') opts.keep = true
    else if (argv[i] === '--help' || argv[i] === '-h') {
      console.log('usage: node --import tsx scripts/godot-roundtrip/cinematic-adapter.mjs [--godot <path>] [--out <report.json>] [--keep]')
      process.exit(0)
    } else {
      console.error(`error: unknown argument "${argv[i]}"`)
      process.exit(2)
    }
  }
  runCinematicAdapter(opts)
    .then((report) => {
      if (opts.out) writeFileSync(resolve(opts.out), JSON.stringify(report, null, 2) + '\n')
      console.log(JSON.stringify({
        ok: report.ok,
        status: report.status,
        adapterVersion: report.adapterVersion,
        engineVersion: report.host.editorVersion,
        versionCommand: report.host.versionCommand,
        probeCommands: report.probeCommands ?? [],
        phases: Object.fromEntries(Object.entries(report.phases).map(([k, v]) => [k, {
          ok: v.ok,
          errors: v.errors,
          comparison: v.comparison ? { pass: v.comparison.pass, failureCount: v.comparison.failureCount, metrics: v.comparison.metrics } : null,
          recordedDeviations: v.recordedDeviations ?? [],
          coverage: v.coverage ?? null,
        }])),
        failures: report.failures,
        unavailable: report.unavailable,
      }, null, 2))
      process.exitCode = report.ok ? 0 : (report.status === 'UNAVAILABLE' ? 2 : 1)
    })
    .catch((err) => {
      console.error(`error: ${err?.stack ?? err}`)
      process.exitCode = 3
    })
}
