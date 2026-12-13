/**
 * M05: normal displacement (`displace-part`) for one editable part,
 * built on the shared M01 local falloff (`profileTaper.ts`).
 *
 * Pure geometry beside `smoothPart.ts`: each vertex moves along the
 * averaged unit normal of its incident faces — computed from the
 * original (pre-displacement) geometry — by one signed scalar
 * `amplitude * (2u - 1) * region weight`, where `u` is the next draw
 * of a deterministic mulberry32 stream seeded by `seed` (the same
 * stream and mapping as `randomize-vertices`; see
 * `createDisplaceUint32Stream`). Displacement follows the surface:
 * a vertex on a curved station moves along that station's averaged
 * normal, not along a fixed Cartesian axis, and no shading flag is
 * consulted — face shading stays independent of the displacement.
 *
 * Fixed conventions (load-bearing for reproducibility):
 *
 * - Vertices are visited in stored order and every vertex draws
 *   exactly one stream sample, in that order, whatever its region
 *   weight — so a vertex's noise depends only on its stored index,
 *   never on which predecessors the region pinned. (Unlike
 *   `randomize-vertices`, whose pinned ids consume no draws, there
 *   are no pinned ids here; the region only scales the offset.)
 * - Face normals are unit Newell normals; a vertex normal is the
 *   normalized sum of the unit normals of its incident faces (a
 *   degenerate, zero-area or nonfinite face contributes nothing).
 *   A vertex with no incident usable normal, or whose incident unit
 *   normals cancel to a sum of magnitude at most 1e-12, has an
 *   *ambiguous* normal: if it would move (nonzero amplitude and
 *   region weight), the whole plan rejects instead of guessing a
 *   direction. Region-pinned vertices never need a normal.
 * - The offset magnitude is bounded by `|amplitude|`: the signed
 *   noise lies in [-1, 1], the region weight in [0, 1] and the
 *   normal is unit length. Negative amplitude flips every offset.
 *
 * {@link planDisplace} is copy-on-write like the M01/S05/M03/M04
 * passes: it never mutates its input positions (unmoved vertices
 * keep their exact objects), returns the identical array on a no-op
 * (zero amplitude, empty input, or every offset rounding to a
 * no-change), rejects invalid loops / nonfinite results, and
 * reports moved indices plus the signed scalar offset per vertex so
 * the planner can run the shared collapse gate
 * (`findCollapsedFaceId`), enforce locks and record affected ids.
 */

import {
  newellNormal,
  regionWeight,
  validateTaperRegion,
  type ProfileIssue,
  type TaperAxis,
  type TaperRegion,
  type TaperVec3,
} from './profileTaper'

export type { ProfileIssue, TaperAxis, TaperRegion, TaperVec3 }

/** Part-local axis names (`x`, `y` or `z`). */
export type DisplaceAxis = TaperAxis

/** Minimal structural position used by the pure pass (satisfied by Vec3). */
export type DisplaceVec3 = TaperVec3

/** Shared falloff region gating the displacement (the M01 region shape). */
export type DisplaceRegion = TaperRegion

/** One face loop as vertex indices into the positions array, in winding order. */
export interface DisplaceFace {
  indices: readonly number[]
}

/** Unsigned 32-bit mulberry32 seed bound (the `randomize-vertices` convention). */
export const MAX_DISPLACE_SEED = 4294967295

/**
 * Cancellation threshold for averaged unit normals: an incident-normal
 * sum of magnitude at most this (each summand is a unit vector) has
 * no usable direction and is reported as ambiguous.
 */
export const DISPLACE_NORMAL_EPSILON = 1e-12

/** Typed failure carrying the same stable code/path shape as profileMath. */
export class DisplacePartError extends Error {
  readonly code: string
  readonly path: string

  constructor(found: ProfileIssue) {
    super(found.message)
    this.name = 'DisplacePartError'
    this.code = found.code
    this.path = found.path
  }
}

function fail(found: ProfileIssue): never {
  throw new DisplacePartError(found)
}

