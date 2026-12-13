import { describe, expect, it } from 'vitest'
import type { Vec3 } from '../document'
import { createSweepMesh, countSweepGeometry, validateSweepPathPoints } from '../primitives'
import {
  MAX_SPLINE_SWEEP_STEPS,
  MIN_SPLINE_SWEEP_STEPS,
  SplineSweepError,
  sampleSplineSweepPath,
} from './splineSweep'
import {
  MAX_SPLINE_SWEEP_STEPS as DECL_MAX_STEPS,
  MIN_SPLINE_SWEEP_STEPS as DECL_MIN_STEPS,
  SWEEP_PATH_INTERPOLATION_VALUES,
} from '../../scripting/editBatchDeclarations'

const FIXTURE: Vec3[] = [
  { x: 0, y: 0, z: -18 },
  { x: 0, y: 1, z: -6 },
  { x: 1, y: 1, z: 6 },
  { x: 1, y: 0, z: 18 },
]
const SECTION = [
  { x: 0.5, y: 0 }, { x: 0.25, y: 0.43 }, { x: -0.25, y: 0.43 },
  { x: -0.5, y: 0 }, { x: -0.25, y: -0.43 }, { x: 0.25, y: -0.43 },
]

function segLen(a: Vec3, b: Vec3): number {
  return Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z)
}
function angleDeg(a: Vec3, b: Vec3, c: Vec3): number {
  const u = { x: b.x - a.x, y: b.y - a.y, z: b.z - a.z }
  const v = { x: c.x - b.x, y: c.y - b.y, z: c.z - b.z }
  const dot = (u.x * v.x + u.y * v.y + u.z * v.z) / (segLen(a, b) * segLen(b, c))
  return (Math.acos(Math.max(-1, Math.min(1, dot))) * 180) / Math.PI
}

