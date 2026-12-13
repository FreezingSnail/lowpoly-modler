/**
 * M01: profile taper for `taper-part` plus the shared local falloff and
 * copy-on-write position pass reused by later modifiers (S05 twist,
 * M03 shear, M04 relax, M05 displace).
 *
 * Pure geometry beside `profileMath.ts` (D02): a taper profile is a list
 * of 2-64 knots `{t, scale: [a, b], in?, out?}` in normalized axial
 * position. `scale` (and each Bézier handle) is a strictly positive
 * transverse scale pair; components follow the S02 cyclic axis mapping
 * for the taper axis — z: [x, y], x: [y, z], y: [z, x] — so `[a, b]`
 * scales the (u, v) transverse axes exactly as a parametric loft
 * section does on the same axis. Interpolation is any D02 mode
 * (`linear` default, `smooth`, `catmull-rom`, `bezier`); a two-value
 * linear profile reproduces the legacy start/end factor taper exactly.
 * A profile peaking inside the interval (e.g. identity ends with a
 * larger middle knot) bulges the part — see docs/edit-dsl.md.
 *
 * The optional region `{axis, min, max, falloff}` (part-local units)
 * gates the effect by each vertex's coordinate along `region.axis`:
 * weight 0 outside `[min, max]`, 1 beyond the fade, smoothstep through
 * each fade (`falloff` of 0 selects the inclusive interval). Falloff
 * must satisfy `0 <= falloff <= (max - min) / 2`. Omitting the region
 * means full weight everywhere. The same normalized weight shape is
 * shared with S05 and M03-M05 through {@link regionWeight}.
 *
 * {@link planProfileTaper} is the shared copy-on-write position pass:
 * it never mutates its input positions (unmoved vertices keep their
 * exact objects for the planner), rejects nonfinite output and
 * nonpositive interpolated scales before anything is published, and
 * reports moved indices so callers can check locks, recompute bounds
 * and record affected ids. {@link applyCopyOnWritePositionPass} is the
 * vertex-level form for transforms that do not need a profile.
 * {@link findCollapsedFaceId} is the shared Newell collapse/inversion
 * gate the planner runs before publishing a moved candidate.
 */

import {
  ProfileMathError,
  evaluateVectorProfile,
  validateVectorKnots,
  type InterpolationMode,
  type ProfileIssue,
  type VectorKnot,
} from './profileMath'

export type { InterpolationMode, ProfileIssue }

/** Part-local axis names (`x`, `y` or `z`). */
export type TaperAxis = 'x' | 'y' | 'z'

/** Minimal structural position used by the pure pass (satisfied by Vec3). */
export interface TaperVec3 {
  x: number
  y: number
  z: number
}

/** One transverse scale pair `[a, b]` in S02 (u, v) order for the axis. */
export type TaperScalePair = readonly [number, number]

/** One authored taper profile knot (D02 normalized axial position). */
export interface TaperProfileKnot {
  /** Normalized axial position in [0, 1]; endpoints 0 and 1 are required. */
  t: number
  /** Strictly positive transverse scale pair. */
  scale: TaperScalePair
  /** Bézier incoming control pair (required on the right knot of a gap). */
  in?: TaperScalePair
  /** Bézier outgoing control pair (required on the left knot of a gap). */
  out?: TaperScalePair
}

/** Shared local region gate (M01 profile branch, S05, M03-M05). */
export interface TaperRegion {
  /** Part-local axis measured for the weight. */
  axis: TaperAxis
  /** Inclusive region minimum in part-local units; must be < max. */
  min: number
  /** Inclusive region maximum in part-local units. */
  max: number
  /** Fade length at each inner boundary; 0 selects the inclusive interval. */
  falloff?: number
}

/** D02 interpolation modes accepted by the taper profile. */
export const TAPER_PROFILE_INTERPOLATION_VALUES = [
  'linear',
  'smooth',
  'catmull-rom',
  'bezier',
] as const

/** Authored taper knots per profile (design B via D02). */
export const MIN_TAPER_PROFILE_KNOTS = 2
export const MAX_TAPER_PROFILE_KNOTS = 64

/** Typed failure carrying the same stable code/path shape as profileMath. */
export class ProfileTaperError extends Error {
  readonly code: string
  readonly path: string

  constructor(found: ProfileIssue) {
    super(found.message)
    this.name = 'ProfileTaperError'
    this.code = found.code
    this.path = found.path
  }
}

function fail(found: ProfileIssue): never {
  throw new ProfileTaperError(found)
}

