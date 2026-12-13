import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  MAX_SMOOTH_ITERATIONS,
  MAX_SMOOTH_WORK_PER_BATCH,
  MIN_SMOOTH_ITERATIONS,
  SmoothPartError,
  countSmoothWork,
  planSmooth,
  validateSmoothIterations,
  validateSmoothRegion,
  validateSmoothStrength,
  type SmoothVec3,
} from './smoothPart'

const v = (x: number, y: number, z: number): SmoothVec3 => ({ x, y, z })

function codeOf(fn: () => unknown): string {
  try {
    fn()
  } catch (error) {
    expect(error).toBeInstanceOf(SmoothPartError)
    return (error as SmoothPartError).code
  }
  throw new Error('expected SmoothPartError')
}

/** 5x5 grid in XZ (spacing 1), bump y = max(0, 2 - manhattan from centre). */
function bumpedGrid() {
  const positions: SmoothVec3[] = []
  for (let r = 0; r < 5; r += 1) {
    for (let c = 0; c < 5; c += 1) {
      const manhattan = Math.abs(c - 2) + Math.abs(r - 2)
      positions.push(v(c - 2, Math.max(0, 2 - manhattan), r - 2))
    }
  }
  const neighbors: number[][] = []
  const pinned: boolean[] = []
  for (let r = 0; r < 5; r += 1) {
    for (let c = 0; c < 5; c += 1) {
      const list: number[] = []
      if (c > 0) list.push(r * 5 + c - 1)
      if (c < 4) list.push(r * 5 + c + 1)
      if (r > 0) list.push((r - 1) * 5 + c)
      if (r < 4) list.push((r + 1) * 5 + c)
      neighbors.push(list.sort((a, b) => a - b))
      pinned.push(r === 0 || r === 4 || c === 0 || c === 4)
    }
  }
  return { positions, neighbors, pinned }
}

const idx = (r: number, c: number) => r * 5 + c

