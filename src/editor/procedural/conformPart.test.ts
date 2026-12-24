import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  ConformPartError,
  countConformWork,
  planConform,
  triangleNormal,
  validateConformAnchorTriangleIndex,
  validateConformAxis,
  validateConformDirection,
  validateConformMaxDistance,
  validateConformNormalOffset,
  MAX_CONFORM_WORK_PER_BATCH,
  type ConformTriangle,
  type ConformVec3,
} from './conformPart'
import type { TaperVec3 } from './profileTaper'

const v = (x: number, y: number, z: number): ConformVec3 => ({ x, y, z })
const tri = (a: ConformVec3, b: ConformVec3, c: ConformVec3): ConformTriangle => ({ a, b, c })

function codeOf(fn: () => unknown): string {
  try {
    fn()
  } catch (error) {
    expect(error).toBeInstanceOf(ConformPartError)
    return (error as ConformPartError).code
  }
  throw new Error('expected ConformPartError')
}

/** Curved target sheet in source space: z = -0.5 x^2 over x in [-1, 1], y in [-1, 1]. */
function curvedTarget(): ConformTriangle[] {
  const xs = [-1, 0, 1]
  const grid = xs.map((x) => ({
    lo: v(x, -1, -0.5 * x * x),
    hi: v(x, 1, -0.5 * x * x),
  }))
  const triangles: ConformTriangle[] = []
  for (let i = 0; i + 1 < grid.length; i += 1) {
    const a = grid[i].lo
    const b = grid[i + 1].lo
    const c = grid[i + 1].hi
    const d = grid[i].hi
    triangles.push(tri(a, b, c), tri(a, c, d))
  }
  return triangles
}

/** Flat quad at z = const spanning x, y in [-2, 2], as two triangles. */
function flatTarget(z: number): ConformTriangle[] {
  const a = v(-2, -2, z)
  const b = v(2, -2, z)
  const c = v(2, 2, z)
  const d = v(-2, 2, z)
  return [tri(a, b, c), tri(a, c, d)]
}

