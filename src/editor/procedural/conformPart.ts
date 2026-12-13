/**
 * M07: conform (`conform-part`) for one editable part, built on the
 * shared M01 copy-on-write position pass (`profileTaper.ts`).
 *
 * Pure geometry beside `shearPart.ts`/`displacePart.ts`: each source
 * vertex casts a ray along a signed source-local axis (`direction`
 * +1/-1 times the unit `axis`) against target triangles already
 * expressed in source space (the planner transforms the target's
 * world triangles into source space through the relative world
 * matrix, so source and target may sit in different transformed
 * groups). The closest nonnegative hit within `maxDistance`
 * (source-local units) wins; exact ties keep the earliest triangle
 * in stored face order then triangle order, which is the order the
 * planner supplies. A vertex with no hit in range — or a hit beyond
 * `maxDistance` — rejects the whole plan before anything moves.
 *
 * Ray/triangle conventions mirror `sceneIntersections.ts`:
 * Möller-Trumbore with the same absolute `1e-7` barycentric and
 * determinant epsilon, inclusive edges, nonnegative parameter.
 *
 * {@link planConform} is staged and copy-on-write like the M01/M03
 * passes: the source-count x target-triangles work is preflighted
 * against the cumulative modifier-work cap before any search loop,
 * all hits are staged first, and only then does the shared
 * {@link applyCopyOnWritePositionPass} publish positions (unmoved
 * vertices keep their exact objects; the identical array returns on
 * a no-op). Topology, face ids, UV order, paint, materials, part
 * transform, pivot and parent are the planner's to preserve — this
 * pass only moves part-local positions along `axis`.
 */

import {
  applyCopyOnWritePositionPass,
  type ProfileIssue,
  type TaperAxis,
  type TaperVec3,
} from './profileTaper'

export type { ProfileIssue, TaperAxis, TaperVec3 }

/** Part-local axis names (`x`, `y` or `z`). */
export type ConformAxis = TaperAxis

/** Minimal structural position used by the pure pass (satisfied by Vec3). */
export type ConformVec3 = TaperVec3

/** One target triangle already expressed in source-local space. */
export interface ConformTriangle {
  a: ConformVec3
  b: ConformVec3
  c: ConformVec3
}

/**
 * Cumulative modifier-work budget per batch (design B): one unit per
 * source-vertex x target-triangle ray test, summed over every
 * `conform-part` command in the batch. Charged by the planner
 * before anything runs.
 */
export const MAX_CONFORM_WORK_PER_BATCH = 32768

/** Absolute narrow-phase tolerance, mirroring `sceneIntersections`. */
const TRIANGLE_EPSILON = 1e-7

/** Hits closer than this are ties; the earlier triangle keeps them. */
const TIE_EPSILON = 1e-9

const AXES: readonly ConformAxis[] = ['x', 'y', 'z']

/** Typed failure carrying the same stable code/path shape as profileMath. */
export class ConformPartError extends Error {
  readonly code: string
  readonly path: string

  constructor(found: ProfileIssue) {
    super(found.message)
    this.name = 'ConformPartError'
    this.code = found.code
    this.path = found.path
  }
}

function fail(found: ProfileIssue): never {
  throw new ConformPartError(found)
}

