import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  ShearPartError,
  planShear,
  validateShearAxes,
  validateShearFactor,
  validateShearRegion,
  type ShearVec3,
} from './shearPart'
import type { TaperVec3 } from './profileTaper'

const v = (x: number, y: number, z: number): ShearVec3 => ({ x, y, z })

function codeOf(fn: () => unknown): string {
  try {
    fn()
  } catch (error) {
    expect(error).toBeInstanceOf(ShearPartError)
    return (error as ShearPartError).code
  }
  throw new Error('expected ShearPartError')
}

// Square rings at z = -2, 0, 2 (axial midpoint 0, extent 4).
const CORNERS: Array<[number, number]> = [
  [1, 0.5],
  [-1, 0.5],
  [-1, -0.5],
  [1, -0.5],
]
function rail(): ShearVec3[] {
  const positions: ShearVec3[] = []
  for (const z of [-2, 0, 2]) {
    for (const [x, y] of CORNERS) positions.push(v(x, y, z))
  }
  return positions
}

describe('M03 shear plan', () => {
  it('centered shear offsets opposite rings equally in opposite directions', () => {
    const positions = rail()
    const before = positions.map((p) => ({ ...p }))
    const plan = planShear(positions, { axis: 'z', transverseAxis: 'x', factor: 0.5 })
    // Rings at z=-2 / z=2: delta = 0.5 * (z - 0) = -1 / +1 exactly.
    expect(plan.positions.slice(0, 4).map((p) => p.x)).toEqual([0, -2, -2, 0])
    expect(plan.positions.slice(8).map((p) => p.x)).toEqual([2, 0, 0, 2])
    // Mid ring at the midpoint: delta 0, exact objects retained.
    for (let i = 4; i < 8; i += 1) {
      expect(plan.positions[i]).toBe(positions[i])
      expect(plan.positions[i]).toEqual(before[i])
    }
    // Axial and third-axis coordinates verbatim, correspondence by index.
    expect(plan.positions.map((p) => p.z)).toEqual(positions.map((p) => p.z))
    expect(plan.positions.map((p) => p.y)).toEqual(positions.map((p) => p.y))
    expect(plan.movedIndices).toEqual([0, 1, 2, 3, 8, 9, 10, 11])
    expect(positions).toEqual(before)
  })

  it('exact endpoints at factor 1 and reversed at negative factor', () => {
    const plan = planShear(rail(), { axis: 'z', transverseAxis: 'x', factor: 1 })
    expect(plan.positions[0]).toEqual(v(-1, 0.5, -2))
    expect(plan.positions[8]).toEqual(v(3, 0.5, 2))
    const neg = planShear(rail(), { axis: 'z', transverseAxis: 'x', factor: -0.5 })
    expect(neg.positions[0]).toEqual(v(2, 0.5, -2))
    expect(neg.positions[8]).toEqual(v(0, 0.5, 2))
  })

  it('displaces along each distinct transverse axis on every axial axis', () => {
    // axis x (midpoint x=0), transverse y: delta y = 0.5 * x.
    const alongX = [v(-2, 1, 0.5), v(-2, -1, -0.5), v(2, 1, 0.5), v(2, -1, -0.5)]
    const planX = planShear(alongX, { axis: 'x', transverseAxis: 'y', factor: 0.5 })
    expect(planX.positions[0]).toEqual(v(-2, 0, 0.5))
    expect(planX.positions[2]).toEqual(v(2, 2, 0.5))
    // axis y, transverse z: delta z = 0.5 * y.
    const alongY = [v(0.5, -2, 1), v(-0.5, -2, -1), v(0.5, 2, 1), v(-0.5, 2, -1)]
    const planY = planShear(alongY, { axis: 'y', transverseAxis: 'z', factor: 0.5 })
    expect(planY.positions[0]).toEqual(v(0.5, -2, 0))
    expect(planY.positions[2]).toEqual(v(0.5, 2, 2))
    // axis z, transverse y: delta y = 0.5 * z.
    const planZ = planShear(rail(), { axis: 'z', transverseAxis: 'y', factor: 0.5 })
    expect(planZ.positions[0]).toEqual(v(1, -0.5, -2))
    expect(planZ.positions[8]).toEqual(v(1, 1.5, 2))
  })

  it('zero factor, zero axial span and empty input are exact no-ops', () => {
    const positions = rail()
    const zero = planShear(positions, { axis: 'z', transverseAxis: 'x', factor: 0 })
    expect(zero.positions).toBe(positions)
    expect(zero.movedIndices).toEqual([])
    const flat = [v(1, 0.5, 0), v(-1, -0.5, 0)]
    expect(planShear(flat, { axis: 'z', transverseAxis: 'x', factor: 1 }).positions).toBe(flat)
    const empty: ShearVec3[] = []
    expect(planShear(empty, { axis: 'z', transverseAxis: 'x', factor: 1 }).positions).toBe(empty)
  })

  it('region weight pins boundaries and blends the displacement in the fade', () => {
    const positions = [...rail(), v(0, 0, -1), v(0, 0, 1)]
    const region = { axis: 'z' as const, min: -2, max: 2, falloff: 2 }
    const plan = planShear(positions, { axis: 'z', transverseAxis: 'x', factor: 1, region })
    // Boundary rings z=±2: weight 0, exact objects kept.
    for (let i = 0; i < 4; i += 1) expect(plan.positions[i]).toBe(positions[i])
    for (let i = 8; i < 12; i += 1) expect(plan.positions[i]).toBe(positions[i])
    // z=±1: weight smoothstep(0.5)=0.5, delta = 1 * (±1) * 0.5 = ±0.5.
    expect(plan.positions[12]).toEqual(v(-0.5, 0, -1))
    expect(plan.positions[13]).toEqual(v(0.5, 0, 1))
    expect(plan.movedIndices).toEqual([12, 13])
  })

  it('shears only the selected upper section when the region starts at the midpoint', () => {
    const positions = rail()
    const region = { axis: 'z' as const, min: 0, max: 2, falloff: 0 }
    const plan = planShear(positions, { axis: 'z', transverseAxis: 'x', factor: 0.5, region })
    for (let i = 0; i < 8; i += 1) expect(plan.positions[i]).toBe(positions[i])
    expect(plan.positions.slice(8).map((p) => p.x)).toEqual([2, 0, 0, 2])
    expect(plan.movedIndices).toEqual([8, 9, 10, 11])
  })

  it('rejects identical axes, invalid factors/regions and nonfinite results', () => {
    expect(validateShearAxes('z', 'z')?.path).toBe('transverseAxis')
    expect(validateShearAxes('z', 'x')).toBeNull()
    expect(
      codeOf(() => planShear(rail(), { axis: 'z', transverseAxis: 'z', factor: 1 })),
    ).toBe('invalid-axis')
    for (const factor of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(validateShearFactor(factor)?.path).toBe('factor')
      expect(
        codeOf(() => planShear(rail(), { axis: 'z', transverseAxis: 'x', factor })),
      ).toBe('invalid-shear-factor')
    }
    expect(validateShearFactor(0)).toBeNull()
    expect(validateShearFactor(-2.5)).toBeNull()
    expect(
      codeOf(() =>
        planShear(rail(), {
          axis: 'z',
          transverseAxis: 'x',
          factor: 1,
          region: { axis: 'z', min: 1, max: 1 },
        }),
      ),
    ).toBe('region-range')
    expect(validateShearRegion({ axis: 'z', min: 0, max: 1, falloff: 0.6 })?.path).toBe(
      'region.falloff',
    )
    // Overflow: delta = 10 * 1e308 overflows to a nonfinite position.
    const huge = [v(0, 0, -1e308), v(0, 0, 1e308)]
    expect(
      codeOf(() => planShear(huge, { axis: 'z', transverseAxis: 'x', factor: 10 })),
    ).toBe('nonfinite-position')
  })
})

describe('M03 module hygiene', () => {
  it('imports only the shared M01 falloff pass (no editor/document/DOM coupling)', () => {
    const source = readFileSync(new URL('./shearPart.ts', import.meta.url), 'utf8')
    const imports = [...source.matchAll(/from\s+'([^']+)'/g)].map((m) => m[1])
    expect(imports).toEqual(['./profileTaper'])
  })

  it('positions satisfy the M01 shared pass shape', () => {
    const p: TaperVec3 = v(1, 2, 3)
    expect(p).toEqual({ x: 1, y: 2, z: 3 })
  })
})
