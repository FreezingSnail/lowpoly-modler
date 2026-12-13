import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  ProfileTaperError,
  applyCopyOnWritePositionPass,
  evaluateTaperProfile,
  findCollapsedFaceId,
  planProfileTaper,
  regionWeight,
  transverseAxesForTaperAxis,
  validateTaperProfile,
  validateTaperRegion,
  type TaperProfileKnot,
  type TaperRegion,
  type TaperVec3,
} from './profileTaper'

const BULGE: TaperProfileKnot[] = [
  { t: 0, scale: [1, 1] },
  { t: 0.5, scale: [2, 1.5] },
  { t: 1, scale: [1, 1] },
]

function codeOf(fn: () => unknown): string {
  try {
    fn()
  } catch (error) {
    expect(error).toBeInstanceOf(ProfileTaperError)
    return (error as ProfileTaperError).code
  }
  throw new Error('expected ProfileTaperError')
}

const v = (x: number, y: number, z: number): TaperVec3 => ({ x, y, z })

describe('M01 taper profile evaluation', () => {
  it('linear two-knot profile reproduces legacy endpoint interpolation exactly', () => {
    const knots: TaperProfileKnot[] = [
      { t: 0, scale: [0.5, 2] },
      { t: 1, scale: [2, 0.25] },
    ]
    expect(evaluateTaperProfile(knots, 'linear', 0)).toEqual([0.5, 2])
    expect(evaluateTaperProfile(knots, 'linear', 0.5)).toEqual([1.25, 1.125])
    expect(evaluateTaperProfile(knots, 'linear', 1)).toEqual([2, 0.25])
    for (const t of [0.1, 0.3, 0.7, 0.9]) {
      expect(evaluateTaperProfile(knots, 'linear', t)[0]).toBeCloseTo(0.5 + 1.5 * t, 12)
      expect(evaluateTaperProfile(knots, 'linear', t)[1]).toBeCloseTo(2 - 1.75 * t, 12)
    }
  })

  it('center peak: bulge peaks inside the interval with asymmetric transverse scales', () => {
    expect(evaluateTaperProfile(BULGE, 'linear', 0.5)).toEqual([2, 1.5])
    expect(evaluateTaperProfile(BULGE, 'linear', 0.25)).toEqual([1.5, 1.25])
    expect(evaluateTaperProfile(BULGE, 'linear', 0.75)).toEqual([1.5, 1.25])
    expect(evaluateTaperProfile(BULGE, 'linear', 0)).toEqual([1, 1])
    expect(evaluateTaperProfile(BULGE, 'linear', 1)).toEqual([1, 1])
  })

  it('smooth, catmull-rom and bezier modes evaluate with exact knots', () => {
    const linear: TaperProfileKnot[] = [
      { t: 0, scale: [1, 2] },
      { t: 1, scale: [3, 4] },
    ]
    // smooth at u=0.5 is the midpoint; at u=0.25 smoothstep = 0.15625.
    expect(evaluateTaperProfile(linear, 'smooth', 0.5)).toEqual([2, 3])
    const quarter = evaluateTaperProfile(linear, 'smooth', 0.25)
    expect(quarter[0]).toBeCloseTo(1 + 2 * 0.15625, 12)
    expect(quarter[1]).toBeCloseTo(2 + 2 * 0.15625, 12)
    // catmull-rom reproduces collinear data exactly.
    for (const t of [0.2, 0.5, 0.8]) {
      const got = evaluateTaperProfile(linear, 'catmull-rom', t)
      expect(got[0]).toBeCloseTo(1 + 2 * t, 9)
      expect(got[1]).toBeCloseTo(2 + 2 * t, 9)
    }
    // bezier with handles at interval thirds reproduces the line exactly.
    const bezier: TaperProfileKnot[] = [
      { t: 0, scale: [1, 2], out: [1 + 2 / 3, 2 + 2 / 3] },
      { t: 1, scale: [3, 4], in: [1 + 4 / 3, 2 + 4 / 3] },
    ]
    for (const t of [0.25, 0.5, 0.75]) {
      const got = evaluateTaperProfile(bezier, 'bezier', t)
      expect(got[0]).toBeCloseTo(1 + 2 * t, 9)
      expect(got[1]).toBeCloseTo(2 + 2 * t, 9)
    }
    expect(evaluateTaperProfile(BULGE, 'catmull-rom', 0.5)).toEqual([2, 1.5])
  })

  it('rejects bezier without handles and out-of-range queries', () => {
    const bare: TaperProfileKnot[] = [
      { t: 0, scale: [1, 1] },
      { t: 1, scale: [2, 2] },
    ]
    expect(codeOf(() => evaluateTaperProfile(bare, 'bezier', 0.5))).toBe('handle-missing')
    expect(codeOf(() => evaluateTaperProfile(BULGE, 'linear', -0.1))).toBe('t-range')
    expect(codeOf(() => evaluateTaperProfile(BULGE, 'linear', 1.1))).toBe('t-range')
    expect(codeOf(() => evaluateTaperProfile(BULGE, 'linear', Number.NaN))).toBe('nonfinite')
  })
})

