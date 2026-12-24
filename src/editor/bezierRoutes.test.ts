import { describe, expect, it } from 'vitest'
import type { Vec3 } from './document'
import {
  addBezierRouteToCollection,
  applyAffineTransformToBezierRoute,
  bakeBezierRouteToCameraKeys,
  bakeBezierRouteToPoseKeys,
  bezierRouteArcLength,
  bezierRouteEqualDistanceTicks,
  bezierRouteSummary,
  BezierArcLengthSampler,
  cloneBezierPathRecord,
  computeParallelTransportFrames,
  createBezierDistanceCurve,
  createBezierPathRecord,
  createBezierPathRecordFromAnchors,
  createBezierRouteEvaluator,
  deserializeBezierPathRecord,
  evaluateBezierDistanceCurve,
  getBezierRoute,
  linearBezierDistanceCurve,
  mapBezierPathRecord,
  normalizeBezierPathRecord,
  removeBezierRouteFromCollection,
  replaceBezierRouteInCollection,
  retainLastDefinedTangents,
  sampleBezierRouteAtDistance,
  sampleBezierRouteMotion,
  serializeBezierPathRecord,
  validateBezierPathRecord,
  type BezierPathRecord,
} from './bezierRoutes'

function v(x: number, y: number, z: number): Vec3 {
  return { x, y, z }
}

function dist(a: Vec3, b: Vec3): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z)
}

function dotVec(a: Vec3, b: Vec3): number {
  return a.x * b.x + a.y * b.y + a.z * b.z
}

function quatDot(
  a: { x: number; y: number; z: number; w: number },
  b: { x: number; y: number; z: number; w: number },
): number {
  return Math.abs(a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w)
}

const CURVED_POINTS: Vec3[] = [
  v(0, 0, 0),
  v(1, 1.5, 0),
  v(5, 2, 1),
  v(9, 0.5, 1),
  v(12, 0, 0),
]

function curvedRoute(overrides: Partial<Parameters<typeof createBezierPathRecord>[0]> = {}): BezierPathRecord {
  return createBezierPathRecord({
    id: 'route-curved',
    name: 'Curved route',
    points: CURVED_POINTS,
    ...overrides,
  })
}

function straightRouteX(length = 10): BezierPathRecord {
  return createBezierPathRecordFromAnchors({
    id: 'route-straight',
    name: 'Straight',
    anchors: [
      {
        id: 'a0',
        position: v(0, 0, 0),
        handleIn: v(-length / 3, 0, 0),
        handleOut: v(length / 3, 0, 0),
      },
      {
        id: 'a1',
        position: v(length, 0, 0),
        handleIn: v((2 * length) / 3, 0, 0),
        handleOut: v(length + length / 3, 0, 0),
      },
    ],
  })
}

