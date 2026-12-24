import * as THREE from 'three'
import { describe, expect, it } from 'vitest'
import type { Vec3 } from '../document'
import { createSweepMesh, countSweepGeometry, validateSweepPathPoints } from '../primitives'
import {
  MAX_SPLINE_SWEEP_STEPS,
  MIN_SPLINE_SWEEP_STEPS,
  SplineSweepError,
  SplineBendLimitError,
  assertSplineBendLimits,
  bundledFrameQuaternion,
  measureSplineBends,
  sampleBundledSplinePaths,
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

describe('bend limits and bundled runs (G6)', () => {
  const CORNER: Vec3[] = [
    { x: 0, y: 0, z: 0 },
    { x: 1, y: 0, z: 0 },
    { x: 1, y: 0, z: 1 },
    { x: 1, y: 1, z: 1 },
  ]

  it('measures turn angles and circumradius per station', () => {
    const report = measureSplineBends(CORNER)
    expect(report.ok).toBe(true)
    expect(report.stations).toHaveLength(2)
    expect(report.worstTurnDegrees).toBeCloseTo(90, 9)
    expect(report.worstStationIndex).toBe(1)
    // Right-isosceles triple (legs 1, 1, hyp √2): R = abc/(4A) = √2/2.
    expect(report.minBendRadius).toBeCloseTo(Math.SQRT1_2, 9)
  })

  it('straight paths report zero turn and no finite radius', () => {
    const straight: Vec3[] = [
      { x: 0, y: 0, z: 0 },
      { x: 1, y: 0, z: 0 },
      { x: 3, y: 0, z: 0 },
      { x: 6, y: 0, z: 0 },
    ]
    const report = measureSplineBends(straight, { maxTurnDegrees: 1, minBendRadius: 0.001 })
    expect(report.ok).toBe(true)
    expect(report.worstTurnDegrees).toBeCloseTo(0, 9)
    expect(report.minBendRadius).toBeNull()
    expect(report.violations).toEqual([])
  })

  it('assertSplineBendLimits throws bend-limit-exceeded naming the worst station', () => {
    expect(() => assertSplineBendLimits(CORNER, { maxTurnDegrees: 45 })).toThrowError(SplineBendLimitError)
    expect(() => assertSplineBendLimits(CORNER, { maxTurnDegrees: 45 })).toThrow(
      expect.objectContaining({ code: 'bend-limit-exceeded', field: 'path' }),
    )
    expect(() => assertSplineBendLimits(CORNER, { minBendRadius: 1 })).toThrow(
      expect.objectContaining({ code: 'bend-limit-exceeded', field: 'path' }),
    )
    expect(assertSplineBendLimits(CORNER, { maxTurnDegrees: 120, minBendRadius: 0.5 }).ok).toBe(true)
    const flagged = measureSplineBends(CORNER, { maxTurnDegrees: 45, minBendRadius: 1 })
    expect(flagged.ok).toBe(false)
    // Both stations violate both limits (one entry per reason per station).
    expect(flagged.violations.map((v) => v.reason).sort()).toEqual([
      'radius', 'radius', 'turn', 'turn',
    ])
  })

  it('sampleBundledSplinePaths offsets runs in transported frames deterministically', () => {
    const offsets = [
      { normal: 0, bitangent: 0 },
      { normal: 0.3, bitangent: 0.2 },
    ]
    const first = sampleBundledSplinePaths(FIXTURE, { steps: 8, offsets })
    const again = sampleBundledSplinePaths(FIXTURE, { steps: 8, offsets })
    expect(again).toEqual(first)
    expect(first.centre).toHaveLength(9)
    expect(first.runs).toHaveLength(2)
    expect(first.runs[0]).toEqual(first.centre)
    const expected = Math.hypot(0.3, 0.2)
    for (let i = 0; i < 9; i += 1) {
      const d = first.runs[1][i]
      const c = first.centre[i]
      expect(Math.hypot(d.x - c.x, d.y - c.y, d.z - c.z), `station ${i}`).toBeCloseTo(expected, 6)
      expect(validateSweepPathPoints(first.runs[1], false)).toBeNull()
    }
    // Frames are orthonormal at every station.
    for (const frame of first.frames) {
      const t = new THREE.Vector3(frame.tangent.x, frame.tangent.y, frame.tangent.z)
      const n = new THREE.Vector3(frame.normal.x, frame.normal.y, frame.normal.z)
      const b = new THREE.Vector3(frame.bitangent.x, frame.bitangent.y, frame.bitangent.z)
      expect(t.length()).toBeCloseTo(1, 9)
      expect(n.length()).toBeCloseTo(1, 9)
      expect(b.length()).toBeCloseTo(1, 9)
      expect(Math.abs(t.dot(n))).toBeLessThan(1e-9)
      expect(Math.abs(t.dot(b))).toBeLessThan(1e-9)
      expect(Math.abs(n.dot(b))).toBeLessThan(1e-9)
    }
  })

  it('bundledFrameQuaternion rotates local X onto the frame tangent', () => {
    const { frames } = sampleBundledSplinePaths(FIXTURE, {
      steps: 8,
      offsets: [{ normal: 0, bitangent: 0 }],
      upHint: { x: 0, y: 1, z: 0 },
    })
    const q = bundledFrameQuaternion(frames[3])
    const quaternion = new THREE.Quaternion(q.x, q.y, q.z, q.w)
    const xAxis = new THREE.Vector3(1, 0, 0).applyQuaternion(quaternion)
    const frame = frames[3]
    expect(xAxis.x).toBeCloseTo(frame.tangent.x, 9)
    expect(xAxis.y).toBeCloseTo(frame.tangent.y, 9)
    expect(xAxis.z).toBeCloseTo(frame.tangent.z, 9)
    // The hinted up direction seeds the initial normal orthogonally.
    expect(Math.abs(frames[0].normal.y)).toBeGreaterThan(0.5)
  })

  it('rejects malformed bundle offsets', () => {
    expect(() => sampleBundledSplinePaths(FIXTURE, { steps: 4, offsets: [] })).toThrow(
      expect.objectContaining({ code: 'invalid-bundle-offset' }),
    )
    expect(() =>
      sampleBundledSplinePaths(FIXTURE, { steps: 4, offsets: [{ normal: Number.NaN, bitangent: 0 }] }),
    ).toThrow(expect.objectContaining({ code: 'invalid-bundle-offset' }))
  })
})
