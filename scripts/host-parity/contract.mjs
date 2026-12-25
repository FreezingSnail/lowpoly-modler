/**
 * C-R12-3 (`lowpoly-modler-5pss.7.7`): pure enabled/disabled differencing
 * contract evaluator.
 *
 * A PASS here describes a supplied *measured host capture* satisfying the
 * published pins and thresholds. It never fabricates host pixels, draw calls,
 * frame timings or renderer strings. Missing or reference-echo pixel evidence
 * fails closed and can never produce PASS.
 */

import { createHash } from 'node:crypto'
import { decode as decodePng } from 'fast-png'
import {
  HEADLESS_PINS,
  HOST_PARITY_ADAPTER_VERSION,
  PERFORMANCE_CONTRACT,
  PIXEL_DIFF_THRESHOLDS,
  SEQUENCE_CONTRACT,
} from './profile.mjs'

const CHANGED_CHANNEL_THRESHOLD = 12 // /255 per RGB channel
const EPS = 1e-9

export function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex')
}

function isObj(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function isNumber(v) {
  return typeof v === 'number' && Number.isFinite(v)
}

function toUint8Array(value) {
  if (value instanceof Uint8Array) return value
  if (Array.isArray(value)) return Uint8Array.from(value)
  if (typeof value === 'string' && /^[0-9a-f]+$/iu.test(value) && value.length % 2 === 0) {
    return Uint8Array.from(Buffer.from(value, 'hex'))
  }
  return null
}

/** Normalize a host-side RGBA buffer or PNG buffer into 1280x720 raw RGBA. */
export function normalizeFramePixels(side, expectedWidth = PERFORMANCE_CONTRACT.width, expectedHeight = PERFORMANCE_CONTRACT.height) {
  if (!isObj(side)) return { ok: false, error: 'missing pixel frame object' }
  let width = side.width ?? expectedWidth
  let height = side.height ?? expectedHeight
  let pixels = toUint8Array(side.rgba)
  if (pixels === null && Buffer.isBuffer(side.png)) {
    try {
      const decoded = decodePng(side.png)
      width = decoded.width
      height = decoded.height
      pixels = toUint8Array(decoded.data)
    } catch (error) {
      return { ok: false, error: `png-decode-error: ${error instanceof Error ? error.message : String(error)}` }
    }
  }
  if (pixels === null) return { ok: false, error: 'missing RGBA or PNG pixel data' }
  if (width !== expectedWidth || height !== expectedHeight) {
    return { ok: false, error: `resolution ${width}x${height} != ${expectedWidth}x${expectedHeight}` }
  }
  if (pixels.length !== width * height * 4) {
    return { ok: false, error: `RGBA byte length ${pixels.length} != ${width * height * 4}` }
  }
  return { ok: true, width, height, pixels, digest: sha256Hex(pixels) }
}

/** Mean absolute RGB difference (0..1), changed-pixel fraction and mean luma. */
export function computePixelDiff(enabled, disabled) {
  const a = normalizeFramePixels(enabled)
  const b = normalizeFramePixels(disabled)
  if (!a.ok) return { ok: false, error: `enabled: ${a.error}` }
  if (!b.ok) return { ok: false, error: `disabled: ${b.error}` }
  const count = a.width * a.height
  let absSum = 0
  let changed = 0
  let maxAbs = 0
  let lumaA = 0
  let lumaB = 0
  for (let i = 0; i < a.pixels.length; i += 4) {
    const r0 = a.pixels[i], g0 = a.pixels[i + 1], b0 = a.pixels[i + 2]
    const r1 = b.pixels[i], g1 = b.pixels[i + 1], b1 = b.pixels[i + 2]
    const dr = Math.abs(r0 - r1), dg = Math.abs(g0 - g1), db = Math.abs(b0 - b1)
    absSum += dr + dg + db
    maxAbs = Math.max(maxAbs, dr, dg, db)
    if (dr > CHANGED_CHANNEL_THRESHOLD || dg > CHANGED_CHANNEL_THRESHOLD || db > CHANGED_CHANNEL_THRESHOLD) changed += 1
    lumaA += 0.2126 * r0 + 0.7152 * g0 + 0.0722 * b0
    lumaB += 0.2126 * r1 + 0.7152 * g1 + 0.0722 * b1
  }
  return {
    ok: true,
    width: a.width,
    height: a.height,
    pixelCount: count,
    meanAbsDiff: absSum / (count * 3 * 255),
    changedPixelFraction: changed / count,
    maxAbsDiff: maxAbs / 255,
    enabledMeanLuma: lumaA / (count * 255),
    disabledMeanLuma: lumaB / (count * 255),
    enabledDigest: a.digest,
    disabledDigest: b.digest,
    changedChannelThreshold: CHANGED_CHANNEL_THRESHOLD,
  }
}

function percentile(values, p) {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)
  return sorted[idx]
}