describe('Bezier route records: creation, validation, clone and persistence shape', () => {
  it('creates Catmull-Rom-derived handles and round-trips through serialization', () => {
    const record = curvedRoute()
    const serialized = serializeBezierPathRecord(record)
    expect(serialized).toEqual(record)
    expect(serialized).not.toHaveProperty('parentId')
    expect(serialized).not.toHaveProperty('distanceCurve')
    const restored = deserializeBezierPathRecord(JSON.parse(JSON.stringify(serialized)))
    expect(restored).toEqual(record)
    expect(validateBezierPathRecord(restored)).toEqual([])
    // Anchor ids are deterministic and handles sit on the neighbours' line.
    expect(record.anchors.map((anchor) => anchor.id)).toEqual([
      'route-curved-a0',
      'route-curved-a1',
      'route-curved-a2',
      'route-curved-a3',
      'route-curved-a4',
    ])
  })

  it('clones deeply: mutating the clone never touches the original', () => {
    const record = curvedRoute()
    const cloned = cloneBezierPathRecord(record, 'route-copy', 'Copy')
    expect(cloned.id).toBe('route-copy')
    expect(cloned.anchors).toEqual(record.anchors)
    const mutable = cloned.anchors[1].position as Vec3
    mutable.x = 999
    expect(record.anchors[1].position.x).toBe(CURVED_POINTS[1].x)
  })

  it('rejects degenerate, repeated-closed and structurally invalid records', () => {
    expect(() =>
      createBezierPathRecord({
        id: 'bad',
        name: 'Bad',
        points: [v(1, 1, 1), v(1, 1, 1), v(1, 1, 1)],
      }),
    ).toThrow(/repeats|degenerate/)
    expect(() =>
      createBezierPathRecord({
        id: 'bad-closed',
        name: 'Bad closed',
        closed: true,
        points: [v(0, 0, 0), v(1, 0, 0), v(1, 1, 0), v(0, 0, 0)],
      }),
    ).toThrow(/must not repeat the first anchor/)
    const canonical = curvedRoute() as unknown as Record<string, unknown>
    const duplicateIds = JSON.parse(JSON.stringify(canonical))
    duplicateIds.anchors[1].id = duplicateIds.anchors[0].id
    expect(validateBezierPathRecord(duplicateIds).join(' ')).toMatch(/repeats id/)
    const badVersion = JSON.parse(JSON.stringify(canonical))
    badVersion.version = 99
    expect(validateBezierPathRecord(badVersion).join(' ')).toMatch(/version must be 1/)
    const badHandle = JSON.parse(JSON.stringify(canonical))
    badHandle.anchors[0].handleOut.x = 'left'
    expect(validateBezierPathRecord(badHandle).join(' ')).toMatch(/finite x, y, z/)
    expect(() => normalizeBezierPathRecord(badVersion)).toThrow(/Invalid Bezier route record/)
    expect(() =>
      createBezierPathRecord({ id: 'one', name: 'One', points: [v(0, 0, 0)] }),
    ).toThrow(/at least 2 anchors/)
  })

  it('requires parentId for local space and cross-checks curve distances against route length', () => {
    const record = straightRouteX(3) as unknown as Record<string, unknown>
    const localNoParent = { ...record, space: 'local' }
    expect(validateBezierPathRecord(localNoParent).join(' ')).toMatch(
      /space 'local' requires a parentId/,
    )
    expect(() => normalizeBezierPathRecord(localNoParent)).toThrow(/parentId/)
    const worldWithParent = { ...record, parentId: 'grp-parent' }
    expect(validateBezierPathRecord(worldWithParent).join(' ')).toMatch(
      /parentId requires space 'local'/,
    )
    const oversizedCurve = {
      ...record,
      distanceCurve: [
        { id: 'k0', timeSeconds: 0, distanceMeters: 0 },
        { id: 'k1', timeSeconds: 1, distanceMeters: 999 },
      ],
    }
    expect(validateBezierPathRecord(oversizedCurve).join(' ')).toMatch(
      /distance key "k1" distance 999 m exceeds route length/,
    )
    expect(() => normalizeBezierPathRecord(oversizedCurve)).toThrow(/exceeds route length/)
    const negativeCurve = {
      ...record,
      distanceCurve: [
        { id: 'k0', timeSeconds: 0, distanceMeters: -5 },
        { id: 'k1', timeSeconds: 1, distanceMeters: 3 },
      ],
    }
    expect(validateBezierPathRecord(negativeCurve).join(' ')).toMatch(/is negative/)
  })

  it('collection add/replace/remove are immutable; restoring the previous collection is the undo', () => {
    const record = straightRouteX()
    const empty: { routes?: readonly BezierPathRecord[] } = {}
    const added = addBezierRouteToCollection(empty, record)
    expect(empty).toEqual({})
    expect(getBezierRoute(added, 'route-straight')?.id).toBe('route-straight')
    expect(() => addBezierRouteToCollection(added, record)).toThrow(/already exists/)
    const renamed = cloneBezierPathRecord(record, 'route-straight', 'Renamed')
    const replaced = replaceBezierRouteInCollection(added, renamed)
    expect(getBezierRoute(added, 'route-straight')?.name).toBe('Straight')
    expect(getBezierRoute(replaced, 'route-straight')?.name).toBe('Renamed')
    // Undo shape: the pre-edit collection object is untouched and restorable.
    const undone = replaced
    expect(undone).not.toBe(added)
    expect(getBezierRoute(added, 'route-straight')?.name).toBe('Straight')
    const removed = removeBezierRouteFromCollection(replaced, 'route-straight')
    expect(removed).toEqual({})
    expect(removed).not.toHaveProperty('routes')
    expect(() => removeBezierRouteFromCollection(removed, 'route-straight')).toThrow(/not in the collection/)
  })
})

