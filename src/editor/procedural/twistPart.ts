/**
 * S05: twist for `twist-part`, built on the shared M01 local falloff and
 * bounds helpers (`profileTaper.ts`).
 *
 * Pure geometry beside `profileTaper.ts`: each vertex rotates in the
 * plane transverse to `axis` about the transverse bounds centre by
 * `angleDegrees * t * w`, where `t` is the vertex's normalized axial
 * position over the part bounds extremes (0 at the minimum extreme,
 * exactly fixed; 1 at the maximum extreme, full angle) and `w` is the
 * shared M01 region weight at the vertex's region-axis coordinate
 * (1 everywhere when the region is omitted). Positive angles are
 * right-handed about the positive axis direction: in the S02 cyclic
 * transverse order `(u, v)` for the axis — z: (x, y), x: (y, z),
 * y: (z, x) — the rotation is `u' = u cos - v sin`, `v' = u sin + v cos`
 * about the bounds centres, which is the right-handed rotation about
 * `+axis` in world/part coordinates on every axis. Angles are signed
 * and bounded by {@link MAX_TWIST_ANGLE_DEGREES}; near-axis trig values
 * snap to exact 0/±1 so quarter and half turns land exactly.
 *
 * {@link planTwist} is copy-on-write like the M01 pass: it never
 * mutates its input positions (unmoved vertices keep their exact
 * objects), returns the identical array on a no-op (zero angle, empty
 * input, zero axial extent, or every vertex pinned by the region),
 * rejects nonfinite output, and reports moved indices so the planner
 * can run the shared collapse gate (`findCollapsedFaceId`) and record
 * affected ids. Topology, face ids, UV order, paint and materials are
 * the planner's to preserve — this pass only moves positions.
 */

import {
  axisBounds,
  regionWeight,
  transverseAxesForTaperAxis,
  validateTaperRegion,
  type ProfileIssue,
  type TaperAxis,
  type TaperRegion,
  type TaperVec3,
} from './profileTaper'

export type { ProfileIssue, TaperAxis, TaperRegion, TaperVec3 }

/** Part-local axis names (`x`, `y` or `z`) the twist rotates about. */
export type TwistAxis = TaperAxis

/** Minimal structural position used by the pure pass (satisfied by Vec3). */
export type TwistVec3 = TaperVec3

/** Shared falloff region gating the twist (the M01 region shape). */
export type TwistRegion = TaperRegion

/** Largest signed twist magnitude accepted by `twist-part` (design S05). */
export const MAX_TWIST_ANGLE_DEGREES = 360

/** Typed failure carrying the same stable code/path shape as profileMath. */
export class TwistPartError extends Error {
  readonly code: string
  readonly path: string

  constructor(found: ProfileIssue) {
    super(found.message)
    this.name = 'TwistPartError'
    this.code = found.code
    this.path = found.path
  }
}

function fail(found: ProfileIssue): never {
  throw new TwistPartError(found)
}

function issue(code: string, path: string, message: string): ProfileIssue {
  return { code, path, message }
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

/**
 * Validate a signed twist angle without throwing; null means usable.
 * Requires a finite number with |angle| <= 360 degrees.
 */
export function validateTwistAngle(angleDegrees: number): ProfileIssue | null {
  if (!isFiniteNumber(angleDegrees) || Math.abs(angleDegrees) > MAX_TWIST_ANGLE_DEGREES) {
    return issue(
      'invalid-twist-angle',
      'angleDegrees',
      `expected a finite angleDegrees with absolute value at most ${MAX_TWIST_ANGLE_DEGREES}`,
    )
  }
  return null
}

/**
 * Validate the shared falloff region without throwing; null means
 * usable. Delegates to the M01 region rules (valid axis, finite
 * `min < max`, `0 <= falloff <= (max - min) / 2`).
 */
export function validateTwistRegion(region: TwistRegion): ProfileIssue | null {
  return validateTaperRegion(region)
}

export interface TwistPlan {
  /** Planned positions aligned with the input; identical array on no-op. */
  positions: readonly TwistVec3[]
  /** Indices (in input order) whose position changed. */
  movedIndices: number[]
}

export interface TwistSpec {
  /** Axial direction rotated about (part-local). */
  axis: TwistAxis
  /** Signed total twist in degrees, finite with |angle| <= 360. */
  angleDegrees: number
  /** Optional shared falloff region; omission is full weight. */
  region?: TwistRegion
}

function snapTrig(value: number): number {
  if (Math.abs(value) < 1e-15) return 0
  if (Math.abs(Math.abs(value) - 1) < 1e-15) return Math.sign(value)
  return value
}

/**
 * Plan a twist over stored positions without mutating them. Each
 * vertex keeps its axial coordinate; its transverse coordinates rotate
 * about the transverse bounds centres by
 * `angleDegrees * normalized axial position * region weight`. Empty
 * input, a zero angle and a zero-extent axis are exact no-ops (the
 * input array is returned). Throws {@link TwistPartError} on an
 * invalid angle/region or a nonfinite result, before anything is
 * published.
 */
export function planTwist(positions: readonly TwistVec3[], spec: TwistSpec): TwistPlan {
  const foundAngle = validateTwistAngle(spec.angleDegrees)
  if (foundAngle) fail(foundAngle)
  if (spec.region !== undefined) {
    const foundRegion = validateTaperRegion(spec.region)
    if (foundRegion) fail(foundRegion)
  }
  if (spec.angleDegrees === 0) return { positions, movedIndices: [] }
  const axial = axisBounds(positions, spec.axis)
  if (axial === null) return { positions, movedIndices: [] }
  const extent = axial.max - axial.min
  if (!(extent > 0)) return { positions, movedIndices: [] }

  const [transverseU, transverseV] = transverseAxesForTaperAxis(spec.axis)
  const boundsU = axisBounds(positions, transverseU)!
  const boundsV = axisBounds(positions, transverseV)!
  const centerU = (boundsU.min + boundsU.max) / 2
  const centerV = (boundsV.min + boundsV.max) / 2
  const region = spec.region

  const movedIndices: number[] = []
  const next = positions.map((position, index) => {
    const weight = regionWeight(region, position[region?.axis ?? spec.axis])
    if (weight === 0) return position
    const t = (position[spec.axis] - axial.min) / extent
    if (t === 0) return position
    const radians = ((spec.angleDegrees * t * weight) * Math.PI) / 180
    const cos = snapTrig(Math.cos(radians))
    const sin = snapTrig(Math.sin(radians))
    if (cos === 1 && sin === 0) return position
    const du = position[transverseU] - centerU
    const dv = position[transverseV] - centerV
    const moved: TwistVec3 = { ...position }
    moved[transverseU] = centerU + du * cos - dv * sin
    moved[transverseV] = centerV + du * sin + dv * cos
    if (
      !isFiniteNumber(moved.x) || !isFiniteNumber(moved.y) || !isFiniteNumber(moved.z)
    ) {
      fail(issue('nonfinite-position', 'position', `twist would move vertex ${index} to a non-finite position`))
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