function checkRange(name, value, range, failures, prefix) {
  if (!isNumber(value)) {
    failures.push(`${prefix}${name} missing or non-numeric`)
    return
  }
  if (range.min !== undefined && value < range.min - EPS) {
    failures.push(`${prefix}${name} ${value} < min ${range.min}`)
  }
  if (range.max !== undefined && value > range.max + EPS) {
    failures.push(`${prefix}${name} ${value} > max ${range.max}`)
  }
}

function checkMin(name, value, min, failures, prefix) {
  if (!isNumber(value)) failures.push(`${prefix}${name} missing or non-numeric`)
  else if (value < min - EPS) failures.push(`${prefix}${name} ${value} < ${min}`)
}

function checkMax(name, value, max, failures, prefix) {
  if (!isNumber(value)) failures.push(`${prefix}${name} missing or non-numeric`)
  else if (value > max + EPS) failures.push(`${prefix}${name} ${value} > ${max}`)
}

/** Verify host DocumentScene uniform readback against the published headless pin. */
export function checkUniformPins(pin, uniforms, failures, prefix) {
  if (!isObj(uniforms?.enabled) || !isObj(uniforms?.disabled)) {
    failures.push(`${prefix}uniform readback missing for enabled or disabled variant`)
    return
  }
  const pairs = [
    ['enabled.uTypedParams0X', uniforms.enabled.uTypedParams0X, pin.enabledTypedUniformX],
    ['disabled.uTypedParams0X', uniforms.disabled.uTypedParams0X, pin.disabledTypedUniformX],
    ['enabled.uOrderedFogActive', uniforms.enabled.uOrderedFogActive, pin.uOrderedFogActiveEnabled],
    ['disabled.uOrderedFogActive', uniforms.disabled.uOrderedFogActive, pin.uOrderedFogActiveDisabled],
    ['enabled.uLocalFogActive', uniforms.enabled.uLocalFogActive, pin.uLocalFogActiveEnabled],
    ['disabled.uLocalFogActive', uniforms.disabled.uLocalFogActive, pin.uLocalFogActiveDisabled],
    ['enabled.uCinematicActive', uniforms.enabled.uCinematicActive, pin.uCinematicActiveEnabled],
    ['disabled.uCinematicActive', uniforms.disabled.uCinematicActive, pin.uCinematicActiveDisabled],
  ]
  for (const [name, actual, expected] of pairs) {
    if (actual !== expected) failures.push(`${prefix}${name} ${String(actual)} != headless pin ${expected}`)
  }
  const density = uniforms.enabled.fogDensity
  const tol = 1e-7 + 1e-3 * Math.abs(pin.fogDensity)
  if (!isNumber(density) || Math.abs(density - pin.fogDensity) > tol) {
    failures.push(`${prefix}enabled.fogDensity ${String(density)} outside headless pin ${pin.fogDensity} +/- ${tol}`)
  }
}

