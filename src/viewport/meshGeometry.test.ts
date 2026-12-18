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
  createTubeMesh,
} from '../editor/primitives'
import { setFaceSmoothShading } from '../editor/faceShading'
import {
  applyRenderIndexToGeometry,
  createNodeLocalMatrix,
  createPartWorldMatrix,
  derivePartGeometry,
  isTwoSidedFace,
  materialIndexFor,
  materialIndexStats,
  pickPart,
  resolveBoundMaterialId,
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

describe('derivePartGeometry smooth shading', () => {
  function tubePart(smooth: boolean): PartRecord {
    return createPart({
      id: 'part-tube',
      name: 'Tube',
      mesh: createTubeMesh({
        idPrefix: 'part-tube',
        segments: 32,
        ...(smooth ? { smoothShading: true } : {}),
      }),
    })
  }

  function attributeArray(
    derived: DerivedPartGeometry,
    name: string,
  ): number[] {
    const attribute = derived.geometry.getAttribute(name)
    expect(attribute).toBeDefined()
    return [...attribute.array]
  }

  it('emits corner lighting normals plus a separate geometric normal', () => {
    const derived = derivePartGeometry(tubePart(true))
    const normals = derived.geometry.getAttribute('normal')
    const geometric = derived.geometry.getAttribute('geometricNormal')
    expect(geometric).toBeDefined()
    expect(geometric.count).toBe(normals.count)

    for (const triangle of derived.triangles) {
      for (let corner = 0; corner < 3; corner += 1) {
        const vertex = triangle.triangleIndex * 3 + corner
        const lighting = {
          x: normals.getX(vertex),
          y: normals.getY(vertex),
          z: normals.getZ(vertex),
        }
        const flat = {
          x: geometric.getX(vertex),
          y: geometric.getY(vertex),
          z: geometric.getZ(vertex),
        }
        expectVec3Close(lighting, triangle.cornerNormals[corner])
        expectVec3Close(flat, triangle.geometricNormal)
        // Unit length everywhere, flat or smooth.
        expect(Math.hypot(lighting.x, lighting.y, lighting.z)).toBeCloseTo(1, 5)
      }
    }

    // Outer wall triangle corners differ within a face (smooth), while a
    // rim cap repeats its geometric normal at every corner (flat).
    const wallSpan = derived.faceSpans.find(
      (span) => span.faceId === 'part-tube-face-outer-side-0',
    )!
    expect(wallSpan.smoothShading).toBe(true)
    const wallVertex = wallSpan.start * 3
    const wallNormals = [0, 1, 2].map((corner) => ({
      x: normals.getX(wallVertex + corner),
      y: normals.getY(wallVertex + corner),
      z: normals.getZ(wallVertex + corner),
    }))
    expect(
      wallNormals.some(
        (normal) =>
          Math.abs(normal.x - wallNormals[0].x) > 1e-4 ||
          Math.abs(normal.z - wallNormals[0].z) > 1e-4,
      ),
    ).toBe(true)

    const capSpan = derived.faceSpans.find(
      (span) => span.faceId === 'part-tube-face-top-cap-0',
    )!
    expect(capSpan.smoothShading).toBe(false)
    for (let vertex = capSpan.start * 3; vertex < (capSpan.start + capSpan.count) * 3; vertex += 1) {
      expect(normals.getX(vertex)).toBeCloseTo(geometric.getX(vertex))
      expect(normals.getY(vertex)).toBeCloseTo(1)
      expect(normals.getZ(vertex)).toBeCloseTo(geometric.getZ(vertex))
    }
  })

  it('keeps positions, UVs, order and hits identical across a shading toggle', () => {
    const flatPart = tubePart(false)
    const flat = derivePartGeometry(flatPart)
    const document = createProject({
      id: 'project',
      name: 'Project',
      parts: [flatPart],
    })
    const smoothDocument = setFaceSmoothShading(
      document,
      'part-tube',
      flatPart.mesh.faces.map((face) => face.id),
      true,
    )
    const smoothPart = smoothDocument.parts[0]
    const smooth = derivePartGeometry(smoothPart)

    expect(attributeArray(smooth, 'position')).toEqual(
      attributeArray(flat, 'position'),
    )
    expect(attributeArray(smooth, 'uv')).toEqual(attributeArray(flat, 'uv'))
    expect(smooth.triangles).toHaveLength(flat.triangles.length)
    expect(smooth.triangles.map((t) => [t.faceId, t.cornerIndices])).toEqual(
      flat.triangles.map((t) => [t.faceId, t.cornerIndices]),
    )
    expect(smooth.faceSpans.map((s) => [s.faceId, s.start, s.count])).toEqual(
      flat.faceSpans.map((s) => [s.faceId, s.start, s.count]),
    )
    // Geometric normals do not move with the toggle; lighting normals do.
    expect(attributeArray(smooth, 'geometricNormal')).toEqual(
      attributeArray(flat, 'geometricNormal'),
    )
    expect(attributeArray(smooth, 'normal')).not.toEqual(
      attributeArray(flat, 'normal'),
    )

    const raycast = (geometry: DerivedPartGeometry) =>
      raycastPart(
        geometry,
        new THREE.Matrix4(),
        new THREE.Vector3(5, 0, 0.2),
        new THREE.Vector3(-1, 0, 0),
      )
    const flatHit = raycast(flat)
    const smoothHit = raycast(smooth)
    expect(smoothHit?.faceId).toBe(flatHit?.faceId)
    expect(smoothHit?.triangleIndex).toBe(flatHit?.triangleIndex)
    expect(smoothHit?.localPoint.x).toBeCloseTo(flatHit!.localPoint.x)
  })

  it('splits materials by effective sidedness within one part', () => {
    const source = createTubeMesh({ idPrefix: 'part-tube', segments: 8 })
    const part = createPart({
      id: 'part-tube',
      name: 'Tube',
      mesh: {
        vertices: source.vertices,
        faces: source.faces.map((face) =>
          face.id === 'part-tube-face-outer-side-0'
            ? { ...face, twoSided: true as const }
            : face,
        ),
      },
    })
    const derived = derivePartGeometry(part)
    const twoSidedSpan = derived.faceSpans.find(
      (span) => span.faceId === 'part-tube-face-outer-side-0',
    )!
    const plainSpan = derived.faceSpans.find(
      (span) => span.faceId === 'part-tube-face-outer-side-1',
    )!
    expect(twoSidedSpan.twoSided).toBe(true)
    expect(plainSpan.twoSided).toBe(false)
    expect(twoSidedSpan.materialKey).not.toBe(plainSpan.materialKey)
    expect(twoSidedSpan.materialKey).toContain(':two-sided')
    const info = derived.materials.find(
      (material) => material.key === twoSidedSpan.materialKey,
    )!
    expect(info.twoSided).toBe(true)
    expect(
      derived.materials.find((material) => material.key === plainSpan.materialKey)
        ?.twoSided,
    ).toBe(false)
    expect(
      isTwoSidedFace(
        part.mesh,
        part.mesh.faces.find((face) => face.id === 'part-tube-face-outer-side-0')!,
      ),
    ).toBe(true)

    // The legacy one-face rule still applies without any explicit flag.
    const plane = createPart({
      id: 'part-plane',
      name: 'Plane',
      mesh: createPlaneMesh({ idPrefix: 'part-plane' }),
    })
    const planeDerived = derivePartGeometry(plane)
    expect(planeDerived.faceSpans[0].twoSided).toBe(true)
    expect(planeDerived.materials[0].twoSided).toBe(true)
  })
})

describe('render-only triangle grouping (A3)', () => {
  const colourA = [200, 40, 30, 255] as const
  const colourB = [30, 90, 200, 255] as const

  function colouredBox(
    colours: readonly (readonly [number, number, number, number])[],
  ): PartRecord {
    const box = boxPart('part-grouped')
    return {
      ...box,
      mesh: {
        ...box.mesh,
        faces: box.mesh.faces.map((face, index) => ({
          ...face,
          baseColor: [...(colours[index] ?? colourA)] as [
            number,
            number,
            number,
            number,
          ],
        })),
      },
    }
  }

  function applyAndRaycast(
    derived: DerivedPartGeometry,
    origin: THREE.Vector3,
    direction: THREE.Vector3,
  ) {
    applyRenderIndexToGeometry(derived)
    const object = new THREE.Mesh(derived.geometry)
    object.updateMatrixWorld(true)
    const raycaster = new THREE.Raycaster(origin, direction.clone().normalize())
    return pickPart(raycaster, object, derived)
  }

  it('groups eligible opaque A/B/A triangles with a stable inverse map', () => {
    const part = colouredBox([colourA, colourB, colourA, colourA, colourA, colourA])
    const derived = derivePartGeometry(part)
    const renderIndex = derived.renderIndex
    expect(renderIndex).not.toBeNull()
    expect(derived.renderFallback).toBeNull()
    expect(renderIndex!.index).toBeInstanceOf(Uint16Array)
    expect(renderIndex!.usesUint32).toBe(false)
    expect(derived.geometry.index).toBeNull()
    expect(renderIndex!.ranges).toEqual([
      { start: 0, count: 30, materialIndex: 0 },
      { start: 30, count: 6, materialIndex: 1 },
    ])
    // Canonical order inside each material bucket.
    expect(Array.from(renderIndex!.renderToCanonical)).toEqual([
      0, 1, 4, 5, 6, 7, 8, 9, 10, 11, 2, 3,
    ])
    for (let rendered = 0; rendered < renderIndex!.renderToCanonical.length; rendered += 1) {
      const canonical = renderIndex!.renderToCanonical[rendered]!
      expect(renderIndex!.index[rendered * 3]).toBe(canonical * 3)
      expect(renderIndex!.index[rendered * 3 + 1]).toBe(canonical * 3 + 1)
      expect(renderIndex!.index[rendered * 3 + 2]).toBe(canonical * 3 + 2)
    }
    // Canonical attributes, spans and triangles stay untouched.
    const canonical = derivePartGeometry(part)
    expect(Array.from(derived.geometry.getAttribute('position').array)).toEqual(
      Array.from(canonical.geometry.getAttribute('position').array),
    )
    expect(derived.faceSpans).toEqual(canonical.faceSpans)
    expect(derived.triangles).toEqual(canonical.triangles)

    // A ray onto the B face resolves the canonical triangle/face/UV.
    const canonicalObject = new THREE.Mesh(canonical.geometry)
    canonicalObject.updateMatrixWorld(true)
    const raycaster = new THREE.Raycaster(
      new THREE.Vector3(0, 5, 0),
      new THREE.Vector3(0, -1, 0),
    )
    const expected = pickPart(raycaster, canonicalObject, canonical)
    const grouped = applyAndRaycast(
      derived,
      new THREE.Vector3(0, 5, 0),
      new THREE.Vector3(0, -1, 0),
    )
    expect(grouped).not.toBeNull()
    expect(expected).not.toBeNull()
    expect(grouped!.faceId).toBe(expected!.faceId)
    expect(grouped!.triangleIndex).toBe(expected!.triangleIndex)
    expect(grouped!.faceTriangleIndex).toBe(expected!.faceTriangleIndex)
    expect(grouped!.uv).toEqual(expected!.uv)
    canonical.geometry.dispose()
  })

  it('maps rendered triangle offsets back to canonical seam UVs', () => {
    const source = createBoxMesh({ idPrefix: 'part-uv-aba' })
    const faces = source.faces.map((face, faceIndex) => ({
      ...face,
      baseColor: [...colourA] as [number, number, number, number],
      textureId: faceIndex === 1 || faceIndex === 2 ? 'texture-b' : 'texture-a',
      slot: 0,
      uvs: face.vertexIds.map((_, corner) => ({
        u: (corner + faceIndex * 0.1) / 3,
        v: faceIndex % 2 === 0 ? corner / 3 : 1 - corner / 3,
      })),
    }))
    const part = createPart({
      id: 'part-uv-aba',
      name: 'UV A/B/A',
      mesh: { vertices: source.vertices, faces },
    })
    const canonical = derivePartGeometry(part)
    const grouped = derivePartGeometry(part)
    expect(grouped.renderIndex).not.toBeNull()
    expect(grouped.renderIndex!.ranges).toHaveLength(2)
    applyRenderIndexToGeometry(grouped)
    const canonicalObject = new THREE.Mesh(canonical.geometry)
    const groupedObject = new THREE.Mesh(grouped.geometry)
    canonicalObject.updateMatrixWorld(true)
    groupedObject.updateMatrixWorld(true)
    const raycaster = new THREE.Raycaster()
    for (const triangle of canonical.triangles) {
      const [a, b, c] = triangle.positions
      const centroid = new THREE.Vector3(
        (a.x + b.x + c.x) / 3,
        (a.y + b.y + c.y) / 3,
        (a.z + b.z + c.z) / 3,
      )
      const normal = new THREE.Vector3(
        triangle.geometricNormal.x,
        triangle.geometricNormal.y,
        triangle.geometricNormal.z,
      )
      raycaster.set(centroid.clone().addScaledVector(normal, 4), normal.negate())
      const expected = pickPart(raycaster, canonicalObject, canonical)
      const actual = pickPart(raycaster, groupedObject, grouped)
      expect(actual).not.toBeNull()
      expect(expected).not.toBeNull()
      expect(actual!.faceId).toBe(expected!.faceId)
      expect(actual!.triangleIndex).toBe(expected!.triangleIndex)
      expect(actual!.uv).toEqual(expected!.uv)
      expect(actual!.localPoint.x).toBeCloseTo(expected!.localPoint.x, 6)
    }
    canonical.geometry.dispose()
    grouped.geometry.dispose()
  })

  it('falls back to canonical order for ordering-sensitive surfaces', () => {
    const blended = colouredBox([colourA, colourB, colourA, colourA, colourA, colourA])
    const blendPart: PartRecord = {
      ...blended,
      mesh: {
        ...blended.mesh,
        faces: blended.mesh.faces.map((face, index) =>
          index === 0 ? { ...face, alphaMode: 'BLEND' as const } : face,
        ),
      },
    }
    const blend = derivePartGeometry(blendPart)
    expect(blend.renderIndex).toBeNull()
    expect(blend.renderFallback).toBe('transparent')
    expect(blend.faceSpans.map((span) => span.start)).toEqual([
      0, 2, 4, 6, 8, 10,
    ])

    const maskPart: PartRecord = {
      ...blended,
      mesh: {
        ...blended.mesh,
        faces: blended.mesh.faces.map((face, index) =>
          index === 0 ? { ...face, alphaMode: 'MASK' as const } : face,
        ),
      },
    }
    const mask = derivePartGeometry(maskPart)
    expect(mask.renderIndex).toBeNull()
    expect(mask.renderFallback).toBe('cutout')

    const unlitPart: PartRecord = {
      ...blended,
      mesh: {
        ...blended.mesh,
        faces: blended.mesh.faces.map((face, index) =>
          index === 0 ? { ...face, unlit: true as const } : face,
        ),
      },
    }
    const unlit = derivePartGeometry(unlitPart)
    expect(unlit.renderIndex).toBeNull()
    expect(unlit.renderFallback).toBe('unsupported-material')

    const plane = createPlaneMesh({ idPrefix: 'part-tie' })
    const face = plane.faces[0]!
    const tiePart = createPart({
      id: 'part-tie',
      name: 'Tie',
      mesh: {
        vertices: plane.vertices,
        faces: [
          { ...face, id: 'part-tie-face-a', baseColor: [...colourA] },
          { ...face, id: 'part-tie-face-b', baseColor: [...colourB] },
        ],
      },
    })
    const tie = derivePartGeometry(tiePart)
    expect(tie.renderIndex).toBeNull()
    expect(tie.renderFallback).toBe('coplanar-tie')
    expect(tie.triangles.map((triangle) => triangle.faceId)).toEqual([
      'part-tie-face-a',
      'part-tie-face-a',
      'part-tie-face-b',
      'part-tie-face-b',
    ])
  })

  it('uses the identity path for single-material meshes', () => {
    const single = derivePartGeometry(boxPart('part-single'))
    expect(single.renderIndex).toBeNull()
    expect(single.renderFallback).toBeNull()
    expect(single.geometry.index).toBeNull()
    expect(single.faceSpans).toHaveLength(6)
  })
})

describe('material index (F02)', () => {
  function boundPart(materialId: string): PartRecord {
    const box = createPart({
      id: 'part-index',
      name: 'Indexed',
      mesh: createBoxMesh({ idPrefix: 'part-index' }),
    })
    return {
      ...box,
      mesh: {
        ...box.mesh,
        faces: box.mesh.faces.map((face) => ({ ...face, materialId })),
      },
    }
  }

  it('indexes once per immutable list; first duplicate id wins; dangling falls back', () => {
    const fillers = Array.from({ length: 64 }, (_, index) => ({
      id: `filler-${index}`,
      name: `Filler ${index}`,
      color: [index, 0, 0, 255] as [number, number, number, number],
    }))
    const first = {
      id: 'steel',
      name: 'First',
      color: [255, 0, 0, 255] as [number, number, number, number],
      metallic: 0.25,
      roughness: 0.4,
      emissive: [0.5, 0, 0] as [number, number, number],
      emissiveStrength: 3,
    }
    const second = {
      ...first,
      name: 'Second',
      color: [0, 0, 255, 255] as [number, number, number, number],
      metallic: 0.75,
    }
    const materials = [...fillers, first, second]
    const part = boundPart('steel')

    const builds0 = materialIndexStats.builds
    const info = derivePartGeometry(part, materials).materials[0]!
    expect(materialIndexStats.builds - builds0).toBe(1)
    // Repeated derivation against the same list reuses the index.
    derivePartGeometry(part, materials)
    expect(materialIndexStats.builds - builds0).toBe(1)
    expect(materialIndexFor(materials).get('steel')).toBe(first)
    expect(materialIndexStats.builds - builds0).toBe(1)

    expect(info.baseColor).toEqual([255, 0, 0, 255])
    expect(info.metallic).toBe(0.25)
    expect(info.roughness).toBe(0.4)
    expect(info.emissiveStrength).toBe(3)
    expect(info.materialId).toBe('steel')

    // Dangling binding: matte defaults and face fallback colour.
    const dangling = boundPart('missing')
    const danglingInfo = derivePartGeometry(dangling, materials).materials[0]!
    expect(danglingInfo.materialId).toBeNull()
    expect(danglingInfo.metallic).toBe(0)
    expect(danglingInfo.roughness).toBe(1)
    expect(danglingInfo.emissiveStrength).toBe(1)
    expect(resolveBoundMaterialId(dangling.mesh.faces[0]!, materials)).toBeNull()
    expect(resolveBoundMaterialId(part.mesh.faces[0]!, materials)).toBe('steel')
    expect(resolveBoundMaterialId(part.mesh.faces[0]!, undefined)).toBeNull()
  })
})
