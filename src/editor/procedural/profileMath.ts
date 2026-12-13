/**
 * D02: pure bounded scalar profiles, vector section curves and normalized
 * station schedules. No editor state, no network, no ambient globals: the
 * same helpers serve the edit planner, TS builders and the sampler demo.
 *
 * Modes (design section D, budgets section B):
 * - `linear`: straight between knots at actual knot positions.
 * - `smooth`: smoothstep 3u^2 - 2u^3 per interval (zero end slope).
 * - `catmull-rom`: cubic Hermite per component, centered secants at
 *   interior knots and one-sided secants at the ends, each tangent scaled
 *   by the current interval length. Collinear data stays exactly linear.
 * - `bezier`: cubic Bernstein per interval from explicit outgoing and
 *   incoming control values (`out` on the left knot, `in` on the right).
 *
 * Scalar knots are `{t, value, in?, out?}` with finite `t` in [0, 1],
 * strictly increasing, first `t === 0` and last `t === 1` (2-64 knots).
 * Evaluation returns exact stored values at knot positions and exact
 * endpoints. Station schedules take strictly increasing finite positions
 * (2-32) plus an explicit per-gap subdivision count (one integer for all
 * gaps, or one integer per gap); total intervals must be 1-256. Sums are
 * checked before any schedule array is built.
 *
 * Every failure is a {@link ProfileMathError} carrying a stable `code` and
 * field `path`; the `validate*` entry points return the same issue shape
 * as `{code, path, message}` or null instead of throwing.
 */

export type InterpolationMode = 'linear' | 'smooth' | 'catmull-rom' | 'bezier'

export interface ScalarKnot {
  t: number
  value: number
  in?: number
  out?: number
}

export interface VectorKnot {
  t: number
  value: readonly number[]
  in?: readonly number[]
  out?: readonly number[]
}

export interface ProfileIssue {
  code: string
  path: string
  message: string
}

export const MIN_SCALAR_KNOTS = 2
export const MAX_SCALAR_KNOTS = 64
export const MIN_STATION_COUNT = 2
export const MAX_STATION_COUNT = 32
export const MAX_AXIAL_INTERVALS = 256

export class ProfileMathError extends Error {
  readonly code: string
  readonly path: string

  constructor(issue: ProfileIssue) {
    super(issue.message)
    this.name = 'ProfileMathError'
    this.code = issue.code
    this.path = issue.path
  }
}

function issue(code: string, path: string, message: string): ProfileIssue {
  return { code, path, message }
}