function checkBeatMeasurements(frame, threshold, failures, prefix) {
  const m = frame.measurements
  if (!isObj(m)) {
    failures.push(`${prefix}beat measurements missing (host must measure ${threshold.beat} quantities)`)
    return
  }
  if (threshold.reliefRatioMin !== undefined) {
    checkMin('reliefRatio', m.reliefRatio, threshold.reliefRatioMin, failures, prefix)
  }
  if (threshold.blockedShaftOcclusionRatioMax !== undefined) {
    checkMax('blockedShaftOcclusionRatio', m.blockedShaftOcclusionRatio, threshold.blockedShaftOcclusionRatioMax, failures, prefix)
  }
  if (threshold.behindRibVisibilityMax !== undefined) {
    checkMax('behindRibVisibility', m.behindRibVisibility, threshold.behindRibVisibilityMax, failures, prefix)
  }
  if (threshold.stepFaceVisibilityMin !== undefined) {
    checkMin('stepFaceVisibility', m.stepFaceVisibility, threshold.stepFaceVisibilityMin, failures, prefix)
  }
  if (threshold.foregroundCoverage !== undefined) {
    checkRange('foregroundCoverage', m.foregroundCoverage, threshold.foregroundCoverage, failures, prefix)
  }
  if (threshold.transmittanceMin !== undefined) {
    checkMin('transmittance', m.transmittance, threshold.transmittanceMin, failures, prefix)
  }
  if (threshold.lumaToFogTintRatioMax !== undefined) {
    checkMax('lumaToFogTintRatio', m.lumaToFogTintRatio, threshold.lumaToFogTintRatioMax, failures, prefix)
  }
  if (threshold.amberStrength !== undefined && m.amberStrength !== threshold.amberStrength) {
    failures.push(`${prefix}amberStrength ${String(m.amberStrength)} != ${threshold.amberStrength}`)
  }
  if (threshold.relayCount !== undefined) {
    const relays = m.relayStrengths
    if (!Array.isArray(relays) || relays.length !== threshold.relayCount) {
      failures.push(`${prefix}relayStrengths must contain ${threshold.relayCount} host-measured values`)
    } else if (relays.some((v) => v !== threshold.relayStrength)) {
      failures.push(`${prefix}relayStrengths ${JSON.stringify(relays)} not all ${threshold.relayStrength}`)
    }
  }
}

function checkEchoEvidence(capture, host, failures) {
  if (capture.echoOfHeadlessReference === true) {
    failures.push('capture marked echoOfHeadlessReference=true (headless reference echo is not host evidence)')
  }
  if (typeof capture.source !== 'string' || capture.source !== SEQUENCE_CONTRACT.pixelSource) {
    failures.push(`capture.source "${String(capture.source)}" != "${SEQUENCE_CONTRACT.pixelSource}"`)
  }
  if (typeof capture.captureId !== 'string' || capture.captureId.trim() === '') {
    failures.push('capture.captureId missing')
  }
  if (typeof capture.observedAt !== 'string' || capture.observedAt.trim() === '') {
    failures.push('capture.observedAt timestamp missing')
  }
  if (capture.hostVerified !== true) failures.push('capture.hostVerified !== true')
  const echoCheck = capture.referenceEchoCheck
  if (!isObj(echoCheck) || echoCheck.checked !== true || echoCheck.matched !== false) {
    failures.push('referenceEchoCheck must be {checked:true, matched:false} with an explicit host method')
  }
  const hostRenderer = host?.renderer?.unmaskedRenderer ?? host?.renderer?.renderer ?? null
  const captureRenderer = capture.rendererString ?? capture.renderer?.unmaskedRenderer ?? null
  if (!hostRenderer || !captureRenderer || captureRenderer !== hostRenderer) {
    failures.push(`capture renderer string "${String(captureRenderer)}" does not match detected host "${String(hostRenderer)}"`)
  }
  const forbiddenDigests = new Set([
    ...(Array.isArray(capture.headlessReferenceDigests) ? capture.headlessReferenceDigests : []),
    ...(Array.isArray(capture.referencePixelDigests) ? capture.referencePixelDigests : []),
  ])
  if (isObj(capture.referencePixels)) {
    const ref = normalizeFramePixels(capture.referencePixels)
    if (ref.ok) forbiddenDigests.add(ref.digest)
  }
  return forbiddenDigests
}