function issue(code: string, path: string, message: string): ProfileIssue {
  return { code, path, message }
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

/**
 * Validate the conform axis without throwing; null means usable.
 * Requires `x`, `y` or `z`.
 */
export function validateConformAxis(axis: ConformAxis): ProfileIssue | null {
  if (!AXES.includes(axis)) {
    return issue('invalid-axis', 'axis', 'axis must be "x", "y" or "z"')
  }
  return null
}

/**
 * Validate the ray sign without throwing; null means usable.
 * Requires exactly +1 (along the positive axis) or -1 (against it).
 */
export function validateConformDirection(direction: number): ProfileIssue | null {
  if (direction !== 1 && direction !== -1) {
    return issue('invalid-direction', 'direction', 'direction must be exactly 1 or -1')
  }
  return null
}

/**
 * Validate the reach bound without throwing; null means usable.
 * Requires a finite number strictly greater than zero, in
 * source-local units.
 */
export function validateConformMaxDistance(maxDistance: number): ProfileIssue | null {
  if (!isFiniteNumber(maxDistance) || maxDistance <= 0) {
    return issue(
      'invalid-max-distance',
      'maxDistance',
      'maxDistance must be a finite number strictly greater than zero',
    )
  }
  return null
}

/**
 * Arithmetic search work for one conform: source vertices times
 * target triangles. Returns 0 when any input is not a non-negative
 * safe integer (the planner's counts always are; {@link planConform}
 * validates before calling this).
 */
export function countConformWork(sourceCount: number, triangleCount: number): number {
  if (
    !Number.isSafeInteger(sourceCount) || sourceCount < 0 ||
    !Number.isSafeInteger(triangleCount) || triangleCount < 0
  ) {
    return 0
  }
  return sourceCount * triangleCount
}

export interface ConformHit {
  /** Distance along the signed axis from the source vertex to the hit. */
  distance: number
  /** Index of the winning triangle in the supplied target order. */
  triangleIndex: number
}

export interface ConformPlan {
  /** Planned positions aligned with the input; identical array on no-op. */
  positions: readonly ConformVec3[]
  /** Indices (in input order) whose position changed. */
  movedIndices: number[]
  /** Winning hit per source vertex, aligned with the input. */
  hits: readonly ConformHit[]
  /** Search work charged for this command (source x triangles). */
  work: number
}

export interface ConformSpec {
  /** Signed ray axis in source-local space. */
  axis: ConformAxis
  /** Ray sign along `axis`: exactly +1 or -1. */
  direction: number
  /** Maximum hit distance in source-local units; finite and > 0. */
  maxDistance: number
}

interface Vec3f {
  x: number
  y: number
  z: number
}

/**
 * Möller-Trumbore ray/triangle test (the `sceneIntersections`
 * conventions) for a unit axis direction: relative epsilon on the
 * determinant and barycentric coordinates, inclusive edges, and a
 * nonnegative hit parameter (a parameter within epsilon below zero
 * clamps to zero). Returns the hit distance or null.
 */
function rayTriangleDistance(
  origin: Vec3f,
  direction: Vec3f,
  triangle: ConformTriangle,
): number | null {
  const edge1X = triangle.b.x - triangle.a.x
  const edge1Y = triangle.b.y - triangle.a.y
  const edge1Z = triangle.b.z - triangle.a.z
  const edge2X = triangle.c.x - triangle.a.x
  const edge2Y = triangle.c.y - triangle.a.y
  const edge2Z = triangle.c.z - triangle.a.z

  // p = direction x edge2
  const pX = direction.y * edge2Z - direction.z * edge2Y
  const pY = direction.z * edge2X - direction.x * edge2Z
  const pZ = direction.x * edge2Y - direction.y * edge2X
  const determinant = edge1X * pX + edge1Y * pY + edge1Z * pZ
  if (Math.abs(determinant) <= TRIANGLE_EPSILON) {
    return null
  }
  const inverse = 1 / determinant

  const offsetX = origin.x - triangle.a.x
  const offsetY = origin.y - triangle.a.y
  const offsetZ = origin.z - triangle.a.z
  const u = (offsetX * pX + offsetY * pY + offsetZ * pZ) * inverse
  if (u < -TRIANGLE_EPSILON || u > 1 + TRIANGLE_EPSILON) {
    return null
  }

  // q = offset x edge1
  const qX = offsetY * edge1Z - offsetZ * edge1Y
  const qY = offsetZ * edge1X - offsetX * edge1Z
  const qZ = offsetX * edge1Y - offsetY * edge1X
  const v = (direction.x * qX + direction.y * qY + direction.z * qZ) * inverse
  if (v < -TRIANGLE_EPSILON || u + v > 1 + TRIANGLE_EPSILON) {
    return null
  }

  const t = (edge2X * qX + edge2Y * qY + edge2Z * qZ) * inverse
  if (t < -TRIANGLE_EPSILON) {
    return null
  }
  return t < 0 ? 0 : t
}

function requireFinitePosition(position: ConformVec3, label: string): void {
  if (
    !position ||
    !isFiniteNumber(position.x) ||
    !isFiniteNumber(position.y) ||
    !isFiniteNumber(position.z)
  ) {
    fail(issue('nonfinite-position', 'position', `${label} has a non-finite position`))
  }
}

/**
 * Plan a conform over stored positions without mutating them. Each
 * vertex moves along the signed `axis` to its nearest target hit
 * (ties keep the earliest triangle); transverse coordinates are
 * verbatim. The work preflight (`sourceCount x triangleCount`
 * against {@link MAX_CONFORM_WORK_PER_BATCH}) runs before any
 * search loop. Empty source input is an exact no-op (the input
 * array is returned with work 0). Throws {@link ConformPartError}
 * on an invalid axis/direction/maxDistance, a work overrun, a
 * vertex with no hit within `maxDistance` (`no-hit`), or a
 * nonfinite input/result, before anything is published.
 */
export function planConform(
  positions: readonly ConformVec3[],
  targetTriangles: readonly ConformTriangle[],
  spec: ConformSpec,
): ConformPlan {
  const foundAxis = validateConformAxis(spec.axis)
  if (foundAxis) fail(foundAxis)
  const foundDirection = validateConformDirection(spec.direction)
  if (foundDirection) fail(foundDirection)
  const foundMax = validateConformMaxDistance(spec.maxDistance)
  if (foundMax) fail(foundMax)

  // Budget preflight before any geometric loop (design B: candidate
  // pairs are counted before the search runs).
  const work = countConformWork(positions.length, targetTriangles.length)
  if (work > MAX_CONFORM_WORK_PER_BATCH) {
    fail(
      issue(
        'work-exceeded',
        'targetPartId',
        `conform work ${work} (source vertices x target triangles) exceeds the cap of ${MAX_CONFORM_WORK_PER_BATCH}`,
      ),
    )
  }
  if (positions.length === 0) {
    return { positions, movedIndices: [], hits: [], work: 0 }
  }
  for (let index = 0; index < positions.length; index += 1) {
    requireFinitePosition(positions[index], `source vertex ${index}`)
  }
  for (let index = 0; index < targetTriangles.length; index += 1) {
    const triangle = targetTriangles[index]
    requireFinitePosition(triangle.a, `target triangle ${index} corner a`)
    requireFinitePosition(triangle.b, `target triangle ${index} corner b`)
    requireFinitePosition(triangle.c, `target triangle ${index} corner c`)
  }

  const direction: Vec3f = { x: 0, y: 0, z: 0 }
  direction[spec.axis] = spec.direction

  // Stage every hit first: one miss rejects the whole plan with no
  // position published and paint/topology untouched by construction.
  const hits: ConformHit[] = []
  const staged: ConformVec3[] = []
  for (let index = 0; index < positions.length; index += 1) {
    const origin = positions[index]
    let best: ConformHit | null = null
    for (let triangleIndex = 0; triangleIndex < targetTriangles.length; triangleIndex += 1) {
      const distance = rayTriangleDistance(origin, direction, targetTriangles[triangleIndex])
      if (distance === null) continue
      if (best === null || distance < best.distance - TIE_EPSILON) {
        best = { distance, triangleIndex }
      }
    }
    if (best === null) {
      fail(
        issue(
          'no-hit',
          'targetPartId',
          `source vertex ${index} has no target hit along the signed ${spec.axis} axis`,
        ),
      )
    }
    if (best.distance > spec.maxDistance) {
      fail(
        issue(
          'no-hit',
          'targetPartId',
          `source vertex ${index} nearest target hit at distance ${best.distance} exceeds maxDistance ${spec.maxDistance}`,
        ),
      )
    }
    hits.push(best)
    const moved: ConformVec3 = { ...origin }
    moved[spec.axis] = origin[spec.axis] + spec.direction * best.distance
    staged.push(moved)
  }

  // Shared staged copy-on-write pass: identical positions keep their
  // exact objects, changed ones are replaced, input never mutates.
  const wrapped = positions.map((position) => ({ position }))
  const pass = applyCopyOnWritePositionPass(wrapped, (_position, _vertex, index) => staged[index])
  if (pass.movedIndices.length === 0) {
    return { positions, movedIndices: [], hits, work }
  }
  return {
    positions: pass.vertices.map((vertex) => vertex.position),
    movedIndices: pass.movedIndices,
    hits,
    work,
  }
}
