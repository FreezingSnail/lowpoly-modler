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
