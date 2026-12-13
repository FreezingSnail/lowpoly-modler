import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  TwistPartError,
  planTwist,
  validateTwistAngle,
  validateTwistRegion,
  type TwistVec3,
} from './twistPart'
import type { TaperVec3 } from './profileTaper'

const v = (x: number, y: number, z: number): TwistVec3 => ({ x, y, z })

function codeOf(fn: () => unknown): string {
  try {
    fn()
  } catch (error) {
    expect(error).toBeInstanceOf(TwistPartError)
    return (error as TwistPartError).code
  }
  throw new Error('expected TwistPartError')
}

// Square rings (x/y corners listed CCW seen from +z) at z = -2, 0, 2.
const CORNERS: Array<[number, number]> = [
  [1, 0.5],
  [-1, 0.5],
  [-1, -0.5],
  [1, -0.5],
]
function rail(): TwistVec3[] {
  const positions: TwistVec3[] = []
  for (const z of [-2, 0, 2]) {
    for (const [x, y] of CORNERS) positions.push(v(x, y, z))
  }
  return positions
}

describe('S05 twist plan', () => {
  it('quarter twist rotates the final ring 90° right-handed and leaves the first ring fixed', () => {
    const positions = rail()
    const before = positions.map((p) => ({ ...p }))
    const plan = planTwist(positions, { axis: 'z', angleDegrees: 90 })
    // First ring (t=0): exact objects retained, values untouched.
    for (let i = 0; i < 4; i += 1) {
      expect(plan.positions[i]).toBe(positions[i])
      expect(plan.positions[i]).toEqual(before[i])
    }
    // Middle ring (t=0.5): rotated 45° about the transverse centre (0, 0).
    const c = Math.SQRT1_2
    expect(plan.positions[4].x).toBeCloseTo(c * 1 - c * 0.5, 12)
    expect(plan.positions[4].y).toBeCloseTo(c * 1 + c * 0.5, 12)
    expect(plan.positions[4].z).toBe(0)
    // Final ring (t=1): corner (1, 0.5) -> (-0.5, 1) exactly.
    expect(plan.positions[8]).toEqual(v(-0.5, 1, 2))
    expect(plan.positions[9]).toEqual(v(-0.5, -1, 2))
    expect(plan.positions[10]).toEqual(v(0.5, -1, 2))
    expect(plan.positions[11]).toEqual(v(0.5, 1, 2))
    // Corner correspondence retained: same index, axial coordinate verbatim.
    expect(plan.positions.map((p) => p.z)).toEqual(positions.map((p) => p.z))
    expect(plan.movedIndices).toEqual([4, 5, 6, 7, 8, 9, 10, 11])
    // Input untouched.
    expect(positions).toEqual(before)
  })

  it('negative endpoint rotates the final ring -90° (right-handed about -z)', () => {
    const plan = planTwist(rail(), { axis: 'z', angleDegrees: -90 })
    expect(plan.positions[8]).toEqual(v(0.5, -1, 2))
    expect(plan.positions[11]).toEqual(v(-0.5, -1, 2))
    expect(plan.positions[0]).toEqual(v(1, 0.5, -2))
  })

  it('+360 endpoint is an exact identity on the final ring and a half-turn mid-rail', () => {
    const positions = rail()
    const plan = planTwist(positions, { axis: 'z', angleDegrees: 360 })
    for (let i = 8; i < 12; i += 1) {
      expect(plan.positions[i]).toBe(positions[i])
    }
    // Mid ring t=0.5 sees 180°: (1, 0.5) -> (-1, -0.5).
    expect(plan.positions[4]).toEqual(v(-1, -0.5, 0))
    expect(plan.movedIndices).toEqual([4, 5, 6, 7])
  })

  it('zero angle is an exact no-op returning the identical array', () => {
    const positions = rail()
    const plan = planTwist(positions, { axis: 'z', angleDegrees: 0 })
    expect(plan.positions).toBe(positions)
    expect(plan.movedIndices).toEqual([])
  })

  it('zero axial span and empty input are exact no-ops', () => {
    const flat = [v(1, 0.5, 0), v(-1, -0.5, 0)]
    const plan = planTwist(flat, { axis: 'z', angleDegrees: 90 })
    expect(plan.positions).toBe(flat)
    expect(plan.movedIndices).toEqual([])
    const empty: TwistVec3[] = []
    expect(planTwist(empty, { axis: 'z', angleDegrees: 90 }).positions).toBe(empty)
  })

  it('rotates right-handed about +x and +y (S02 cyclic transverse order)', () => {
    // axis x: transverse [y, z]; corner (y=1, z=0.5) at t=1, +90° -> (y=-0.5, z=1).
    const alongX = [v(-1, 1, 0.5), v(-1, -1, -0.5), v(1, 1, 0.5), v(1, -1, -0.5)]
    const planX = planTwist(alongX, { axis: 'x', angleDegrees: 90 })
    expect(planX.positions[2]).toEqual(v(1, -0.5, 1))
    expect(planX.positions[0]).toEqual(v(-1, 1, 0.5))
    // axis y: transverse [z, x]; corner (z=1, x=0.5) at t=1, +90° -> (z=-0.5, x=1).
    const alongY = [v(0.5, -1, 1), v(-0.5, -1, -1), v(0.5, 1, 1), v(-0.5, 1, -1)]
    const planY = planTwist(alongY, { axis: 'y', angleDegrees: 90 })
    expect(planY.positions[2]).toEqual(v(1, 1, -0.5))
    expect(planY.positions[0]).toEqual(v(0.5, -1, 1))
  })

  it('rotates about the transverse bounds centre, not the origin', () => {
    const positions = [v(4, 2, -1), v(2, 0, -1), v(4, 2, 1), v(2, 0, 1)]
    const plan = planTwist(positions, { axis: 'z', angleDegrees: 90 })
    // Centre is (3, 1); corner (4, 2) has offset (1, 1) -> (2, 2) at t=1.
    expect(plan.positions[2]).toEqual(v(2, 2, 1))
    expect(plan.positions[0]).toEqual(v(4, 2, -1))
  })

  it('region weight fades the twist: boundary pinned, fade blends the angle', () => {
    const positions = rail()
    const region = { axis: 'z' as const, min: -2, max: 2, falloff: 2 }
    const plan = planTwist(positions, { axis: 'z', angleDegrees: 90, region })
    // Final ring sits on the region boundary: weight 0, exact object kept.
    for (let i = 8; i < 12; i += 1) expect(plan.positions[i]).toBe(positions[i])
    // First ring is t=0 (fixed) and also on the region boundary.
    for (let i = 0; i < 4; i += 1) expect(plan.positions[i]).toBe(positions[i])
    // Mid ring z=0 is at min+falloff: weight 1, full 45° twist.
    expect(plan.movedIndices).toEqual([4, 5, 6, 7])
    const c = Math.SQRT1_2
    expect(plan.positions[4].x).toBeCloseTo(c * 1 - c * 0.5, 12)

    // Half-fade vertex: z=-1 is t=0.25 of the rail and weight
    // smoothstep(0.5)=0.5 under region {min:-2, max:2, falloff:2}, so its
    // effective angle is 90 * 0.25 * 0.5 = 11.25°.
    const faded = planTwist(
      [...rail(), v(1, 0.5, -1)],
      { axis: 'z', angleDegrees: 90, region },
    )
    const rad = (11.25 * Math.PI) / 180
    expect(faded.positions[12].x).toBeCloseTo(Math.cos(rad) * 1 - Math.sin(rad) * 0.5, 12)
    expect(faded.positions[12].y).toBeCloseTo(Math.sin(rad) * 1 + Math.cos(rad) * 0.5, 12)
    expect(faded.positions[12].z).toBe(-1)
  })

  it('rejects invalid angles and regions before moving anything', () => {
    for (const angleDegrees of [Number.NaN, Number.POSITIVE_INFINITY, 360.5, -361]) {
      expect(validateTwistAngle(angleDegrees)?.path).toBe('angleDegrees')
      expect(codeOf(() => planTwist(rail(), { axis: 'z', angleDegrees }))).toBe(
        'invalid-twist-angle',
      )
    }
    expect(validateTwistAngle(360)).toBeNull()
    expect(validateTwistAngle(-360)).toBeNull()
    expect(validateTwistAngle(0)).toBeNull()
    expect(
      codeOf(() =>
        planTwist(rail(), {
          axis: 'z',
          angleDegrees: 90,
          region: { axis: 'z', min: 1, max: 1 },
        }),
      ),
    ).toBe('region-range')
    expect(validateTwistRegion({ axis: 'z', min: 0, max: 1, falloff: 0.6 })?.path).toBe(
      'region.falloff',
    )
  })
})

describe('S05 module hygiene', () => {
  it('imports only the shared M01 falloff pass (no editor/document/DOM coupling)', () => {
    const source = readFileSync(new URL('./twistPart.ts', import.meta.url), 'utf8')
    const imports = [...source.matchAll(/from\s+'([^']+)'/g)].map((m) => m[1])
    expect(imports).toEqual(['./profileTaper'])
  })

  it('positions satisfy the M01 shared pass shape', () => {
    const p: TaperVec3 = v(1, 2, 3)
    expect(p).toEqual({ x: 1, y: 2, z: 3 })
  })
})
