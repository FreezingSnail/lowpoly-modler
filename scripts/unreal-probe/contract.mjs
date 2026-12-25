/**
 * D7 (`lowpoly-modler-5pss.6.7`): pure sidecar → Unreal Sequencer binding
 * contract, evaluated without an Unreal host.
 *
 * This module is **data-only**. It converts landed D1–D4 sidecar schemas into
 * an explicit Unreal Level Sequence binding plan (centimetres, handedness,
 * camera cuts, event order, duplicate-instance identity, material and light
 * unit ledger) and reports every invariant violation instead of guessing.
 *
 * No function here claims Unreal playback success: observed host metrics are
 * accepted only via `compareWithReference({ source: 'host' })`, produced by
 * `ue_probe_template.py` from an actual editor session. Local contract results
 * always carry `source: 'contract-only'` and `hostVerified: false`.
 *
 * Candidate axis / FOV / intensity conventions are **unverified until a host
 * probe measures them**; the synthetic fixture contains a 1 m reference and
 * an asymmetric XYZ marker precisely so `measureAxisConvention()` can replace
 * the candidate with measured importer axes on a real editor.
 */
import { createHash } from 'node:crypto'

export const UNREAL_PROBE_CONTRACT_VERSION = 'unreal-probe-contract@1'
export const UNREAL_PROBE_SCHEMA_VERSION = 1
export const UNREAL_UNITS_PER_METRE = 100

/**
 * Candidate glTF (metres, +Y up, right-handed, -Z camera forward) → Unreal
 * (centimetres, +Z up, left-handed, +X camera forward) mapping:
 *
 *   (x, y, z)_gltf → (-z, x, y)_ue × 100
 *
 * Determinant -1 (one reflection, RHS → LHS). Basis correspondence:
 *   glTF +X (right)        → Unreal +Y (right)
 *   glTF +Y (up)           → Unreal +Z (up)
 *   glTF +Z (toward view)  → Unreal -X (backward)
 *   glTF -Z (camera fwd)   → Unreal +X (camera forward)
 *
 * Kept as `calibrationStatus: 'unverified'` until a host probe compares the
 * 1 m reference and asymmetric XYZ marker against the imported actors.
 */
export const UNREAL_CANDIDATE_CONVENTION = Object.freeze({
  unitsPerMetre: UNREAL_UNITS_PER_METRE,
  source: 'glTF metres, +Y up, +Z toward viewer, right-handed, camera forward -Z',
  target: 'Unreal centimetres, +Z up, +X forward, +Y right, left-handed, camera forward +X',
  axisMap: Object.freeze({ x: '-z', y: 'x', z: 'y' }),
  determinant: -1,
  handednessFlip: true,
  cameraForward: 'glTF local -Z → Unreal local +X',
  coneAngleUnit: 'degrees (unchanged; UE SpotLight inner/outer cone angle in degrees)',
  distanceUnit: 'centimetres (×100)',
  intensity: {
    point: 'candidate candela or unitless multiplier; renderer-relative K_cd unverified',
    spot: 'candidate candela or unitless multiplier; renderer-relative K_cd unverified',
    directional: 'candidate lux; renderer-relative K_lux unverified',
    conversion: 'targetIntensity = sourceLinearIntensity × K(profile, renderer)',
    calibrationStatus: 'unverified',
  },
  fov: 'source vertical FOV degrees; UE CameraComponent.FieldOfView is horizontal by default — candidate hFOV = 2*atan(tan(vFOV/2)*aspect), unverified',
  calibrationStatus: 'unverified',
})

const R = [
  [0, 0, -1],
  [1, 0, 0],
  [0, 1, 0],
]
const R_T = [
  [0, 1, 0],
  [0, 0, 1],
  [-1, 0, 0],
]

export function round6(n) {
  const v = Math.round(n * 1e6) / 1e6
  return Object.is(v, -0) ? 0 : v
}

export function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function isFiniteVec3(v) {
  return v !== null && typeof v === 'object'
    && typeof v.x === 'number' && Number.isFinite(v.x)
    && typeof v.y === 'number' && Number.isFinite(v.y)
    && typeof v.z === 'number' && Number.isFinite(v.z)
}

function isQuat(q) {
  return q !== null && typeof q === 'object'
    && ['x', 'y', 'z', 'w'].every((k) => typeof q[k] === 'number' && Number.isFinite(q[k]))
}

function vec(v) {
  if (!v || typeof v !== 'object') throw new TypeError('expected Vec3 {x,y,z}')
  for (const k of ['x', 'y', 'z']) {
    if (typeof v[k] !== 'number' || !Number.isFinite(v[k])) throw new TypeError(`invalid Vec3.${k}`)
  }
  return { x: v.x, y: v.y, z: v.z }
}

function matMul(a, b) {
  return [0, 1, 2].map((i) => [0, 1, 2].map((j) =>
    a[i][0] * b[0][j] + a[i][1] * b[1][j] + a[i][2] * b[2][j]))
}

