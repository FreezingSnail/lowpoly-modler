/**
 * S04: open Catmull-Rom path sampling for `sweep-profile`.
 *
 * Pure helper beside the sweep builder in `primitives.ts`: the authored
 * polyline is validated with the shared {@link validateSweepPathPoints}
 * rules (open path, 2..64 points, no duplicates, no >=175° reversal),
 * then interpolated as a uniform Catmull-Rom curve (Three
 * `CatmullRomCurve3` with curveType `'catmullrom'` and tension 0.5, the
 * centred-secant/cubic-Hermite form of D02) and resampled by arc length
 * (`getSpacedPoints`): `steps` equal-arc intervals, `steps + 1` rings,
 * both endpoints reproduced exactly. The resampled polyline is
 * re-validated with the same path rules (zero-length segments, zero
 * tangents and reversals introduced by the curve reject) and then feeds
 * the existing parallel-transport sweep builder, counts and caps
 * unchanged. The polyline default (no spline fields) never reaches this
 * module, so legacy open and closed sweeps are byte-identical.
 *
 * `steps` is capped at 63 intervals so the resampled path (steps + 1
 * points) stays inside the shared 64-point sweep-path cap; 64 rejects.
 */

import * as THREE from 'three'
import type { Vec3 } from '../document'
import { validateSweepPathPoints, type SweepPathIssueReason } from '../primitives'

/** Path interpolation modes accepted by `sweep-profile` (design S04). */
export type SweepPathInterpolationMode = 'catmull-rom'

/** The `pathInterpolation` enum values, in declaration order. */
export const SWEEP_PATH_INTERPOLATION_VALUES = ['catmull-rom'] as const

/** Arc-spaced sample intervals for a spline sweep path, inclusive (S04). */
export const MIN_SPLINE_SWEEP_STEPS = 1
export const MAX_SPLINE_SWEEP_STEPS = 63

export type SplineSweepIssueCode =
  | 'invalid-sweep-path'
  | 'degenerate-sweep-path'
  | 'reversed-sweep-path'
  | 'invalid-sweep-path-interpolation'
  | 'invalid-sweep-path-steps'

/**
 * G6 bend-limit rejection. Deliberately NOT a `SplineSweepIssueCode`
 * member: the DSL layer maps every `SplineSweepIssueCode` onto
 * `EditDslIssueCode` (`liveEditorApi.ts` sweep-profile), and widening
 * that union requires a matching DSL code addition by the host owner.
 * This class carries the same `{code, field}` shape so the host can
 * map it explicitly when wiring G6 commands.
 */
export class SplineBendLimitError extends Error {
  readonly code = 'bend-limit-exceeded' as const
  readonly field = 'path'

  constructor(message: string) {
    super(message)
    this.name = 'SplineBendLimitError'
  }
}

/** G6 bundled-run offset validation rejection (same host-mapping note). */
export class BundledSplineOffsetError extends Error {
  readonly code = 'invalid-bundle-offset' as const
  readonly field: string

  constructor(field: string, message: string) {
    super(message)
    this.name = 'BundledSplineOffsetError'
    this.field = field
  }
}

/** Coded sampling rejection; the planner maps `code`/`field` onto its issue union. */
export class SplineSweepError extends Error {
  readonly code: SplineSweepIssueCode
  /** DSL field the rejection belongs to (`path`, `pathInterpolation`, `steps`). */
  readonly field: string

  constructor(code: SplineSweepIssueCode, field: string, message: string) {
    super(message)
    this.name = 'SplineSweepError'
    this.code = code
    this.field = field
  }
}

function fail(code: SplineSweepIssueCode, field: string, message: string): never {
  throw new SplineSweepError(code, field, message)
}

const CODE_BY_REASON: Record<SweepPathIssueReason, SplineSweepIssueCode> = {
  'invalid-path': 'invalid-sweep-path',
  'degenerate-path': 'degenerate-sweep-path',
  'reversed-path': 'reversed-sweep-path',
}

/**
 * Sample an open authored path as a Catmull-Rom curve at `steps`
 * arc-spaced intervals. `pathInterpolation` must be `'catmull-rom'`
 * (the only v1 mode); omitting it defaults to Catmull-Rom for direct
 * TS callers, while the DSL requires the field paired with `steps`.
 * Returns fresh `{x, y, z}` points with the authored endpoints exact.
 * Throws {@link SplineSweepError} on out-of-range steps, an unsupported
 * interpolation mode, an invalid authored path, a zero tangent anywhere
 * on the sampled curve, or a resampled path that violates the shared
 * sweep-path rules.
 */