describe('M04 smooth plan', () => {
  it('reduces the centre bump in one simultaneous iteration, borders pinned', () => {
    const { positions, neighbors, pinned } = bumpedGrid()
    const before = positions.map((p) => ({ ...p }))
    const plan = planSmooth(positions, { neighbors, pinned }, { strength: 1, iterations: 1 })
    // Simultaneous (reads only the pre-pass buffer): centre averages its
    // four neighbours at y=1 -> y=1. An in-place pass would see already
    // moved neighbours and land elsewhere.
    expect(plan.positions[idx(2, 2)]).toEqual(v(0, 1, 0))
    // Orthogonal neighbour (1,0): neighbours y = 2,0,0,0 -> avg 0.5.
    expect(plan.positions[idx(2, 3)]).toEqual(v(1, 0.5, 0))
    expect(plan.positions[idx(2, 1)]).toEqual(v(-1, 0.5, 0))
    expect(plan.positions[idx(1, 2)]).toEqual(v(0, 0.5, -1))
    expect(plan.positions[idx(3, 2)]).toEqual(v(0, 0.5, 1))
    // Diagonal interior (1,1): neighbours y = 1,0,1,0 -> avg 0.5.
    expect(plan.positions[idx(1, 1)]).toEqual(v(-1, 0.5, -1))
    // Four sides remain fixed: exact input objects retained.
    for (let r = 0; r < 5; r += 1) {
      for (let c = 0; c < 5; c += 1) {
        if (pinned[idx(r, c)]) {
          expect(plan.positions[idx(r, c)]).toBe(positions[idx(r, c)])
          expect(plan.positions[idx(r, c)]).toEqual(before[idx(r, c)])
        }
      }
    }
    // x/z coordinates never change; input untouched.
    expect(plan.positions.map((p) => p.x)).toEqual(positions.map((p) => p.x))
    expect(plan.positions.map((p) => p.z)).toEqual(positions.map((p) => p.z))
    expect(positions).toEqual(before)
    // Interior 3x3 all moved.
    expect(plan.movedIndices).toEqual(
      [1, 2, 3].flatMap((r) => [1, 2, 3].map((c) => idx(r, c))),
    )
    // Work = iterations * (vertices + neighbour entries) = 1 * (25 + 80).
    expect(plan.work).toBe(105)
    expect(countSmoothWork(25, 80, 1)).toBe(105)
  })

  it('second iteration reads the first output buffer, not the input', () => {
    const { positions, neighbors, pinned } = bumpedGrid()
    const plan = planSmooth(positions, { neighbors, pinned }, { strength: 1, iterations: 2 })
    // Centre: 2 -> 1 -> avg(0.5 x4) = 0.5.
    expect(plan.positions[idx(2, 2)].y).toBe(0.5)
    // Orthogonal: 1 -> 0.5 -> avg(1, 0, 0.5, 0.5) = 0.5 (steady).
    expect(plan.positions[idx(2, 3)].y).toBe(0.5)
    // Diagonal: 0 -> 0.5 -> avg(0.5, 0, 0.5, 0) = 0.25.
    expect(plan.positions[idx(1, 1)].y).toBe(0.25)
  })

  it('is storage-order independent: shuffled vertices give identical per-vertex results', () => {
    const { positions, neighbors, pinned } = bumpedGrid()
    const base = planSmooth(positions, { neighbors, pinned }, { strength: 1, iterations: 2 })
    // Deterministic permutation: reversal.
    const n = positions.length
    const perm = positions.map((_, i) => n - 1 - i) // old index -> new index? build shuffled arrays
    const shuffledPositions: SmoothVec3[] = new Array(n)
    const shuffledNeighbors: number[][] = new Array(n)
    const shuffledPinned: boolean[] = new Array(n)
    for (let old = 0; old < n; old += 1) {
      shuffledPositions[perm[old]] = positions[old]
      shuffledNeighbors[perm[old]] = neighbors[old].map((nb) => perm[nb]).sort((a, b) => a - b)
      shuffledPinned[perm[old]] = pinned[old]
    }
    const shuffled = planSmooth(
      shuffledPositions,
      { neighbors: shuffledNeighbors, pinned: shuffledPinned },
      { strength: 1, iterations: 2 },
    )
    for (let old = 0; old < n; old += 1) {
      expect(shuffled.positions[perm[old]]).toEqual(base.positions[old])
    }
    expect(shuffled.work).toBe(base.work)
  })

  it('zero strength is an exact no-op; strength scales the displacement', () => {
    const { positions, neighbors, pinned } = bumpedGrid()
    const zero = planSmooth(positions, { neighbors, pinned }, { strength: 0, iterations: 4 })
    expect(zero.positions).toBe(positions)
    expect(zero.movedIndices).toEqual([])
    expect(zero.work).toBe(0)
    const half = planSmooth(positions, { neighbors, pinned }, { strength: 0.5, iterations: 1 })
    // Centre: 2 + 0.5 * (1 - 2) = 1.5.
    expect(half.positions[idx(2, 2)].y).toBe(1.5)
  })

  it('maximum iterations flatten the bump toward the pinned borders', () => {
    expect(MIN_SMOOTH_ITERATIONS).toBe(1)
    expect(MAX_SMOOTH_ITERATIONS).toBe(16)
    expect(validateSmoothIterations(16)).toBeNull()
    const { positions, neighbors, pinned } = bumpedGrid()
    const plan = planSmooth(positions, { neighbors, pinned }, { strength: 1, iterations: 16 })
    expect(plan.positions[idx(2, 2)].y).toBeLessThan(0.5)
    expect(plan.positions[idx(2, 2)].y).toBeGreaterThanOrEqual(0)
    for (const p of plan.positions) {
      expect(Number.isFinite(p.x)).toBe(true)
      expect(Number.isFinite(p.y)).toBe(true)
      expect(Number.isFinite(p.z)).toBe(true)
    }
    for (let i = 0; i < positions.length; i += 1) {
      if (pinned[i]) expect(plan.positions[i]).toBe(positions[i])
    }
    expect(plan.work).toBe(16 * 105)
  })

  it('isolated vertices and fully pinned neighborhoods are exact no-ops', () => {
    const single = [v(1, 2, 3)]
    const isolated = planSmooth(single, { neighbors: [[]] }, { strength: 1, iterations: 4 })
    expect(isolated.positions).toBe(single)
    expect(isolated.movedIndices).toEqual([])
    const empty: SmoothVec3[] = []
    expect(planSmooth(empty, { neighbors: [] }, { strength: 1, iterations: 1 }).positions).toBe(empty)
    // All pinned by the pinned mask.
    const { positions, neighbors } = bumpedGrid()
    const allPinned = positions.map(() => true)
    const none = planSmooth(positions, { neighbors, pinned: allPinned }, { strength: 1, iterations: 2 })
    expect(none.positions).toBe(positions)
    expect(none.movedIndices).toEqual([])
  })

  it('pinned neighbours still contribute to the average', () => {
    // Chain of 3: middle movable, both ends pinned at x=0 and x=4.
    const positions = [v(0, 0, 0), v(1, 10, 0), v(4, 0, 0)]
    const plan = planSmooth(
      positions,
      { neighbors: [[1], [0, 2], [1]], pinned: [true, false, true] },
      { strength: 1, iterations: 1 },
    )
    expect(plan.positions[0]).toBe(positions[0])
    expect(plan.positions[2]).toBe(positions[2])
    // Middle: avg of ends = (2, 0, 0).
    expect(plan.positions[1]).toEqual(v(2, 0, 0))
  })

  it('region weights pin outside vertices and blend inside the fade', () => {
    const { positions, neighbors, pinned } = bumpedGrid()
    // Zero falloff selects only the middle row z=0.
    const row = { axis: 'z' as const, min: -0.5, max: 0.5, falloff: 0 }
    const plan = planSmooth(positions, { neighbors, pinned }, { strength: 1, iterations: 1, region: row })
    expect(plan.positions[idx(2, 2)].y).toBe(1)
    // Diagonals (z=±1) are region-pinned: exact objects.
    expect(plan.positions[idx(1, 1)]).toBe(positions[idx(1, 1)])
    expect(plan.positions[idx(3, 3)]).toBe(positions[idx(3, 3)])
    // Fade: min=-2, max=2, falloff=2 -> z=±1 weight smoothstep(0.5)=0.5.
    const fade = { axis: 'z' as const, min: -2, max: 2, falloff: 2 }
    const faded = planSmooth(positions, { neighbors, pinned }, { strength: 1, iterations: 1, region: fade })
    expect(faded.positions[idx(1, 1)].y).toBe(0.25) // 0 + 0.5 * 0.5
    expect(faded.positions[idx(2, 2)].y).toBe(1) // z=0 weight 1
  })

  it('rejects invalid strength, iterations and regions', () => {
    const { positions, neighbors, pinned } = bumpedGrid()
    for (const strength of [-0.1, 1.1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(validateSmoothStrength(strength)?.path).toBe('strength')
      expect(codeOf(() => planSmooth(positions, { neighbors, pinned }, { strength, iterations: 1 }))).toBe(
        'invalid-smooth-strength',
      )
    }
    expect(validateSmoothStrength(0)).toBeNull()
    expect(validateSmoothStrength(1)).toBeNull()
    for (const iterations of [0, 17, 1.5, Number.NaN, -2]) {
      expect(validateSmoothIterations(iterations)?.path).toBe('iterations')
      expect(codeOf(() => planSmooth(positions, { neighbors, pinned }, { strength: 1, iterations }))).toBe(
        'invalid-smooth-iterations',
      )
    }
    expect(validateSmoothRegion({ axis: 'z', min: 1, max: 1 })?.path).toBe('region.max')
    expect(
      codeOf(() =>
        planSmooth(positions, { neighbors, pinned }, {
          strength: 1,
          iterations: 1,
          region: { axis: 'z', min: 1, max: 1 },
        }),
      ),
    ).toBe('region-range')
  })

  it('rejects isolated/invalid neighborhoods structurally', () => {
    const positions = [v(0, 0, 0), v(1, 0, 0), v(2, 0, 0)]
    const spec = { strength: 1, iterations: 1 }
    // Length mismatch.
    expect(codeOf(() => planSmooth(positions, { neighbors: [[1]] }, spec))).toBe('invalid-neighborhood')
    // Pinned length mismatch.
    expect(codeOf(() => planSmooth(positions, { neighbors: [[1], [0, 2], [1]], pinned: [true] }, spec))).toBe(
      'invalid-neighborhood',
    )
    // Out-of-range neighbour.
    expect(codeOf(() => planSmooth(positions, { neighbors: [[9], [0, 2], [1]] }, spec))).toBe('invalid-neighborhood')
    // Self neighbour.
    expect(codeOf(() => planSmooth(positions, { neighbors: [[0, 1], [0, 2], [1]] }, spec))).toBe('invalid-neighborhood')
    // Duplicate neighbour.
    expect(codeOf(() => planSmooth(positions, { neighbors: [[1, 1], [0, 2], [1]] }, spec))).toBe('invalid-neighborhood')
    // Asymmetric neighbourhood.
    expect(codeOf(() => planSmooth(positions, { neighbors: [[1], [2], [1]] }, spec))).toBe('invalid-neighborhood')
    // Non-integer neighbour.
    expect(codeOf(() => planSmooth(positions, { neighbors: [[1.5], [0, 2], [1]] }, spec))).toBe('invalid-neighborhood')
    // Non-finite position.
    expect(
      codeOf(() => planSmooth([v(0, Number.NaN, 0), v(1, 0, 0)], { neighbors: [[1], [0]] }, spec)),
    ).toBe('nonfinite-position')
  })

  it('rejects work over the cumulative cap before iterating', () => {
    expect(MAX_SMOOTH_WORK_PER_BATCH).toBe(32768)
    // Chain of 3000 vertices: entries 2*2999, per-pass 3000+5998=8998,
    // 16 passes = 143,968 > 32,768.
    const n = 3000
    const positions = Array.from({ length: n }, (_, i) => v(i, i % 7, 0))
    const neighbors = Array.from({ length: n }, (_, i) => {
      const list: number[] = []
      if (i > 0) list.push(i - 1)
      if (i < n - 1) list.push(i + 1)
      return list
    })
    expect(countSmoothWork(n, 2 * (n - 1), 16)).toBe(143968)
    expect(codeOf(() => planSmooth(positions, { neighbors }, { strength: 1, iterations: 16 }))).toBe(
      'work-exceeded',
    )
  })

  it('rejects a nonfinite result from overflowing neighbour sums', () => {
    const huge = 1e308
    const positions = [v(huge, 0, 0), v(huge, 0, 0), v(huge, 0, 0), v(huge, 0, 0), v(huge, 0, 0)]
    const neighbors = [[1], [0, 2], [1, 3], [2, 4], [3]]
    // Centre sums 2 * 1e308 -> Infinity on the first simultaneous pass.
    expect(codeOf(() => planSmooth(positions, { neighbors }, { strength: 1, iterations: 1 }))).toBe(
      'nonfinite-position',
    )
  })
})

describe('M04 module hygiene', () => {
  it('imports only the shared M01 falloff pass (face shading stays independent)', () => {
    const source = readFileSync(new URL('./smoothPart.ts', import.meta.url), 'utf8')
    const imports = [...source.matchAll(/from\s+'([^']+)'/g)].map((m) => m[1])
    expect(imports).toEqual(['./profileTaper'])
    expect(source).not.toContain('smoothShading')
  })
})
