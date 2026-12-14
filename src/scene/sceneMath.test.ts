import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type ProjectDocument,
  type Transform,
  type Vec3,
} from '../editor/document'
import * as meshGeometry from '../viewport/meshGeometry'
import * as partTransform from '../viewport/partTransform'
import {
  bendPointAlongArc,
  createNodeLocalMatrix,
  createNodeWorldMatrix,
  createParentWorldMatrix,
  createParentWorldMatrixCache,
  createPartWorldMatrix,
  createPartWorldMatrixCached,
  fitPerspectiveDistance,
  leastAlignedCanonicalAxis,
  orbitCameraPosition,
  sceneMathStats,
  shortestArcQuaternion,
  worldMatrixToLocalTransform,
} from './sceneMath'

function transformWith(
  overrides: Partial<Transform>,
): Transform {
  return { ...createIdentityTransform(), ...overrides }
}

function expectVec3Close(actual: Vec3, expected: Vec3): void {
  expect(actual.x).toBeCloseTo(expected.x, 10)
  expect(actual.y).toBeCloseTo(expected.y, 10)
  expect(actual.z).toBeCloseTo(expected.z, 10)
}

function expectVectorClose(actual: THREE.Vector3, expected: Vec3): void {
  expectVec3Close({ x: actual.x, y: actual.y, z: actual.z }, expected)
}

function expectMatrixClose(
  actual: THREE.Matrix4,
  expected: THREE.Matrix4,
): void {
  for (let index = 0; index < 16; index += 1) {
    expect(actual.elements[index]).toBeCloseTo(expected.elements[index], 10)
  }
}

function groupedDocument(): ProjectDocument {
  const group = createGroup({
    id: 'group-rig',
    name: 'Rig',
    transform: transformWith({ position: { x: 2, y: -1, z: 0.5 } }),
  })
  const part = createPart({
    id: 'part-button',
    name: 'Button',
    parentGroupId: group.id,
    transform: transformWith({
      position: { x: 1, y: 0.5, z: 0 },
      pivot: { x: 0.25, y: 0.15, z: -0.1 },
    }),
  })
  return createProject({ groups: [group], parts: [part] })
}

describe('sceneMath composition', () => {
  it('composes a node matrix around its saved pivot', () => {
    const part = createPart({
      id: 'part-pivot',
      name: 'Pivot',
      transform: transformWith({
        position: { x: 2, y: 0, z: 0 },
        pivot: { x: 1, y: 0, z: 0 },
      }),
    })

    const origin = new THREE.Vector3(0, 0, 0).applyMatrix4(
      createNodeLocalMatrix(part),
    )
    expect(origin.x).toBeCloseTo(1)
  })

  it('composes the nearest parent first through the ancestor chain', () => {
    const root = createGroup({
      id: 'group-root',
      name: 'Root',
      transform: transformWith({ position: { x: 10, y: 0, z: 0 } }),
    })
    const nested = createGroup({
      id: 'group-nested',
      name: 'Nested',
      parentGroupId: root.id,
      transform: transformWith({ position: { x: 0, y: 3, z: 0 } }),
    })
    const part = createPart({
      id: 'part-child',
      name: 'Child',
      parentGroupId: nested.id,
      transform: transformWith({ position: { x: 1, y: 0, z: 0 } }),
    })
    const document = createProject({
      groups: [root, nested],
      parts: [part],
    })

    const world = createPartWorldMatrix(part, document)
    expectMatrixClose(
      world,
      createParentWorldMatrix(part, document).multiply(
        createNodeLocalMatrix(part),
      ),
    )
    expectVectorClose(
      new THREE.Vector3(0, 0, 0).applyMatrix4(world),
      { x: 11, y: 3, z: 0 },
    )
    expect(createNodeWorldMatrix(part, document).elements).toEqual(
      world.elements,
    )
  })

  it('keeps rest scale for a pose without scale and replaces it with one', () => {
    const part = createPart({
      id: 'part-scaled',
      name: 'Scaled',
      transform: transformWith({ scale: { x: 2, y: 0.5, z: 4 } }),
    })
    const point = new THREE.Vector3(1, 1, 1)
    const restRotation = { x: 0, y: 0, z: 0, w: 1 } as const
    const origin = { x: 0, y: 0, z: 0 }

    expectVectorClose(
      point
        .clone()
        .applyMatrix4(
          createNodeLocalMatrix(part, { position: origin, rotation: restRotation }),
        ),
      { x: 2, y: 0.5, z: 4 },
    )
    expectVectorClose(
      point
        .clone()
        .applyMatrix4(
          createNodeLocalMatrix(part, {
            position: origin,
            rotation: restRotation,
            scale: { x: 0.25, y: 1, z: 2 },
          }),
        ),
      { x: 0.25, y: 1, z: 2 },
    )
  })

  it('terminates on a cyclic parent chain with a finite matrix', () => {
    const a = createGroup({
      id: 'group-a',
      name: 'A',
      parentGroupId: 'group-b',
    })
    const b = createGroup({
      id: 'group-b',
      name: 'B',
      parentGroupId: 'group-a',
    })
    const part = createPart({
      id: 'part-cycle',
      name: 'Cycle',
      parentGroupId: a.id,
    })
    const document = createProject({ groups: [a, b], parts: [part] })

    const world = createPartWorldMatrix(part, document)
    expect(world.elements.every((value) => Number.isFinite(value))).toBe(true)
  })
})