export function sampleSplineSweepPath(
  path: readonly Vec3[],
  steps: number,
  pathInterpolation: SweepPathInterpolationMode = 'catmull-rom',
): Vec3[] {
  if (!Number.isSafeInteger(steps) || steps < MIN_SPLINE_SWEEP_STEPS || steps > MAX_SPLINE_SWEEP_STEPS) {
    fail(
      'invalid-sweep-path-steps',
      'steps',
      `expected steps to be a safe integer in the ${MIN_SPLINE_SWEEP_STEPS}-${MAX_SPLINE_SWEEP_STEPS} range; got ${String(steps)}`,
    )
  }
  if (!(SWEEP_PATH_INTERPOLATION_VALUES as readonly string[]).includes(pathInterpolation)) {
    fail(
      'invalid-sweep-path-interpolation',
      'pathInterpolation',
      `expected pathInterpolation to be "catmull-rom"; got ${JSON.stringify(pathInterpolation)}`,
    )
  }
  const authoredIssue = validateSweepPathPoints(path, false)
  if (authoredIssue !== null) {
    fail(CODE_BY_REASON[authoredIssue.reason], 'path', authoredIssue.message)
  }
  // Two controls have no interior Catmull-Rom span: the curve is the
  // straight segment itself, sampled linearly by arc length. (Three's
  // two-point Catmull-Rom parameterization is degenerate at the ends.)
  if (path.length === 2) {
    const [a, b] = path
    const sampled: Vec3[] = []
    for (let i = 0; i <= steps; i += 1) {
      if (i === 0) sampled.push({ x: a.x, y: a.y, z: a.z })
      else if (i === steps) sampled.push({ x: b.x, y: b.y, z: b.z })
      else {
        const f = i / steps
        sampled.push({ x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f, z: a.z + (b.z - a.z) * f })
      }
    }
    return sampled
  }
  const curve = new THREE.CatmullRomCurve3(
    path.map((p) => new THREE.Vector3(p.x, p.y, p.z)),
    false,
    'catmullrom',
    0.5,
  )
  // Bounded arc-length table: the placed points are at most 64 controls,
  // so a fixed subdivision budget keeps sampling cheap and deterministic.
  curve.arcLengthDivisions = 800
  const spaced = curve.getSpacedPoints(steps)
  const sampled: Vec3[] = spaced.map((p) => ({ x: p.x, y: p.y, z: p.z }))
  // Exact authored endpoints (copies, never aliases of the input).
  sampled[0] = { x: path[0].x, y: path[0].y, z: path[0].z }
  sampled[sampled.length - 1] = { x: path[path.length - 1].x, y: path[path.length - 1].y, z: path[path.length - 1].z }
  for (let i = 0; i < sampled.length; i += 1) {
    const p = sampled[i]
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y) || !Number.isFinite(p.z)) {
      fail('invalid-sweep-path', 'path', `spline sample ${i} is nonfinite`)
    }
    // Zero tangent at a sampled station: the sweep frame transport is
    // undefined there (Three returns a zero tangent for a zero derivative).
    const tangent = curve.getTangentAt(i / steps)
    const tangentLength = tangent.length()
    if (!Number.isFinite(tangentLength) || tangentLength < 1e-12) {
      fail(
        'degenerate-sweep-path',
        'path',
        `spline path has zero tangent at sampled point ${i}; the sampled curve stalls there`,
      )
    }
  }
  const resampledIssue = validateSweepPathPoints(sampled, false)
  if (resampledIssue !== null) {
    fail(CODE_BY_REASON[resampledIssue.reason], 'path', resampledIssue.message)
  }
  return sampled
}

/**
 * Resolve the effective sweep path for the planner: with neither spline
 * field present the authored path is returned as-is (legacy polyline,
 * closed sweeps included); with both present the path is arc-length
 * resampled. Exactly one field present, or any spline field combined
 * with `closed: true`, rejects — closed spline sweeps are not part of
 * v1 and stay on the polyline path.
 */
