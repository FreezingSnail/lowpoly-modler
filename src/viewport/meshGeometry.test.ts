import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type MappedFace,
  type PartRecord,
  type Quaternion,
  type Transform,
  type Vec3,
} from '../editor/document'
import {
  createBoxMesh,
  createCylinderMesh,
  createPlaneMesh,
} from '../editor/primitives'
import {
  createNodeLocalMatrix,
  createPartWorldMatrix,
  derivePartGeometry,
  pickPart,
  type DerivedPartGeometry,
} from './meshGeometry'

function expectVec3Close(actual: Vec3, expected: Vec3, digits = 6): void {
  expect(actual.x).toBeCloseTo(expected.x, digits)
  expect(actual.y).toBeCloseTo(expected.y, digits)
  expect(actual.z).toBeCloseTo(expected.z, digits)
}

function rotateY(angle: number): Quaternion {
  const quaternion = new THREE.Quaternion().setFromAxisAngle(
    new THREE.Vector3(0, 1, 0),
    angle,
  )
  return { x: quaternion.x, y: quaternion.y, z: quaternion.z, w: quaternion.w }
}

function boxPart(id = 'part-box'): PartRecord {
  return createPart({
    id,
    name: 'Box',
    mesh: createBoxMesh({ idPrefix: id }),
  })
}

function mappedPlanePart(): PartRecord {
  const source = createPlaneMesh({ idPrefix: 'part-uv' })
  const face = source.faces[0]

  const mappedFace: MappedFace = {
    id: face.id,
    vertexIds: [...face.vertexIds],
    baseColor: face.baseColor,
    textureId: 'texture-uv',
    slot: 0,
    // Deliberately asymmetric so swapped u/v or a lost v-flip fails.
    uvs: [
      { u: 0.05, v: 0.45 },
      { u: 0.9, v: 0.1 },
      { u: 0.65, v: 0.95 },
      { u: 0.2, v: 0.3 },
    ],
  }

  return createPart({
    id: 'part-uv',
    name: 'UV plane',
    mesh: { vertices: source.vertices, faces: [mappedFace] },
  })
}

function raycastPart(
  derived: DerivedPartGeometry,
  matrix: THREE.Matrix4,
  origin: THREE.Vector3,
  direction: THREE.Vector3,
) {
  const object = new THREE.Mesh(derived.geometry)
  object.matrixAutoUpdate = false
  object.matrix.copy(matrix)
  object.updateMatrixWorld(true)

  const raycaster = new THREE.Raycaster()
  raycaster.set(origin, direction.clone().normalize())
  return pickPart(raycaster, object, derived)
}