describe('shared ancestor memo (l5j.4)', () => {
  function deepDocument(): ProjectDocument {
    const root = createGroup({
      id: 'memo-root',
      name: 'Root',
      transform: transformWith({
        position: { x: 4, y: -2, z: 1 },
        rotation: { x: 0, y: 0.3, z: 0, w: 0.9539392014169456 },
        scale: { x: 1.5, y: 0.5, z: 2 },
      }),
    })
    const mid = createGroup({
      id: 'memo-mid',
      name: 'Mid',
      parentGroupId: root.id,
      transform: transformWith({
        position: { x: -1, y: 1, z: 2 },
        pivot: { x: 0.5, y: 0, z: -0.25 },
        scale: { x: 2, y: 3, z: 0.25 },
      }),
    })
    const leaf = createGroup({
      id: 'memo-leaf',
      name: 'Leaf',
      parentGroupId: mid.id,
      transform: transformWith({
        position: { x: 0, y: 2, z: -1 },
        rotation: { x: 0, y: 0, z: 0.5, w: 0.8660254037844386 },
        scale: { x: 0.5, y: 1.25, z: 2 },
      }),
    })
    const parts = Array.from({ length: 6 }, (_, index) =>
      createPart({
        id: `memo-part-${index}`,
        name: `Part ${index}`,
        parentGroupId: index % 2 === 0 ? leaf.id : mid.id,
        transform: transformWith({
          position: { x: index, y: index * 0.5, z: 0 },
          pivot: { x: 0.1, y: 0.2, z: 0.3 },
          scale: { x: 1 + index * 0.1, y: 0.75, z: 1 },
        }),
      }),
    )
    return createProject({ id: 'memo-doc', name: 'Memo', groups: [root, mid, leaf], parts })
  }

  function poseMap(): ReadonlyMap<string, { position: Vec3; rotation: { x: number; y: number; z: number; w: number }; scale?: Vec3 }> {
    return new Map([
      [
        'memo-mid',
        {
          position: { x: 3, y: 0.5, z: 0 },
          rotation: { x: 0, y: 0, z: 0, w: 1 },
          scale: { x: 1, y: 2, z: 0.5 },
        },
      ],
      [
        'memo-part-1',
        {
          position: { x: 0, y: 0, z: 4 },
          rotation: { x: 0, y: 0.25, z: 0, w: 0.9682458365518543 },
        },
      ],
    ])
  }

  it('matches the direct walk for nested pivots, non-uniform scales and overrides', () => {
    const document = deepDocument()
    const groupsById = new Map(document.groups.map((group) => [group.id, group]))
    const overrides = poseMap()
    const cache = createParentWorldMatrixCache(groupsById, overrides)
    for (const part of document.parts) {
      expectMatrixClose(
        createPartWorldMatrixCached(part, document, overrides, groupsById, cache),
        createPartWorldMatrix(part, document, overrides, groupsById),
      )
    }
  })

  it('composes each needed group world matrix once per cache', () => {
    const document = deepDocument()
    const groupsById = new Map(document.groups.map((group) => [group.id, group]))
    const overrides = poseMap()
    sceneMathStats.groupWorldCompositions = 0
    const cache = createParentWorldMatrixCache(groupsById, overrides)
    for (const part of document.parts) {
      createPartWorldMatrixCached(part, document, overrides, groupsById, cache)
    }
    // root, mid and leaf only: six parts share three ancestors.
    expect(sceneMathStats.groupWorldCompositions).toBe(3)

    const again = createPartWorldMatrixCached(
      document.parts[0]!,
      document,
      overrides,
      groupsById,
      cache,
    )
    expect(sceneMathStats.groupWorldCompositions).toBe(3)
    expectMatrixClose(
      again,
      createPartWorldMatrix(document.parts[0]!, document, overrides, groupsById),
    )
  })

  it('returns null and falls back for missing ancestors and cycles', () => {
    const orphan = createGroup({
      id: 'memo-orphan',
      name: 'Orphan',
      parentGroupId: 'missing-group',
    })
    const orphanPart = createPart({
      id: 'memo-orphan-part',
      name: 'Orphan part',
      parentGroupId: orphan.id,
      transform: transformWith({ position: { x: 2, y: 0, z: 0 } }),
    })
    const missingDoc = createProject({
      groups: [orphan],
      parts: [orphanPart],
    })
    const missingLookup = new Map(missingDoc.groups.map((group) => [group.id, group]))
    const missingCache = createParentWorldMatrixCache(missingLookup)
    expect(
      missingCache.groupWorldMatrix('memo-orphan')?.elements,
    ).toEqual(createNodeLocalMatrix(orphan).elements)

    const cycleA = createGroup({
      id: 'memo-cycle-a',
      name: 'A',
      parentGroupId: 'memo-cycle-b',
      transform: transformWith({ position: { x: 1, y: 0, z: 0 } }),
    })
    const cycleB = createGroup({
      id: 'memo-cycle-b',
      name: 'B',
      parentGroupId: 'memo-cycle-a',
      transform: transformWith({ position: { x: 0, y: 2, z: 0 } }),
    })
    const cyclePart = createPart({
      id: 'memo-cycle-part',
      name: 'Cycle part',
      parentGroupId: cycleA.id,
    })
    const cycleDoc = createProject({
      groups: [cycleA, cycleB],
      parts: [cyclePart],
    })
    const cycleLookup = new Map(cycleDoc.groups.map((group) => [group.id, group]))
    const cycleCache = createParentWorldMatrixCache(cycleLookup)
    expect(cycleCache.groupWorldMatrix(cycleA.id)).toBeNull()
    expect(cycleCache.groupWorldMatrix(cycleB.id)).toBeNull()
    expectMatrixClose(
      createPartWorldMatrixCached(
        cyclePart,
        cycleDoc,
        undefined,
        cycleLookup,
        cycleCache,
      ),
      createPartWorldMatrix(cyclePart, cycleDoc),
    )
  })
})