export function resolveSweepPath(
  path: readonly Vec3[],
  options: {
    pathInterpolation?: SweepPathInterpolationMode
    steps?: number
    closed?: boolean
  },
): Vec3[] {
  const hasInterpolation = options.pathInterpolation !== undefined
  const hasSteps = options.steps !== undefined
  if (!hasInterpolation && !hasSteps) {
    return path.map((p) => ({ x: p.x, y: p.y, z: p.z }))
  }
  if (options.closed === true) {
    if (hasInterpolation) {
      fail(
        'invalid-sweep-path-interpolation',
        'pathInterpolation',
        'pathInterpolation is not supported on a closed sweep in v1; omit it (and steps) for the legacy closed polyline',
      )
    }
    fail(
      'invalid-sweep-path-steps',
      'steps',
      'steps is not supported on a closed sweep in v1; omit it (and pathInterpolation) for the legacy closed polyline',
    )
  }
  if (!hasInterpolation) {
    fail(
      'invalid-sweep-path-interpolation',
      'pathInterpolation',
      'pathInterpolation is required when steps is present',
    )
  }
  if (!hasSteps) {
    fail(
      'invalid-sweep-path-steps',
      'steps',
      'steps is required when pathInterpolation is present',
    )
  }
  return sampleSplineSweepPath(path, options.steps as number, options.pathInterpolation)
}

/* ------------------------------------------------------------------ */
/* G6: bend-limit measurement and bundled parallel runs.               */
/* ------------------------------------------------------------------ */

/**
 * One interior bend station of a sampled path: the turn angle between the
 * incoming and outgoing segments and the circumradius of the three
 * consecutive points (the local bend radius a pipe/cable must respect).
 * A perfectly straight station reports turn 0 and `bendRadius: null`.
 */
export interface SplineBendStation {
  index: number
  turnDegrees: number
  bendRadius: number | null
}

export interface SplineBendViolation {
  index: number
  reason: 'turn' | 'radius'
  turnDegrees: number
  bendRadius: number | null
}

/** Declared bend limits for a sampled path (G6 service runs). */
export interface SplineBendLimits {
  /** Maximum turn between consecutive segments at any station, degrees. */
  maxTurnDegrees?: number
  /** Minimum allowed circumradius at any station (meters, path units). */
  minBendRadius?: number
}

export interface SplineBendReport {
  ok: boolean
  stations: SplineBendStation[]
  worstTurnDegrees: number
  worstStationIndex: number | null
  /** Smallest finite circumradius over all stations; null when all straight. */
  minBendRadius: number | null
  violations: SplineBendViolation[]
}

function subOf(a: Vec3, b: Vec3): THREE.Vector3 {
  return new THREE.Vector3(a.x - b.x, a.y - b.y, a.z - b.z)
}

/**
 * Measure per-station turn angles and bend radii of an already-sampled
 * path. Pure measurement: it never throws for limit violations (they are
 * reported in `violations`); malformed limits throw
 * {@link SplineSweepError} (`invalid-sweep-path-steps` is not reused —
 * a non-finite/negative limit is an `invalid-sweep-path` on `limits`).
 */
export function measureSplineBends(
  path: readonly Vec3[],
  limits: SplineBendLimits = {},
): SplineBendReport {
  const { maxTurnDegrees, minBendRadius } = limits
  if (
    maxTurnDegrees !== undefined &&
    (!Number.isFinite(maxTurnDegrees) || maxTurnDegrees <= 0 || maxTurnDegrees >= 180)
  ) {
    fail('invalid-sweep-path', 'limits.maxTurnDegrees', 'maxTurnDegrees must be finite and in (0, 180)')
  }
  if (minBendRadius !== undefined && (!Number.isFinite(minBendRadius) || minBendRadius <= 0)) {
    fail('invalid-sweep-path', 'limits.minBendRadius', 'minBendRadius must be finite and > 0')
  }
  const stations: SplineBendStation[] = []
  const violations: SplineBendViolation[] = []
  let worstTurnDegrees = 0
  let worstStationIndex: number | null = null
  let smallestRadius: number | null = null
  for (let i = 1; i + 1 < path.length; i += 1) {
    const incoming = subOf(path[i], path[i - 1])
    const outgoing = subOf(path[i + 1], path[i])
    const lenIn = incoming.length()
    const lenOut = outgoing.length()
    if (!(lenIn > 0) || !(lenOut > 0) || !Number.isFinite(lenIn) || !Number.isFinite(lenOut)) {
      fail('degenerate-sweep-path', 'path', `bend station ${i} has a zero-length segment; cannot measure its bend`)
    }
    const cosTurn = THREE.MathUtils.clamp(
      incoming.clone().normalize().dot(outgoing.clone().normalize()),
      -1,
      1,
    )
    const turnDegrees = (Math.acos(cosTurn) * 180) / Math.PI
    // Circumradius R = (a*b*c) / (4*Area) of the three consecutive points.
    const aLen = lenIn
    const bLen = lenOut
    const cLen = subOf(path[i + 1], path[i - 1]).length()
    const area2 = incoming.clone().cross(outgoing).length()
    const bendRadius = area2 > 1e-12 ? (aLen * bLen * cLen) / (2 * area2) : null
    stations.push({ index: i, turnDegrees, bendRadius })
    if (turnDegrees > worstTurnDegrees) {
      worstTurnDegrees = turnDegrees
      worstStationIndex = i
    }
    if (bendRadius !== null && (smallestRadius === null || bendRadius < smallestRadius)) {
      smallestRadius = bendRadius
    }
    if (maxTurnDegrees !== undefined && turnDegrees > maxTurnDegrees) {
      violations.push({ index: i, reason: 'turn', turnDegrees, bendRadius })
    }
    if (minBendRadius !== undefined && bendRadius !== null && bendRadius < minBendRadius) {
      violations.push({ index: i, reason: 'radius', turnDegrees, bendRadius })
    }
  }
  return {
    ok: violations.length === 0,
    stations,
    worstTurnDegrees,
    worstStationIndex,
    minBendRadius: smallestRadius,
    violations,
  }
}

