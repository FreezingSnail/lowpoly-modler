/**
 * M04: relax (`smooth-part`) for one editable part, built on the
 * shared M01 local falloff (`profileTaper.ts`).
 *
 * Pure geometry beside `shearPart.ts`: each movable vertex moves
 * toward the average of its indexed mesh neighbours by
 * `strength * region weight`, repeated for `iterations`
 * simultaneous passes. "Simultaneous" is load-bearing: every pass
 * reads only the previous pass's buffer and writes a second one
 * (two reusable buffers ping-pong), so the result never depends on
 * vertex storage order (neighbour lists are canonicalised to
 * ascending index order and deduplicated before use). Pinned
 * vertices — mesh boundary vertices supplied by the planner, plus
 * any vertex the region pins (weight 0) — never move but still
 * contribute their current positions to neighbours' averages.
 * Isolated vertices (no neighbours) never move.
 *
 * Region weights are computed once from the initial positions
 * (the M01 convention for shear/twist), so the pinning mask and
 * per-vertex factor stay fixed across passes. Face shading is
 * independent: this pass only moves part-local positions and
 * never touches topology, face ids, UV order, paint or shading
 * flags — that preservation is the planner's contract.
 *
 * {@link planSmooth} is copy-on-write like the M01/S05/M03 passes:
 * it never mutates its input positions (unmoved vertices keep
 * their exact objects), returns the identical array on a no-op
 * (zero strength, empty input, or nothing movable), rejects
 * invalid neighborhoods and nonfinite results, and reports moved
 * indices plus the arithmetic work (`iterations * (vertices +
 * neighbour entries)`, 0 at zero strength) so the planner can run
 * the shared collapse gate (`findCollapsedFaceId`), preflight the
 * cumulative modifier-work budget, and record affected ids.
 */

import {
  regionWeight,
  validateTaperRegion,
  type ProfileIssue,
  type TaperAxis,
  type TaperRegion,
  type TaperVec3,
} from './profileTaper'

export type { ProfileIssue, TaperAxis, TaperRegion, TaperVec3 }

/** Part-local axis names (`x`, `y` or `z`). */
export type SmoothAxis = TaperAxis

/** Minimal structural position used by the pure pass (satisfied by Vec3). */
export type SmoothVec3 = TaperVec3

/** Shared falloff region gating the relaxation (the M01 region shape). */
export type SmoothRegion = TaperRegion

/** Simultaneous adjacency-average passes per command (design M04). */
export const MIN_SMOOTH_ITERATIONS = 1
export const MAX_SMOOTH_ITERATIONS = 16

/**
 * Cumulative modifier-work budget per batch (design B): vertex
 * visits plus neighbour entries, summed over every iteration and
 * every `smooth-part` command in the batch. Charged by the
 * planner before anything is published.
 */
export const MAX_SMOOTH_WORK_PER_BATCH = 32768

/** Typed failure carrying the same stable code/path shape as profileMath. */
export class SmoothPartError extends Error {
  readonly code: string
  readonly path: string

  constructor(found: ProfileIssue) {
    super(found.message)
    this.name = 'SmoothPartError'
    this.code = found.code
    this.path = found.path
  }
}

function fail(found: ProfileIssue): never {
  throw new SmoothPartError(found)
}