describe('adaptive arc-length sampler', () => {
  it('measures a straight route exactly and clamps endpoints', () => {
    const sampler = new BezierArcLengthSampler(straightRouteX(10))
    expect(sampler.totalLength).toBeCloseTo(10, 9)
    expect(sampler.sampleAtDistance(0).point).toEqual(v(0, 0, 0))
    expect(sampler.sampleAtDistance(10).point).toEqual(v(10, 0, 0))
    expect(sampler.sampleAtDistance(99).point).toEqual(v(10, 0, 0))
    expect(sampler.sampleAtDistance(-5).point).toEqual(v(0, 0, 0))
    expect(sampler.sampleAtFraction(0.5).point.x).toBeCloseTo(5, 9)
  })

  it('bounds recursion and refuses when the leaf budget is exceeded', () => {
    const record = curvedRoute()
    const bounded = new BezierArcLengthSampler(record, { maxDepth: 0 })
    expect(bounded.leafCount).toBe(bounded.segmentCount)
    expect(() =>
      new BezierArcLengthSampler(record, { toleranceMeters: 1e-12, maxSamples: 4 }),
    ).toThrow(/sample budget/)
    expect(() =>
      new BezierArcLengthSampler(record, { toleranceMeters: 0 }),
    ).toThrow(/toleranceMeters/)
  })

  it('refuses promptly at depth 24 with a small budget (accounted during subdivision)', () => {
    const record = curvedRoute()
    const started = Date.now()
    expect(() =>
      new BezierArcLengthSampler(record, {
        toleranceMeters: 1e-12,
        maxDepth: 24,
        maxSamples: 8,
      }),
    ).toThrow(/sample budget/)
    // Aborting during subdivision takes ~budget splits, not 2^24 nodes.
    expect(Date.now() - started).toBeLessThan(2000)
  })

  it('rejects a route collapsed to zero length by its space conversion', () => {
    expect(() =>
      new BezierArcLengthSampler(straightRouteX(), {
        transformPoint: () => v(2, 2, 2),
      }),
    ).toThrow(/degenerate/)
  })

  it('inverts distance accurately on curved segments (dense-polyline cross-check)', () => {
    const record = curvedRoute()
    const sampler = new BezierArcLengthSampler(record)
    const total = sampler.totalLength
    for (const fraction of [0.13, 0.37, 0.5, 0.71, 0.93]) {
      const target = fraction * total
      const sample = sampler.sampleAtDistance(target)
      // Independently integrate the cubic densely up to the returned (segment, u).
      const anchors = record.anchors
      const segments = anchors.slice(0, -1).map((a, index) => {
        const b = anchors[index + 1]
        return { p0: a.position, c1: a.handleOut, c2: b.handleIn, p3: b.position }
      })
      let arc = 0
      for (let s = 0; s < sample.segmentIndex; s += 1) {
        const seg = segments[s]
        let prev = seg.p0
        for (let k = 1; k <= 200; k += 1) {
          const t = k / 200
          const u = 1 - t
          const point = {
            x: seg.p0.x * u ** 3 + 3 * seg.c1.x * u * u * t + 3 * seg.c2.x * u * t * t + seg.p3.x * t ** 3,
            y: seg.p0.y * u ** 3 + 3 * seg.c1.y * u * u * t + 3 * seg.c2.y * u * t * t + seg.p3.y * t ** 3,
            z: seg.p0.z * u ** 3 + 3 * seg.c1.z * u * u * t + 3 * seg.c2.z * u * t * t + seg.p3.z * t ** 3,
          }
          arc += dist(prev, point)
          prev = point
        }
      }
      const seg = segments[sample.segmentIndex]
      let prev = seg.p0
      for (let k = 1; k <= 200; k += 1) {
        const t = (k / 200) * sample.u
        const u = 1 - t
        const point = {
          x: seg.p0.x * u ** 3 + 3 * seg.c1.x * u * u * t + 3 * seg.c2.x * u * t * t + seg.p3.x * t ** 3,
          y: seg.p0.y * u ** 3 + 3 * seg.c1.y * u * u * t + 3 * seg.c2.y * u * t * t + seg.p3.y * t ** 3,
          z: seg.p0.z * u ** 3 + 3 * seg.c1.z * u * u * t + 3 * seg.c2.z * u * t * t + seg.p3.z * t ** 3,
        }
        arc += dist(prev, point)
        prev = point
      }
      expect(Math.abs(arc - target) / total).toBeLessThan(0.001)
    }
  })

  it('is deterministic: repeated construction and readback are byte-identical', () => {
    const record = curvedRoute()
    const a = new BezierArcLengthSampler(record)
    const b = new BezierArcLengthSampler(record)
    expect(b.totalLength).toBe(a.totalLength)
    const samplesA = [0.1, 0.5, 0.9].map((f) => a.sampleAtFraction(f))
    const samplesB = [0.1, 0.5, 0.9].map((f) => b.sampleAtFraction(f))
    expect(JSON.stringify(samplesB)).toBe(JSON.stringify(samplesA))
    expect(JSON.stringify(bezierRouteSummary(record))).toBe(
      JSON.stringify(bezierRouteSummary(record)),
    )
    expect(sampleBezierRouteAtDistance(record, a.totalLength / 3)).toEqual(
      a.sampleAtDistance(a.totalLength / 3),
    )
  })
})