describe('sampleSplineSweepPath (S04)', () => {
  it('uneven four-point fixture: 24 steps, endpoints exact, arc-spaced, smooth turns', () => {
    const sampled = sampleSplineSweepPath(FIXTURE, 24, 'catmull-rom')
    expect(sampled).toHaveLength(25)
    expect(sampled[0]).toEqual(FIXTURE[0])
    expect(sampled[24]).toEqual(FIXTURE[3])
    expect(validateSweepPathPoints(sampled, false)).toBeNull()
    const lens = sampled.slice(1).map((p, i) => segLen(sampled[i], p))
    const mean = lens.reduce((s, v) => s + v, 0) / lens.length
    for (const len of lens) expect(len / mean).toBeGreaterThan(0.8)
    for (const len of lens) expect(len / mean).toBeLessThan(1.2)
    // smooth: no sharp kink between consecutive sampled segments
    for (let i = 1; i < sampled.length - 1; i += 1) {
      expect(angleDeg(sampled[i - 1], sampled[i], sampled[i + 1]), `kink at ${i}`).toBeLessThan(20)
    }
    // curved: interior samples leave every authored chord (not the polyline)
    const mid = sampled[12]
    expect(Math.abs(mid.y - 1)).toBeLessThan(0.2)
    expect(mid.x).toBeGreaterThan(0.3)
    expect(mid.x).toBeLessThan(0.7)
    // counts through the existing sweep builder: 25 rings x 6 = 150 vertices
    expect(countSweepGeometry({ path: sampled, section: SECTION })).toEqual({ vertices: 150, faces: 146 })
    const mesh = createSweepMesh({ idPrefix: 'sp', path: sampled, section: SECTION })
    expect(mesh.vertices).toHaveLength(150)
  })

  it('passes through authored interior points only via curve (endpoints exact at steps=1)', () => {
    expect(sampleSplineSweepPath(FIXTURE, 1, 'catmull-rom')).toEqual([FIXTURE[0], FIXTURE[3]])
  })

  it('straight (collinear, uneven) path agrees with polyline: on-line, equal spacing, exact ends', () => {
    const straight: Vec3[] = [
      { x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, { x: 4, y: 0, z: 0 }, { x: 9, y: 0, z: 0 },
    ]
    const sampled = sampleSplineSweepPath(straight, 6, 'catmull-rom')
    expect(sampled[0]).toEqual(straight[0])
    expect(sampled[6]).toEqual(straight[3])
    for (const p of sampled) {
      expect(p.y).toBeCloseTo(0, 9); expect(p.z).toBeCloseTo(0, 9)
      expect(p.x).toBeGreaterThanOrEqual(0); expect(p.x).toBeLessThanOrEqual(9)
    }
    for (let i = 1; i < sampled.length; i += 1) {
      expect(segLen(sampled[i - 1], sampled[i])).toBeCloseTo(1.5, 4)
    }
    // two-point path is the same straight line, equally spaced
    const two = sampleSplineSweepPath([{ x: 0, y: 0, z: 0 }, { x: 0, y: 3, z: 4 }], 5, 'catmull-rom')
    expect(two).toHaveLength(6)
    expect(two[0]).toEqual({ x: 0, y: 0, z: 0 })
    expect(two[5]).toEqual({ x: 0, y: 3, z: 4 })
    for (let i = 1; i < two.length; i += 1) expect(segLen(two[i - 1], two[i])).toBeCloseTo(1, 9)
  })

  it('does not mutate authored path and returns copies', () => {
    const path = FIXTURE.map((p) => ({ ...p }))
    const sampled = sampleSplineSweepPath(path, 4, 'catmull-rom')
    sampled[0].x = 999
    expect(path[0].x).toBe(0)
  })

  it('steps bounds: 63 ok (64 rings), 64 and non-integers reject', () => {
    expect(MIN_SPLINE_SWEEP_STEPS).toBe(1)
    expect(MAX_SPLINE_SWEEP_STEPS).toBe(63)
    expect(DECL_MIN_STEPS).toBe(MIN_SPLINE_SWEEP_STEPS)
    expect(DECL_MAX_STEPS).toBe(MAX_SPLINE_SWEEP_STEPS)
    expect(SWEEP_PATH_INTERPOLATION_VALUES).toEqual(['catmull-rom'])
    expect(sampleSplineSweepPath(FIXTURE, 63, 'catmull-rom')).toHaveLength(64)
    for (const bad of [0, 64, 100, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => sampleSplineSweepPath(FIXTURE, bad, 'catmull-rom'), String(bad)).toThrow(
        expect.objectContaining({ code: 'invalid-sweep-path-steps', field: 'steps' }),
      )
    }
    expect(() => sampleSplineSweepPath(FIXTURE, 4, 'linear' as never)).toThrow(
      expect.objectContaining({ code: 'invalid-sweep-path-interpolation', field: 'pathInterpolation' }),
    )
    expect(() => sampleSplineSweepPath(FIXTURE, undefined as never, 'catmull-rom')).toThrow(SplineSweepError)
  })

  it('duplicate points (zero-length / zero-tangent segment) reject as degenerate', () => {
    const dup: Vec3[] = [{ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, { x: 2, y: 1, z: 0 }]
    expect(() => sampleSplineSweepPath(dup, 8, 'catmull-rom')).toThrow(
      expect.objectContaining({ code: 'degenerate-sweep-path', field: 'path' }),
    )
    const dupEnds: Vec3[] = [{ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }]
    expect(() => sampleSplineSweepPath(dupEnds, 4, 'catmull-rom')).toThrow(/zero/)
  })

  it('authored reversal rejects as reversed; nonfinite rejects as invalid', () => {
    const rev: Vec3[] = [{ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }]
    expect(() => sampleSplineSweepPath(rev, 8, 'catmull-rom')).toThrow(
      expect.objectContaining({ code: 'reversed-sweep-path', field: 'path' }),
    )
    const bad: Vec3[] = [{ x: 0, y: 0, z: 0 }, { x: Number.NaN, y: 0, z: 0 }]
    expect(() => sampleSplineSweepPath(bad, 4, 'catmull-rom')).toThrow(
      expect.objectContaining({ code: 'invalid-sweep-path', field: 'path' }),
    )
    expect(() => sampleSplineSweepPath([{ x: 0, y: 0, z: 0 }], 4, 'catmull-rom')).toThrow(SplineSweepError)
  })
})