/**
 * Throwing form of {@link measureSplineBends}: rejects with
 * {@link SplineBendLimitError} (`bend-limit-exceeded`) naming the worst
 * station when any declared limit is violated. Returns the passing
 * report otherwise.
 */
export function assertSplineBendLimits(
  path: readonly Vec3[],
  limits: SplineBendLimits,
): SplineBendReport {
  const report = measureSplineBends(path, limits)
  if (!report.ok) {
    const turn = report.violations.find((v) => v.reason === 'turn')
    const radius = report.violations.find((v) => v.reason === 'radius')
    const detail = turn
      ? `turn ${turn.turnDegrees.toFixed(3)} degrees at station ${turn.index} exceeds maxTurnDegrees ${limits.maxTurnDegrees}`
      : `bend radius ${radius?.bendRadius?.toFixed(6)} at station ${radius?.index} is below minBendRadius ${limits.minBendRadius}`
    throw new SplineBendLimitError(`bend limit exceeded: ${detail}`)
  }
  return report
}

function failOffset(field: string, message: string): never {
  throw new BundledSplineOffsetError(field, message)
}

/** Lateral bundle offset in the transported frame (normal / bitangent axes). */
export interface BundledPathOffset {
  normal: number
  bitangent: number
}

/** One transported frame station of a sampled centre path. */
export interface BundledPathFrame {
  point: Vec3
  tangent: Vec3
  normal: Vec3
  bitangent: Vec3
}

export interface BundledSplinePaths {
  centre: Vec3[]
  frames: BundledPathFrame[]
  /** One resampled offset path per requested offset, in input order. */
  runs: Vec3[][]
}

/** Most parallel runs one bundled sampling may plan (G6 budget guard). */
export const MAX_BUNDLED_SPLINE_RUNS = 64

function anyPerpendicular(tangent: THREE.Vector3): THREE.Vector3 {
  const axes = [
    new THREE.Vector3(1, 0, 0),
    new THREE.Vector3(0, 1, 0),
    new THREE.Vector3(0, 0, 1),
  ]
  let best: THREE.Vector3 | null = null
  let bestAlignment = Number.POSITIVE_INFINITY
  for (const axis of axes) {
    const alignment = Math.abs(axis.dot(tangent))
    if (alignment < bestAlignment) {
      bestAlignment = alignment
      best = axis.clone()
    }
  }
  const seed = best!
  return seed.addScaledVector(tangent, -seed.dot(tangent)).normalize()
}

/**
 * Sample a Catmull-Rom centre path (`steps` arc-spaced intervals, as
 * {@link sampleSplineSweepPath}) plus parallel-transport frames, and
 * offset it into `offsets.length` bundled runs. Frames follow the G4
 * handedness (X = tangent, Y = normal, Z = X x Y); the initial normal
 * is `upHint` projected perpendicular to the first tangent (least-
 * aligned world axis when omitted or parallel), then transported by
 * successive projection so no twist accumulates. Every run is
 * re-validated with the shared sweep-path rules. Deterministic: same
 * inputs reproduce the same runs bit-for-bit.
 */