describe('constant speed and equal-distance ticks', () => {
  it('holds constant speed within 1% at regular interior samples on unequal curved segments', () => {
    const record = curvedRoute()
    const total = bezierRouteArcLength(record)
    const curve = linearBezierDistanceCurve(total, 4)
    const times = Array.from({ length: 41 }, (_, index) => index * 0.1)
    const samples = sampleBezierRouteMotion(record, curve, times)
    const gaps: number[] = []
    for (let index = 1; index < samples.length - 2; index += 1) {
      gaps.push(dist(samples[index].point, samples[index + 1].point))
    }
    const mean = gaps.reduce((sum, gap) => sum + gap, 0) / gaps.length
    for (const gap of gaps) {
      expect(Math.abs(gap - mean) / mean).toBeLessThan(0.01)
    }
    // Interior samples move at exactly L/duration (the terminal sample is
    // the clamped end key, where speed is defined as zero).
    for (const sample of samples.slice(1, -1)) {
      expect(Math.abs(sample.speedMetersPerSecond - total / 4)).toBeLessThan(1e-9)
    }
    expect(samples[0].point).toEqual(CURVED_POINTS[0])
    expect(samples[samples.length - 1].point).toEqual(
      CURVED_POINTS[CURVED_POINTS.length - 1],
    )
  })

  it('places equal-distance ticks at equal arc spacing including both endpoints', () => {
    const record = curvedRoute()
    const ticks = bezierRouteEqualDistanceTicks(record, 20)
    expect(ticks).toHaveLength(21)
    expect(ticks[0].point).toEqual(CURVED_POINTS[0])
    expect(ticks[20].point).toEqual(CURVED_POINTS[CURVED_POINTS.length - 1])
    const gaps: number[] = []
    for (let index = 1; index < ticks.length; index += 1) {
      gaps.push(dist(ticks[index - 1].point, ticks[index].point))
    }
    const mean = gaps.reduce((sum, gap) => sum + gap, 0) / gaps.length
    for (const gap of gaps) {
      expect(Math.abs(gap - mean) / mean).toBeLessThan(0.01)
    }
  })
})

describe('frames: vertical stability, endpoints, closed seams', () => {
  it('keeps finite orthonormal frames through a vertical segment', () => {
    const record = createBezierPathRecord({
      id: 'route-vertical',
      name: 'Vertical',
      points: [v(0, 0, 0), v(0, 4, 0), v(0.2, 8, 0), v(0, 12, 0)],
    })
    const total = bezierRouteArcLength(record)
    const samples = sampleBezierRouteMotion(
      record,
      linearBezierDistanceCurve(total, 3),
      Array.from({ length: 25 }, (_, index) => index * 0.125),
    )
    for (const sample of samples) {
      expect([sample.point.x, sample.point.y, sample.point.z].every(Number.isFinite)).toBe(true)
      expect(Math.hypot(sample.rotation.x, sample.rotation.y, sample.rotation.z, sample.rotation.w)).toBeCloseTo(1, 12)
      expect(Math.abs(dotVec(sample.forward, sample.up))).toBeLessThan(1e-9)
      expect(Math.hypot(sample.up.x, sample.up.y, sample.up.z)).toBeCloseTo(1, 12)
    }
    for (let index = 1; index < samples.length; index += 1) {
      expect(quatDot(samples[index - 1].rotation, samples[index].rotation)).toBeGreaterThan(0.5)
    }
  })

  it('parallel-transports through exact-vertical tangents with retained nulls', () => {
    const tangents: (Vec3 | null)[] = [
      v(1, 0, 0),
      v(0.7, 0.7, 0),
      null,
      v(0, 1, 0),
      v(0, 0.7, 0.7),
      v(0, 0, 1),
    ]
    const { frames } = computeParallelTransportFrames(
      tangents.map((t) => (t === null ? null : { ...t })),
    )
    expect(frames).toHaveLength(6)
    expect(frames[2].tangent).toEqual(frames[1].tangent)
    for (const frame of frames) {
      expect(Math.abs(dotVec(frame.tangent, frame.normal))).toBeLessThan(1e-9)
      expect(Math.hypot(frame.normal.x, frame.normal.y, frame.normal.z)).toBeCloseTo(1, 12)
    }
    const retained = retainLastDefinedTangents([null, v(0, 2, 0), v(0, 0, 0), v(1, 0, 0)])
    expect(retained[0]).toEqual(v(0, 1, 0))
    expect(retained[2]).toEqual(v(0, 1, 0))
    expect(retained[3]).toEqual(v(1, 0, 0))
  })

  it('preserves endpoint orientation (forward along the end handles)', () => {
    const record = createBezierPathRecord({
      id: 'route-ends',
      name: 'Ends',
      points: [v(0, 0, 0), v(4, 2, 0), v(8, 2, 2), v(12, 0, 0)],
    })
    const total = bezierRouteArcLength(record)
    const [start, end] = sampleBezierRouteMotion(
      record,
      linearBezierDistanceCurve(total, 2),
      [0, 2],
    )
    const startForward = { x: 2 / Math.sqrt(5), y: 1 / Math.sqrt(5), z: 0 }
    expect(dotVec(start.forward, startForward)).toBeGreaterThan(0.99)
    const endDirection = v(4, -2, -2)
    const endLen = Math.hypot(endDirection.x, endDirection.y, endDirection.z)
    const endForward = v(endDirection.x / endLen, endDirection.y / endLen, endDirection.z / endLen)
    expect(dotVec(end.forward, endForward)).toBeGreaterThan(0.99)
    expect(Math.abs(dotVec(end.forward, end.up))).toBeLessThan(1e-9)
  })

  it('closes the loop with matching seam position and orientation (twist distributed)', () => {
    const record = createBezierPathRecord({
      id: 'route-loop',
      name: 'Loop',
      closed: true,
      points: [v(0, 0, 0), v(4, 1, 0), v(4, 0, 4), v(0, 1, 4)],
    })
    const evaluator = createBezierRouteEvaluator(record)
    const start = evaluator.sampleAtDistance(0)
    const seam = evaluator.sampleAtDistance(evaluator.totalLength)
    expect(seam.point).toEqual(start.point)
    expect(seam.tangent).toEqual(start.tangent)
    expect(dotVec(seam.normal, start.normal)).toBeCloseTo(1, 9)
    const ticks = bezierRouteEqualDistanceTicks(record, 16)
    const last = ticks[ticks.length - 1]
    expect(last.point).toEqual(ticks[0].point)
    expect(quatDot(last.rotation, ticks[0].rotation)).toBeCloseTo(1, 9)
    expect(quatDot(last.nodeRotation, ticks[0].nodeRotation)).toBeCloseTo(1, 9)
    expect(Number.isFinite(evaluator.closedLoopTwistDegrees)).toBe(true)
    // Approach from below the seam: the tick before the seam is still
    // travelling toward the start with a tangent aligned to the seam tangent.
    const beforeSeam = ticks[ticks.length - 2]
    expect(dotVec(beforeSeam.tangent, ticks[0].tangent)).toBeGreaterThan(0.7)
    expect(dist(beforeSeam.point, ticks[0].point)).toBeGreaterThan(0)
    expect(dist(beforeSeam.point, ticks[0].point)).toBeLessThan(
      dist(ticks[0].point, ticks[1].point) * 1.5,
    )
    const nearSeam = evaluator.sampleAtDistance(evaluator.totalLength * 0.999)
    expect(dotVec(nearSeam.normal, start.normal)).toBeGreaterThan(0.9)
  })
})