function fail(found: ProfileIssue): never {
  throw new ProfileMathError(found)
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

interface CoreKnot {
  t: number
  value: number[]
  in?: number[]
  out?: number[]
}

function toCoreScalar(knots: readonly ScalarKnot[]): CoreKnot[] {
  return knots.map((knot) => ({
    t: knot.t,
    value: [knot.value],
    in: knot.in === undefined ? undefined : [knot.in],
    out: knot.out === undefined ? undefined : [knot.out],
  }))
}

function toCoreVector(knots: readonly VectorKnot[]): CoreKnot[] {
  return knots.map((knot) => ({
    t: knot.t,
    value: [...knot.value],
    in: knot.in === undefined ? undefined : [...knot.in],
    out: knot.out === undefined ? undefined : [...knot.out],
  }))
}

function validateCore(knots: readonly CoreKnot[]): ProfileIssue | null {
  if (!Array.isArray(knots) || knots.length < MIN_SCALAR_KNOTS || knots.length > MAX_SCALAR_KNOTS) {
    return issue('knot-count', 'knots', `expected ${MIN_SCALAR_KNOTS}-${MAX_SCALAR_KNOTS} knots`)
  }
  for (let i = 0; i < knots.length; i += 1) {
    const knot = knots[i]
    if (!isFiniteNumber(knot.t)) {
      return issue('nonfinite', `knots[${i}].t`, 'knot t must be finite')
    }
    if (knot.t < 0 || knot.t > 1) {
      return issue('knot-range', `knots[${i}].t`, 'knot t must be in [0, 1]')
    }
    const checkComponents = (
      components: readonly number[] | undefined,
      field: string,
    ): ProfileIssue | null => {
      if (components === undefined) return null
      for (let j = 0; j < components.length; j += 1) {
        if (!isFiniteNumber(components[j])) {
          return issue('nonfinite', `knots[${i}].${field}[${j}]`, 'profile component must be finite')
        }
      }
      return null
    }
    const bad =
      checkComponents(knot.value, 'value') ??
      checkComponents(knot.in, 'in') ??
      checkComponents(knot.out, 'out')
    if (bad) return bad
  }
  if (knots[0].t !== 0 || knots[knots.length - 1].t !== 1) {
    return issue('knot-endpoints', 'knots', 'scalar knots must include both endpoints 0 and 1')
  }
  for (let i = 1; i < knots.length; i += 1) {
    if (!(knots[i].t > knots[i - 1].t)) {
      return issue('knot-order', `knots[${i}].t`, 'knot t values must be strictly increasing')
    }
  }
  const width = knots[0].value.length
  if (width < 1) {
    return issue('handle-length', 'knots[0].value', 'profile value needs at least one component')
  }
  for (let i = 0; i < knots.length; i += 1) {
    const knot = knots[i]
    if (knot.value.length !== width) {
      return issue('handle-length', `knots[${i}].value`, 'profile components must all have the same length')
    }
    if (knot.in !== undefined && knot.in.length !== width) {
      return issue('handle-length', `knots[${i}].in`, 'incoming handle must match value length')
    }
    if (knot.out !== undefined && knot.out.length !== width) {
      return issue('handle-length', `knots[${i}].out`, 'outgoing handle must match value length')
    }
  }
  return null
}

/** Validate scalar knots without throwing; null means usable. */
export function validateScalarKnots(knots: readonly ScalarKnot[]): ProfileIssue | null {
  if (!Array.isArray(knots)) return issue('knot-count', 'knots', 'knots must be an array')
  return validateCore(toCoreScalar(knots))
}

/** Validate vector knots without throwing; null means usable. */
export function validateVectorKnots(knots: readonly VectorKnot[]): ProfileIssue | null {
  if (!Array.isArray(knots)) return issue('knot-count', 'knots', 'knots must be an array')
  return validateCore(toCoreVector(knots))
}

/** Validate strictly increasing finite station positions (2-32). */
export function validateStationAts(ats: readonly number[]): ProfileIssue | null {
  if (!Array.isArray(ats) || ats.length < MIN_STATION_COUNT || ats.length > MAX_STATION_COUNT) {
    return issue('station-count', 'stations', `expected ${MIN_STATION_COUNT}-${MAX_STATION_COUNT} stations`)
  }
  for (let i = 0; i < ats.length; i += 1) {
    if (!isFiniteNumber(ats[i])) {
      return issue('nonfinite', `stations[${i}]`, 'station position must be finite')
    }
  }
  for (let i = 1; i < ats.length; i += 1) {
    if (!(ats[i] > ats[i - 1])) {
      return issue('station-order', `stations[${i}]`, 'station positions must be strictly increasing')
    }
  }
  return null
}

/**
 * Validate subdivision counts for `gapCount` gaps: a single positive safe
 * integer applied per gap, or one per gap. Total intervals must be 1-256.
 */
export function validateSubdivisions(
  subdivisions: number | readonly number[],
  gapCount: number,
): ProfileIssue | null {
  if (!Number.isSafeInteger(gapCount) || gapCount < 1) {
    return issue('subdivision', 'subdivisions', 'gap count must be a positive integer')
  }
  if (typeof subdivisions === 'number') {
    if (!Number.isFinite(subdivisions)) {
      return issue('nonfinite', 'subdivisions', 'subdivision count must be finite')
    }
    if (!Number.isSafeInteger(subdivisions) || subdivisions < 1) {
      return issue('subdivision', 'subdivisions', 'subdivision count must be a positive integer')
    }
    if (subdivisions > MAX_AXIAL_INTERVALS / gapCount) {
      return issue('subdivision-sum', 'subdivisions', `total intervals must be 1-${MAX_AXIAL_INTERVALS}`)
    }
    return null
  }
  if (Array.isArray(subdivisions)) {
    if (subdivisions.length !== gapCount) {
      return issue('subdivision-count', 'subdivisions', `expected one subdivision count per gap (${gapCount})`)
    }
    let total = 0
    for (let i = 0; i < subdivisions.length; i += 1) {
      const count = subdivisions[i]
      if (!isFiniteNumber(count)) {
        return issue('nonfinite', `subdivisions[${i}]`, 'subdivision count must be finite')
      }
      if (!Number.isSafeInteger(count) || count < 1) {
        return issue('subdivision', `subdivisions[${i}]`, 'subdivision count must be a positive integer')
      }
      total += count
      if (total > MAX_AXIAL_INTERVALS) {
        return issue('subdivision-sum', 'subdivisions', `total intervals must be 1-${MAX_AXIAL_INTERVALS}`)
      }
    }
    return null
  }
  return issue('subdivision', 'subdivisions', 'subdivisions must be an integer or per-gap integers')
}

/** Expand validated subdivisions to one count per gap. Throws on invalid input. */
export function expandSubdivisions(
  subdivisions: number | readonly number[],
  gapCount: number,
): number[] {
  const found = validateSubdivisions(subdivisions, gapCount)
  if (found) fail(found)
  return typeof subdivisions === 'number'
    ? Array.from({ length: gapCount }, () => subdivisions)
    : [...subdivisions]
}

/**
 * Build `sum(subdivisions) + 1` evenly spaced positions across strictly
 * increasing station positions, preserving every station position exactly
 * at its gap boundary. Pass normalized knot `t` values for a [0, 1]
 * schedule or axial positions for a loft schedule.
 */
export function stationSchedule(
  positions: readonly number[],
  subdivisions: number | readonly number[],
): number[] {
  const foundRoutes = validateStationAts(positions)
  if (foundRoutes) fail(foundRoutes)
  const perGap = expandSubdivisions(subdivisions, positions.length - 1)
  const schedule: number[] = []
  for (let gap = 0; gap < perGap.length; gap += 1) {
    const start = positions[gap]
    const span = positions[gap + 1] - start
    for (let j = 0; j < perGap[gap]; j += 1) {
      schedule.push(j === 0 ? start : start + span * (j / perGap[gap]))
    }
  }
  schedule.push(positions[positions.length - 1])
  return schedule
}

const MODES: readonly string[] = ['linear', 'smooth', 'catmull-rom', 'bezier']

function checkMode(mode: InterpolationMode): void {
  if (!MODES.includes(mode)) {
    fail(issue('interpolation-mode', 'interpolation', `unknown interpolation mode ${String(mode)}`))
  }
}

function checkQuery(t: number): void {
  if (!isFiniteNumber(t)) fail(issue('nonfinite', 't', 'sample t must be finite'))
  if (t < 0 || t > 1) fail(issue('t-range', 't', 'sample t must be in [0, 1]'))
}

function requireCore(found: ProfileIssue | null): void {
  if (found) fail(found)
}

/** Hermite tangent at knot `index`, scaled by the current interval length. */
function tangent(knots: readonly CoreKnot[], index: number, dt: number, component: number): number {
  const last = knots.length - 1
  if (index === 0) {
    return (knots[1].value[component] - knots[0].value[component]) / (knots[1].t - knots[0].t) * dt
  }
  if (index === last) {
    return (knots[last].value[component] - knots[last - 1].value[component]) /
      (knots[last].t - knots[last - 1].t) * dt
  }
  return (knots[index + 1].value[component] - knots[index - 1].value[component]) /
    (knots[index + 1].t - knots[index - 1].t) * dt
}

function bezierControls(
  knots: readonly CoreKnot[],
  segment: number,
  component: number,
): [number, number, number, number] {
  const left = knots[segment]
  const right = knots[segment + 1]
  if (left.out === undefined) {
    fail(issue('handle-missing', `knots[${segment}].out`, 'bezier interval needs an outgoing control value'))
  }
  if (right.in === undefined) {
    fail(issue('handle-missing', `knots[${segment + 1}].in`, 'bezier interval needs an incoming control value'))
  }
  return [left.value[component], left.out[component], right.in[component], right.value[component]]
}

function segmentValue(
  knots: readonly CoreKnot[],
  mode: InterpolationMode,
  segment: number,
  u: number,
  component: number,
): number {
  const left = knots[segment]
  const right = knots[segment + 1]
  const v0 = left.value[component]
  const v1 = right.value[component]
  if (mode === 'linear') return v0 + (v1 - v0) * u
  if (mode === 'smooth') {
    const s = u * u * (3 - 2 * u)
    return v0 + (v1 - v0) * s
  }
  const dt = right.t - left.t
  if (mode === 'catmull-rom') {
    const m0 = tangent(knots, segment, dt, component)
    const m1 = tangent(knots, segment + 1, dt, component)
    const u2 = u * u
    const u3 = u2 * u
    const h00 = 2 * u3 - 3 * u2 + 1
    const h10 = u3 - 2 * u2 + u
    const h01 = -2 * u3 + 3 * u2
    const h11 = u3 - u2
    return h00 * v0 + h10 * m0 + h01 * v1 + h11 * m1
  }
  const [c0, c1, c2, c3] = bezierControls(knots, segment, component)
  const w = 1 - u
  return w * w * w * c0 + 3 * w * w * u * c1 + 3 * w * u * u * c2 + u * u * u * c3
}

function segmentDerivative(
  knots: readonly CoreKnot[],
  mode: InterpolationMode,
  segment: number,
  u: number,
  component: number,
): number {
  const left = knots[segment]
  const right = knots[segment + 1]
  const v0 = left.value[component]
  const v1 = right.value[component]
  const dt = right.t - left.t
  if (mode === 'linear') return (v1 - v0) / dt
  if (mode === 'smooth') return (v1 - v0) / dt * (6 * u - 6 * u * u)
  if (mode === 'catmull-rom') {
    const m0 = tangent(knots, segment, dt, component)
    const m1 = tangent(knots, segment + 1, dt, component)
    const dH00 = 6 * u * u - 6 * u
    const dH10 = 3 * u * u - 4 * u + 1
    const dH01 = -6 * u * u + 6 * u
    const dH11 = 3 * u * u - 2 * u
    return (dH00 * v0 + dH10 * m0 + dH01 * v1 + dH11 * m1) / dt
  }
  const [c0, c1, c2, c3] = bezierControls(knots, segment, component)
  const w = 1 - u
  return 3 / dt * (w * w * (c1 - c0) + 2 * w * u * (c2 - c1) + u * u * (c3 - c2))
}

function findSegment(knots: readonly CoreKnot[], t: number): number {
  for (let i = 1; i < knots.length; i += 1) {
    if (t <= knots[i].t) return i - 1
  }
  return knots.length - 2
}

function evaluateCore(knots: readonly CoreKnot[], mode: InterpolationMode, t: number): number[] {
  for (const knot of knots) {
    if (knot.t === t) return [...knot.value]
  }
  const segment = findSegment(knots, t)
  const left = knots[segment]
  const u = (t - left.t) / (knots[segment + 1].t - left.t)
  return knots[0].value.map((_, component) => segmentValue(knots, mode, segment, u, component))
}

function derivativeCore(knots: readonly CoreKnot[], mode: InterpolationMode, t: number): number[] {
  // At an interior knot the right-hand segment defines the derivative;
  // C1 modes agree from both sides, and the last knot uses its left segment.
  let segment = findSegment(knots, t)
  if (t === knots[knots.length - 1].t) segment = knots.length - 2
  const left = knots[segment]
  const u = (t - left.t) / (knots[segment + 1].t - left.t)
  return knots[0].value.map((_, component) => segmentDerivative(knots, mode, segment, u, component))
}

/** Evaluate a scalar profile at normalized `t` in [0, 1]. Throws ProfileMathError. */
export function evaluateScalarProfile(
  knots: readonly ScalarKnot[],
  mode: InterpolationMode,
  t: number,
): number {
  checkMode(mode)
  checkQuery(t)
  requireCore(validateScalarKnots(knots))
  return evaluateCore(toCoreScalar(knots), mode, t)[0]
}

/** Analytic derivative d(value)/dt of a scalar profile at `t`. */
export function evaluateScalarProfileDerivative(
  knots: readonly ScalarKnot[],
  mode: InterpolationMode,
  t: number,
): number {
  checkMode(mode)
  checkQuery(t)
  requireCore(validateScalarKnots(knots))
  return derivativeCore(toCoreScalar(knots), mode, t)[0]
}

/** Evaluate a vector section curve componentwise at normalized `t`. */
export function evaluateVectorProfile(
  knots: readonly VectorKnot[],
  mode: InterpolationMode,
  t: number,
): number[] {
  checkMode(mode)
  checkQuery(t)
  requireCore(validateVectorKnots(knots))
  return evaluateCore(toCoreVector(knots), mode, t)
}

/** Analytic per-component derivative of a vector section curve at `t`. */
export function evaluateVectorProfileDerivative(
  knots: readonly VectorKnot[],
  mode: InterpolationMode,
  t: number,
): number[] {
  checkMode(mode)
  checkQuery(t)
  requireCore(validateVectorKnots(knots))
  return derivativeCore(toCoreVector(knots), mode, t)
}

function scheduleTs(knots: readonly CoreKnot[], perGap: readonly number[]): number[] {
  const ts: number[] = []
  for (let gap = 0; gap < perGap.length; gap += 1) {
    const start = knots[gap].t
    const span = knots[gap + 1].t - start
    for (let j = 0; j < perGap[gap]; j += 1) {
      ts.push(j === 0 ? start : start + span * (j / perGap[gap]))
    }
  }
  ts.push(knots[knots.length - 1].t)
  return ts
}

/** Sample a scalar profile on its normalized schedule (knot values exact). */
export function sampleScalarProfile(
  knots: readonly ScalarKnot[],
  mode: InterpolationMode,
  subdivisions: number | readonly number[],
): Array<{ t: number; value: number }> {
  checkMode(mode)
  requireCore(validateScalarKnots(knots))
  const core = toCoreScalar(knots)
  const perGap = expandSubdivisions(subdivisions, core.length - 1)
  return scheduleTs(core, perGap).map((t) => ({ t, value: evaluateCore(core, mode, t)[0] }))
}

/** Sample a vector section curve on its normalized schedule (knot values exact). */
export function sampleVectorProfile(
  knots: readonly VectorKnot[],
  mode: InterpolationMode,
  subdivisions: number | readonly number[],
): Array<{ t: number; value: number[] }> {
  checkMode(mode)
  requireCore(validateVectorKnots(knots))
  const core = toCoreVector(knots)
  const perGap = expandSubdivisions(subdivisions, core.length - 1)
  return scheduleTs(core, perGap).map((t) => ({ t, value: evaluateCore(core, mode, t) }))
}
