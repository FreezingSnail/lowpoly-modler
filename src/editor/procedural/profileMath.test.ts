import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  MAX_AXIAL_INTERVALS,
  MAX_SCALAR_KNOTS,
  ProfileMathError,
  evaluateScalarProfile,
  evaluateScalarProfileDerivative,
  evaluateVectorProfile,
  sampleScalarProfile,
  sampleVectorProfile,
  stationSchedule,
  validateScalarKnots,
  validateStationAts,
  validateSubdivisions,
  type InterpolationMode,
  type ScalarKnot,
  type VectorKnot,
} from './profileMath'

const MODES: InterpolationMode[] = ['linear', 'smooth', 'catmull-rom', 'bezier']

/** Shoulder whose control values lie on the line value = 10t (nonuniform knots). */
const LINEAR_SHOULDER: ScalarKnot[] = [
  { t: 0, value: 0 },
  { t: 0.35, value: 3.5 },
  { t: 1, value: 10 },
]

function bezierShoulder(): ScalarKnot[] {
  // Handles at the thirds of the line value = 10t on each interval,
  // so the Bernstein curve reproduces that line exactly.
  return [
    { t: 0, value: 0, out: 3.5 / 3 },
    { t: 0.35, value: 3.5, in: 7 / 3, out: 3.5 + 6.5 / 3 },
    { t: 1, value: 10, in: 3.5 + 13 / 3 },
  ]
}

function codeOf(fn: () => unknown): string {
  try {
    fn()
  } catch (error) {
    expect(error).toBeInstanceOf(ProfileMathError)
    return (error as ProfileMathError).code
  }
  throw new Error('expected ProfileMathError')
}