describe('M01 axis permutations (S02 cyclic transverse order)', () => {
  it('maps scale pairs to transverse axes per S02: z->[x,y], x->[y,z], y->[z,x]', () => {
    expect(transverseAxesForTaperAxis('z')).toEqual(['x', 'y'])
    expect(transverseAxesForTaperAxis('x')).toEqual(['y', 'z'])
    expect(transverseAxesForTaperAxis('y')).toEqual(['z', 'x'])
  })

  it('applies asymmetric factors to the correct transverse components on every axis', () => {
    // Min-end corners (scale [2,3]) sit opposite each other so the
    // transverse bounds centre is the origin; the max-end corner is
    // unchanged by its identity scale.
    const cases: Array<{
      axis: 'x' | 'y' | 'z'
      positions: TaperVec3[]
      expectedMin: [TaperVec3, TaperVec3]
    }> = [
      {
        axis: 'z',
        positions: [v(1, 2, -1), v(-1, -2, -1), v(1, 2, 1)],
        expectedMin: [v(2, 6, -1), v(-2, -6, -1)],
      },
      {
        axis: 'x',
        positions: [v(-1, 1, 2), v(-1, -1, -2), v(1, 1, 2)],
        expectedMin: [v(-1, 2, 6), v(-1, -2, -6)],
      },
      {
        axis: 'y',
        positions: [v(1, -1, 2), v(-1, -1, -2), v(1, 1, 2)],
        expectedMin: [v(3, -1, 4), v(-3, -1, -4)],
      },
    ]
    for (const { axis, positions, expectedMin } of cases) {
      const plan = planProfileTaper(positions, {
        axis,
        knots: [
          { t: 0, scale: [2, 3] },
          { t: 1, scale: [1, 1] },
        ],
      })
      expect(plan.positions[0], axis).toEqual(expectedMin[0])
      expect(plan.positions[1], axis).toEqual(expectedMin[1])
      expect(plan.positions[2], axis).toEqual(positions[2])
      expect(plan.movedIndices, axis).toEqual([0, 1])
    }
  })
})

describe('M01 region weights (shared falloff)', () => {
  const region: TaperRegion = { axis: 'z', min: 0, max: 10, falloff: 2 }

  it('is exact at boundaries, fades and plateau', () => {
    expect(regionWeight(region, -1)).toBe(0)
    expect(regionWeight(region, 0)).toBe(0)
    expect(regionWeight(region, 0.5)).toBeCloseTo(0.15625, 12)
    expect(regionWeight(region, 1)).toBeCloseTo(0.5, 12)
    expect(regionWeight(region, 2)).toBe(1)
    expect(regionWeight(region, 5)).toBe(1)
    expect(regionWeight(region, 8)).toBe(1)
    expect(regionWeight(region, 9)).toBeCloseTo(0.5, 12)
    expect(regionWeight(region, 9.5)).toBeCloseTo(0.15625, 12)
    expect(regionWeight(region, 10)).toBe(0)
    expect(regionWeight(region, 11)).toBe(0)
  })

  it('zero falloff selects the inclusive interval; omission means full weight', () => {
    const hard: TaperRegion = { axis: 'z', min: 0, max: 10, falloff: 0 }
    expect(regionWeight(hard, 0)).toBe(1)
    expect(regionWeight(hard, 10)).toBe(1)
    expect(regionWeight(hard, -0.001)).toBe(0)
    expect(regionWeight(hard, 10.001)).toBe(0)
    expect(regionWeight(undefined, 123)).toBe(1)
    expect(regionWeight({ axis: 'z', min: 0, max: 10 }, 0)).toBe(1)
  })

  it('falloff equal to half-span peaks at the centre', () => {
    const half: TaperRegion = { axis: 'z', min: 0, max: 10, falloff: 5 }
    expect(regionWeight(half, 5)).toBe(1)
    expect(regionWeight(half, 2.5)).toBeCloseTo(0.5, 12)
    expect(regionWeight(half, 7.5)).toBeCloseTo(0.5, 12)
    expect(regionWeight(half, 0)).toBe(0)
    expect(regionWeight(half, 10)).toBe(0)
  })

  it('validates axis, span and falloff bounds', () => {
    expect(validateTaperRegion(region)).toBeNull()
    expect(validateTaperRegion({ axis: 'z', min: 0, max: 10, falloff: 5 })).toBeNull()
    expect(validateTaperRegion({ axis: 'z', min: 5, max: 5 })?.path).toBe('region.max')
    expect(validateTaperRegion({ axis: 'z', min: 6, max: 5 })?.path).toBe('region.max')
    expect(validateTaperRegion({ axis: 'z', min: 0, max: 10, falloff: 5.001 })?.path).toBe(
      'region.falloff',
    )
    expect(validateTaperRegion({ axis: 'z', min: 0, max: 10, falloff: -1 })?.path).toBe(
      'region.falloff',
    )
    expect(validateTaperRegion({ axis: 'z', min: 0, max: 10, falloff: Number.NaN })?.path).toBe(
      'region.falloff',
    )
    expect(
      validateTaperRegion({ axis: 'q' as TaperRegion['axis'], min: 0, max: 10 })?.path,
    ).toBe('region.axis')
    expect(validateTaperRegion({ axis: 'z', min: Number.NaN, max: 10 })?.path).toBe('region.min')
    expect(codeOf(() => regionWeight({ axis: 'z', min: 5, max: 5 }, 5))).toBe('region-range')
  })
})