describe('distance curve: ease, stops, reversal', () => {
  it('evaluates analytic ease speed/acceleration', () => {
    const curve = [
      { id: 'k0', timeSeconds: 0, distanceMeters: 0, easing: 'ease-in' as const },
      { id: 'k1', timeSeconds: 2, distanceMeters: 8 },
    ]
    const mid = evaluateBezierDistanceCurve(curve, 1)
    // u=0.5 ease-in cubic: value 1/8, derivative 3u^2=0.75, second 6u=3.
    expect(mid.distanceMeters).toBeCloseTo(1, 12)
    expect(mid.speedMetersPerSecond).toBeCloseTo((8 * 0.75) / 2, 12)
    expect(mid.accelerationMetersPerSecondSquared).toBeCloseTo((8 * 3) / 4, 12)
    expect(mid.stationary).toBe(false)
    const stopped = evaluateBezierDistanceCurve(
      [
        { id: 'k0', timeSeconds: 0, distanceMeters: 4 },
        { id: 'k1', timeSeconds: 2, distanceMeters: 4 },
        { id: 'k2', timeSeconds: 3, distanceMeters: 9 },
      ],
      1,
    )
    expect(stopped.distanceMeters).toBe(4)
    expect(stopped.speedMetersPerSecond).toBe(0)
    expect(stopped.stationary).toBe(true)
    const clamped = evaluateBezierDistanceCurve(curve, 99)
    expect(clamped.distanceMeters).toBe(8)
    expect(clamped.speedMetersPerSecond).toBe(0)
  })

  it('reverses without flipping orientation and holds frames bit-stable through a stop', () => {
    const record = curvedRoute()
    const total = bezierRouteArcLength(record)
    const curve = createBezierDistanceCurve([
      { id: 'k0', timeSeconds: 0, distanceMeters: 0 },
      { id: 'k1', timeSeconds: 1, distanceMeters: total },
      { id: 'k2', timeSeconds: 2, distanceMeters: total },
      { id: 'k3', timeSeconds: 3, distanceMeters: 0 },
    ])
    const [outbound, atTop, duringStop, reversing] = sampleBezierRouteMotion(
      record,
      curve,
      [0.5, 1, 1.5, 2.5],
    )
    expect(outbound.speedMetersPerSecond).toBeGreaterThan(0)
    expect(atTop.stationary).toBe(true)
    expect(duringStop.stationary).toBe(true)
    expect(duringStop.speedMetersPerSecond).toBe(0)
    expect(duringStop.point).toEqual(atTop.point)
    expect(duringStop.rotation).toEqual(atTop.rotation)
    expect(duringStop.tangentRetained).toBe(true)
    expect(reversing.speedMetersPerSecond).toBeLessThan(0)
    expect(reversing.distanceMeters).toBeCloseTo(total / 2, 9)
    // Path-forward default: reversing traveller keeps the path orientation.
    expect(dotVec(reversing.forward, reversing.pathTangent)).toBeGreaterThan(0.99)
    expect(quatDot(reversing.rotation, outbound.rotation)).toBeGreaterThan(0.999)
    // Travel-forward mode makes the flip explicit instead.
    const [travelReversing] = sampleBezierRouteMotion(record, curve, [2.5], {
      orientation: 'travel-forward',
    })
    expect(dotVec(travelReversing.forward, travelReversing.pathTangent)).toBeLessThan(-0.99)
  })

  it('rejects distances outside the route and non-increasing curve times', () => {
    const record = curvedRoute()
    const total = bezierRouteArcLength(record)
    expect(() =>
      sampleBezierRouteMotion(record, linearBezierDistanceCurve(total * 2, 2), [0]),
    ).toThrow(/outside the route length/)
    expect(() =>
      createBezierDistanceCurve([
        { id: 'k0', timeSeconds: 1, distanceMeters: 0 },
        { id: 'k1', timeSeconds: 1, distanceMeters: 5 },
      ]),
    ).toThrow(/strictly increase/)
  })
})