describe('M07 conform plan', () => {
  it('projects a gridded panel onto a curved target along -z', () => {
    const source: ConformVec3[] = []
    for (const x of [-1, 0, 1]) {
      for (const y of [-0.5, 0.5]) source.push(v(x, y, 2))
    }
    const before = source.map((p) => ({ ...p }))
    const plan = planConform(source, curvedTarget(), {
      axis: 'z',
      direction: -1,
      maxDistance: 10,
    })
    expect(plan.positions.map((p) => p.z)).toEqual([-0.5, -0.5, 0, 0, -0.5, -0.5])
    expect(plan.positions.map((p) => [p.x, p.y])).toEqual(
      before.map((p) => [p.x, p.y]),
    )
    expect(plan.movedIndices).toEqual([0, 1, 2, 3, 4, 5])
    expect(plan.hits.map((h) => h.distance)).toEqual([2.5, 2.5, 2, 2, 2.5, 2.5])
    expect(plan.work).toBe(6 * 4)
    expect(source).toEqual(before)
  })

  it('chooses the nearest hit and breaks exact ties by triangle order', () => {
    const near = flatTarget(0)
    const far = flatTarget(-3)
    const source = [v(0, 0, 2)]
    const spec = { axis: 'z' as const, direction: -1, maxDistance: 10 }
    // Near plane first, duplicate near copies later: distance 2, triangle 0 wins.
    const tied = planConform(source, [...near, ...far, ...near], spec)
    expect(tied.positions[0]).toEqual(v(0, 0, 0))
    expect(tied.hits[0].distance).toBe(2)
    expect(tied.hits[0].triangleIndex).toBe(0)
    // Far plane first: the nearer plane still wins, at its stored index.
    const reversed = planConform(source, [...far, ...near], spec)
    expect(reversed.positions[0]).toEqual(v(0, 0, 0))
    expect(reversed.hits[0].triangleIndex).toBe(2)
  })

  it('hits along +x and -y signed axes', () => {
    const alongX = [tri(v(1, -2, -2), v(1, 2, -2), v(1, 2, 2)), tri(v(1, -2, -2), v(1, 2, 2), v(1, -2, 2))]
    const planX = planConform([v(-2, 0.25, -0.5)], alongX, {
      axis: 'x',
      direction: 1,
      maxDistance: 10,
    })
    expect(planX.positions[0]).toEqual(v(1, 0.25, -0.5))
    expect(planX.hits[0].distance).toBe(3)

    const alongY = [tri(v(-2, -1, -2), v(2, -1, -2), v(2, -1, 2)), tri(v(-2, -1, -2), v(2, -1, 2), v(-2, -1, 2))]
    const planY = planConform([v(0.5, 3, 0.5)], alongY, {
      axis: 'y',
      direction: -1,
      maxDistance: 10,
    })
    expect(planY.positions[0]).toEqual(v(0.5, -1, 0.5))
    expect(planY.hits[0].distance).toBe(4)
  })

  it('hits a shared triangle edge and stays put when already on the surface', () => {
    const target = flatTarget(0)
    // (0, 0) lies on the diagonal shared by both flat triangles.
    const onEdge = planConform([v(0, 0, 2)], target, {
      axis: 'z',
      direction: -1,
      maxDistance: 10,
    })
    expect(onEdge.positions[0]).toEqual(v(0, 0, 0))
    const source = [v(0.5, -0.5, 0)]
    const already = planConform(source, target, {
      axis: 'z',
      direction: -1,
      maxDistance: 10,
    })
    expect(already.positions).toBe(source)
    expect(already.movedIndices).toEqual([])
    expect(already.hits[0].distance).toBe(0)
  })

  it('rejects misses, wrong-signed rays and hits beyond maxDistance without moving anything', () => {
    const source = [v(0, 0, 2)]
    const target = flatTarget(0)
    expect(
      codeOf(() =>
        planConform([v(5, 5, 2)], target, { axis: 'z', direction: -1, maxDistance: 10 }),
      ),
    ).toBe('no-hit')
    // Target is below; a +z ray never reaches it.
    expect(
      codeOf(() =>
        planConform(source, target, { axis: 'z', direction: 1, maxDistance: 10 }),
      ),
    ).toBe('no-hit')
    // Nearest hit is 2 away; a limit of 1 rejects, exactly 2 accepts.
    expect(
      codeOf(() =>
        planConform(source, target, { axis: 'z', direction: -1, maxDistance: 1 }),
      ),
    ).toBe('no-hit')
    const exact = planConform(source, target, { axis: 'z', direction: -1, maxDistance: 2 })
    expect(exact.positions[0]).toEqual(v(0, 0, 0))
    // A miss anywhere rejects the whole plan; inputs keep their exact objects.
    const mixed = [v(0, 0, 2), v(9, 9, 2)]
    expect(
      codeOf(() => planConform(mixed, target, { axis: 'z', direction: -1, maxDistance: 10 })),
    ).toBe('no-hit')
    expect(mixed[0]).toEqual(v(0, 0, 2))
    expect(mixed[1]).toEqual(v(9, 9, 2))
  })

  it('preflights source count x target triangles before any hit search', () => {
    const manyTriangles = Array.from({ length: 200 }, () => tri(v(0, 0, 0), v(1, 0, 0), v(0, 1, 0)))
    const manySources = Array.from({ length: 200 }, (_, i) => v(i, 0, 5))
    // These sources would all miss; the budget error fires first.
    expect(
      codeOf(() =>
        planConform(manySources, manyTriangles, { axis: 'z', direction: -1, maxDistance: 10 }),
      ),
    ).toBe('work-exceeded')
    expect(countConformWork(200, 200)).toBe(40000)
    expect(countConformWork(6, 4)).toBe(24)
    expect(countConformWork(0, 40000)).toBe(0)
    expect(countConformWork(-1, 4)).toBe(0)
    expect(MAX_CONFORM_WORK_PER_BATCH).toBe(32768)
  })

  it('validates axis, direction and maxDistance with stable paths', () => {
    expect(validateConformAxis('z')).toBeNull()
    expect(validateConformAxis('w' as never)?.path).toBe('axis')
    for (const direction of [0, 2, -2, 0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(validateConformDirection(direction)?.path, String(direction)).toBe('direction')
    }
    expect(validateConformDirection(1)).toBeNull()
    expect(validateConformDirection(-1)).toBeNull()
    for (const maxDistance of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(validateConformMaxDistance(maxDistance)?.path, String(maxDistance)).toBe('maxDistance')
    }
    expect(validateConformMaxDistance(0.001)).toBeNull()
    expect(
      codeOf(() => planConform([v(0, 0, 2)], flatTarget(0), { axis: 'z', direction: 0, maxDistance: 10 })),
    ).toBe('invalid-direction')
    expect(
      codeOf(() => planConform([v(0, 0, 2)], flatTarget(0), { axis: 'z', direction: -1, maxDistance: 0 })),
    ).toBe('invalid-max-distance')
  })

  it('rejects nonfinite source and target points; empty source is a no-op', () => {
    const spec = { axis: 'z' as const, direction: -1, maxDistance: 10 }
    expect(
      codeOf(() => planConform([v(0, 0, Number.NaN)], flatTarget(0), spec)),
    ).toBe('nonfinite-position')
    expect(
      codeOf(() =>
        planConform([v(0, 0, 2)], [tri(v(0, 0, Number.POSITIVE_INFINITY), v(1, 0, 0), v(0, 1, 0))], spec),
      ),
    ).toBe('nonfinite-position')
    const empty: ConformVec3[] = []
    const plan = planConform(empty, flatTarget(0), spec)
    expect(plan.positions).toBe(empty)
    expect(plan.movedIndices).toEqual([])
    expect(plan.hits).toEqual([])
    expect(plan.work).toBe(0)
  })
})

describe('G4 conform normal offset, front-facing and anchor gates', () => {
  /** Flat quad at z = 0 with reversed winding (normal -z, back-facing to a -z ray). */
  function flatTargetReversed(z: number): ConformTriangle[] {
    const a = v(-2, -2, z)
    const b = v(2, -2, z)
    const c = v(2, 2, z)
    const d = v(-2, 2, z)
    return [tri(a, c, b), tri(a, d, c)]
  }

  it('reports hit point and unit normal, and applies a signed normal offset', () => {
    const source = [v(0, 0, 2)]
    const spec = { axis: 'z' as const, direction: -1, maxDistance: 10 }
    const plain = planConform(source, flatTarget(0), spec)
    expect(plain.hits[0].point).toEqual(v(0, 0, 0))
    expect(plain.hits[0].normal).toEqual(v(0, 0, 1))
    expect(plain.positions[0]).toEqual(v(0, 0, 0))

    const outward = planConform(source, flatTarget(0), { ...spec, normalOffset: 0.25 })
    expect(outward.positions[0]).toEqual(v(0, 0, 0.25))
    const inward = planConform(source, flatTarget(0), { ...spec, normalOffset: -0.5 })
    expect(inward.positions[0]).toEqual(v(0, 0, -0.5))

    expect(validateConformNormalOffset(0.25)).toBeNull()
    expect(validateConformNormalOffset(Number.NaN)?.path).toBe('normalOffset')
    expect(
      codeOf(() => planConform(source, flatTarget(0), { ...spec, normalOffset: Number.NaN })),
    ).toBe('invalid-normal-offset')
    expect(triangleNormal(v(0, 0, 0), v(1, 0, 0), v(0, 1, 0))).toEqual(v(0, 0, 1))
    expect(triangleNormal(v(0, 0, 0), v(1, 0, 0), v(2, 0, 0))).toBeNull()
  })

  it('rejects back-facing nearest hits only when frontFacingOnly is set', () => {
    const source = [v(0, 0, 2)]
    const spec = { axis: 'z' as const, direction: -1, maxDistance: 10 }
    const target = flatTargetReversed(0)
    const unguarded = planConform(source, target, spec)
    expect(unguarded.positions[0]).toEqual(v(0, 0, 0))
    expect(unguarded.hits[0].normal).toEqual(v(0, 0, -1))
    expect(
      codeOf(() => planConform(source, target, { ...spec, frontFacingOnly: true })),
    ).toBe('back-facing-hit')
    // The correctly wound target passes the same gate.
    const front = planConform(source, flatTarget(0), { ...spec, frontFacingOnly: true })
    expect(front.positions[0]).toEqual(v(0, 0, 0))
  })

  it('rejects through a nearer back-facing layer even when a farther front hit exists', () => {
    const source = [v(0, 0, 2)]
    const spec = { axis: 'z' as const, direction: -1, maxDistance: 10 }
    // Near layer at z=0 is back-facing (reversed winding, distance 2);
    // far layer at z=-3 is front-facing (distance 5). The gate must
    // reject on the nearer back-facing hit, not tunnel to the far one.
    const mixed = [...flatTargetReversed(0), ...flatTarget(-3)]
    expect(
      codeOf(() => planConform(source, mixed, { ...spec, frontFacingOnly: true })),
    ).toBe('back-facing-hit')
    // Without the gate the nearer layer wins as before.
    const unguarded = planConform(source, mixed, spec)
    expect(unguarded.positions[0]).toEqual(v(0, 0, 0))
    expect(unguarded.hits[0].triangleIndex).toBe(0)
    // Front layer nearer than the back layer: the front hit wins.
    const frontNear = [...flatTarget(0), ...flatTargetReversed(-3)]
    const accepted = planConform(source, frontNear, { ...spec, frontFacingOnly: true })
    expect(accepted.positions[0]).toEqual(v(0, 0, 0))
    expect(accepted.hits[0].triangleIndex).toBe(0)
    // Back-facing layer beyond maxDistance does not block a nearer front hit.
    const limited = planConform(source, frontNear, { ...spec, frontFacingOnly: true, maxDistance: 5 })
    expect(limited.positions[0]).toEqual(v(0, 0, 0))
  })

  it('requires the winning hit to be the saved anchor triangle', () => {
    const source = [v(0, 0, 2)]
    const spec = { axis: 'z' as const, direction: -1, maxDistance: 10 }
    // Far plane first (indices 0-1), near plane second (indices 2-3).
    const targets = [...flatTarget(-3), ...flatTarget(0)]
    const anchored = planConform(source, targets, { ...spec, anchorTriangleIndex: 2 })
    expect(anchored.positions[0]).toEqual(v(0, 0, 0))
    expect(
      codeOf(() => planConform(source, targets, { ...spec, anchorTriangleIndex: 0 })),
    ).toBe('anchor-changed')
    expect(validateConformAnchorTriangleIndex(2)).toBeNull()
    expect(validateConformAnchorTriangleIndex(-1)?.path).toBe('anchorTriangleIndex')
    expect(
      codeOf(() => planConform(source, targets, { ...spec, anchorTriangleIndex: -1 })),
    ).toBe('invalid-anchor-triangle')
  })
})

describe('M07 module hygiene', () => {
  it('imports only the shared M01 copy-on-write pass (no editor/document/DOM coupling)', () => {
    const source = readFileSync(new URL('./conformPart.ts', import.meta.url), 'utf8')
    const imports = [...source.matchAll(/from\s+'([^']+)'/g)].map((m) => m[1])
    expect(imports).toEqual(['./profileTaper'])
  })

  it('positions satisfy the M01 shared pass shape', () => {
    const p: TaperVec3 = v(1, 2, 3)
    expect(p).toEqual({ x: 1, y: 2, z: 3 })
  })
})