describe('M01 profile validation', () => {
  it('accepts valid profiles in every mode (bezier with handles)', () => {
    expect(validateTaperProfile(BULGE, 'linear')).toBeNull()
    expect(validateTaperProfile(BULGE, 'smooth')).toBeNull()
    expect(validateTaperProfile(BULGE, 'catmull-rom')).toBeNull()
    const bezier: TaperProfileKnot[] = [
      { t: 0, scale: [1, 1], out: [1.5, 1] },
      { t: 0.5, scale: [2, 1.5], in: [1.5, 1], out: [1.5, 1] },
      { t: 1, scale: [1, 1], in: [1.5, 1] },
    ]
    expect(validateTaperProfile(bezier, 'bezier')).toBeNull()
    expect(validateTaperProfile(BULGE)).toBeNull()
  })

  it('rejects count, endpoint, ordering and range violations with paths', () => {
    expect(validateTaperProfile([{ t: 0, scale: [1, 1] }])?.path).toBe('profile')
    const many: TaperProfileKnot[] = Array.from({ length: 65 }, (_, i) => ({
      t: i / 64,
      scale: [1, 1],
    }))
    expect(validateTaperProfile(many)?.path).toBe('profile')
    expect(
      validateTaperProfile([
        { t: 0.1, scale: [1, 1] },
        { t: 1, scale: [1, 1] },
      ])?.path,
    ).toBe('profile')
    expect(
      validateTaperProfile([
        { t: 0, scale: [1, 1] },
        { t: 0.9, scale: [1, 1] },
      ])?.path,
    ).toBe('profile')
    const unordered = validateTaperProfile([
      { t: 0, scale: [1, 1] },
      { t: 0.5, scale: [1, 1] },
      { t: 0.5, scale: [1, 1] },
      { t: 1, scale: [1, 1] },
    ])
    expect(unordered?.path).toBe('profile[2].t')
    expect(
      validateTaperProfile([
        { t: 0, scale: [1, 1] },
        { t: 1.5, scale: [1, 1] },
      ])?.path,
    ).toBe('profile[1].t')
  })

  it('rejects nonpositive or nonfinite scale components and handles', () => {
    const bad = (knot: TaperProfileKnot) =>
      validateTaperProfile([knot, { t: 1, scale: [1, 1] }])
    expect(bad({ t: 0, scale: [0, 1] })).toMatchObject({ path: 'profile[0].scale[0]' })
    expect(bad({ t: 0, scale: [1, -2] })).toMatchObject({ path: 'profile[0].scale[1]' })
    expect(bad({ t: 0, scale: [Number.NaN, 1] })).toMatchObject({ path: 'profile[0].scale[0]' })
    expect(bad({ t: 0, scale: [1, 1], out: [-1, 1] })).toMatchObject({
      path: 'profile[0].out[0]',
    })
    expect(bad({ t: 0, scale: [1] as unknown as TaperProfileKnot['scale'] })).toMatchObject({
      path: 'profile[0].scale',
    })
  })

  it('rejects bezier profiles missing gap handles', () => {
    const missingOut = validateTaperProfile(
      [
        { t: 0, scale: [1, 1] },
        { t: 1, scale: [2, 2], in: [1.5, 1.5] },
      ],
      'bezier',
    )
    expect(missingOut).toMatchObject({ code: 'handle-missing', path: 'profile[0].out' })
    const missingIn = validateTaperProfile(
      [
        { t: 0, scale: [1, 1], out: [1.5, 1.5] },
        { t: 1, scale: [2, 2] },
      ],
      'bezier',
    )
    expect(missingIn).toMatchObject({ code: 'handle-missing', path: 'profile[1].in' })
    // Handles are optional for non-bezier modes.
    expect(validateTaperProfile(BULGE, 'linear')).toBeNull()
  })
})

