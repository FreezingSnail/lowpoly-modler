import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  DisplacePartError,
  MAX_DISPLACE_SEED,
  computeDisplaceVertexNormals,
  createDisplaceUint32Stream,
  planDisplace,
  validateDisplaceAmplitude,
  validateDisplaceRegion,
  validateDisplaceSeed,
  type DisplaceFace,
  type DisplaceVec3,
} from './displacePart'

const v = (x: number, y: number, z: number): DisplaceVec3 => ({ x, y, z })

function codeOf(fn: () => unknown): string {
  try {
    fn()
  } catch (error) {
    expect(error).toBeInstanceOf(DisplacePartError)
    return (error as DisplacePartError).code
  }
  throw new Error('expected DisplacePartError')
}

/**
 * Open half-cylinder strip: two rows (y=-1, 1), five stations at
 * radius 2, angles 0..180 in XZ. Quads wound outward (radially).
 */
function curvedStrip() {
  const positions: DisplaceVec3[] = []
  for (const y of [-1, 1]) {
    for (const degrees of [0, 45, 90, 135, 180]) {
      const a = (degrees * Math.PI) / 180
      positions.push(v(2 * Math.cos(a), y, 2 * Math.sin(a)))
    }
  }
  const faces: DisplaceFace[] = []
  for (let c = 0; c < 4; c += 1) {
    // row0-c, row1-c, row1-(c+1), row0-(c+1): outward winding.
    faces.push({ indices: [c, 5 + c, 5 + c + 1, c + 1] })
  }
  return { positions, faces }
}

const idx = (row: number, c: number) => row * 5 + c