function matVec(m, v) {
  return {
    x: m[0][0] * v.x + m[0][1] * v.y + m[0][2] * v.z,
    y: m[1][0] * v.x + m[1][1] * v.y + m[1][2] * v.z,
    z: m[2][0] * v.x + m[2][1] * v.y + m[2][2] * v.z,
  }
}

function quatToMatrix(q) {
  const { x, y, z, w } = q
  return [
    [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
    [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
    [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)],
  ]
}

function matrixToQuat(m) {
  const trace = m[0][0] + m[1][1] + m[2][2]
  let x, y, z, w
  if (trace > 0) {
    const s = Math.sqrt(trace + 1) * 2
    w = 0.25 * s
    x = (m[2][1] - m[1][2]) / s
    y = (m[0][2] - m[2][0]) / s
    z = (m[1][0] - m[0][1]) / s
  } else if (m[0][0] > m[1][1] && m[0][0] > m[2][2]) {
    const s = Math.sqrt(1 + m[0][0] - m[1][1] - m[2][2]) * 2
    w = (m[2][1] - m[1][2]) / s
    x = 0.25 * s
    y = (m[0][1] + m[1][0]) / s
    z = (m[0][2] + m[2][0]) / s
  } else if (m[1][1] > m[2][2]) {
    const s = Math.sqrt(1 + m[1][1] - m[0][0] - m[2][2]) * 2
    w = (m[0][2] - m[2][0]) / s
    x = (m[0][1] + m[1][0]) / s
    y = 0.25 * s
    z = (m[1][2] + m[2][1]) / s
  } else {
    const s = Math.sqrt(1 + m[2][2] - m[0][0] - m[1][1]) * 2
    w = (m[1][0] - m[0][1]) / s
    x = (m[0][2] + m[2][0]) / s
    y = (m[1][2] + m[2][1]) / s
    z = 0.25 * s
  }
  const len = Math.hypot(x, y, z, w)
  return { x: x / len, y: y / len, z: z / len, w: w / len }
}

/** Candidate metres +Y-up RHS → Unreal centimetres +Z-up LHS position. */
export function gltfPositionToUnrealCm(p, unitsPerMetre = UNREAL_UNITS_PER_METRE) {
  const v = vec(p)
  return {
    x: round6(-v.z * unitsPerMetre),
    y: round6(v.x * unitsPerMetre),
    z: round6(v.y * unitsPerMetre),
  }
}

/** Inverse of {@link gltfPositionToUnrealCm}; exact for the candidate axes. */
export function unrealCmToGltfPosition(p, unitsPerMetre = UNREAL_UNITS_PER_METRE) {
  const v = vec(p)
  return {
    x: round6(v.y / unitsPerMetre),
    y: round6(v.z / unitsPerMetre),
    z: round6(-v.x / unitsPerMetre),
  }
}

/** Conjugate an XYZW rotation by the reflection R: M_ue = R · M_gltf · Rᵀ. */
export function gltfQuaternionToUnreal(q) {
  const m = matMul(matMul(R, quatToMatrix(q)), R_T)
  return matrixToQuat(m)
}

export function quatDot(a, b) {
  return a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w
}

/** Shortest-arc angle between two unit XYZW quaternions, in degrees. */
export function quaternionAngleDegrees(a, b) {
  const cosine = Math.min(1, Math.abs(quatDot(a, b)))
  return round6((2 * Math.acos(cosine) * 180) / Math.PI)
}

export function rotateByQuaternion(v, q) {
  const p = vec(v)
  return matVec(quatToMatrix(q), p)
}

export function cameraForwardGltf(q) {
  return rotateByQuaternion({ x: 0, y: 0, z: -1 }, q)
}

export function cameraForwardUnreal(q) {
  return rotateByQuaternion({ x: 1, y: 0, z: 0 }, q)
}

/** Candidate vertical → horizontal FOV (Unreal CameraComponent default). */
export function horizontalFovFromVerticalDegrees(verticalDegrees, aspect = 16 / 9) {
  if (!(verticalDegrees > 0 && verticalDegrees < 180) || !(aspect > 0)) {
    throw new RangeError('verticalDegrees must be in (0,180) and aspect > 0')
  }
  const halfTan = Math.tan((verticalDegrees * Math.PI) / 360)
  return round6((2 * Math.atan(halfTan * aspect) * 180) / Math.PI)
}

/**
 * Derive the importer's actual metres→cm axis map from ≥3 independent
 * (gltfPosition, unrealPositionCm) observations on a real host, then compare
 * it against the candidate convention. Returns `measured: false` when the
 * samples are insufficient or degenerate.
 */
export function measureAxisConvention(samples) {
  if (!Array.isArray(samples) || samples.length < 3) {
    return { measured: false, reason: 'need at least 3 independent glTF→Unreal position correspondences' }
  }
  const rows = []
  for (const s of samples) {
    const g = vec(s.gltf)
    const u = vec(s.unrealCm)
    rows.push([g.x, g.y, g.z, 1, u.x, u.y, u.z])
  }
  const solve = (column) => {
    const m = rows.map(([a, b, c, d, ux, uy, uz]) => [a, b, c, d, column === 0 ? ux : column === 1 ? uy : uz])
    for (let col = 0; col < 4; col += 1) {
      let pivot = col
      for (let r = col + 1; r < 4; r += 1) if (Math.abs(m[r][col]) > Math.abs(m[pivot][col])) pivot = r
      if (Math.abs(m[pivot][col]) < 1e-9) return null
      ;[m[col], m[pivot]] = [m[pivot], m[col]]
      const div = m[col][col]
      for (let k = col; k < 5; k += 1) m[col][k] /= div
      for (let r = 0; r < 4; r += 1) {
        if (r === col) continue
        const factor = m[r][col]
        for (let k = col; k < 5; k += 1) m[r][k] -= factor * m[col][k]
      }
    }
    return [m[0][4], m[1][4], m[2][4], m[3][4]]
  }
  const rx = solve(0)
  const ry = solve(1)
  const rz = solve(2)
  if (rx === null || ry === null || rz === null) {
    return { measured: false, reason: 'degenerate marker basis; source positions are not affine-independent' }
  }
  const linear = [rx.slice(0, 3), ry.slice(0, 3), rz.slice(0, 3)]
  const translation = [rx[3], ry[3], rz[3]]
  const det = linear[0][0] * (linear[1][1] * linear[2][2] - linear[1][2] * linear[2][1])
    - linear[0][1] * (linear[1][0] * linear[2][2] - linear[1][2] * linear[2][0])
    + linear[0][2] * (linear[1][0] * linear[2][1] - linear[1][1] * linear[2][0])
  const norm = Math.cbrt(Math.abs(det))
  const normalized = linear.map((row) => row.map((v) => round6(v / (norm === 0 ? 1 : norm))))
  const candidate = [
    [0, 0, -1],
    [1, 0, 0],
    [0, 1, 0],
  ]
  const maxAxisError = Math.max(...normalized.flatMap((row, i) => row.map((v, j) => Math.abs(v - candidate[i][j]))))
  let maxScaleError = 0
  let maxTranslationError = 0
  for (const s of samples) {
    const g = vec(s.gltf)
    const predicted = matVec(linear, g)
    const u = vec(s.unrealCm)
    maxScaleError = Math.max(maxScaleError, Math.hypot(predicted.x - u.x + translation[0], predicted.y - u.y + translation[1], predicted.z - u.z + translation[2]))
  }
  for (const t of translation) maxTranslationError = Math.max(maxTranslationError, Math.abs(t))
  return {
    measured: true,
    unitsPerMetre: round6(norm),
    determinant: round6(det / (norm ** 3)),
    handednessFlip: det < 0,
    linear: normalized.map((row) => row.map(round6)),
    translation: translation.map(round6),
    maxResidualCm: round6(maxScaleError),
    matchesCandidate: Math.abs(norm - UNREAL_UNITS_PER_METRE) < 1e-3 && det < 0 && maxAxisError < 1e-3,
    calibrationStatus: 'measured-on-host',
  }
}

function byString(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requireArray(value, label, errors) {
  if (!Array.isArray(value)) {
    errors.push(`${label} must be an array`)
    return []
  }
  return value
}

export function sidecarFingerprint(sidecars) {
  return sha256Hex(JSON.stringify(sidecars))
}

/** Stable Unreal possessable binding id for a source camera / instance node. */
export function unrealBindingId(kind, stableId) {
  return `unreal:${kind}:${String(stableId).replace(/[^A-Za-z0-9._:-]/gu, '_')}`
}

function frameRateOf(sidecars, errors) {
  const rate = sidecars?.shot?.header?.conventions?.outputFrameRate
    ?? sidecars?.bake?.header?.conventions?.outputFrameRate
  if (!isRecord(rate) || !Number.isSafeInteger(rate.numerator) || !Number.isSafeInteger(rate.denominator)
    || rate.numerator <= 0 || rate.denominator <= 0) {
    errors.push('missing or invalid outputFrameRate in sidecar header')
    return { numerator: 24, denominator: 1 }
  }
  return { numerator: rate.numerator, denominator: rate.denominator }
}

/**
 * Convert explicit D3 half-open camera cut spans into Unreal Level Sequence
 * `MovieSceneCameraCutTrack` sections with stable possessable bindings.
 */
export function mapCutsToLevelSequence(sidecars) {
  const errors = []
  const warnings = []
  const rate = frameRateOf(sidecars, errors)
  const shot = sidecars?.shot ?? {}
  const bake = sidecars?.bake ?? {}
  const selection = shot.cameraSelection ?? {}
  const spans = requireArray(selection.spans, 'shot.cameraSelection.spans', errors)
  const cameras = requireArray(shot.cameras, 'shot.cameras', errors)
  const ortho = requireArray(shot.orthographicCameras, 'shot.orthographicCameras', errors)
  const lensKeys = requireArray(shot.lens?.keys, 'shot.lens.keys', errors)
  const d2Cuts = requireArray(bake.cuts, 'bake.cuts', errors)

  const cameraById = new Map()
  for (const c of cameras) cameraById.set(c.sourceId, c)
  const orthoById = new Map()
  for (const c of ortho) orthoById.set(c.sourceId, c)

  const bindings = []
  const seenBindings = new Set()
  const sections = []
  const seenCutIds = new Set()
  const sortedSpans = [...spans].sort((a, b) => a.outputFrame - b.outputFrame || byString(a.cutId, b.cutId))
  const d2CutIds = new Set(d2Cuts.map((c) => c.cutId))
  if (selection.basis !== 'explicit-cut-spans') {
    errors.push(`cameraSelection.basis must be explicit-cut-spans, got ${String(selection.basis)}`)
  }
  for (let i = 0; i < sortedSpans.length; i += 1) {
    const span = sortedSpans[i]
    if (!Number.isSafeInteger(span.outputFrame) || !Number.isSafeInteger(span.spanEndOutputFrameExclusive)) {
      errors.push(`cut "${span.cutId}" has non-integer output frame bounds`)
      continue
    }
    if (!(span.spanEndOutputFrameExclusive > span.outputFrame)) {
      errors.push(`cut "${span.cutId}" has non-positive duration [${span.outputFrame}, ${span.spanEndOutputFrameExclusive})`)
    }
    if (seenCutIds.has(span.cutId)) errors.push(`duplicate cutId "${span.cutId}"`)
    seenCutIds.add(span.cutId)
    if (d2Cuts.length > 0 && !d2CutIds.has(span.cutId)) {
      errors.push(`cut "${span.cutId}" has no matching D2 bake.cuts span`)
    }
    if (i > 0) {
      const prev = sortedSpans[i - 1]
      if (prev.spanEndOutputFrameExclusive !== span.outputFrame) {
        errors.push(`cut gap/overlap between "${prev.cutId}" ending ${prev.spanEndOutputFrameExclusive} and "${span.cutId}" starting ${span.outputFrame}`)
      }
    }
    const camera = cameraById.get(span.cameraId) ?? orthoById.get(span.cameraId)
    if (camera === undefined) {
      errors.push(`cut "${span.cutId}" references unknown camera "${span.cameraId}"`)
      continue
    }
    const bindingId = unrealBindingId('camera', camera.sourceId)
    if (!seenBindings.has(bindingId)) {
      seenBindings.add(bindingId)
      bindings.push({
        bindingId,
        sourceId: camera.sourceId,
        runtimeName: camera.runtimeName,
        projection: camera.projection,
        orthographicNotConverted: camera.projection === 'orthographic',
      })
    }
    const cutLensKeys = lensKeys
      .filter((k) => k.cutId === span.cutId || (k.cameraId === span.cameraId && k.outputFrame >= span.outputFrame && k.outputFrame < span.spanEndOutputFrameExclusive))
      .sort((a, b) => a.outputFrame - b.outputFrame)
      .map((k) => ({
        outputFrame: k.outputFrame,
        outputSeconds: k.outputSeconds,
        projection: k.projection,
        fovVerticalDegrees: k.fovDegrees,
        fovHorizontalDegreesCandidate: k.fovDegrees === null ? null : horizontalFovFromVerticalDegrees(k.fovDegrees),
        orthoHeightCm: k.orthoHeight === null ? null : round6(k.orthoHeight * UNREAL_UNITS_PER_METRE),
        shift: k.shift,
      }))
    sections.push({
      cutId: span.cutId,
      d1CutId: span.d1CutId ?? span.cutId,
      cameraId: span.cameraId,
      bindingId,
      projection: span.projection ?? camera.projection,
      startFrame: span.outputFrame,
      endFrameExclusive: span.spanEndOutputFrameExclusive,
      startSeconds: round6((span.outputFrame * rate.denominator) / rate.numerator),
      endSeconds: round6((span.spanEndOutputFrameExclusive * rate.denominator) / rate.numerator),
      durationFrames: span.spanEndOutputFrameExclusive - span.outputFrame,
      lensKeys: cutLensKeys,
      ownedEventIds: [...(d2Cuts.find((c) => c.cutId === span.cutId)?.ownedEventIds ?? [])],
    })
  }
  if (sortedSpans.length > 0 && sortedSpans[0].outputFrame !== 0) {
    errors.push(`first cut starts at frame ${sortedSpans[0].outputFrame}, expected 0`)
  }
  if (ortho.length > 0) {
    warnings.push(`${ortho.length} orthographic camera(s) carried verbatim; no perspective conversion`)
  }
  if (selection.placement === 'sidecar') {
    warnings.push('camera selection is sidecar-only; the adapter must author MovieSceneCameraCutSection entries from cut spans')
  }
  return {
    displayRate: rate,
    sequenceBindingSchema: 'unreal-level-sequence-camera-cut@1',
    placement: selection.placement ?? 'sidecar',
    bindings,
    sections,
    ok: errors.length === 0,
    errors,
    warnings,
    calibrationStatus: 'unverified',
  }
}

/**
 * Convert D2 ordered half-open retimed marker events into Sequencer event keys,
 * preserving deterministic boundary order and the single terminal hold.
 */
export function mapEventsToSequencer(sidecars, options = {}) {
  const errors = []
  const warnings = []
  const rate = frameRateOf(sidecars, errors)
  const events = requireArray(sidecars?.bake?.events, 'bake.events', errors)
  const cuts = requireArray(sidecars?.bake?.cuts, 'bake.cuts', errors)
  const retimeFrames = options.retimeFrames ?? 0
  if (!Number.isSafeInteger(retimeFrames) || retimeFrames < 0) {
    errors.push(`retimeFrames must be a non-negative integer, got ${String(retimeFrames)}`)
  }
  const cutById = new Map(cuts.map((c) => [c.cutId, c]))
  const endFrame = sidecars?.bake?.sequence?.duration?.outputFrame
  const sorted = [...events].sort((a, b) =>
    a.outputFrame - b.outputFrame || a.boundaryOrder - b.boundaryOrder || byString(a.eventId, b.eventId))

  const keys = []
  const seenIds = new Set()
  let terminalOwners = 0
  for (const event of sorted) {
    if (!Number.isSafeInteger(event.outputFrame) || !Number.isSafeInteger(event.spanEndOutputFrameExclusive)) {
      errors.push(`event "${event.eventId}" has non-integer output frame bounds`)
      continue
    }
    if (seenIds.has(event.eventId)) errors.push(`duplicate eventId "${event.eventId}"`)
    seenIds.add(event.eventId)
    if (!(event.spanEndOutputFrameExclusive >= event.outputFrame)) {
      errors.push(`event "${event.eventId}" has inverted half-open ownership span`)
    }
    const isTerminal = event.terminalHoldOwner === true
    const cut = cutById.get(event.cutId)
    if (cut === undefined) {
      errors.push(`event "${event.eventId}" references unknown cut "${event.cutId}"`)
    } else if (isTerminal) {
      // D2 terminal hold: a single event at the sequence end boundary, owned
      // by the last cut and holding [endFrame, endFrame + terminalHoldFrames).
      if (event.outputFrame !== cut.spanEndOutputFrameExclusive || (typeof endFrame === 'number' && event.outputFrame !== endFrame)) {
        errors.push(`terminal event "${event.eventId}" at frame ${event.outputFrame} must sit at the last cut end ${cut.spanEndOutputFrameExclusive} (sequence end ${String(endFrame)})`)
      }
    } else if (event.outputFrame < cut.outputFrame || event.outputFrame >= cut.spanEndOutputFrameExclusive) {
      errors.push(`event "${event.eventId}" at frame ${event.outputFrame} falls outside owning cut [${cut.outputFrame}, ${cut.spanEndOutputFrameExclusive})`)
    }
    if (isTerminal) terminalOwners += 1
    keys.push({
      eventId: event.eventId,
      name: event.name,
      sourceId: event.sourceId,
      clipId: event.clipId,
      outputFrame: event.outputFrame + retimeFrames,
      outputSeconds: round6(((event.outputFrame + retimeFrames) * rate.denominator) / rate.numerator),
      spanEndOutputFrameExclusive: event.spanEndOutputFrameExclusive + retimeFrames,
      terminalHoldFrames: isTerminal ? Math.max(0, event.spanEndOutputFrameExclusive - event.outputFrame) : 0,
      cutId: event.cutId,
      cameraId: event.cameraId,
      boundaryOrder: event.boundaryOrder,
      boundarySize: event.boundarySize,
      terminalHoldOwner: isTerminal,
      dispatchOrder: keys.length,
    })
  }
  for (let i = 1; i < keys.length; i += 1) {
    const prevTerminal = keys[i - 1].terminalHoldOwner
    if (keys[i].outputFrame < keys[i - 1].outputFrame) {
      errors.push(`event order is not monotonic at "${keys[i].eventId}"`)
    } else if (!prevTerminal && keys[i].outputFrame === keys[i - 1].outputFrame && keys[i].boundaryOrder <= keys[i - 1].boundaryOrder) {
      errors.push(`same-boundary events out of boundaryOrder at "${keys[i].eventId}"`)
    }
  }
  if (events.length > 0 && terminalOwners !== 1) {
    errors.push(`expected exactly 1 terminalHoldOwner event, found ${terminalOwners}`)
  }
  if (terminalOwners === 1) {
    const terminal = keys.find((k) => k.terminalHoldOwner)
    if (typeof endFrame === 'number' && terminal.outputFrame !== endFrame + retimeFrames) {
      errors.push(`terminalHoldOwner "${terminal.eventId}" at frame ${terminal.outputFrame}, expected sequence end ${endFrame + retimeFrames}`)
    }
  }
  if (sidecars?.shot?.header?.conventions?.eventOwnership !== undefined) {
    // D2 retimed events use half-open spans; no implicit boundary duplication.
    warnings.push('Event dispatch is half-open [frame, nextFrame); runtime handlers stay in the game.')
  }
  return {
    eventTrackSchema: 'unreal-sequencer-events@1',
    displayRate: rate,
    retimeFrames,
    keys,
    ok: errors.length === 0,
    errors,
    warnings,
  }
}

/**
 * Map D4 duplicate instances onto Unreal assets and possessable bindings:
 * one shared static mesh/Blueprint asset per family, one distinct Sequencer
 * binding per instance, with clip and socket identity preserved by node map.
 */
export function mapDuplicateInstances(prefabs) {
  const errors = []
  const warnings = []
  const plan = prefabs ?? {}
  const families = requireArray(plan.families, 'prefabs.families', errors)
  const instances = requireArray(plan.instances, 'prefabs.instances', errors)
  const familyById = new Map(families.map((f) => [f.familyId, f]))
  const assets = families.map((f) => ({
    assetId: f.assetId,
    familyId: f.familyId,
    sourceRootId: f.sourceRootId,
    rootKind: f.rootKind,
    sharedMaterialIds: [...(f.sharedAsset?.materialIds ?? [])],
    sharedTextureIds: [...(f.sharedAsset?.textureIds ?? [])],
    sockets: [...(f.sharedAsset?.sockets ?? [])],
    clips: [...(f.sharedAsset?.clips ?? [])],
  }))
  const actors = []
  const seenActorBindings = new Set()
  const byAsset = new Map()
  for (const inst of instances) {
    const family = familyById.get(inst.familyId)
    if (family === undefined) {
      errors.push(`instance "${inst.instanceId}" references unknown family "${inst.familyId}"`)
      continue
    }
    if (inst.assetId !== family.assetId) {
      errors.push(`instance "${inst.instanceId}" assetId "${inst.assetId}" disagrees with family assetId "${family.assetId}"`)
    }
    const bindingId = unrealBindingId('possessable', inst.instanceId)
    if (seenActorBindings.has(bindingId)) errors.push(`duplicate possessable bindingId "${bindingId}"`)
    seenActorBindings.add(bindingId)
    const nodeMap = requireArray(inst.nodeMap, `instance "${inst.instanceId}".nodeMap`, errors)
    const instanceNodeIds = new Set(nodeMap.map((e) => e.instanceNodeId))
    for (const binding of inst.clipBindings ?? []) {
      if (!instanceNodeIds.has(binding.instanceNodeId)) {
        errors.push(`instance "${inst.instanceId}" clipBinding targets unknown node "${binding.instanceNodeId}"`)
      }
    }
    for (const socket of inst.socketBindings ?? []) {
      if (!instanceNodeIds.has(socket.instanceGroupId)) {
        errors.push(`instance "${inst.instanceId}" socketBinding references unknown node "${socket.instanceGroupId}"`)
      }
      if (socket.preserved !== true) {
        errors.push(`instance "${inst.instanceId}" socket "${socket.name}" is not preserved`)
      }
    }
    const actor = {
      instanceId: inst.instanceId,
      bindingId,
      assetId: inst.assetId,
      rootId: inst.rootId,
      isSource: inst.isSource,
      lodId: inst.lodId,
      lodVariantId: inst.lodVariantId,
      nodeMap: nodeMap.map((e) => ({ sourceNodeId: e.sourceNodeId, instanceNodeId: e.instanceNodeId })),
      clipBindings: [...(inst.clipBindings ?? [])],
      socketBindings: [...(inst.socketBindings ?? [])],
    }
    actors.push(actor)
    const group = byAsset.get(inst.assetId) ?? []
    group.push(actor)
    byAsset.set(inst.assetId, group)
  }
  const duplicates = [...byAsset.entries()]
    .filter(([, group]) => group.length > 1)
    .map(([assetId, group]) => ({
      assetId,
      instanceCount: group.length,
      instanceIds: group.map((a) => a.instanceId),
      bindingIds: group.map((a) => a.bindingId),
      sharedAssetOk: true,
      distinctBindingsOk: new Set(group.map((a) => a.bindingId)).size === group.length,
      clipIdentityOk: group.every((a) => a.clipBindings.length > 0),
      socketIdentityOk: group.every((a) => a.socketBindings.length > 0),
    }))
  if (plan.integrity !== undefined) {
    if (plan.integrity.writesAttempted !== false || plan.integrity.sourcesMutated !== false) {
      errors.push('D4 plan integrity reports writesAttempted or sourcesMutated')
    }
  }
  if (duplicates.length === 0) {
    warnings.push('no duplicate instances in fixture; instance-sharing invariant not exercised')
  }
  return {
    instanceSchema: 'unreal-prefab-instances@1',
    assets,
    actors,
    duplicates,
    ok: errors.length === 0,
    errors,
    warnings,
  }
}

/** Material, light and unit conversion ledger with explicit exclusions. */
export function buildConversionLedger(sidecars) {
  const warnings = []
  const shot = sidecars?.shot ?? {}
  const lights = requireArray(shot.lights, 'shot.lights', [])
  const unsupportedLights = requireArray(shot.unsupportedLights, 'shot.unsupportedLights', [])
  const materials = requireArray(shot.materials, 'shot.materials', [])
  const effects = requireArray(shot.effects, 'shot.effects', [])
  const conversions = shot.header?.conversions ?? {}
  const ledger = {
    length: {
      sourceUnit: 'metres',
      targetUnit: 'centimetres',
      factor: UNREAL_UNITS_PER_METRE,
      candidateAxisMap: UNREAL_CANDIDATE_CONVENTION.axisMap,
      candidateDeterminant: UNREAL_CANDIDATE_CONVENTION.determinant,
      calibrationStatus: 'unverified',
    },
    angle: {
      coneUnit: 'degrees',
      fovSource: 'degrees (vertical)',
      fovTargetCandidate: 'degrees (horizontal via aspect)',
      calibrationStatus: 'unverified',
    },
    lights: lights.map((l) => ({
      sourceId: l.sourceId,
      kind: l.kind,
      intensitySource: 'linear-multiplier',
      intensityTargetUnit: conversions.intensityTargetUnit ?? 'unresolved',
      calibrationStatus: 'unverified',
      sampleCount: (l.keys ?? []).length,
      coneDegrees: (l.keys ?? []).some((k) => k.outerConeAngleDegrees !== null),
      rangeCm: (l.keys ?? []).map((k) => k.range === null ? null : round6(k.range * UNREAL_UNITS_PER_METRE)),
    })),
    materials: materials.map((m) => ({
      sourceId: m.sourceId,
      colorSpace: m.colorSpace,
      blending: m.blending,
      sampleCount: (m.keys ?? []).length,
      fogOrdering: m.fogOrdering,
      glowResponse: m.glowResponse,
    })),
    exclusions: {
      unsupportedLights: unsupportedLights.map((l) => ({
        sourceId: l.sourceId,
        kind: l.kind,
        status: l.status,
        reason: l.reason,
        downgradedToPoint: false,
      })),
      omittedEffects: effects.filter((e) => e.status === 'omitted').map((e) => ({ feature: e.feature, reason: e.reason })),
      errorEffects: effects.filter((e) => e.status === 'error').map((e) => ({ feature: e.feature, reason: e.reason })),
      sideCars: effects.filter((e) => e.status === 'sidecar').map((e) => ({ feature: e.feature, destination: e.sidecarDestination })),
      orthographicCameras: (shot.orthographicCameras ?? []).map((c) => ({ sourceId: c.sourceId, notConvertedToPerspective: true })),
    },
  }
  if (conversions.calibrationStatus !== 'unverified') {
    warnings.push(`sidecar calibrationStatus is ${String(conversions.calibrationStatus)}; renderer-relative intensity still requires host measurement`)
  }
  if (conversions.targetDistanceUnit !== undefined && conversions.targetDistanceUnit !== 'centimetres') {
    warnings.push(`sidecar targetDistanceUnit is ${String(conversions.targetDistanceUnit)}; Unreal adapter applies ×100 to source metres for centimetre targets`)
  }
  return { ...ledger, warnings }
}

/**
 * Compare observed poses/events against the native reference. Accepts only
 * `source: 'host'` measurements emitted by a real Unreal probe; local
 * contract calculations never set `hostVerified: true`.
 */
export function compareWithReference({ observed, reference, tolerances = {} } = {}) {
  const limits = {
    framingPixels: 1,
    aimDegrees: 0.1,
    positionCm: 0.1,
    eventTimingSamples: 0.5,
    ...tolerances,
  }
  const source = observed?.source === 'host' && observed.hostVerified === true ? 'host' : 'contract-only'
  const hostVerified = source === 'host'
  const poseErrors = []
  const eventErrors = []
  const fps = reference?.outputFrameRate ?? 24
  const sampleDuration = 1 / fps
  for (const sample of reference?.samples ?? []) {
    const obs = (observed?.samples ?? []).find((s) => s.sampleId === sample.sampleId)
    if (obs === undefined) {
      poseErrors.push({ sampleId: sample.sampleId, reason: 'missing observed sample', severity: 'error', pass: false })
      continue
    }
    const missing = []
    if (hostVerified && obs.observedFromEditor !== true) missing.push('not observed from editor')
    if (!isFiniteVec3(obs.positionCm)) missing.push('missing measured position')
    const expectedRotation = sample.rotation ?? sample.rotationUnreal
    const hasAim = typeof obs.aimErrorDegrees === 'number' && Number.isFinite(obs.aimErrorDegrees)
    const canDeriveAim = !hasAim && isQuat(obs.rotation) && isQuat(expectedRotation)
    if (!hasAim && !canDeriveAim) missing.push('missing measured aim')
    if (typeof obs.framingErrorPixels !== 'number' || !Number.isFinite(obs.framingErrorPixels)) missing.push('missing measured framing')
    if (missing.length > 0) {
      poseErrors.push({ sampleId: sample.sampleId, reason: missing.join('; '), severity: 'error', pass: false })
      continue
    }
    const expectedPosition = sample.positionCm ?? sample.markerCm
    const positionErrorCm = Math.hypot(
      obs.positionCm.x - expectedPosition.x,
      obs.positionCm.y - expectedPosition.y,
      obs.positionCm.z - expectedPosition.z,
    )
    const aimErrorDegrees = hasAim ? obs.aimErrorDegrees : quaternionAngleDegrees(obs.rotation, expectedRotation)
    const framingErrorPixels = obs.framingErrorPixels
    poseErrors.push({
      sampleId: sample.sampleId,
      positionErrorCm: round6(positionErrorCm),
      aimErrorDegrees: round6(aimErrorDegrees),
      framingErrorPixels: round6(framingErrorPixels),
      pass: positionErrorCm <= limits.positionCm && aimErrorDegrees <= limits.aimDegrees && framingErrorPixels <= limits.framingPixels,
    })
  }
  for (const event of reference?.events ?? []) {
    const obs = (observed?.events ?? []).find((e) => e.eventId === event.eventId)
    if (obs === undefined || obs.eventId === null || obs.eventId === undefined) {
      eventErrors.push({ eventId: event.eventId, reason: 'missing readable Sequencer event key', severity: 'error', pass: false })
      continue
    }
    if (hostVerified && (obs.readbackOk !== true || typeof obs.keyHandle !== 'string' || obs.keyHandle === 'None')) {
      eventErrors.push({ eventId: event.eventId, reason: 'event key not verified by Sequencer readback', severity: 'error', pass: false })
      continue
    }
    if (typeof obs.outputFrame !== 'number' || !Number.isFinite(obs.outputFrame)) {
      eventErrors.push({ eventId: event.eventId, reason: 'missing observed event frame', severity: 'error', pass: false })
      continue
    }
    const timingErrorSamples = Math.abs(obs.outputFrame - event.outputFrame)
    eventErrors.push({
      eventId: event.eventId,
      expectedFrame: event.outputFrame,
      observedFrame: obs.outputFrame,
      timingErrorSamples,
      orderMatches: obs.dispatchOrder === event.dispatchOrder,
      pass: timingErrorSamples <= limits.eventTimingSamples && obs.dispatchOrder === event.dispatchOrder,
    })
  }
  const posePass = poseErrors.length > 0 && poseErrors.every((e) => e.pass === true)
  const eventPass = eventErrors.length > 0 && eventErrors.every((e) => e.pass === true)
  return {
    source,
    hostVerified,
    status: hostVerified ? (posePass && eventPass ? 'PASS' : 'FAIL') : 'UNVERIFIED',
    tolerances: limits,
    sampleDurationSeconds: round6(sampleDuration),
    poseErrors,
    eventErrors,
    pass: hostVerified && posePass && eventPass,
  }
}

/** Assemble the exact spec handed to the UE Python Editor Utility template. */
export function buildUnrealProbeSpec(sidecars, options = {}) {
  const cuts = mapCutsToLevelSequence(sidecars)
  const events = mapEventsToSequencer(sidecars)
  const instances = mapDuplicateInstances(sidecars.prefabs)
  const ledger = buildConversionLedger(sidecars)
  const errors = [
    ...cuts.errors.map((e) => `cuts: ${e}`),
    ...events.errors.map((e) => `events: ${e}`),
    ...instances.errors.map((e) => `instances: ${e}`),
  ]
  return {
    schemaVersion: UNREAL_PROBE_SCHEMA_VERSION,
    contractVersion: UNREAL_PROBE_CONTRACT_VERSION,
    fixtureId: options.fixtureId ?? 'unreal-cinematic-probe',
    fixtureDir: options.fixtureDir ?? null,
    retimeSeconds: options.retimeSeconds ?? 4,
    retimeFramesAtOutputRate: (options.retimeSeconds ?? 4) * cuts.displayRate.numerator / cuts.displayRate.denominator,
    disposableProjectDir: options.disposableProjectDir ?? null,
    editorCmdPath: options.editorCmdPath ?? null,
    importPathPin: options.importPathPin ?? 'interchange-gltf',
    convention: UNREAL_CANDIDATE_CONVENTION,
    cuts,
    events,
    instances,
    ledger,
    sidecars: {
      manifest: sidecars.manifest ?? null,
      bake: sidecars.bake ?? null,
      shot: sidecars.shot ?? null,
      prefabs: sidecars.prefabs ?? null,
    },
    contractOk: errors.length === 0,
    contractErrors: errors,
    hostVerified: false,
  }
}
