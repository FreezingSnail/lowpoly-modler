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
  createPartWorldMatrix,
  fitPerspectiveDistance,
  leastAlignedCanonicalAxis,
  orbitCameraPosition,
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