describe('M05 displace stream', () => {
  it('is the canonical mulberry32 stream (integer ops only)', () => {
    expect(MAX_DISPLACE_SEED).toBe(4294967295)
    const zero = createDisplaceUint32Stream(0)
    expect([zero(), zero(), zero()]).toEqual([1144304738, 1416247, 958946056])
    const fortyTwo = createDisplaceUint32Stream(42)
    expect([fortyTwo(), fortyTwo(), fortyTwo()]).toEqual([
      2581720956, 1925393290, 3661312704,
    ])
    // Repeatable, seed-sensitive, always unsigned 32-bit.
    const a = createDisplaceUint32Stream(7)
    const b = createDisplaceUint32Stream(7)
    const seqA = [a(), a(), a(), a()]
    expect(seqA).toEqual([b(), b(), b(), b()])
    expect(seqA[0]).toBe(50271532)
    expect(createDisplaceUint32Stream(8)()).not.toBe(seqA[0])
    for (const draw of seqA) {
      expect(Number.isInteger(draw)).toBe(true)
      expect(draw).toBeGreaterThanOrEqual(0)
      expect(draw).toBeLessThanOrEqual(4294967295)
    }
  })

  it('validates seed and amplitude with stable codes and paths', () => {
    expect(validateDisplaceSeed(0)).toBeNull()
    expect(validateDisplaceSeed(4294967295)).toBeNull()
    for (const seed of [-1, 4294967296, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const found = validateDisplaceSeed(seed)
      expect(found?.code).toBe('invalid-displace-seed')
      expect(found?.path).toBe('seed')
    }
    expect(validateDisplaceAmplitude(0)).toBeNull()
    expect(validateDisplaceAmplitude(-0.25)).toBeNull()
    expect(validateDisplaceAmplitude(3)).toBeNull()
    for (const amplitude of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const found = validateDisplaceAmplitude(amplitude)
      expect(found?.code).toBe('invalid-displace-amplitude')
      expect(found?.path).toBe('amplitude')
    }
    expect(validateDisplaceRegion({ axis: 'z', min: 1, max: 1 })?.path).toBe('region.max')
    expect(validateDisplaceRegion({ axis: 'z', min: -1, max: 1, falloff: 0.5 })).toBeNull()
  })
})

describe('M05 vertex normals', () => {
  it('averages incident unit normals: flat quad and right-angle corner', () => {
    // Single quad in XZ wound so its normal is +y.
    const quad = [v(0, 0, 0), v(0, 0, 1), v(1, 0, 1), v(1, 0, 0)]
    const flat = computeDisplaceVertexNormals(quad, [{ indices: [0, 1, 2, 3] }])
    for (const normal of flat) {
      expect(normal).not.toBeNull()
      expect(normal!.x).toBeCloseTo(0, 12)
      expect(normal!.z).toBeCloseTo(0, 12)
      expect(Math.abs(normal!.y)).toBeCloseTo(1, 12)
    }
    // Two quads at a right angle sharing vertex 0: normals +z and +x
    // (by winding) average to the equal-component diagonal.
    const cornerPositions = [
      v(0, 0, 0), v(1, 0, 0), v(1, 1, 0), v(0, 1, 0), // XY quad (normal +z or -z)
      v(0, 0, 1), v(0, 1, 1), // extend along +z for the YZ quad
    ]
    const cornerFaces: DisplaceFace[] = [
      { indices: [0, 1, 2, 3] },
      { indices: [0, 3, 5, 4] },
    ]
    const corner = computeDisplaceVertexNormals(cornerPositions, cornerFaces)
    const atCorner = corner[0]!
    expect(atCorner).not.toBeNull()
    // Equal magnitudes on the two averaged axes, zero on the third.
    const components = [Math.abs(atCorner.x), Math.abs(atCorner.y), Math.abs(atCorner.z)]
    expect(components.filter((c) => c > 0.5)).toHaveLength(2)
    expect(components.filter((c) => c < 1e-9)).toHaveLength(1)
    const dominant = components.map((c) => Math.round(c * 1e6)).sort((a, b) => b - a)
    expect(dominant[0]).toBe(dominant[1])
    expect(Math.hypot(atCorner.x, atCorner.y, atCorner.z)).toBeCloseTo(1, 12)
  })

  it('curved strip: top vertices average to +z, ends follow their face normals', () => {
    const { positions, faces } = curvedStrip()
    const normals = computeDisplaceVertexNormals(positions, faces)
    for (const row of [0, 1]) {
      const top = normals[idx(row, 2)]!
      expect(top.x).toBeCloseTo(0, 9)
      expect(top.y).toBeCloseTo(0, 12)
      expect(top.z).toBeCloseTo(1, 9)
    }
    // End station (angle 0) of the first quad follows that quad's
    // outward normal (angle 22.5 degrees, purely radial in XZ).
    const end = normals[idx(0, 0)]!
    const expectedAngle = (22.5 * Math.PI) / 180
    expect(end.x).toBeCloseTo(Math.cos(expectedAngle), 9)
    expect(end.z).toBeCloseTo(Math.sin(expectedAngle), 9)
    expect(end.y).toBeCloseTo(0, 12)
    // Every curved vertex has a usable normal here.
    expect(normals.every((n) => n !== null)).toBe(true)
    expect(positions).toHaveLength(10)
  })
})

describe('M05 displace plan', () => {
  it('follows curved normals: top vertex moves only along z, within the amplitude bound', () => {
    const { positions, faces } = curvedStrip()
    const before = positions.map((p) => ({ ...p }))
    const amplitude = 0.05
    const plan = planDisplace(positions, faces, { seed: 42, amplitude })
    // Input untouched (copy-on-write).
    expect(positions).toEqual(before)
    // Top stations (c=2, both rows): normal is +z, so x/y are exact and
    // only z changes, by the vertex's own signed scalar offset.
    for (const row of [0, 1]) {
      const index = idx(row, 2)
      const moved = plan.positions[index]
      // Normal is +z up to floating-point residue in the averaged
      // components (the station x is ~1e-16, so exact equality is
      // stronger than float arithmetic guarantees).
      expect(moved.x).toBeCloseTo(before[index].x, 12)
      expect(moved.y).toBe(before[index].y)
      expect(moved.z).toBeCloseTo(before[index].z + plan.offsets[index], 12)
      expect(Math.abs(plan.offsets[index])).toBeLessThanOrEqual(Math.abs(amplitude))
    }
    // Every vertex: displacement is parallel to its averaged normal and
    // bounded by |amplitude| (region weight here is 1).
    const normals = computeDisplaceVertexNormals(positions, faces)
    for (let i = 0; i < positions.length; i += 1) {
      const delta = {
        x: plan.positions[i].x - before[i].x,
        y: plan.positions[i].y - before[i].y,
        z: plan.positions[i].z - before[i].z,
      }
      const length = Math.hypot(delta.x, delta.y, delta.z)
      expect(length).toBeLessThanOrEqual(Math.abs(amplitude) * (1 + 1e-12))
      if (length === 0) {
        expect(plan.offsets[i]).toBe(0)
        continue
      }
      const n = normals[i]!
      const cross = Math.hypot(
        delta.y * n.z - delta.z * n.y,
        delta.z * n.x - delta.x * n.z,
        delta.x * n.y - delta.y * n.x,
      )
      expect(cross).toBeLessThanOrEqual(1e-9)
      expect(delta.x * n.x + delta.y * n.y + delta.z * n.z).toBeCloseTo(
        plan.offsets[i],
        9,
      )
    }
    // At least the relief is visible somewhere.
    expect(plan.movedIndices.length).toBeGreaterThan(0)
  })

  it('repeats exactly for the same seed and differs for a different seed', () => {
    const { positions, faces } = curvedStrip()
    const first = planDisplace(positions, faces, { seed: 7, amplitude: 0.05 })
    const again = planDisplace(positions, faces, { seed: 7, amplitude: 0.05 })
    expect(again.positions).toEqual(first.positions)
    expect(again.movedIndices).toEqual(first.movedIndices)
    expect(again.offsets).toEqual(first.offsets)
    const other = planDisplace(positions, faces, { seed: 8, amplitude: 0.05 })
    expect(other.positions).not.toEqual(first.positions)
    expect(other.offsets).not.toEqual(first.offsets)
  })

  it('negative amplitude exactly negates the signed offsets', () => {
    const { positions, faces } = curvedStrip()
    const positive = planDisplace(positions, faces, { seed: 42, amplitude: 0.05 })
    const negative = planDisplace(positions, faces, { seed: 42, amplitude: -0.05 })
    expect(negative.offsets).toEqual(positive.offsets.map((o) => -o))
    expect(negative.movedIndices).toEqual(positive.movedIndices)
  })

  it('zero amplitude is an exact no-op, even with no usable normals', () => {
    const { positions, faces } = curvedStrip()
    const plan = planDisplace(positions, faces, { seed: 42, amplitude: 0 })
    expect(plan.positions).toBe(positions)
    expect(plan.movedIndices).toEqual([])
    expect(plan.offsets).toEqual(positions.map(() => 0))
    // Isolated vertices would be ambiguous at any nonzero amplitude,
    // but zero amplitude never needs a normal.
    const isolated = [v(0, 0, 0), v(1, 0, 0)]
    const none = planDisplace(isolated, [], { seed: 1, amplitude: 0 })
    expect(none.positions).toBe(isolated)
    const empty: DisplaceVec3[] = []
    expect(planDisplace(empty, [], { seed: 1, amplitude: 0.1 }).positions).toBe(empty)
  })

  it('region pinning keeps weighted-out vertices exact and still consumes their draws', () => {
    const { positions, faces } = curvedStrip()
    const full = planDisplace(positions, faces, { seed: 42, amplitude: 0.05 })
    // Select only the y=1 row (zero falloff = inclusive interval).
    const regional = planDisplace(positions, faces, {
      seed: 42,
      amplitude: 0.05,
      region: { axis: 'y', min: 0.5, max: 1.5, falloff: 0 },
    })
    for (let c = 0; c < 5; c += 1) {
      // y=-1 row pinned: exact input objects, zero offset.
      expect(regional.positions[idx(0, c)]).toBe(positions[idx(0, c)])
      expect(regional.offsets[idx(0, c)]).toBe(0)
      // y=1 row: identical offsets to the unregioned pass, because every
      // vertex draws exactly one sample in stored order regardless of
      // its region weight.
      expect(regional.offsets[idx(1, c)]).toBe(full.offsets[idx(1, c)])
      expect(regional.positions[idx(1, c)]).toEqual(full.positions[idx(1, c)])
    }
    expect(regional.movedIndices).toEqual(
      full.movedIndices.filter((i) => i >= 5),
    )
  })

  it('region fade scales the offset by the smoothstep weight', () => {
    const { positions, faces } = curvedStrip()
    const full = planDisplace(positions, faces, { seed: 42, amplitude: 0.05 })
    // Region over y in [-1, 1] with falloff 1: y=-1 weight 0, y=0 (none),
    // y=1 weight 1 at the inner boundary... instead use falloff=2 on
    // [-1,1]: y=-1 -> smoothstep(0)=0; to see a mid weight, region
    // [-2, 2] falloff 2: y=-1 -> smoothstep((−1+2)/2=0.5)=0.5, y=1 -> 1
    // is beyond inner max 0? innerMax = 0, y=1 > 0 -> smoothstep((2-1)/2)=0.5.
    const faded = planDisplace(positions, faces, {
      seed: 42,
      amplitude: 0.05,
      region: { axis: 'y', min: -2, max: 2, falloff: 2 },
    })
    for (let i = 0; i < positions.length; i += 1) {
      expect(faded.offsets[i]).toBeCloseTo(full.offsets[i] * 0.5, 12)
    }
  })

  it('rejects degenerate input: collinear faces, isolated vertices, cancelling normals', () => {
    // One collinear (zero-area) triangle: no usable normal anywhere.
    const collinear = [v(0, 0, 0), v(1, 0, 0), v(2, 0, 0)]
    expect(codeOf(() => planDisplace(collinear, [{ indices: [0, 1, 2] }], { seed: 1, amplitude: 0.1 }))).toBe(
      'ambiguous-normal',
    )
    expect(computeDisplaceVertexNormals(collinear, [{ indices: [0, 1, 2] }])).toEqual([
      null,
      null,
      null,
    ])
    // A valid triangle plus an isolated vertex: the isolated vertex has
    // no incident face, hence no normal.
    const withIsolated = [v(0, 0, 0), v(1, 0, 0), v(0, 1, 0), v(5, 5, 5)]
    expect(
      codeOf(() => planDisplace(withIsolated, [{ indices: [0, 1, 2] }], { seed: 1, amplitude: 0.1 })),
    ).toBe('ambiguous-normal')
    // But a region that pins the isolated vertex never needs its normal.
    const pinned = planDisplace(withIsolated, [{ indices: [0, 1, 2] }], {
      seed: 1,
      amplitude: 0.1,
      region: { axis: 'x', min: -0.5, max: 1.5, falloff: 0 },
    })
    expect(pinned.positions[3]).toBe(withIsolated[3])
    expect(pinned.movedIndices).not.toContain(3)
    // Opposing windings on the same loop cancel exactly.
    const cancelled = [v(0, 0, 0), v(1, 0, 0), v(0, 1, 0)]
    expect(
      codeOf(() =>
        planDisplace(cancelled, [{ indices: [0, 1, 2] }, { indices: [0, 2, 1] }], {
          seed: 1,
          amplitude: 0.1,
        }),
      ),
    ).toBe('ambiguous-normal')
    // No faces at all with movable vertices.
    expect(codeOf(() => planDisplace([v(0, 0, 0)], [], { seed: 1, amplitude: 0.1 }))).toBe(
      'ambiguous-normal',
    )
  })

  it('rejects invalid face loops, nonfinite positions and overflowing results', () => {
    const { positions } = curvedStrip()
    const spec = { seed: 1, amplitude: 0.1 }
    expect(codeOf(() => planDisplace(positions, [{ indices: [0, 1] }], spec))).toBe('invalid-topology')
    expect(codeOf(() => planDisplace(positions, [{ indices: [0, 1, 99] }], spec))).toBe('invalid-topology')
    expect(codeOf(() => planDisplace(positions, [{ indices: [0, 1, 1] }], spec))).toBe('invalid-topology')
    expect(codeOf(() => planDisplace(positions, [{ indices: [0, 1, 2.5] }], spec))).toBe('invalid-topology')
    expect(codeOf(() => planDisplace(positions, [{ indices: [0, 1, -1] }], spec))).toBe('invalid-topology')
    const badPositions = [v(0, Number.NaN, 0), v(1, 0, 0), v(0, 1, 0)]
    expect(codeOf(() => planDisplace(badPositions, [{ indices: [0, 1, 2] }], spec))).toBe(
      'nonfinite-position',
    )
    // Seed 42's first draw has signed noise > 0, so a vertex already at
    // 1.7e308 along its +z normal with amplitude 1e308 overflows.
    const huge = [v(0, 0, 1.7e308), v(1, 0, 1.7e308), v(0, 1, 1.7e308)]
    expect(codeOf(() => planDisplace(huge, [{ indices: [0, 1, 2] }], { seed: 42, amplitude: 1e308 }))).toBe(
      'nonfinite-position',
    )
  })

  it('rejects invalid seed, amplitude and region at plan time', () => {
    const { positions, faces } = curvedStrip()
    expect(codeOf(() => planDisplace(positions, faces, { seed: -1, amplitude: 0.1 }))).toBe(
      'invalid-displace-seed',
    )
    expect(codeOf(() => planDisplace(positions, faces, { seed: 4294967296, amplitude: 0.1 }))).toBe(
      'invalid-displace-seed',
    )
    expect(codeOf(() => planDisplace(positions, faces, { seed: 1.5, amplitude: 0.1 }))).toBe(
      'invalid-displace-seed',
    )
    expect(codeOf(() => planDisplace(positions, faces, { seed: 1, amplitude: Number.NaN }))).toBe(
      'invalid-displace-amplitude',
    )
    expect(codeOf(() => planDisplace(positions, faces, { seed: 1, amplitude: 0.1, region: { axis: 'y', min: 1, max: 1 } }))).toBe(
      'region-range',
    )
  })
})

describe('M05 module hygiene', () => {
  it('imports only the shared M01 falloff pass (face shading stays independent)', () => {
    const source = readFileSync(new URL('./displacePart.ts', import.meta.url), 'utf8')
    const imports = [...source.matchAll(/from\s+'([^']+)'/g)].map((m) => m[1])
    expect(imports).toEqual(['./profileTaper'])
    expect(source).not.toContain('smoothShading')
    expect(source).not.toContain('Math.random')
  })
})