function checkFrameEvidence(frame, pin, threshold, forbiddenDigests, failures) {
  const prefix = `frame:${pin.frame} (${pin.beat}) `
  if (!isObj(frame)) {
    failures.push(`${prefix}missing frame capture`)
    return null
  }
  if (frame.frame !== pin.frame) failures.push(`${prefix}frame id ${String(frame.frame)} != ${pin.frame}`)
  for (const variant of ['enabled', 'disabled']) {
    const side = frame[variant]
    if (!isObj(side)) {
      failures.push(`${prefix}${variant} pixel evidence missing`)
      continue
    }
    if (side.source !== SEQUENCE_CONTRACT.pixelSource) {
      failures.push(`${prefix}${variant}.source "${String(side.source)}" != "${SEQUENCE_CONTRACT.pixelSource}"`)
    }
    if (side.observedFromHost !== true) failures.push(`${prefix}${variant}.observedFromHost !== true`)
    if (side.echoOfHeadlessReference === true) failures.push(`${prefix}${variant} marked echoOfHeadlessReference=true`)
    if (typeof side.captureId !== 'string' || side.captureId.trim() === '') {
      failures.push(`${prefix}${variant}.captureId missing`)
    }
  }
  checkUniformPins(pin, frame.uniforms, failures, prefix)

  const diff = computePixelDiff(frame.enabled, frame.disabled)
  if (!diff.ok) {
    failures.push(`${prefix}${diff.error}`)
    return null
  }
  checkRange('meanAbsDiff', diff.meanAbsDiff, threshold.meanAbsDiff, failures, prefix)
  checkRange('changedPixelFraction', diff.changedPixelFraction, threshold.changedPixelFraction, failures, prefix)
  if (threshold.enabledMeanLumaMax !== undefined) {
    checkMax('enabledMeanLuma', diff.enabledMeanLuma, threshold.enabledMeanLumaMax, failures, prefix)
  }
  if (forbiddenDigests.has(diff.enabledDigest) || forbiddenDigests.has(diff.disabledDigest)) {
    failures.push(`${prefix}pixel digest matches a headless reference echo (no reference echo allowed)`)
  }
  checkBeatMeasurements(frame, threshold, failures, prefix)

  // Draw calls: measured host renderer count, bounded by the I0 128 cap.
  for (const variant of ['enabled', 'disabled']) {
    const calls = frame[variant]?.drawCalls
    if (!Number.isInteger(calls) || calls <= 0) {
      failures.push(`${prefix}${variant}.drawCalls missing or non-positive`)
    } else if (calls > PERFORMANCE_CONTRACT.maxDrawCalls) {
      failures.push(`${prefix}${variant}.drawCalls ${calls} > ${PERFORMANCE_CONTRACT.maxDrawCalls}`)
    }
  }

  // 720p 60 Hz presentation clock: 3 warmup + 15 samples, 0 missed frames.
  const frameMs = Array.isArray(frame.frameMs) ? frame.frameMs.filter(isNumber) : []
  const p95 = percentile(frameMs, 0.95)
  if (frameMs.length < PERFORMANCE_CONTRACT.minFrameTimeSamples) {
    failures.push(`${prefix}frameMs has ${frameMs.length} samples; need >= ${PERFORMANCE_CONTRACT.minFrameTimeSamples} (3 warmup + 15 measured)`)
  }
  if (p95 === null || p95 > PERFORMANCE_CONTRACT.maxFrameTimeP95Ms + EPS) {
    failures.push(`${prefix}frameMs p95 ${String(p95)} ms > ${PERFORMANCE_CONTRACT.maxFrameTimeP95Ms} ms @720p`)
  }
  const overBudget = frameMs.filter((ms) => ms > PERFORMANCE_CONTRACT.missedFrameThresholdMs).length
  const reportedMissed = frame.missedFrames
  if (!Number.isInteger(reportedMissed) || reportedMissed < 0) {
    failures.push(`${prefix}missedFrames missing or invalid`)
  } else if (reportedMissed !== PERFORMANCE_CONTRACT.maxMissedFrames || overBudget !== 0) {
    failures.push(`${prefix}missedFrames ${reportedMissed} / over-threshold intervals ${overBudget} != 0`)
  }
  if (frame.warmupFrames !== PERFORMANCE_CONTRACT.warmupFrames || frame.sampleFrames !== PERFORMANCE_CONTRACT.sampleFrames) {
    failures.push(`${prefix}sample protocol ${String(frame.warmupFrames)}+${String(frame.sampleFrames)} != ${PERFORMANCE_CONTRACT.warmupFrames}+${PERFORMANCE_CONTRACT.sampleFrames}`)
  }

  return {
    frame: pin.frame,
    beat: pin.beat,
    source: frame.enabled?.source ?? null,
    enabledCaptureId: frame.enabled?.captureId ?? null,
    disabledCaptureId: frame.disabled?.captureId ?? null,
    diff,
    drawCalls: { enabled: frame.enabled?.drawCalls ?? null, disabled: frame.disabled?.drawCalls ?? null },
    frameMsSamples: frameMs.length,
    frameMsP95: p95,
    missedFrames: reportedMissed ?? null,
    overBudgetIntervals: overBudget,
    warmupFrames: frame.warmupFrames ?? null,
    sampleFrames: frame.sampleFrames ?? null,
    measurements: frame.measurements ?? null,
  }
}