function issue(code: string, path: string, message: string): ProfileIssue {
  return { code, path, message }
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

/**
 * Validate a displacement seed without throwing; null means usable.
 * Requires a safe integer in 0..4294967295 (the unsigned 32-bit
 * mulberry32 state, as for `randomize-vertices`).
 */
export function validateDisplaceSeed(seed: number): ProfileIssue | null {
  if (!Number.isSafeInteger(seed) || seed < 0 || seed > MAX_DISPLACE_SEED) {
    return issue(
      'invalid-displace-seed',
      'seed',
      `seed must be a safe integer in 0..${MAX_DISPLACE_SEED}`,
    )
  }
  return null
}

/**
 * Validate a displacement amplitude without throwing; null means
 * usable. Requires a finite number of either sign: the sign flips
 * the relief, and the magnitude bounds every offset. Zero is a
 * no-op (overflow beyond finite positions is caught at plan time).
 */
export function validateDisplaceAmplitude(amplitude: number): ProfileIssue | null {
  if (!isFiniteNumber(amplitude)) {
    return issue('invalid-displace-amplitude', 'amplitude', 'amplitude must be a finite number')
  }
  return null
}

/**
 * Validate the shared falloff region without throwing; null means
 * usable. Delegates to the M01 region rules (valid axis, finite
 * `min < max`, `0 <= falloff <= (max - min) / 2`).
 */
export function validateDisplaceRegion(region: DisplaceRegion): ProfileIssue | null {
  return validateTaperRegion(region)
}

/**
 * Deterministic unsigned-32 stream: mulberry32, integer ops only
 * (`Math.imul` and `>>>`), identical to the shared scatter stream
 * used by `randomize-vertices`. Each call advances the state by
 * 0x6D2B79F5 and mixes it exactly as the canonical mulberry32
 * generator does. A unit sample is `next() / 4294967295` in [0, 1].
 */
export function createDisplaceUint32Stream(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return (t ^ (t >>> 14)) >>> 0
  }
}

/**
 * Validate finite positions and face loops (at least 3 corners,
 * integer in-range indices, no repeated corner within a loop).
 * Throws {@link DisplacePartError} (`invalid-topology` /
 * `nonfinite-position`) before anything is published.
 */
function validateGeometry(
  positions: readonly DisplaceVec3[],
  faces: readonly DisplaceFace[],
): void {
  for (let index = 0; index < positions.length; index += 1) {
    const position = positions[index]
    if (
      !position ||
      !isFiniteNumber(position.x) ||
      !isFiniteNumber(position.y) ||
      !isFiniteNumber(position.z)
    ) {
      fail(issue('nonfinite-position', 'position', `vertex ${index} has a non-finite position`))
    }
  }
  if (!Array.isArray(faces)) {
    fail(issue('invalid-topology', 'faces', 'faces must be an array of index loops'))
  }
  for (let face = 0; face < faces.length; face += 1) {
    const indices = faces[face]?.indices
    if (!Array.isArray(indices) || indices.length < 3) {
      fail(issue('invalid-topology', `faces[${face}]`, `faces[${face}] must list at least 3 vertex indices`))
    }
    const seen = new Set<number>()
    for (let corner = 0; corner < indices.length; corner += 1) {
      const vertex = indices[corner]
      if (!Number.isSafeInteger(vertex) || vertex < 0 || vertex >= positions.length) {
        fail(
          issue(
            'invalid-topology',
            `faces[${face}].indices[${corner}]`,
            `faces[${face}] contains out-of-range vertex ${String(vertex)}`,
          ),
        )
      }
      if (seen.has(vertex)) {
        fail(
          issue(
            'invalid-topology',
            `faces[${face}].indices[${corner}]`,
            `faces[${face}] repeats vertex ${vertex}`,
          ),
        )
      }
      seen.add(vertex)
    }
  }
}

/**
 * Averaged unit vertex normals from the given (original) geometry:
 * each face contributes its unit Newell normal once to every vertex
 * on its loop, and each vertex's sum is normalized. Degenerate
 * faces (zero or nonfinite Newell length) contribute nothing.
 * Returns null for a vertex with no incident usable normal or
 * whose incident unit normals cancel (sum magnitude at most
 * {@link DISPLACE_NORMAL_EPSILON}) — an ambiguous direction the
 * planner must reject rather than guess. Throws on invalid loops
 * or nonfinite positions, like {@link planDisplace}.
 */
export function computeDisplaceVertexNormals(
  positions: readonly DisplaceVec3[],
  faces: readonly DisplaceFace[],
): readonly (DisplaceVec3 | null)[] {
  validateGeometry(positions, faces)
  const sums = new Float64Array(positions.length * 3)
  const counts = new Uint32Array(positions.length)
  for (const face of faces) {
    const loop = face.indices.map((vertex) => positions[vertex])
    const normal = newellNormal(loop)
    const length = Math.hypot(normal.x, normal.y, normal.z)
    if (!Number.isFinite(length) || length === 0) continue
    const ux = normal.x / length
    const uy = normal.y / length
    const uz = normal.z / length
    for (const vertex of face.indices) {
      sums[vertex * 3] += ux
      sums[vertex * 3 + 1] += uy
      sums[vertex * 3 + 2] += uz
      counts[vertex] += 1
    }
  }
  const normals: (DisplaceVec3 | null)[] = new Array(positions.length)
  for (let index = 0; index < positions.length; index += 1) {
    if (counts[index] === 0) {
      normals[index] = null
      continue
    }
    const sx = sums[index * 3]
    const sy = sums[index * 3 + 1]
    const sz = sums[index * 3 + 2]
    const magnitude = Math.hypot(sx, sy, sz)
    if (!Number.isFinite(magnitude) || magnitude <= DISPLACE_NORMAL_EPSILON) {
      normals[index] = null
      continue
    }
    normals[index] = { x: sx / magnitude, y: sy / magnitude, z: sz / magnitude }
  }
  return normals
}