export function sampleBundledSplinePaths(
  path: readonly Vec3[],
  options: {
    steps: number
    offsets: readonly BundledPathOffset[]
    upHint?: Vec3
  },
): BundledSplinePaths {
  if (!Array.isArray(options.offsets) || options.offsets.length < 1 || options.offsets.length > MAX_BUNDLED_SPLINE_RUNS) {
    failOffset(
      'offsets',
      `expected 1..${MAX_BUNDLED_SPLINE_RUNS} bundle offsets; got ${Array.isArray(options.offsets) ? options.offsets.length : 'non-array'}`,
    )
  }
  for (let i = 0; i < options.offsets.length; i += 1) {
    const offset = options.offsets[i]
    if (!offset || !Number.isFinite(offset.normal) || !Number.isFinite(offset.bitangent)) {
      failOffset(
        `offsets[${i}]`,
        `bundle offset ${i} must have finite normal/bitangent components`,
      )
    }
  }
  // A zero/nonfinite upHint falls back to the least-aligned axis below
  // rather than rejecting an otherwise usable bundle.
  const centre = sampleSplineSweepPath(path, options.steps, 'catmull-rom')
  const tangents: THREE.Vector3[] = centre.map((_, i) => {
    if (i === 0) return subOf(centre[1], centre[0]).normalize()
    if (i === centre.length - 1) {
      return subOf(centre[i], centre[i - 1]).normalize()
    }
    return subOf(centre[i + 1], centre[i - 1]).normalize()
  })
  const frames: BundledPathFrame[] = []
  let normal: THREE.Vector3
  const hint = options.upHint
  if (
    hint !== undefined &&
    Number.isFinite(hint.x) && Number.isFinite(hint.y) && Number.isFinite(hint.z) &&
    Math.hypot(hint.x, hint.y, hint.z) > 1e-12
  ) {
    const hintVec = new THREE.Vector3(hint.x, hint.y, hint.z)
    const projected = hintVec.clone().addScaledVector(tangents[0], -hintVec.dot(tangents[0]))
    normal = projected.lengthSq() > 1e-24 ? projected.normalize() : anyPerpendicular(tangents[0])
  } else {
    normal = anyPerpendicular(tangents[0])
  }
  for (let i = 0; i < centre.length; i += 1) {
    const tangent = tangents[i]
    // Parallel transport by projection (shortest-arc equivalent for the
    // small station steps sampling guarantees), then re-orthonormalize.
    normal = normal.clone().addScaledVector(tangent, -normal.dot(tangent))
    if (normal.lengthSq() <= 1e-24) normal = anyPerpendicular(tangent)
    normal = normal.normalize()
    const bitangent = new THREE.Vector3().crossVectors(tangent, normal)
    frames.push({
      point: { ...centre[i] },
      tangent: { x: tangent.x, y: tangent.y, z: tangent.z },
      normal: { x: normal.x, y: normal.y, z: normal.z },
      bitangent: { x: bitangent.x, y: bitangent.y, z: bitangent.z },
    })
  }
  const runs = options.offsets.map((offset, runIndex) => {
    const run = frames.map((frame) => ({
      x: frame.point.x + frame.normal.x * offset.normal + frame.bitangent.x * offset.bitangent,
      y: frame.point.y + frame.normal.y * offset.normal + frame.bitangent.y * offset.bitangent,
      z: frame.point.z + frame.normal.z * offset.normal + frame.bitangent.z * offset.bitangent,
    }))
    const issue = validateSweepPathPoints(run, false)
    if (issue !== null) {
      failOffset(`offsets[${runIndex}]`, `bundled run ${runIndex} is not a valid sweep path: ${issue.message}`)
    }
    return run
  })
  return { centre, frames, runs }
}

/**
 * Quaternion (XYZW) rotating local X/Y/Z onto a transported frame's
 * tangent/normal/bitangent axes — the placement rotation for clamps
 * and junction fittings riding a bundled run.
 */
export function bundledFrameQuaternion(frame: BundledPathFrame): {
  x: number
  y: number
  z: number
  w: number
} {
  const matrix = new THREE.Matrix4().makeBasis(
    new THREE.Vector3(frame.tangent.x, frame.tangent.y, frame.tangent.z),
    new THREE.Vector3(frame.normal.x, frame.normal.y, frame.normal.z),
    new THREE.Vector3(frame.bitangent.x, frame.bitangent.y, frame.bitangent.z),
  )
  const q = new THREE.Quaternion().setFromRotationMatrix(matrix)
  const length = Math.hypot(q.x, q.y, q.z, q.w)
  const scale = length > 0 && Number.isFinite(length) ? 1 / length : 1
  const signed = q.w * scale < 0 ? -1 : 1
  return { x: signed * q.x * scale, y: signed * q.y * scale, z: signed * q.z * scale, w: signed * q.w * scale }
}