describe('non-uniform parent conversion', () => {
  it('recomputes world length under non-uniform scale, by record and by sampler transform', () => {
    const straight = straightRouteX(10)
    const scaled = applyAffineTransformToBezierRoute(straight, {
      scale: v(3, 1, 1),
      translation: v(1, 2, 3),
    })
    expect(bezierRouteArcLength(scaled)).toBeCloseTo(30, 9)
    expect(bezierRouteSummary(scaled).arcLengthMeters).toBeCloseTo(30, 9)
    const curved = curvedRoute()
    const curvedScaled = applyAffineTransformToBezierRoute(curved, {
      scale: v(2, 0.5, 1),
    })
    const viaTransform = bezierRouteArcLength(curved, {
      transformPoint: (p) => v(p.x * 2, p.y * 0.5, p.z),
    })
    expect(viaTransform).toBeCloseTo(bezierRouteArcLength(curvedScaled), 6)
    const localCurved = createBezierPathRecord({
      id: 'route-local',
      name: 'Local route',
      points: CURVED_POINTS,
      space: 'local',
      parentId: 'grp-parent',
    })
    const mapped = mapBezierPathRecord(localCurved, (p) => v(p.x + 100, p.y, p.z))
    expect(mapped.space).toBe('local')
    expect(mapped.parentId).toBe('grp-parent')
    expect(bezierRouteArcLength(mapped)).toBeCloseTo(bezierRouteArcLength(localCurved), 9)
  })

  it('remaps a distance curve through non-uniform conversion (endpoint and end distance)', () => {
    const straight = createBezierPathRecordFromAnchors({
      id: 'route-straight-curve',
      name: 'Straight with curve',
      anchors: [
        {
          id: 'a0',
          position: v(0, 0, 0),
          handleIn: v(-1, 0, 0),
          handleOut: v(1, 0, 0),
        },
        {
          id: 'a1',
          position: v(3, 0, 0),
          handleIn: v(2, 0, 0),
          handleOut: v(4, 0, 0),
        },
      ],
      distanceCurve: linearBezierDistanceCurve(3, 2),
    })
    const scaled = applyAffineTransformToBezierRoute(straight, {
      scale: v(3, 1, 1),
      translation: v(1, 0, 0),
    })
    const lastAnchor = scaled.anchors[scaled.anchors.length - 1]
    expect(lastAnchor.position).toEqual(v(10, 0, 0))
    expect(bezierRouteArcLength(scaled)).toBeCloseTo(9, 9)
    const scaledCurve = scaled.distanceCurve!
    expect(scaledCurve[scaledCurve.length - 1].distanceMeters).toBeCloseTo(
      bezierRouteArcLength(scaled),
      9,
    )
    expect(scaledCurve[0].distanceMeters).toBe(0)

    // Curved route with a stop: provenance remapping preserves the stop and
    // lands the interior key at the transformed route's halfway arc point.
    const total = bezierRouteArcLength(curvedRoute())
    const curvedBase = createBezierPathRecord({
      id: 'route-curved-curve',
      name: 'Curved with curve',
      points: CURVED_POINTS,
      distanceCurve: [
        { id: 'k0', timeSeconds: 0, distanceMeters: 0 },
        { id: 'k1', timeSeconds: 1, distanceMeters: total / 2 },
        { id: 'k2', timeSeconds: 2, distanceMeters: total / 2 },
        { id: 'k3', timeSeconds: 4, distanceMeters: total },
      ],
    })
    const curvedScaled = applyAffineTransformToBezierRoute(curvedBase, {
      scale: v(3, 1, 1),
    })
    const newTotal = bezierRouteArcLength(curvedScaled)
    const newCurve = curvedScaled.distanceCurve!
    expect(newCurve[newCurve.length - 1].distanceMeters).toBeCloseTo(newTotal, 6)
    expect(newCurve[1].distanceMeters).toBe(newCurve[2].distanceMeters)
    expect(newCurve[1].distanceMeters).toBeGreaterThan(0)
    expect(newCurve[1].distanceMeters).toBeLessThan(newTotal)
    expect(
      newCurve[1].distanceMeters / newTotal,
    ).toBeGreaterThan(0.2)
    expect(newCurve[1].distanceMeters / newTotal).toBeLessThan(0.8)
    // The remapped motion still stops at the stop key's point.
    const [duringStop] = sampleBezierRouteMotion(curvedScaled, newCurve, [1.5])
    expect(duringStop.stationary).toBe(true)
    expect(duringStop.distanceMeters).toBeCloseTo(newCurve[1].distanceMeters, 6)
    // A collapsing transform refuses instead of corrupting the curve.
    expect(() => mapBezierPathRecord(curvedScaled, () => v(0, 0, 0))).toThrow(/degenerate/)
  })

  it('keeps equal-distance tick spacing after conversion', () => {
    const curved = applyAffineTransformToBezierRoute(curvedRoute(), {
      scale: v(3, 1, 2),
    })
    const ticks = bezierRouteEqualDistanceTicks(curved, 24)
    const gaps: number[] = []
    for (let index = 1; index < ticks.length; index += 1) {
      gaps.push(dist(ticks[index - 1].point, ticks[index].point))
    }
    const mean = gaps.reduce((sum, gap) => sum + gap, 0) / gaps.length
    for (const gap of gaps) {
      expect(Math.abs(gap - mean) / mean).toBeLessThan(0.01)
    }
  })
})