describe('sceneMath decomposition', () => {
  it('removes a translated parent group from a moved world handle', () => {
    const document = groupedDocument()
    const part = document.parts[0]
    const targetWorld = new THREE.Matrix4().makeTranslation(5, 1, -0.5)

    const local = worldMatrixToLocalTransform(part, document, targetWorld)

    expectVec3Close(local.position, { x: 3, y: 2, z: -1 })
    expect(local.rotation).toEqual({ x: 0, y: 0, z: 0, w: 1 })
    expect(local.scale).toEqual({ x: 1, y: 1, z: 1 })
  })

  it('round-trips rotation and scale while preserving the saved pivot', () => {
    const document = groupedDocument()
    const part = document.parts[0]
    const targetWorld = new THREE.Matrix4().compose(
      new THREE.Vector3(4, 2, 1),
      new THREE.Quaternion().setFromAxisAngle(
        new THREE.Vector3(0, 1, 0),
        Math.PI / 3,
      ),
      new THREE.Vector3(2, 3, 0.5),
    )

    const local = worldMatrixToLocalTransform(part, document, targetWorld)
    const nextPart = {
      ...part,
      position: local.position,
      rotation: local.rotation,
      scale: local.scale,
    }
    const next = { ...document, parts: [nextPart] }
    const composed = createPartWorldMatrix(nextPart, next).multiply(
      new THREE.Matrix4().makeTranslation(
        nextPart.pivot.x,
        nextPart.pivot.y,
        nextPart.pivot.z,
      ),
    )

    expect(nextPart.pivot).toEqual(part.pivot)
    expectMatrixClose(composed, targetWorld)
  })
})