/**
 * Fail-closed evaluation of a named-host capture against all four pins.
 * Returns `{ pass, status, failures, frames, ... }`. Never returns PASS when
 * evidence is absent, synthetic, or echoed from a headless reference.
 */
export function evaluateHostParityCapture(capture, host) {
  const failures = []
  if (!isObj(host) || host.status !== 'AVAILABLE' || host.hostVerified !== true) {
    failures.push('host detection is not AVAILABLE / hostVerified; no GPU or host pixel claim permitted')
  }
  if (!isObj(capture)) {
    return {
      pass: false, status: 'FAIL',
      reason: 'missing-host-pixel-evidence',
      failures: ['host capture missing: no measured host frames available (no reference echo used)'],
      frames: {},
      contractClaim: 'NONE (no measured host frames)',
    }
  }
  const forbiddenDigests = checkEchoEvidence(capture, host, failures)
  if (!isObj(capture.performance) || capture.performance.width !== PERFORMANCE_CONTRACT.width || capture.performance.height !== PERFORMANCE_CONTRACT.height) {
    failures.push(`capture.performance must declare ${PERFORMANCE_CONTRACT.width}x${PERFORMANCE_CONTRACT.height} @720p`)
  }
  const framesById = new Map(Array.isArray(capture.frames) ? capture.frames.map((f) => [f?.frame, f]) : [])
  const frames = {}
  for (const pin of HEADLESS_PINS) {
    const frame = framesById.get(pin.frame)
    const evaluated = checkFrameEvidence(frame, pin, PIXEL_DIFF_THRESHOLDS[pin.frame], forbiddenDigests, failures)
    if (evaluated) frames[pin.frame] = evaluated
  }
  if (Object.keys(frames).length !== HEADLESS_PINS.length) {
    failures.push(`expected ${HEADLESS_PINS.length} pin frames, measured ${Object.keys(frames).length}`)
  }
  const pass = failures.length === 0
  return {
    pass,
    status: pass ? 'PASS' : 'FAIL',
    reason: pass ? 'measured-host-parity-pass' : 'host-capture-contract-failed',
    failures,
    frames,
    adapterVersion: HOST_PARITY_ADAPTER_VERSION,
    contractClaim: pass
      ? `PASS on recorded host ${host?.renderer?.unmaskedRenderer ?? host?.renderer?.renderer ?? 'unknown'} (measured 1280x720 host frames, enabled/disabled pins 239/240/360/816)`
      : 'NONE (measured host capture failed or incomplete; no cross-host claim)',
  }
}