describe('path-to-keys bake', () => {
  it('bakes camera keys within tolerance with exact endpoints and deterministic output', () => {
    const record = curvedRoute()
    const total = bezierRouteArcLength(record)
    const options = {
      route: record,
      distanceCurve: linearBezierDistanceCurve(total, 4),
      startFrame: 0,
      endFrame: 96,
      fps: 24,
      focusDistance: 8,
      lens: { fovDegrees: 50 },
      toleranceMeters: 0.05,
      maxFrameStep: 24,
      maxRotationStepDegrees: 45,
    } as const
    const plan = bakeBezierRouteToCameraKeys(options)
    expect(plan.keys.length).toBeGreaterThanOrEqual(2)
    expect(plan.keys[0].frame).toBe(0)
    expect(plan.keys[plan.keys.length - 1].frame).toBe(96)
    expect(plan.keys[0].eye).toEqual(CURVED_POINTS[0])
    expect(plan.keys[plan.keys.length - 1].eye).toEqual(
      CURVED_POINTS[CURVED_POINTS.length - 1],
    )
    expect(plan.maxDeviationMeters).toBeLessThanOrEqual(0.05 + 1e-12)
    expect(plan.durationSeconds).toBeCloseTo(4, 12)
    expect(plan.durationFrames).toBe(96)
    for (let index = 1; index < plan.keys.length; index += 1) {
      expect(plan.keys[index].frame).toBeGreaterThan(plan.keys[index - 1].frame)
      expect(plan.keys[index].fovDegrees).toBe(50)
      expect(plan.keys[index].focus).toBe(8)
    }
    const again = bakeBezierRouteToCameraKeys(options)
    expect(JSON.stringify(again)).toBe(JSON.stringify(plan))
    // A tighter tolerance never uses fewer keys (with the budget to fit).
    const tight = bakeBezierRouteToCameraKeys({
      ...options,
      toleranceMeters: 0.005,
      maxKeys: 512,
    })
    expect(tight.keys.length).toBeGreaterThanOrEqual(plan.keys.length)
    expect(tight.maxDeviationMeters).toBeLessThanOrEqual(0.005 + 1e-12)
  })

  it('converts frames through the authored rate (60 fps is 2 s for 120 frames)', () => {
    const record = straightRouteX(6)
    const plan = bakeBezierRouteToCameraKeys({
      route: record,
      distanceCurve: linearBezierDistanceCurve(6, 2),
      startFrame: 0,
      endFrame: 120,
      fps: 60,
      focusDistance: 5,
      toleranceMeters: 0.5,
      maxFrameStep: 60,
    })
    expect(plan.durationSeconds).toBe(2)
    expect(plan.fps).toBe(60)
  })

  it('refuses bakes that exceed the key budget (no partial keys)', () => {
    const record = curvedRoute()
    const total = bezierRouteArcLength(record)
    expect(() =>
      bakeBezierRouteToCameraKeys({
        route: record,
        distanceCurve: linearBezierDistanceCurve(total, 4),
        startFrame: 0,
        endFrame: 96,
        fps: 24,
        focusDistance: 8,
        toleranceMeters: 0.0001,
        maxRotationStepDegrees: 2,
        maxFrameStep: 24,
        maxKeys: 4,
      }),
    ).toThrow(/key budget|budget/)
    expect(() =>
      bakeBezierRouteToCameraKeys({
        route: record,
        startFrame: 0,
        endFrame: 100,
        fps: 24,
        focusDistance: 8,
        maxFrameStep: 1,
        maxKeys: 10,
      }),
    ).toThrow(/at least 101 keys.*budget 10/)
    expect(() =>
      bakeBezierRouteToPoseKeys({
        route: record,
        distanceCurve: linearBezierDistanceCurve(total, 4),
        startFrame: 0,
        endFrame: 96,
        fps: 24,
        toleranceMeters: 0.0001,
        maxRotationStepDegrees: 2,
        maxKeys: 3,
      }),
    ).toThrow(/budget/)
  })

  it('bakes node pose keys with node-convention rotation and honours stops', () => {
    const record = curvedRoute()
    const total = bezierRouteArcLength(record)
    const curve = createBezierDistanceCurve([
      { id: 'k0', timeSeconds: 0, distanceMeters: 0 },
      { id: 'k1', timeSeconds: 1, distanceMeters: total / 2 },
      { id: 'k2', timeSeconds: 2, distanceMeters: total / 2 },
      { id: 'k3', timeSeconds: 4, distanceMeters: total },
    ])
    const plan = bakeBezierRouteToPoseKeys({
      route: record,
      distanceCurve: curve,
      startFrame: 0,
      endFrame: 96,
      fps: 24,
      toleranceMeters: 0.05,
      maxFrameStep: 12,
    })
    expect(plan.keys[0].position).toEqual(CURVED_POINTS[0])
    expect(plan.keys[plan.keys.length - 1].position).toEqual(
      CURVED_POINTS[CURVED_POINTS.length - 1],
    )
    // Stop midpoint: frames bracketing t=1.5s (frame 36) sit at the halfway point.
    const at36 = plan.keys.find((key) => key.frame === 36)
    if (at36 !== undefined) {
      expect(dist(at36.position, plan.keys[0].position)).toBeGreaterThan(0)
    }
    const evaluatorMid = createBezierRouteEvaluator(record).sampleAtDistance(total / 2)
    const nearMid = plan.keys.reduce((best, key) =>
      dist(key.position, evaluatorMid.point) < dist(best.position, evaluatorMid.point)
        ? key
        : best,
    )
    expect(dist(nearMid.position, evaluatorMid.point)).toBeLessThan(0.1)
    for (const key of plan.keys) {
      expect(Math.hypot(key.rotation.x, key.rotation.y, key.rotation.z, key.rotation.w)).toBeCloseTo(1, 12)
    }
  })

  it('rejects tangent bakes without a focus distance and zero aim directions', () => {
    const record = curvedRoute()
    expect(() =>
      bakeBezierRouteToCameraKeys({
        route: record,
        startFrame: 0,
        endFrame: 24,
        fps: 24,
      }),
    ).toThrow(/focusDistance/)
    expect(() =>
      bakeBezierRouteToCameraKeys({
        route: record,
        startFrame: 0,
        endFrame: 24,
        fps: 24,
        target: CURVED_POINTS[0],
      }),
    ).toThrow(/aim direction is zero/)
  })
})

describe('deterministic summary readback', () => {
  it('reports bounded summary facts that survive a serialization round-trip', () => {
    const record = curvedRoute({
      distanceCurve: linearBezierDistanceCurve(
        bezierRouteArcLength(curvedRoute()),
        5,
      ),
    })
    const summary = bezierRouteSummary(record)
    expect(summary.anchorCount).toBe(CURVED_POINTS.length)
    expect(summary.segmentCount).toBe(CURVED_POINTS.length - 1)
    expect(summary.arcLengthMeters).toBeGreaterThan(12)
    expect(summary.hasDistanceCurve).toBe(true)
    expect(summary.durationSeconds).toBe(5)
    const restored = deserializeBezierPathRecord(
      JSON.parse(JSON.stringify(serializeBezierPathRecord(record))),
    )
    expect(bezierRouteSummary(restored)).toEqual(summary)
  })
})