describe('shortestArcQuaternion (N09)', () => {
  function rotated(q: { x: number; y: number; z: number; w: number }, v: Vec3): Vec3 {
    const result = new THREE.Vector3(v.x, v.y, v.z)
      .applyQuaternion(new THREE.Quaternion(q.x, q.y, q.z, q.w))
    return { x: result.x, y: result.y, z: result.z }
  }

  it('maps parallel inputs to identity and general inputs onto the target', () => {
    expect(shortestArcQuaternion({ x: 0, y: 2, z: 0 }, { x: 0, y: 1, z: 0 }))
      .toEqual({ x: 0, y: 0, z: 0, w: 1 })
    const diagonal = shortestArcQuaternion({ x: 0, y: 1, z: 0 }, { x: 2, y: 2, z: 0 })
    expectVec3Close(rotated(diagonal, { x: 0, y: 1, z: 0 }), {
      x: Math.SQRT1_2,
      y: Math.SQRT1_2,
      z: 0,
    })
  })

  it('antiparallel fallback is deterministic, finite, and uses the least-aligned canonical axis', () => {
    expect(leastAlignedCanonicalAxis({ x: 0, y: 1, z: 0 })).toEqual({ x: 1, y: 0, z: 0 })
    expect(leastAlignedCanonicalAxis({ x: 0.5, y: 0.5, z: Math.SQRT1_2 })).toEqual({ x: 1, y: 0, z: 0 })
    const first = shortestArcQuaternion({ x: 0, y: 1, z: 0 }, { x: 0, y: -2, z: 0 })
    const second = shortestArcQuaternion({ x: 0, y: 1, z: 0 }, { x: 0, y: -2, z: 0 })
    expect(second).toEqual(first)
    for (const value of [first.x, first.y, first.z, first.w]) {
      expect(Number.isFinite(value)).toBe(true)
    }
    expectVec3Close(rotated(first, { x: 0, y: 1, z: 0 }), { x: 0, y: -1, z: 0 })
  })

  it('rejects zero directions', () => {
    expect(() => shortestArcQuaternion({ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }))
      .toThrow(RangeError)
    expect(() => shortestArcQuaternion({ x: 1, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }))
      .toThrow(RangeError)
  })
})

describe('shared camera pose helpers (R05)', () => {
  it('orbit position follows the editor yaw/tilt convention', () => {
    // yaw 0 = camera on +Z from target; negative tilt looks down from above.
    expectVec3Close(
      orbitCameraPosition({
        target: { x: 1, y: 2, z: 3 },
        yawRadians: 0,
        tiltRadians: 0,
        distance: 10,
      }),
      { x: 1, y: 2, z: 13 },
    )
    expectVec3Close(
      orbitCameraPosition({
        target: { x: 0, y: 0, z: 0 },
        yawRadians: Math.PI / 2,
        tiltRadians: 0,
        distance: 10,
      }),
      { x: 10, y: 0, z: 0 },
    )
    const above = orbitCameraPosition({
      target: { x: 0, y: 0, z: 0 },
      yawRadians: 0,
      tiltRadians: -Math.PI / 2,
      distance: 10,
    })
    expect(above.y).toBeCloseTo(10, 9)
  })

  it('fit distance uses the tighter frustum axis (cone fit)', () => {
    // Square aspect: vertical half-angle governs (45° fov -> sin(22.5°)).
    expect(fitPerspectiveDistance(2, 45, 1)).toBeCloseTo(2 / Math.sin(Math.PI / 8), 9)
    // Narrow aspect: horizontal half-angle governs and distance grows.
    const narrow = fitPerspectiveDistance(2, 45, 0.5)
    expect(narrow).toBeGreaterThan(fitPerspectiveDistance(2, 45, 1))
    expect(fitPerspectiveDistance(2, 45, 2)).toBeCloseTo(2 / Math.sin(Math.PI / 8), 9)
  })

  it('bendPointAlongArc preserves arc length from the midpoint', () => {
    const spec = {
      axis: 'x' as const,
      transverseAxis: 'y' as const,
      axialMin: -1,
      axialMax: 1,
      transverseCenter: 0,
      radius: 2 / (Math.PI / 6),
      angleRadians: Math.PI / 6,
    }
    expectVec3Close(
      bendPointAlongArc({ x: 0, y: 0.5, z: 3 }, spec),
      { x: 0, y: 0.5, z: 3 },
    )
    const end = bendPointAlongArc({ x: 1, y: 0.5, z: 0 }, spec)
    expect(end.x).toBeCloseTo((spec.radius + 0.5) * Math.sin(Math.PI / 12), 9)
    expect(end.y).toBeCloseTo(-spec.radius + (spec.radius + 0.5) * Math.cos(Math.PI / 12), 9)
  })
})

describe('sceneMath re-exports', () => {
  it('keeps viewport helpers identical to the shared implementations', () => {
    expect(meshGeometry.createNodeLocalMatrix).toBe(createNodeLocalMatrix)
    expect(meshGeometry.createNodeWorldMatrix).toBe(createNodeWorldMatrix)
    expect(meshGeometry.createParentWorldMatrix).toBe(
      createParentWorldMatrix,
    )
    expect(meshGeometry.createPartWorldMatrix).toBe(createPartWorldMatrix)
    expect(partTransform.worldMatrixToLocalTransform).toBe(
      worldMatrixToLocalTransform,
    )
  })
})