describe('derivePartGeometry', () => {
  it('fans a box quad into two triangles that resolve to the same face', () => {
    const part = boxPart()
    const derived = derivePartGeometry(part)
    const identity = new THREE.Matrix4()

    const frontHits = [
      { x: 0.25, y: -0.25 },
      { x: -0.25, y: 0.25 },
    ].map(({ x, y }) =>
      raycastPart(
        derived,
        identity,
        new THREE.Vector3(x, y, 5),
        new THREE.Vector3(0, 0, -1),
      ),
    )

    for (const hit of frontHits) {
      expect(hit).not.toBeNull()
    }

    const [first, second] = frontHits
    expect(first).not.toBeNull()
    expect(second).not.toBeNull()
    expect(first!.partId).toBe('part-box')
    expect(second!.partId).toBe('part-box')
    expect(first!.faceId).toBe('part-box-face-front')
    expect(second!.faceId).toBe('part-box-face-front')
    expect(first!.triangleIndex).not.toBe(second!.triangleIndex)
    expect(first!.uv).toBeNull()

    const frontSpan = derived.faceSpans.find(
      (span) => span.faceId === 'part-box-face-front',
    )
    expect(frontSpan).toEqual(
      expect.objectContaining({ start: expect.any(Number), count: 2 }),
    )
  })

  it('composes local transforms around the saved pivot and parent groups', () => {
    const transform: Transform = {
      ...createIdentityTransform(),
      position: { x: 2, y: 0, z: 0 },
      pivot: { x: 1, y: 0, z: 0 },
    }
    const part = createPart({
      id: 'part-pivot',
      name: 'Pivot',
      transform,
    })

    const localOrigin = new THREE.Vector3(0, 0, 0).applyMatrix4(
      createNodeLocalMatrix(part),
    )
    expect(localOrigin.x).toBeCloseTo(1)
    expect(localOrigin.y).toBeCloseTo(0)
    expect(localOrigin.z).toBeCloseTo(0)

    const group = createGroup({
      id: 'group-parent',
      name: 'Parent',
      transform: {
        ...createIdentityTransform(),
        position: { x: 10, y: 0, z: 0 },
      },
    })
    const groupedPart = createPart({
      id: 'part-child',
      name: 'Child',
      parentGroupId: group.id,
      transform,
    })
    const document = createProject({
      groups: [group],
      parts: [groupedPart],
    })

    const worldOrigin = new THREE.Vector3(0, 0, 0).applyMatrix4(
      createPartWorldMatrix(groupedPart, document),
    )
    expect(worldOrigin.x).toBeCloseTo(11)
  })

  it('applies the same sampled parent override to a child world matrix', () => {
    const group = createGroup({
      id: 'group-parent',
      name: 'Parent',
      transform: {
        ...createIdentityTransform(),
        position: { x: 10, y: 0, z: 0 },
      },
    })
    const part = createPart({
      id: 'part-child',
      name: 'Child',
      parentGroupId: group.id,
      transform: {
        ...createIdentityTransform(),
        position: { x: 1, y: 0, z: 0 },
      },
    })
    const document = createProject({
      groups: [group],
      parts: [part],
    })
    const overrides = new Map([
      [
        group.id,
        {
          position: { x: 0, y: 5, z: 0 },
          rotation: { x: 0, y: 0, z: 0, w: 1 },
        },
      ],
    ])

    const posed = createPartWorldMatrix(part, document, overrides)
    const origin = new THREE.Vector3(0, 0, 0).applyMatrix4(posed)

    expect(origin.x).toBeCloseTo(1)
    expect(origin.y).toBeCloseTo(5)
    expect(createPartWorldMatrix(part, document).elements[13]).toBeCloseTo(0)
  })

  it('replaces rest scale with a sampled pose scale and keeps rest scale when absent', () => {
    const part = createPart({
      id: 'part-scaled',
      name: 'Scaled',
      transform: {
        ...createIdentityTransform(),
        scale: { x: 2, y: 0.5, z: 4 },
      },
    })
    const point = new THREE.Vector3(1, 1, 1)

    const rest = point.clone().applyMatrix4(createNodeLocalMatrix(part))
    expectVec3Close(rest, { x: 2, y: 0.5, z: 4 })

    const posed = point.clone().applyMatrix4(
      createNodeLocalMatrix(part, {
        position: { x: 0, y: 0, z: 0 },
        rotation: { x: 0, y: 0, z: 0, w: 1 },
        scale: { x: 0.25, y: 1, z: 2 },
      }),
    )
    expectVec3Close(posed, { x: 0.25, y: 1, z: 2 })

    const rotationOnly = point.clone().applyMatrix4(
      createNodeLocalMatrix(part, {
        position: { x: 0, y: 0, z: 0 },
        rotation: { x: 0, y: 0, z: 0, w: 1 },
      }),
    )
    expectVec3Close(rotationOnly, { x: 2, y: 0.5, z: 4 })
  })

  it('raycasts a transformed and pivoted part back to its local face', () => {
    const transform: Transform = {
      position: { x: 1.5, y: 2, z: -0.75 },
      rotation: rotateY(Math.PI / 6),
      scale: { x: 2, y: 0.5, z: 1.5 },
      pivot: { x: 0.25, y: 0.1, z: -0.2 },
    }
    const part = createPart({
      id: 'part-moved',
      name: 'Moved box',
      transform,
      mesh: createBoxMesh({ idPrefix: 'part-moved' }),
    })
    const document = createProject({ parts: [part] })
    const matrix = createPartWorldMatrix(part, document)
    const derived = derivePartGeometry(part)

    const localPoint = new THREE.Vector3(0.1, 0.2, 0.5)
    const worldPoint = localPoint.clone().applyMatrix4(matrix)
    const normalMatrix = new THREE.Matrix3().getNormalMatrix(matrix)
    const worldNormal = new THREE.Vector3(0, 0, 1)
      .applyMatrix3(normalMatrix)
      .normalize()

    const hit = raycastPart(
      derived,
      matrix,
      worldPoint.clone().addScaledVector(worldNormal, 5),
      worldNormal.clone().negate(),
    )

    expect(hit).not.toBeNull()
    expect(hit!.partId).toBe('part-moved')
    expect(hit!.faceId).toBe('part-moved-face-front')
    expectVec3Close(hit!.point, {
      x: worldPoint.x,
      y: worldPoint.y,
      z: worldPoint.z,
    })
    expectVec3Close(hit!.localPoint, {
      x: localPoint.x,
      y: localPoint.y,
      z: localPoint.z,
    })
    expect(hit!.uv).toBeNull()
  })

  it('interpolates asymmetric image UVs without swapping or flipping', () => {
    const part = mappedPlanePart()
    const derived = derivePartGeometry(part)

    // Local point (0, 0, 0.2) lies in fan triangle [0, 1, 2].
    const hit = raycastPart(
      derived,
      new THREE.Matrix4(),
      new THREE.Vector3(0, 5, 0.2),
      new THREE.Vector3(0, -1, 0),
    )

    expect(hit).not.toBeNull()
    expect(hit!.faceId).toBe('part-uv-face-top')
    expect(hit!.faceTriangleIndex).toBe(0)
    expect(hit!.uv).not.toBeNull()
    expect(hit!.uv!.u).toBeCloseTo(0.4)
    expect(hit!.uv!.v).toBeCloseTo(0.53)

    const uv = derived.geometry.getAttribute('uv')
    expect(uv.getX(0)).toBeCloseTo(0.05)
    expect(uv.getY(0)).toBeCloseTo(0.55)
    expect(uv.getX(1)).toBeCloseTo(0.9)
    expect(uv.getY(1)).toBeCloseTo(0.9)
    expect(uv.getX(2)).toBeCloseTo(0.65)
    expect(uv.getY(2)).toBeCloseTo(0.05)
  })

  it('renders outward-facing cylinder caps and picks the top cap', () => {
    const part = createPart({
      id: 'part-cylinder',
      name: 'Cylinder',
      mesh: createCylinderMesh({ idPrefix: 'part-cylinder' }),
    })
    const derived = derivePartGeometry(part)
    const top = derived.faceSpans.find((span) =>
      span.faceId.endsWith('-face-top-cap'),
    )
    const bottom = derived.faceSpans.find((span) =>
      span.faceId.endsWith('-face-bottom-cap'),
    )

    expect(top?.count).toBe(6)
    expect(bottom?.count).toBe(6)

    const normals = derived.geometry.getAttribute('normal')
    for (const span of [top!, bottom!]) {
      const expectedSign = span === top ? 1 : -1
      for (let triangle = span.start; triangle < span.start + span.count; triangle += 1) {
        const vertex = triangle * 3
        for (let corner = 0; corner < 3; corner += 1) {
          expect(normals.getY(vertex + corner) * expectedSign).toBeGreaterThan(
            0.99,
          )
        }
      }
    }

    const hit = raycastPart(
      derived,
      new THREE.Matrix4(),
      new THREE.Vector3(0, 5, 0),
      new THREE.Vector3(0, -1, 0),
    )
    expect(hit).not.toBeNull()
    expect(hit!.faceId).toBe('part-cylinder-face-top-cap')
    expect(hit!.localPoint.y).toBeCloseTo(0.5)
  })
})