function issue(code: string, path: string, message: string): ProfileIssue {
  return { code, path, message }
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

/**
 * Validate relaxation strength without throwing; null means
 * usable. Requires a finite number in [0, 1]; 0 is a no-op.
 */
export function validateSmoothStrength(strength: number): ProfileIssue | null {
  if (!isFiniteNumber(strength) || strength < 0 || strength > 1) {
    return issue('invalid-smooth-strength', 'strength', 'strength must be a finite number in [0, 1]')
  }
  return null
}

/**
 * Validate the iteration count without throwing; null means
 * usable. Requires a safe integer in 1..16 (design M04).
 */
export function validateSmoothIterations(iterations: number): ProfileIssue | null {
  if (
    !Number.isSafeInteger(iterations) ||
    iterations < MIN_SMOOTH_ITERATIONS ||
    iterations > MAX_SMOOTH_ITERATIONS
  ) {
    return issue(
      'invalid-smooth-iterations',
      'iterations',
      `iterations must be a safe integer in ${MIN_SMOOTH_ITERATIONS}..${MAX_SMOOTH_ITERATIONS}`,
    )
  }
  return null
}

/**
 * Validate the shared falloff region without throwing; null means
 * usable. Delegates to the M01 region rules (valid axis, finite
 * `min < max`, `0 <= falloff <= (max - min) / 2`).
 */
export function validateSmoothRegion(region: SmoothRegion): ProfileIssue | null {
  return validateTaperRegion(region)
}

/**
 * Arithmetic modifier work for one relaxation: per pass, one visit
 * per vertex plus one per neighbour entry. Returns 0 when any
 * input is not a non-negative safe integer (the planner's counts
 * always are; {@link planSmooth} validates before calling this).
 */
export function countSmoothWork(
  vertexCount: number,
  neighborEntries: number,
  iterations: number,
): number {
  if (
    !Number.isSafeInteger(vertexCount) || vertexCount < 0 ||
    !Number.isSafeInteger(neighborEntries) || neighborEntries < 0 ||
    !Number.isSafeInteger(iterations) || iterations < 0
  ) {
    return 0
  }
  return iterations * (vertexCount + neighborEntries)
}

export interface SmoothNeighborhoods {
  /**
   * Indexed neighbours per vertex, symmetric and free of
   * self/duplicate entries; order is canonicalised internally.
   */
  neighbors: readonly (readonly number[])[]
  /** Optional boundary pin mask; omitted means no boundary pins. */
  pinned?: readonly boolean[]
}

export interface SmoothPlan {
  /** Planned positions aligned with the input; identical array on no-op. */
  positions: readonly SmoothVec3[]
  /** Indices (in input order) whose position changed. */
  movedIndices: number[]
  /** Arithmetic modifier work charged for this command (0 at zero strength). */
  work: number
}

export interface SmoothSpec {
  /** Relaxation strength in [0, 1]; 0 is a no-op. */
  strength: number
  /** Simultaneous passes, a safe integer in 1..16. */
  iterations: number
  /** Optional shared falloff region; omission is full weight. */
  region?: SmoothRegion
}

/**
 * Canonicalise and validate the indexed neighborhoods: matching
 * lengths, in-range integer neighbours, no self or duplicate
 * entries, and symmetry (A lists B iff B lists A). Returns sorted
 * ascending copies so averaging order is storage-independent.
 */
function canonicalNeighbors(
  positions: readonly SmoothVec3[],
  neighborhoods: SmoothNeighborhoods,
): number[][] {
  const raw = neighborhoods.neighbors
  if (!Array.isArray(raw) || raw.length !== positions.length) {
    fail(
      issue(
        'invalid-neighborhood',
        'neighbors',
        'neighbors must have exactly one entry per vertex',
      ),
    )
  }
  if (
    neighborhoods.pinned !== undefined &&
    (!Array.isArray(neighborhoods.pinned) || neighborhoods.pinned.length !== positions.length)
  ) {
    fail(
      issue(
        'invalid-neighborhood',
        'pinned',
        'pinned must have exactly one entry per vertex',
      ),
    )
  }
  const sets: Array<ReadonlySet<number>> = []
  const canonical: number[][] = []
  for (let vertex = 0; vertex < raw.length; vertex += 1) {
    const list = raw[vertex]
    if (!Array.isArray(list)) {
      fail(issue('invalid-neighborhood', `neighbors[${vertex}]`, `neighbors[${vertex}] must be an array`))
    }
    const seen = new Set<number>()
    for (const neighbor of list) {
      if (!Number.isSafeInteger(neighbor) || neighbor < 0 || neighbor >= positions.length) {
        fail(
          issue(
            'invalid-neighborhood',
            `neighbors[${vertex}]`,
            `neighbors[${vertex}] contains out-of-range vertex ${String(neighbor)}`,
          ),
        )
      }
      if (neighbor === vertex) {
        fail(issue('invalid-neighborhood', `neighbors[${vertex}]`, `neighbors[${vertex}] must not contain the vertex itself`))
      }
      if (seen.has(neighbor)) {
        fail(issue('invalid-neighborhood', `neighbors[${vertex}]`, `neighbors[${vertex}] contains duplicate vertex ${neighbor}`))
      }
      seen.add(neighbor)
    }
    sets.push(seen)
    canonical.push([...seen].sort((a, b) => a - b))
  }
  for (let vertex = 0; vertex < canonical.length; vertex += 1) {
    for (const neighbor of canonical[vertex]) {
      if (!sets[neighbor].has(vertex)) {
        fail(
          issue(
            'invalid-neighborhood',
            `neighbors[${vertex}]`,
            `neighbors[${vertex}] lists vertex ${neighbor} without the reverse entry`,
          ),
        )
      }
    }
  }
  return canonical
}

/**
 * Plan a relaxation over stored positions without mutating them.
 * Each pass computes, from the previous pass's buffer only,
 * `next = current + strength * weight * (neighbour average -
 * current)` for every movable vertex; pinned (boundary mask or
 * region weight 0) and isolated vertices are copied through
 * unchanged. Empty input, zero strength and a fully pinned or
 * isolated mesh are exact no-ops (the input array is returned).
 * Throws {@link SmoothPartError} on an invalid strength,
 * iteration count, region, neighborhood or nonfinite input/result,
 * and `work-exceeded` when the arithmetic work passes
 * {@link MAX_SMOOTH_WORK_PER_BATCH}, before anything is published.
 */
export function planSmooth(
  positions: readonly SmoothVec3[],
  neighborhoods: SmoothNeighborhoods,
  spec: SmoothSpec,
): SmoothPlan {
  const foundStrength = validateSmoothStrength(spec.strength)
  if (foundStrength) fail(foundStrength)
  const foundIterations = validateSmoothIterations(spec.iterations)
  if (foundIterations) fail(foundIterations)
  if (spec.region !== undefined) {
    const foundRegion = validateTaperRegion(spec.region)
    if (foundRegion) fail(foundRegion)
  }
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
  const canonical = canonicalNeighbors(positions, neighborhoods)
  const neighborEntries = canonical.reduce((total, list) => total + list.length, 0)
  const work =
    spec.strength === 0 ? 0 : countSmoothWork(positions.length, neighborEntries, spec.iterations)
  if (work > MAX_SMOOTH_WORK_PER_BATCH) {
    fail(
      issue(
        'work-exceeded',
        'iterations',
        `smooth work ${work} (iterations x (vertices + neighbour entries)) exceeds the cap of ${MAX_SMOOTH_WORK_PER_BATCH}`,
      ),
    )
  }
  if (spec.strength === 0 || positions.length === 0) {
    return { positions, movedIndices: [], work }
  }

  const region = spec.region
  const pinnedMask = neighborhoods.pinned
  const factors = new Float64Array(positions.length)
  let movableCount = 0
  for (let index = 0; index < positions.length; index += 1) {
    const weight =
      region === undefined ? 1 : regionWeight(region, positions[index][region.axis])
    const pinned = pinnedMask !== undefined && pinnedMask[index] === true
    const movable = !pinned && weight > 0 && canonical[index].length > 0
    factors[index] = movable ? spec.strength * weight : 0
    if (movable) movableCount += 1
  }
  if (movableCount === 0) {
    return { positions, movedIndices: [], work }
  }

  // Two reusable buffers ping-pong across passes: a pass reads
  // only `current` and writes only `next`, never in place.
  let current = new Float64Array(positions.length * 3)
  for (let index = 0; index < positions.length; index += 1) {
    current[index * 3] = positions[index].x
    current[index * 3 + 1] = positions[index].y
    current[index * 3 + 2] = positions[index].z
  }
  let next = new Float64Array(current)

  for (let pass = 0; pass < spec.iterations; pass += 1) {
    for (let index = 0; index < positions.length; index += 1) {
      const base = index * 3
      const factor = factors[index]
      if (factor === 0) {
        next[base] = current[base]
        next[base + 1] = current[base + 1]
        next[base + 2] = current[base + 2]
        continue
      }
      let sumX = 0
      let sumY = 0
      let sumZ = 0
      for (const neighbor of canonical[index]) {
        sumX += current[neighbor * 3]
        sumY += current[neighbor * 3 + 1]
        sumZ += current[neighbor * 3 + 2]
      }
      const count = canonical[index].length
      next[base] = current[base] + factor * (sumX / count - current[base])
      next[base + 1] = current[base + 1] + factor * (sumY / count - current[base + 1])
      next[base + 2] = current[base + 2] + factor * (sumZ / count - current[base + 2])
    }
    for (let index = 0; index < next.length; index += 1) {
      if (!Number.isFinite(next[index])) {
        fail(
          issue(
            'nonfinite-position',
            'position',
            `smoothing would move vertex ${Math.floor(index / 3)} to a non-finite position`,
          ),
        )
      }
    }
    const swap = current
    current = next
    next = swap
  }

  const movedIndices: number[] = []
  const planned = positions.map((position, index) => {
    const x = current[index * 3]
    const y = current[index * 3 + 1]
    const z = current[index * 3 + 2]
    if (x === position.x && y === position.y && z === position.z) {
      return position
    }
    movedIndices.push(index)
    return { ...position, x, y, z }
  })
  return movedIndices.length === 0
    ? { positions, movedIndices, work }
    : { positions: planned, movedIndices, work }
}
