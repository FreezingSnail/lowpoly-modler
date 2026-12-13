/**
 * M03: shear for `shear-part`, built on the shared M01 local falloff and
 * bounds helpers (`profileTaper.ts`).
 *
 * Pure geometry beside `profileTaper.ts`: each vertex is displaced
 * along `transverseAxis` by
 * `factor * (axial coordinate - axial midpoint) * region weight`,
 * where the axial midpoint is the centre of the part bounds extremes
 * along `axis` and the weight is the shared M01 region weight at the
 * vertex's region-axis coordinate (1 everywhere when the region is
 * omitted). `axis` and `transverseAxis` must be distinct. The centred
 * midpoint means opposite rings offset equally in opposite directions
 * and the midpoint ring stays fixed. `factor` is signed: positive
 * displaces the maximum-axial side toward positive `transverseAxis`.
 *
 * {@link planShear} is copy-on-write like the M01/S05 passes: it never
 * mutates its input positions (unmoved vertices keep their exact
 * objects), returns the identical array on a no-op (zero factor,
 * empty input, zero axial extent, or every vertex pinned by the
 * region or sitting on the midpoint), rejects nonfinite output, and
 * reports moved indices so the planner can run the shared collapse
 * gate (`findCollapsedFaceId`) and record affected ids. Topology,
 * face ids, UV order, paint, materials, part transform, pivot and
 * parent are the planner's to preserve — this pass only moves
 * part-local positions.
 */

import {
  axisBounds,
  regionWeight,
  validateTaperRegion,
  type ProfileIssue,
  type TaperAxis,
  type TaperRegion,
  type TaperVec3,
} from './profileTaper'

export type { ProfileIssue, TaperAxis, TaperRegion, TaperVec3 }

/** Part-local axis names (`x`, `y` or `z`). */
export type ShearAxis = TaperAxis

/** Minimal structural position used by the pure pass (satisfied by Vec3). */
export type ShearVec3 = TaperVec3

/** Shared falloff region gating the shear (the M01 region shape). */
export type ShearRegion = TaperRegion

/** Typed failure carrying the same stable code/path shape as profileMath. */
export class ShearPartError extends Error {
  readonly code: string
  readonly path: string

  constructor(found: ProfileIssue) {
    super(found.message)
    this.name = 'ShearPartError'
    this.code = found.code
    this.path = found.path
  }
}

function fail(found: ProfileIssue): never {
  throw new ShearPartError(found)
}

function issue(code: string, path: string, message: string): ProfileIssue {
  return { code, path, message }
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

const AXES: readonly ShearAxis[] = ['x', 'y', 'z']

/**
 * Validate a signed shear factor without throwing; null means usable.
 * Requires a finite number (any magnitude; overflow is caught as a
 * nonfinite result at plan time).
 */
export function validateShearFactor(factor: number): ProfileIssue | null {
  if (!isFiniteNumber(factor)) {
    return issue('invalid-shear-factor', 'factor', 'expected a finite signed factor')
  }
  return null
}

/**
 * Validate the shear axis pair without throwing; null means usable.
 * Both must be valid part-local axes and must differ.
 */
export function validateShearAxes(
  axis: ShearAxis,
  transverseAxis: ShearAxis,
): ProfileIssue | null {
  if (!AXES.includes(axis)) {
    return issue('invalid-axis', 'axis', 'axis must be "x", "y" or "z"')
  }
  if (!AXES.includes(transverseAxis)) {
    return issue('invalid-axis', 'transverseAxis', 'transverseAxis must be "x", "y" or "z"')
  }
  if (axis === transverseAxis) {
    return issue('invalid-axis', 'transverseAxis', 'transverseAxis must differ from axis')
  }
  return null
}

/**
 * Validate the shared falloff region without throwing; null means
 * usable. Delegates to the M01 region rules (valid axis, finite
 * `min < max`, `0 <= falloff <= (max - min) / 2`).
 */
export function validateShearRegion(region: ShearRegion): ProfileIssue | null {
  return validateTaperRegion(region)
}

export interface ShearPlan {
  /** Planned positions aligned with the input; identical array on no-op. */
  positions: readonly ShearVec3[]
  /** Indices (in input order) whose position changed. */
  movedIndices: number[]
}

export interface ShearSpec {
  /** Axial direction measured from its bounds midpoint (part-local). */
  axis: ShearAxis
  /** Displaced axis; must differ from `axis` (part-local). */
  transverseAxis: ShearAxis
  /** Signed shear factor, finite; 0 is a no-op. */
  factor: number
  /** Optional shared falloff region; omission is full weight. */
  region?: ShearRegion
}

/**
 * Plan a shear over stored positions without mutating them. Each
 * vertex keeps its axial and third-axis coordinates; its
 * `transverseAxis` coordinate moves by
 * `factor * (axial - axial midpoint) * region weight`. Empty input,
 * a zero factor and a zero-extent axis are exact no-ops (the input
 * array is returned). Throws {@link ShearPartError} on an invalid
 * factor, axes, region or a nonfinite result, before anything is
 * published.
 */
export function planShear(positions: readonly ShearVec3[], spec: ShearSpec): ShearPlan {
  const foundFactor = validateShearFactor(spec.factor)
  if (foundFactor) fail(foundFactor)
  const foundAxes = validateShearAxes(spec.axis, spec.transverseAxis)
  if (foundAxes) fail(foundAxes)
  if (spec.region !== undefined) {
    const foundRegion = validateTaperRegion(spec.region)
    if (foundRegion) fail(foundRegion)
  }
  if (spec.factor === 0) return { positions, movedIndices: [] }
  const axial = axisBounds(positions, spec.axis)
  if (axial === null) return { positions, movedIndices: [] }
  const extent = axial.max - axial.min
  if (!(extent > 0)) return { positions, movedIndices: [] }
  const midpoint = (axial.min + axial.max) / 2
  const region = spec.region
  const transverseAxis = spec.transverseAxis

  const movedIndices: number[] = []
  const next = positions.map((position, index) => {
    const weight = regionWeight(region, position[region?.axis ?? spec.axis])
    if (weight === 0) return position
    const delta = spec.factor * (position[spec.axis] - midpoint) * weight
    if (delta === 0) return position
    const moved: ShearVec3 = { ...position }
    moved[transverseAxis] = position[transverseAxis] + delta
    if (
      !isFiniteNumber(moved.x) || !isFiniteNumber(moved.y) || !isFiniteNumber(moved.z)
    ) {
      fail(issue('nonfinite-position', 'position', `shear would move vertex ${index} to a non-finite position`))
    }
    if (
      moved.x === position.x && moved.y === position.y && moved.z === position.z
    ) {
      return position
    }
    movedIndices.push(index)
    return moved
  })
  return movedIndices.length === 0
    ? { positions, movedIndices }
    : { positions: next, movedIndices }
}