describe('M01 copy-on-write position plan', () => {
  it('bulges a 3-ring column, pins out-of-region vertices by reference, preserves originals', () => {
    // Rings at z = -1, 0, 1, x/y extent +/-1. Region keeps only the middle fade.
    const positions = [
      v(1, 1, -1), v(-1, 1, -1), v(1, 1, 0), v(-1, -1, 0), v(1, 1, 1),
    ]
    const before = positions.map((p) => ({ ...p }))
    const plan = planProfileTaper(positions, {
      axis: 'z',
      knots: BULGE,
      region: { axis: 'z', min: -0.5, max: 0.5, falloff: 0 },
    })
    expect(plan.movedIndices).toEqual([2, 3])
    expect(plan.positions[0]).toBe(positions[0])
    expect(plan.positions[1]).toBe(positions[1])
    expect(plan.positions[4]).toBe(positions[4])
    expect(plan.positions[2]).toEqual(v(2, 1.5, 0))
    expect(plan.positions[3]).toEqual(v(-2, -1.5, 0))
    expect(positions).toEqual(before)
  })

  it('blends by region weight: halfway through the fade applies half the scale delta', () => {
    // Two opposite corners per ring so the transverse centre is the origin.
    const ring = (z: number): TaperVec3[] => [v(1, 1, z), v(-1, -1, z)]
    const scale2 = {
      knots: [
        { t: 0, scale: [2, 2] as [number, number] },
        { t: 1, scale: [2, 2] as [number, number] },
      ],
    }
    const plan = planProfileTaper([...ring(-1), ...ring(0), ...ring(1)], {
      axis: 'z',
      ...scale2,
      region: { axis: 'z', min: -1, max: 1, falloff: 1 },
    })
    // z=-1 and z=1 are fade boundaries (weight 0, pinned); z=0 is min+falloff (weight 1).
    expect(plan.movedIndices).toEqual([2, 3])
    expect(plan.positions[0]).toEqual(v(1, 1, -1))
    expect(plan.positions[2]).toEqual(v(2, 2, 0))
    expect(plan.positions[3]).toEqual(v(-2, -2, 0))

    const faded = planProfileTaper([...ring(0), ...ring(2), ...ring(4)], {
      axis: 'z',
      ...scale2,
      region: { axis: 'z', min: 0, max: 4, falloff: 2 },
    })
    // Region weights at z=0, 2, 4 are 0, 1, 0 (z=2 is min+falloff).
    expect(faded.movedIndices).toEqual([2, 3])
    expect(faded.positions[0]).toEqual(v(1, 1, 0))
    expect(faded.positions[4]).toEqual(v(1, 1, 4))

    // Quarter-fade vertex: weight smoothstep(0.25)=0.15625 -> factor 1.15625.
    const quarter = planProfileTaper([...ring(0), ...ring(0.5), ...ring(4)], {
      axis: 'z',
      ...scale2,
      region: { axis: 'z', min: 0, max: 4, falloff: 2 },
    })
    expect(quarter.positions[2].x).toBeCloseTo(1.15625, 12)
    expect(quarter.positions[3].x).toBeCloseTo(-1.15625, 12)
    expect(quarter.movedIndices).toEqual([2, 3])
  })

  it('zero axial span and empty input are exact no-ops', () => {
    const flat = [v(1, 1, 0), v(-1, 1, 0), v(0, -1, 0)]
    const plan = planProfileTaper(flat, { axis: 'z', knots: BULGE })
    expect(plan.movedIndices).toEqual([])
    expect(plan.positions).toBe(flat)
    const empty = planProfileTaper([], { axis: 'z', knots: BULGE })
    expect(empty.movedIndices).toEqual([])
    expect(empty.positions).toEqual([])
    const identity = planProfileTaper(flat, {
      axis: 'x',
      knots: [
        { t: 0, scale: [1, 1] },
        { t: 1, scale: [1, 1] },
      ],
    })
    expect(identity.movedIndices).toEqual([])
    expect(identity.positions).toBe(flat)
  })

  it('scales about the transverse bounds centre, not the origin', () => {
    const positions = [v(2, 0, -1), v(4, 0, -1), v(2, 0, 1), v(4, 0, 1)]
    const plan = planProfileTaper(positions, {
      axis: 'z',
      knots: [
        { t: 0, scale: [2, 1] },
        { t: 1, scale: [1, 1] },
      ],
    })
    // x centre is 3: x=2 -> 1, x=4 -> 5 at the min end.
    expect(plan.positions[0]).toEqual(v(1, 0, -1))
    expect(plan.positions[1]).toEqual(v(5, 0, -1))
    expect(plan.positions[2]).toEqual(v(2, 0, 1))
  })

  it('rejects catmull-rom overshoot to a nonpositive scale at a vertex', () => {
    const knots: TaperProfileKnot[] = [
      { t: 0, scale: [1, 1] },
      { t: 0.5, scale: [0.01, 0.01] },
      { t: 1, scale: [0.01, 0.01] },
    ]
    expect(evaluateTaperProfile(knots, 'catmull-rom', 0.75)[0]).toBeLessThan(0)
    expect(
      codeOf(() =>
        planProfileTaper([v(1, 1, 0), v(1, 1, 3), v(1, 1, 4)], {
          axis: 'z',
          knots,
          interpolation: 'catmull-rom',
        }),
      ),
    ).toBe('nonpositive-scale')
  })

  it('rejects invalid profile and region specs before moving anything', () => {
    expect(
      codeOf(() =>
        planProfileTaper([v(1, 1, 0)], {
          axis: 'z',
          knots: [{ t: 0, scale: [1, 1] }],
        }),
      ),
    ).toBe('knot-count')
    expect(
      codeOf(() =>
        planProfileTaper([v(1, 1, 0), v(1, 1, 1)], {
          axis: 'z',
          knots: BULGE,
          region: { axis: 'z', min: 2, max: 1 },
        }),
      ),
    ).toBe('region-range')
  })

  it('generic copy-on-write pass preserves unmoved references and rejects nonfinite output', () => {
    interface FakeVertex {
      id: string
      position: TaperVec3
    }
    const vertices: FakeVertex[] = [
      { id: 'a', position: v(1, 0, 0) },
      { id: 'b', position: v(0, 1, 0) },
      { id: 'c', position: v(0, 0, 1) },
    ]
    const result = applyCopyOnWritePositionPass(vertices, (position, vertex) => {
      if (vertex.id === 'b') return null
      if (vertex.id === 'c') return { ...position }
      return { ...position, x: position.x * 2 }
    })
    expect(result.movedIndices).toEqual([0])
    expect(result.vertices[0].position).toEqual(v(2, 0, 0))
    expect(result.vertices[1]).toBe(vertices[1])
    expect(result.vertices[2]).toBe(vertices[2])
    expect(
      codeOf(() =>
        applyCopyOnWritePositionPass(vertices, () => v(Number.NaN, 0, 0)),
      ),
    ).toBe('nonfinite-position')
  })
})

describe('M01 collapsed-face detection (shared planner check)', () => {
  it('finds a face whose normal inverts and ignores previously degenerate faces', () => {
    const before = new Map<string, TaperVec3>([
      ['a', v(0, 0, 0)],
      ['b', v(1, 0, 0)],
      ['c', v(0, 1, 0)],
      ['d', v(2, 0, 0)],
      ['e', v(3, 0, 0)],
    ])
    const faces = [
      { id: 'face-flat', vertexIds: ['a', 'd', 'e'] },
      { id: 'face-good', vertexIds: ['a', 'b', 'c'] },
    ]
    expect(findCollapsedFaceId(faces, before, before)).toBeNull()
    const flipped = new Map(before)
    flipped.set('b', v(-1, 0, 0))
    expect(findCollapsedFaceId(faces, before, flipped)).toBe('face-good')
  })
})

describe('M01 module hygiene', () => {
  it('imports only the D02 profile math (no editor/document/DOM coupling)', () => {
    const source = readFileSync(new URL('./profileTaper.ts', import.meta.url), 'utf8')
    const imports = [...source.matchAll(/from\s+'([^']+)'/g)].map((m) => m[1])
    expect(imports).toEqual(['./profileMath'])
  })
})