describe('D02 bounded scalar profiles', () => {
  it('first failing example: nonuniform 3-knot shoulder interpolates exact middle without overshooting linear control', () => {
    const modes: Array<[InterpolationMode, ScalarKnot[]]> = [
      ['linear', LINEAR_SHOULDER],
      ['smooth', LINEAR_SHOULDER],
      ['catmull-rom', LINEAR_SHOULDER],
      ['bezier', bezierShoulder()],
    ]
    for (const [mode, knots] of modes) {
      expect(evaluateScalarProfile(knots, mode, 0.35)).toBe(3.5)
    }
    // Modes that reproduce a straight line must stay on it everywhere:
    // no overshoot past the linear control at any sample.
    for (const t of [0.1, 0.2, 0.5, 0.7, 0.9]) {
      expect(Math.abs(evaluateScalarProfile(LINEAR_SHOULDER, 'linear', t) - 10 * t)).toBeLessThan(1e-12)
      expect(Math.abs(evaluateScalarProfile(LINEAR_SHOULDER, 'catmull-rom', t) - 10 * t)).toBeLessThan(1e-9)
      expect(Math.abs(evaluateScalarProfile(bezierShoulder(), 'bezier', t) - 10 * t)).toBeLessThan(1e-9)
    }
    // Smoothstep stays within each interval's value range and hits knots.
    for (let i = 0; i <= 20; i += 1) {
      const value = evaluateScalarProfile(LINEAR_SHOULDER, 'smooth', i / 20)
      expect(value).toBeGreaterThanOrEqual(0)
      expect(value).toBeLessThanOrEqual(10)
    }
  })

  it('returns exact endpoints and exact values at every knot', () => {
    const knots = bezierShoulder()
    for (const knot of knots) {
      for (const mode of MODES) {
        expect(evaluateScalarProfile(knots, mode, knot.t)).toBe(knot.value)
      }
    }
    expect(evaluateScalarProfile(LINEAR_SHOULDER, 'catmull-rom', 0)).toBe(0)
    expect(evaluateScalarProfile(LINEAR_SHOULDER, 'catmull-rom', 1)).toBe(10)
  })

  it('supports unequal knot spacing with actual knot positions', () => {
    const knots: ScalarKnot[] = [
      { t: 0, value: 0 },
      { t: 0.1, value: 1 },
      { t: 0.5, value: 3 },
      { t: 1, value: 4 },
    ]
    // Linear midpoints use actual positions, not index fractions.
    expect(evaluateScalarProfile(knots, 'linear', 0.3)).toBeCloseTo(2, 12)
    expect(evaluateScalarProfile(knots, 'linear', 0.75)).toBeCloseTo(3.5, 12)
    for (const knot of knots) {
      expect(evaluateScalarProfile(knots, 'catmull-rom', knot.t)).toBe(knot.value)
    }
  })

  it('keeps derivative continuity at interior knots (catmull-rom and smooth)', () => {
    const eps = 1e-7
    for (const mode of ['catmull-rom', 'smooth'] as const) {
      const left = evaluateScalarProfileDerivative(LINEAR_SHOULDER, mode, 0.35 - eps)
      const right = evaluateScalarProfileDerivative(LINEAR_SHOULDER, mode, 0.35 + eps)
      expect(Math.abs(left - right)).toBeLessThan(1e-4)
    }
    // Smoothstep derivative vanishes at both ends of every interval.
    expect(evaluateScalarProfileDerivative(LINEAR_SHOULDER, 'smooth', 0)).toBe(0)
    expect(evaluateScalarProfileDerivative(LINEAR_SHOULDER, 'smooth', 1)).toBe(0)
    // Linear data under catmull-rom has constant derivative 10.
    expect(evaluateScalarProfileDerivative(LINEAR_SHOULDER, 'catmull-rom', 0.2)).toBeCloseTo(10, 9)
    expect(evaluateScalarProfileDerivative(LINEAR_SHOULDER, 'catmull-rom', 0.8)).toBeCloseTo(10, 9)
  })

  it('bezier derivative is continuous when handles share a tangent slope', () => {
    // Interior knot t=0.25, dt_left=0.25, dt_right=0.75, common slope 4:
    // in = 1 - 4*0.25/3, out = 1 + 4*0.75/3.
    const knots: ScalarKnot[] = [
      { t: 0, value: 0, out: 0.1 },
      { t: 0.25, value: 1, in: 1 - 1 / 3, out: 2 },
      { t: 1, value: 2, in: 1.9 },
    ]
    expect(evaluateScalarProfileDerivative(knots, 'bezier', 0.25)).toBeCloseTo(4, 12)
    expect(evaluateScalarProfileDerivative(knots, 'bezier', 0.25 - 1e-9)).toBeCloseTo(4, 6)
  })

  it('explicit bezier handles use cubic Bernstein weights at normalized fraction', () => {
    const knots: ScalarKnot[] = [
      { t: 0, value: 0, out: 0.2 },
      { t: 1, value: 1, in: 0.9 },
    ]
    // u=0.5: 3/8*0.2 + 3/8*0.9 + 1/8*1 = 0.5375
    expect(evaluateScalarProfile(knots, 'bezier', 0.5)).toBeCloseTo(0.5375, 12)
    // u=0.25: 27/64*0 + 27/64*0.2 + 9/64*0.9 + 1/64*1
    expect(evaluateScalarProfile(knots, 'bezier', 0.25)).toBeCloseTo(27 / 64 * 0.2 + 9 / 64 * 0.9 + 1 / 64, 12)
    // Missing explicit handles are rejected, not silently defaulted.
    expect(codeOf(() => evaluateScalarProfile([{ t: 0, value: 0 }, { t: 1, value: 1 }], 'bezier', 0.5)))
      .toBe('handle-missing')
  })

  it('validates monotonic knots, endpoints, count and ranges', () => {
    expect(validateScalarKnots(LINEAR_SHOULDER)).toBeNull()
    expect(validateScalarKnots([{ t: 0, value: 0 }])?.code).toBe('knot-count')
    const tooMany: ScalarKnot[] = Array.from({ length: MAX_SCALAR_KNOTS + 1 }, (_, i) => ({
      t: i / MAX_SCALAR_KNOTS,
      value: i,
    }))
    expect(validateScalarKnots(tooMany)?.code).toBe('knot-count')
    expect(validateScalarKnots([
      { t: 0, value: 0 }, { t: 0.5, value: 1 }, { t: 0.5, value: 2 }, { t: 1, value: 3 },
    ])?.code).toBe('knot-order')
    expect(validateScalarKnots([
      { t: 0, value: 0 }, { t: 0.8, value: 1 }, { t: 0.4, value: 2 }, { t: 1, value: 3 },
    ])?.code).toBe('knot-order')
    expect(validateScalarKnots([{ t: 0.1, value: 0 }, { t: 1, value: 1 }])?.code).toBe('knot-endpoints')
    expect(validateScalarKnots([{ t: 0, value: 0 }, { t: 0.9, value: 1 }])?.code).toBe('knot-endpoints')
    expect(validateScalarKnots([{ t: -0.1, value: 0 }, { t: 1, value: 1 }])?.code).toBe('knot-range')
    expect(validateScalarKnots([{ t: 0, value: 0 }, { t: 1.1, value: 1 }])?.code).toBe('knot-range')
  })

  it('rejects nonfinite inputs everywhere', () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(validateScalarKnots([{ t: 0, value: 0 }, { t: 1, value: bad }])?.code).toBe('nonfinite')
      expect(validateScalarKnots([{ t: bad, value: 0 }, { t: 1, value: 1 }])?.code).toBe('nonfinite')
      expect(validateScalarKnots([
        { t: 0, value: 0, out: bad }, { t: 1, value: 1, in: 0 },
      ])?.code).toBe('nonfinite')
      expect(codeOf(() => evaluateScalarProfile(LINEAR_SHOULDER, 'linear', bad))).toBe('nonfinite')
      expect(codeOf(() => stationSchedule([0, bad], 1))).toBe('nonfinite')
      expect(validateSubdivisions(bad, 1)?.code).toBe('nonfinite')
    }
    expect(codeOf(() => evaluateScalarProfile(LINEAR_SHOULDER, 'linear', -0.01))).toBe('t-range')
    expect(codeOf(() => evaluateScalarProfile(LINEAR_SHOULDER, 'linear', 1.01))).toBe('t-range')
    expect(codeOf(() => evaluateScalarProfile(LINEAR_SHOULDER, 'cubic' as InterpolationMode, 0.5)))
      .toBe('interpolation-mode')
  })

  it('validates subdivision counts and sums before sampling', () => {
    expect(validateSubdivisions(12, 4)).toBeNull()
    expect(validateSubdivisions([12, 12, 12, 12], 4)).toBeNull()
    expect(validateSubdivisions([12, 12], 4)?.code).toBe('subdivision-count')
    expect(validateSubdivisions(0, 4)?.code).toBe('subdivision')
    expect(validateSubdivisions(-2, 4)?.code).toBe('subdivision')
    expect(validateSubdivisions(1.5, 4)?.code).toBe('subdivision')
    expect(validateSubdivisions([4, 0, 4, 4], 4)?.code).toBe('subdivision')
    // Sum over the 256-interval cap, both scalar and per-gap forms.
    expect(validateSubdivisions(MAX_AXIAL_INTERVALS + 1, 1)?.code).toBe('subdivision-sum')
    expect(validateSubdivisions([200, 57], 2)?.code).toBe('subdivision-sum')
    expect(validateSubdivisions(64, 4)).toBeNull() // 256 exactly is allowed
    expect(validateSubdivisions(65, 4)?.code).toBe('subdivision-sum') // 260 > cap
    expect(codeOf(() => sampleScalarProfile(LINEAR_SHOULDER, 'linear', 0))).toBe('subdivision')
    expect(codeOf(() => sampleScalarProfile(LINEAR_SHOULDER, 'linear', [10, 10, 10]))).toBe('subdivision-count')
  })

  it('produces 49 unique station positions for the 5-section fixture', () => {
    const ats = [-90, -45, 0, 45, 90]
    const stations = stationSchedule(ats, 12)
    expect(stations).toHaveLength(49)
    expect(new Set(stations).size).toBe(49)
    expect(stations[0]).toBe(-90)
    expect(stations[48]).toBe(90)
    for (const [index, at] of ats.entries()) {
      expect(stations[index * 12]).toBe(at)
    }
    for (let i = 1; i < stations.length; i += 1) {
      expect(stations[i]).toBeGreaterThan(stations[i - 1])
    }
    // Per-gap list form reaches the same schedule.
    expect(stationSchedule(ats, [12, 12, 12, 12])).toEqual(stations)
    // Normalized equivalent: knot ts map to [0,1] with the same count.
    const normalized = stationSchedule([0, 0.25, 0.5, 0.75, 1], 12)
    expect(new Set(normalized).size).toBe(49)
  })

  it('station ats require strictly increasing finite positions', () => {
    expect(validateStationAts([-90, 0, 90])).toBeNull()
    expect(validateStationAts([0, 0])?.code).toBe('station-order')
    expect(validateStationAts([10, 5])?.code).toBe('station-order')
    expect(validateStationAts([0])?.code).toBe('station-count')
    const tooMany = Array.from({ length: 33 }, (_, i) => i)
    expect(validateStationAts(tooMany)?.code).toBe('station-count')
  })

  it('samples scalar profiles on normalized schedules with exact knot values', () => {
    const samples = sampleScalarProfile(LINEAR_SHOULDER, 'catmull-rom', [7, 13])
    expect(samples).toHaveLength(21)
    expect(samples[0]).toEqual({ t: 0, value: 0 })
    expect(samples[7]).toEqual({ t: 0.35, value: 3.5 })
    expect(samples[20]).toEqual({ t: 1, value: 10 })
    for (const sample of samples) {
      expect(Math.abs(sample.value - 10 * sample.t)).toBeLessThan(1e-9)
    }
  })

  it('evaluates vector (section / scale-pair) profiles componentwise', () => {
    const knots: VectorKnot[] = [
      { t: 0, value: [2, 1] },
      { t: 0.4, value: [1, 3] },
      { t: 1, value: [0.5, 0.5], in: [0.4, 0.6] },
    ]
    knots[0].out = [1.8, 1.4]
    knots[1].in = [1.6, 2.2]
    knots[1].out = [0.8, 2]
    for (const mode of MODES) {
      expect(evaluateVectorProfile(knots, mode, 0.4)).toEqual([1, 3])
    }
    expect(evaluateVectorProfile(knots, 'linear', 0.2)).toEqual([1.5, 2])
    const sampled = sampleVectorProfile(knots, 'bezier', 2)
    expect(sampled).toHaveLength(5)
    expect(sampled[2].value).toEqual([1, 3])
    expect(codeOf(() => evaluateVectorProfile([
      { t: 0, value: [1, 2] }, { t: 1, value: [1] },
    ], 'linear', 0.5))).toBe('handle-length')
    expect(codeOf(() => evaluateVectorProfile([
      { t: 0, value: [] }, { t: 1, value: [] },
    ], 'linear', 0.5))).toBe('handle-length')
  })

  it('has no DOM or editor imports in the pure module', () => {
    const source = readFileSync(new URL('./profileMath.ts', import.meta.url), 'utf8')
    expect(source).not.toMatch(/\bimport\b/)
    expect(source).not.toMatch(/\b(document|window|HTMLElement|HTML)\b/)
  })
})