function issue(code: string, path: string, message: string): ProfileIssue {
  return { code, path, message }
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

const AXES: readonly TaperAxis[] = ['x', 'y', 'z']

/**
 * Transverse axes `[u, v]` for a taper axis, following the S02 cyclic
 * mapping (z: (u, v, at), x: (at, u, v), y: (v, at, u)): the scale pair
 * `[a, b]` scales `a` along the first returned axis and `b` along the
 * second.
 */
export function transverseAxesForTaperAxis(axis: TaperAxis): readonly [TaperAxis, TaperAxis] {
  switch (axis) {
    case 'x':
      return ['y', 'z']
    case 'y':
      return ['z', 'x']
    case 'z':
      return ['x', 'y']
  }
}

function toVectorKnots(knots: readonly TaperProfileKnot[]): VectorKnot[] {
  return knots.map((knot) => ({
    t: knot.t,
    value: [...(knot.scale ?? [])],
    ...(knot.in === undefined ? {} : { in: [...knot.in] }),
    ...(knot.out === undefined ? {} : { out: [...knot.out] }),
  }))
}

function prefixed(found: ProfileIssue | null): ProfileIssue | null {
  if (!found) return null
  return { ...found, path: found.path.replace(/^knots/, 'profile') }
}

/**
 * Validate taper profile knots for one interpolation mode without
 * throwing; null means usable. Paths are `profile[i].<field>` shaped.
 * Beyond the D02 knot rules (2-64 knots, endpoints 0/1, strictly
 * increasing finite t, matching component lengths), every scale and
 * handle component must be finite and strictly positive, and Bézier
 * mode requires an `out` handle on each left knot and an `in` handle
 * on each right knot.
 */
export function validateTaperProfile(
  knots: readonly TaperProfileKnot[],
  interpolation: InterpolationMode = 'linear',
): ProfileIssue | null {
  if (!(TAPER_PROFILE_INTERPOLATION_VALUES as readonly string[]).includes(interpolation)) {
    return issue('interpolation-mode', 'interpolation', `unknown interpolation mode ${String(interpolation)}`)
  }
  if (!Array.isArray(knots) || knots.length < MIN_TAPER_PROFILE_KNOTS || knots.length > MAX_TAPER_PROFILE_KNOTS) {
    return issue('knot-count', 'profile', `expected ${MIN_TAPER_PROFILE_KNOTS}-${MAX_TAPER_PROFILE_KNOTS} profile knots`)
  }
  // Scale pairs first so component paths name `scale`/`in`/`out`
  // rather than the vector view's `value`; D02 knot rules follow.
  for (let i = 0; i < knots.length; i += 1) {
    const knot = knots[i]
    const pairs: Array<[string, TaperScalePair | undefined]> = [
      ['scale', knot.scale],
      ['in', knot.in],
      ['out', knot.out],
    ]
    for (const [field, pair] of pairs) {
      if (pair === undefined) continue
      if (!Array.isArray(pair) || pair.length !== 2) {
        return issue('handle-length', `profile[${i}].${field}`, 'taper scale must be a pair [a, b]')
      }
      for (let j = 0; j < 2; j += 1) {
        if (!isFiniteNumber(pair[j]) || pair[j] <= 0) {
          return issue(
            'nonpositive-scale',
            `profile[${i}].${field}[${j}]`,
            'taper scale components must be finite and strictly positive',
          )
        }
      }
    }
  }
  const found = prefixed(validateVectorKnots(toVectorKnots(knots)))
  if (found) return found
  if (interpolation === 'bezier') {
    for (let i = 0; i < knots.length - 1; i += 1) {
      if (knots[i].out === undefined) {
        return issue('handle-missing', `profile[${i}].out`, 'bezier interval needs an outgoing control pair')
      }
      if (knots[i + 1].in === undefined) {
        return issue('handle-missing', `profile[${i + 1}].in`, 'bezier interval needs an incoming control pair')
      }
    }
  }
  return null
}

/**
 * Validate a shared region without throwing; null means usable. Paths
 * are `region.<field>` shaped. Requires a valid axis, finite
 * `min < max`, and `0 <= falloff <= (max - min) / 2` (falloff defaults
 * to 0 when omitted).
 */
export function validateTaperRegion(region: TaperRegion): ProfileIssue | null {
  if (!region || typeof region !== 'object') {
    return issue('region-range', 'region', 'region must be an {axis, min, max, falloff} object')
  }
  if (!AXES.includes(region.axis)) {
    return issue('region-axis', 'region.axis', 'region axis must be "x", "y" or "z"')
  }
  if (!isFiniteNumber(region.min)) {
    return issue('nonfinite', 'region.min', 'region min must be finite')
  }
  if (!isFiniteNumber(region.max)) {
    return issue('nonfinite', 'region.max', 'region max must be finite')
  }
  if (!(region.min < region.max)) {
    return issue('region-range', 'region.max', 'region min must be less than region max')
  }
  const falloff = region.falloff ?? 0
  if (!isFiniteNumber(falloff) || falloff < 0 || falloff > (region.max - region.min) / 2) {
    return issue(
      'region-falloff',
      'region.falloff',
      'region falloff must be finite, >= 0 and at most half the region span',
    )
  }
  return null
}

function smoothstep(u: number): number {
  return u * u * (3 - 2 * u)
}

/**
 * Normalized weight (0..1) of one part-local coordinate under a region:
 * 0 outside `[min, max]`, 1 beyond each fade, smoothstep through the
 * fades. Zero falloff selects the inclusive interval exactly; an
 * omitted region is full weight. Throws {@link ProfileTaperError} on an
 * invalid region or a nonfinite coordinate.
 */
export function regionWeight(region: TaperRegion | undefined, value: number): number {
  if (!isFiniteNumber(value)) {
    fail(issue('nonfinite', 'region', 'region coordinate must be finite'))
  }
  if (region === undefined) return 1
  const found = validateTaperRegion(region)
  if (found) fail(found)
  if (value < region.min || value > region.max) return 0
  const falloff = region.falloff ?? 0
  if (falloff === 0) return 1
  const innerMin = region.min + falloff
  const innerMax = region.max - falloff
  if (value < innerMin) return smoothstep((value - region.min) / falloff)
  if (value > innerMax) return smoothstep((region.max - value) / falloff)
  return 1
}

/**
 * Evaluate the transverse scale pair at normalized axial position `t`
 * in [0, 1] under one D02 interpolation mode. Exact at knot positions.
 * Throws {@link ProfileTaperError} on invalid knots, mode, handles or
 * query (ProfileMathError codes are preserved).
 */
export function evaluateTaperProfile(
  knots: readonly TaperProfileKnot[],
  interpolation: InterpolationMode,
  t: number,
): [number, number] {
  const found = validateTaperProfile(knots, interpolation)
  if (found) fail(found)
  try {
    const value = evaluateVectorProfile(toVectorKnots(knots), interpolation, t)
    return [value[0], value[1]]
  } catch (error) {
    if (error instanceof ProfileMathError) {
      fail(issue(error.code, error.path.replace(/^knots/, 'profile'), error.message))
    }
    throw error
  }
}

/** Inclusive min/max bounds of one axis over positions; null when empty. */
export function axisBounds(
  positions: readonly TaperVec3[],
  axis: TaperAxis,
): { min: number; max: number } | null {
  if (positions.length === 0) return null
  let min = Number.POSITIVE_INFINITY
  let max = Number.NEGATIVE_INFINITY
  for (const position of positions) {
    min = Math.min(min, position[axis])
    max = Math.max(max, position[axis])
  }
  return { min, max }
}

export interface CopyOnWritePassResult<V> {
  /** New array when anything moved; the input array when nothing moved. */
  vertices: readonly V[]
  /** Indices (in input order) whose vertex object was replaced. */
  movedIndices: number[]
}

/**
 * Shared copy-on-write position pass: run `transform` over each
 * vertex's position; a null/undefined result or an identical position
 * keeps the exact input vertex object, a changed finite position
 * replaces it with a shallow copy. Input vertices are never mutated.
 * Throws {@link ProfileTaperError} (`nonfinite-position`) when a
 * transform returns a nonfinite coordinate. Lock, bounds and
 * affected-id checks stay with the caller (planner), which consumes
 * `movedIndices`.
 */
export function applyCopyOnWritePositionPass<V extends { position: TaperVec3 }>(
  vertices: readonly V[],
  transform: (position: TaperVec3, vertex: V, index: number) => TaperVec3 | null | undefined,
): CopyOnWritePassResult<V> {
  const movedIndices: number[] = []
  const next = vertices.map((vertex, index) => {
    const position = transform(vertex.position, vertex, index)
    if (position === null || position === undefined) return vertex
    if (
      !isFiniteNumber(position.x) ||
      !isFiniteNumber(position.y) ||
      !isFiniteNumber(position.z)
    ) {
      fail(issue('nonfinite-position', 'position', `position pass would move vertex ${index} to a non-finite position`))
    }
    if (
      position.x === vertex.position.x &&
      position.y === vertex.position.y &&
      position.z === vertex.position.z
    ) {
      return vertex
    }
    movedIndices.push(index)
    return { ...vertex, position }
  })
  return movedIndices.length === 0
    ? { vertices, movedIndices }
    : { vertices: next, movedIndices }
}

export interface ProfileTaperPlan {
  /** Planned positions aligned with the input; identical array on no-op. */
  positions: readonly TaperVec3[]
  /** Indices (in input order) whose position changed. */
  movedIndices: number[]
}

export interface ProfileTaperSpec {
  /** Axial direction (part-local). */
  axis: TaperAxis
  /** Authored scale-profile knots (2-64, endpoints 0/1 required). */
  knots: readonly TaperProfileKnot[]
  /** D02 interpolation; defaults to `linear`. */
  interpolation?: InterpolationMode
  /** Optional shared falloff region; omission is full weight. */
  region?: TaperRegion
}

/**
 * Plan a profile taper over stored positions without mutating them.
 * Each vertex keeps its axial coordinate; its normalized axial
 * position over the part bounds selects the transverse scale pair,
 * blended toward identity by the region weight at its region-axis
 * coordinate, and applied about the transverse bounds centres. Empty
 * input and a zero-extent axis are exact no-ops (the input array is
 * returned). Throws {@link ProfileTaperError} on an invalid profile,
 * region, nonpositive interpolated scale (e.g. catmull-rom overshoot)
 * or nonfinite result, before anything is published.
 */
export function planProfileTaper(
  positions: readonly TaperVec3[],
  spec: ProfileTaperSpec,
): ProfileTaperPlan {
  const interpolation = spec.interpolation ?? 'linear'
  const foundProfile = validateTaperProfile(spec.knots, interpolation)
  if (foundProfile) fail(foundProfile)
  if (spec.region !== undefined) {
    const foundRegion = validateTaperRegion(spec.region)
    if (foundRegion) fail(foundRegion)
  }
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
    const [scaleU, scaleV] = evaluateTaperProfile(spec.knots, interpolation, t)
    if (
      !isFiniteNumber(scaleU) || !isFiniteNumber(scaleV) ||
      scaleU <= 0 || scaleV <= 0
    ) {
      fail(
        issue(
          'nonpositive-scale',
          'profile',
          `taper profile evaluates to a nonpositive or nonfinite scale at axial t=${t}`,
        ),
      )
    }
    const moved: TaperVec3 = { ...position }
    moved[transverseU] = centerU + (position[transverseU] - centerU) * (1 + weight * (scaleU - 1))
    moved[transverseV] = centerV + (position[transverseV] - centerV) * (1 + weight * (scaleV - 1))
    if (
      !isFiniteNumber(moved.x) || !isFiniteNumber(moved.y) || !isFiniteNumber(moved.z)
    ) {
      fail(issue('nonfinite-position', 'position', `taper would move vertex ${index} to a non-finite position`))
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

/** Newell normal of a face loop given its corner positions in order. */
export function newellNormal(loop: readonly TaperVec3[]): TaperVec3 {
  let nx = 0
  let ny = 0
  let nz = 0
  for (let i = 0; i < loop.length; i += 1) {
    const a = loop[i]
    const b = loop[(i + 1) % loop.length]
    nx += a.y * b.z - a.z * b.y
    ny += a.z * b.x - a.x * b.z
    nz += a.x * b.y - a.y * b.x
  }
  return { x: nx, y: ny, z: nz }
}

/**
 * Shared collapse gate: return the id of the first face whose Newell
 * normal is zero, nonfinite or inverted against its before-normal
 * (faces degenerate before the edit are skipped, as in the legacy
 * taper/bend paths), or null when every previously non-degenerate
 * face survives the move.
 */
export function findCollapsedFaceId(
  faces: readonly { id: string; vertexIds: readonly string[] }[],
  beforeById: ReadonlyMap<string, TaperVec3>,
  afterById: ReadonlyMap<string, TaperVec3>,
): string | null {
  const loopOf = (face: { vertexIds: readonly string[] }, byId: ReadonlyMap<string, TaperVec3>) => {
    const loop: TaperVec3[] = []
    for (const vertexId of face.vertexIds) {
      const position = byId.get(vertexId)
      if (position === undefined) return null
      loop.push(position)
    }
    return loop
  }
  for (const face of faces) {
    const beforeLoop = loopOf(face, beforeById)
    const afterLoop = loopOf(face, afterById)
    if (beforeLoop === null || afterLoop === null) continue
    const beforeNormal = newellNormal(beforeLoop)
    const beforeMagnitude =
      beforeNormal.x ** 2 + beforeNormal.y ** 2 + beforeNormal.z ** 2
    if (beforeMagnitude === 0) continue
    const afterNormal = newellNormal(afterLoop)
    const alignment =
      beforeNormal.x * afterNormal.x +
      beforeNormal.y * afterNormal.y +
      beforeNormal.z * afterNormal.z
    if (!Number.isFinite(alignment) || alignment <= 0) return face.id
  }
  return null
}