export interface DisplacePlan {
  /** Planned positions aligned with the input; identical array on no-op. */
  positions: readonly DisplaceVec3[]
  /** Indices (in input order) whose position changed. */
  movedIndices: number[]
  /**
   * Signed scalar offset applied along each vertex's averaged unit
   * normal (0 for unmoved vertices); `|offset| <= |amplitude|` and
   * the position delta is `offset * normal`, scaled by region weight.
   */
  offsets: readonly number[]
}

export interface DisplaceSpec {
  /** Unsigned 32-bit mulberry32 seed, 0..4294967295. */
  seed: number
  /** Signed displacement bound in part-local units; 0 is a no-op. */
  amplitude: number
  /** Optional shared falloff region; omission is full weight. */
  region?: DisplaceRegion
}

/**
 * Plan a normal displacement over stored positions without mutating
 * them. Normals are averaged from the original positions/faces
 * first (never from partially displaced geometry), then vertices
 * are visited in stored order — each drawing exactly one stream
 * sample — and moved by `amplitude * (2u - 1) * region weight`
 * along their normal. Empty input and zero amplitude are exact
 * no-ops (the input array is returned; zero amplitude never needs
 * a normal). Throws {@link DisplacePartError} on an invalid seed,
 * amplitude, region, face loop or nonfinite input/result, and
 * `ambiguous-normal` when a vertex that would move has no usable
 * averaged normal, before anything is published.
 */
export function planDisplace(
  positions: readonly DisplaceVec3[],
  faces: readonly DisplaceFace[],
  spec: DisplaceSpec,
): DisplacePlan {
  const foundSeed = validateDisplaceSeed(spec.seed)
  if (foundSeed) fail(foundSeed)
  const foundAmplitude = validateDisplaceAmplitude(spec.amplitude)
  if (foundAmplitude) fail(foundAmplitude)
  if (spec.region !== undefined) {
    const foundRegion = validateTaperRegion(spec.region)
    if (foundRegion) fail(foundRegion)
  }
  validateGeometry(positions, faces)
  const offsets = new Array<number>(positions.length).fill(0)
  if (spec.amplitude === 0 || positions.length === 0) {
    return { positions, movedIndices: [], offsets }
  }

  const normals = computeDisplaceVertexNormals(positions, faces)
  const region = spec.region
  const nextUint32 = createDisplaceUint32Stream(spec.seed)
  const movedIndices: number[] = []
  const planned = positions.map((position, index) => {
    // Every vertex draws exactly once, in stored order, whatever its
    // region weight: noise depends only on stored index.
    const u = nextUint32() / MAX_DISPLACE_SEED
    const weight =
      region === undefined ? 1 : regionWeight(region, position[region.axis])
    if (weight === 0) return position
    const normal = normals[index]
    if (normal === null) {
      fail(
        issue(
          'ambiguous-normal',
          'faces',
          `vertex ${index} has no unambiguous averaged unit normal (isolated, degenerate or cancelling incident faces)`,
        ),
      )
    }
    const scalar = spec.amplitude * (2 * u - 1) * weight
    if (scalar === 0) return position
    const moved: DisplaceVec3 = {
      ...position,
      x: position.x + scalar * normal.x,
      y: position.y + scalar * normal.y,
      z: position.z + scalar * normal.z,
    }
    if (
      !isFiniteNumber(moved.x) ||
      !isFiniteNumber(moved.y) ||
      !isFiniteNumber(moved.z)
    ) {
      fail(issue('nonfinite-position', 'position', `displacement would move vertex ${index} to a non-finite position`))
    }
    if (
      moved.x === position.x && moved.y === position.y && moved.z === position.z
    ) {
      return position
    }
    offsets[index] = scalar
    movedIndices.push(index)
    return moved
  })
  return movedIndices.length === 0
    ? { positions, movedIndices, offsets }
    : { positions: planned, movedIndices, offsets }
}
