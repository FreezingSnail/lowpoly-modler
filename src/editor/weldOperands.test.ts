import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type Mesh,
  type PartRecord,
  type ProjectDocument,
  type Quaternion,
  type Transform,
  type Vec3,
} from './document'
import { createBoxMesh } from './primitives'
import { prepareWeldOperands, type WeldPreparationResult } from './weldOperands'
import {
  CAMPER_SADDLE_ID,
  CAMPER_SEAT_BACK_ID,
  CAMPER_SEAT_COLOR,
  CAMPER_TEXTURE_ID,
  createCamperWeldDocument,
} from './weldOperands.fixtures'

type SuccessfulPreparation = Extract<WeldPreparationResult, { ok: true }>

function expectOk(result: WeldPreparationResult): SuccessfulPreparation {
  if (!result.ok) {
    throw new Error(
      `expected weld preparation to succeed, got ${JSON.stringify(result.failures)}`,
    )
  }
  return result
}

function expectFailure(
  result: WeldPreparationResult,
  partId: string | null,
  kind: string,
): void {
  expect(result.ok).toBe(false)
  if (result.ok) return
  expect(result.failures).toContainEqual(
    expect.objectContaining({ partId, kind }),
  )
}

function transformWith(overrides: Partial<Transform>): Transform {
  return { ...createIdentityTransform(), ...overrides }
}

function quat(axis: 'x' | 'y' | 'z', angle: number): Quaternion {
  const vector =
    axis === 'x'
      ? new THREE.Vector3(1, 0, 0)
      : axis === 'y'
        ? new THREE.Vector3(0, 1, 0)
        : new THREE.Vector3(0, 0, 1)
  const rotation = new THREE.Quaternion().setFromAxisAngle(vector, angle)
  return { x: rotation.x, y: rotation.y, z: rotation.z, w: rotation.w }
}

function boxPart(
  id: string,
  transform?: Transform,
  mesh?: Mesh,
  parentGroupId: string | null = null,
): PartRecord {
  return createPart({
    id,
    name: id,
    parentGroupId,
    transform,
    mesh: mesh ?? createBoxMesh({ idPrefix: id, baseColor: [170, 60, 60, 255] }),
  })
}

function operandPoint(
  positions: Float64Array,
  index: number,
): { x: number; y: number; z: number } {
  return {
    x: positions[index * 3],
    y: positions[index * 3 + 1],
    z: positions[index * 3 + 2],
  }
}

function triangleNormal(
  a: Vec3,
  b: Vec3,
  c: Vec3,
): { x: number; y: number; z: number } {
  const ux = b.x - a.x
  const uy = b.y - a.y
  const uz = b.z - a.z
  const vx = c.x - a.x
  const vy = c.y - a.y
  const vz = c.z - a.z
  return {
    x: uy * vz - uz * vy,
    y: uz * vx - ux * vz,
    z: ux * vy - uy * vx,
  }
}

describe('prepareWeldOperands', () => {
  it('prepares the camper pair in destination-local coordinates with stable provenance', () => {
    const document = createCamperWeldDocument()
    const snapshot = JSON.stringify(
      document.parts.map((part) => ({
        id: part.id,
        transform: [part.position, part.rotation, part.scale, part.pivot],
        mesh: part.mesh,
      })),
    )

    const result = expectOk(
      prepareWeldOperands(
        document,
        [CAMPER_SADDLE_ID, CAMPER_SEAT_BACK_ID],
        CAMPER_SADDLE_ID,
      ),
    )

    expect(result.destinationId).toBe(CAMPER_SADDLE_ID)
    expect(result.tolerance).toBeGreaterThan(0)
    expect(result.tolerance).toBeLessThan(1e-4)
    expect(result.operands.map((operand) => operand.partId)).toEqual([
      CAMPER_SADDLE_ID,
      CAMPER_SEAT_BACK_ID,
    ])
    expect(result.sourceTriangles).toHaveLength(24)

    const [saddle, seatBack] = result.operands
    expect(saddle.isDestination).toBe(true)
    expect(seatBack.isDestination).toBe(false)
    expect(saddle.positions).toBeInstanceOf(Float64Array)
    expect(saddle.triangleIndices).toBeInstanceOf(Uint32Array)
    expect(saddle.positions).toHaveLength(8 * 3)
    expect(saddle.triangleIndices).toHaveLength(12 * 3)
    expect(saddle.bounds.min).toEqual({ x: -0.5, y: -0.5, z: -0.5 })
    expect(saddle.bounds.max).toEqual({ x: 0.5, y: 0.5, z: 0.5 })
    expect(saddle.signedVolume).toBeCloseTo(1, 9)

    // Seat back expressed in saddle-local space: x unchanged, Y divided by
    // the saddle's 0.14 scale about its centre at y=1, Z by 0.52 about 0.65.
    expect(seatBack.bounds.min.x).toBeCloseTo(-0.5, 9)
    expect(seatBack.bounds.max.x).toBeCloseTo(0.5, 9)
    expect(seatBack.bounds.min.y).toBeCloseTo((0.975 - 1) / 0.14, 9)
    expect(seatBack.bounds.max.y).toBeCloseTo((1.525 - 1) / 0.14, 9)
    expect(seatBack.bounds.min.z).toBeCloseTo((0.37 - 0.65) / 0.52, 9)
    expect(seatBack.bounds.max.z).toBeCloseTo((0.47 - 0.65) / 0.52, 9)
    expect(seatBack.signedVolume).toBeCloseTo((0.55 / 0.14) * (0.1 / 0.52), 9)

    const partsById = new Map(document.parts.map((part) => [part.id, part]))
    for (const triangle of result.sourceTriangles) {
      const part = partsById.get(triangle.partId)!
      const face = part.mesh.faces.find((candidate) => candidate.id === triangle.faceId)!
      expect(face).toBeDefined()
      expect(triangle.baseColor).toEqual([...face.baseColor])
      expect(triangle.textureId).toBe(face.textureId)
      expect(triangle.slot).toBe(face.slot)
      triangle.cornerIndices.forEach((corner, emitted) => {
        expect(triangle.sourceVertexIds[emitted]).toBe(face.vertexIds[corner])
        if (face.uvs === null) {
          expect(triangle.uvs).toBeNull()
        } else {
          expect(triangle.uvs![emitted]).toEqual(face.uvs[corner])
        }
      })
    }

    const mapped = result.sourceTriangles.filter(
      (triangle) => triangle.textureId === CAMPER_TEXTURE_ID,
    )
    expect(mapped).toHaveLength(2)
    expect(
      mapped.every((triangle) => triangle.partId === CAMPER_SEAT_BACK_ID),
    ).toBe(true)
    const seatTriangles = result.sourceTriangles.filter(
      (triangle) => triangle.partId === CAMPER_SEAT_BACK_ID,
    )
    expect(
      seatTriangles.some((triangle) => triangle.baseColor[0] === CAMPER_SEAT_COLOR[0]),
    ).toBe(true)

    // The global table is the concatenation of the per-operand slices.
    expect(result.sourceTriangles).toEqual([
      ...saddle.sourceTriangles,
      ...seatBack.sourceTriangles,
    ])

    expect(
      JSON.stringify(
        document.parts.map((part) => ({
          id: part.id,
          transform: [part.position, part.rotation, part.scale, part.pivot],
          mesh: part.mesh,
        })),
      ),
    ).toBe(snapshot)
  })

  it('gives a closed mirrored part outward winding with intact corner provenance', () => {
    const destination = boxPart('part-destination')
    const mirrored = boxPart(
      'part-mirrored',
      transformWith({
        position: { x: 3, y: 0, z: 0 },
        scale: { x: -1, y: 1, z: 1 },
      }),
    )
    const document = createProject({
      parts: [destination, mirrored],
    })

    const result = expectOk(
      prepareWeldOperands(
        document,
        [mirrored.id, destination.id],
        destination.id,
      ),
    )
    const operand = result.operands[0]

    expect(operand.partId).toBe(mirrored.id)
    expect(operand.signedVolume).toBeGreaterThan(0)
    expect(operand.signedVolume).toBeCloseTo(1, 9)
    expect(operand.bounds.min.x).toBeCloseTo(2.5, 9)
    expect(operand.bounds.max.x).toBeCloseTo(3.5, 9)

    const center = { x: 3, y: 0, z: 0 }
    for (let triangle = 0; triangle < operand.triangleIndices.length / 3; triangle += 1) {
      const [a, b, c] = [0, 1, 2].map((corner) =>
        operandPoint(
          operand.positions,
          operand.triangleIndices[triangle * 3 + corner],
        ),
      )
      const normal = triangleNormal(a, b, c)
      const centroid = {
        x: (a.x + b.x + c.x) / 3,
        y: (a.y + b.y + c.y) / 3,
        z: (a.z + b.z + c.z) / 3,
      }
      const outward =
        normal.x * (centroid.x - center.x) +
        normal.y * (centroid.y - center.y) +
        normal.z * (centroid.z - center.z)
      expect(outward).toBeGreaterThan(0)
    }

    const part = document.parts.find((candidate) => candidate.id === mirrored.id)!
    for (const triangle of operand.sourceTriangles) {
      const face = part.mesh.faces.find(
        (candidate) => candidate.id === triangle.faceId,
      )!
      triangle.cornerIndices.forEach((corner, emitted) => {
        expect(triangle.sourceVertexIds[emitted]).toBe(face.vertexIds[corner])
      })
      expect(new Set(triangle.sourceVertexIds).size).toBe(3)
    }
  })

  it('expresses nested sibling transforms in the same destination frame', () => {
    const camper = createCamperWeldDocument()
    const group = createGroup({
      id: 'group-camper',
      name: 'Camper',
      transform: transformWith({
        position: { x: 1, y: -2, z: 0.5 },
        rotation: quat('y', Math.PI / 6),
        scale: { x: 1.2, y: 0.9, z: 1.1 },
        pivot: { x: 0.1, y: 0.2, z: -0.1 },
      }),
    })
    const document: ProjectDocument = {
      ...camper,
      groups: [group],
      parts: camper.parts.map((part) => ({
        ...part,
        parentGroupId: group.id,
      })),
    }

    const result = expectOk(
      prepareWeldOperands(
        document,
        [CAMPER_SADDLE_ID, CAMPER_SEAT_BACK_ID],
        CAMPER_SADDLE_ID,
      ),
    )

    const seatBack = result.operands[1]
    expect(seatBack.bounds.min.y).toBeCloseTo((0.975 - 1) / 0.14, 9)
    expect(seatBack.bounds.max.y).toBeCloseTo((1.525 - 1) / 0.14, 9)
    expect(seatBack.bounds.min.z).toBeCloseTo((0.37 - 0.65) / 0.52, 9)
    expect(seatBack.bounds.max.z).toBeCloseTo((0.47 - 0.65) / 0.52, 9)
    expect(seatBack.signedVolume).toBeCloseTo((0.55 / 0.14) * (0.1 / 0.52), 9)
  })

  it('welds coincident per-face vertex splits on a closed shell', () => {
    const sourceMesh = createBoxMesh({ idPrefix: 'part-split' })
    const positions = new Map(
      sourceMesh.vertices.map((vertex) => [vertex.id, vertex.position]),
    )
    const vertices: Mesh['vertices'] = []
    const faces: Mesh['faces'] = []
    sourceMesh.faces.forEach((face, faceIndex) => {
      const vertexIds = face.vertexIds.map((vertexId, corner) => {
        const id = `part-split-vertex-${faceIndex}-${corner}`
        vertices.push({ id, position: { ...positions.get(vertexId)! } })
        return id
      })
      faces.push({ ...face, id: `part-split-face-${faceIndex}`, vertexIds })
    })

    const destination = boxPart('part-destination')
    const source = boxPart(
      'part-split',
      transformWith({ position: { x: 3, y: 0, z: 0 } }),
      { vertices, faces },
    )
    const document = createProject({ parts: [destination, source] })

    const result = expectOk(
      prepareWeldOperands(document, [destination.id, source.id], destination.id),
    )
    const operand = result.operands.find((candidate) => candidate.partId === source.id)!
    expect(operand.positions).toHaveLength(8 * 3)
    expect(operand.triangleIndices).toHaveLength(12 * 3)
    expect(operand.signedVolume).toBeCloseTo(1, 9)
  })

  it('accepts other closed primitives as operands', async () => {
    const { createCylinderMesh, createSphereMesh, createTubeMesh } =
      await import('./primitives')
    const destination = boxPart('part-destination')
    const sphere = createPart({
      id: 'part-sphere',
      name: 'Sphere',
      transform: transformWith({ position: { x: 3, y: 0, z: 0 } }),
      mesh: createSphereMesh({ idPrefix: 'part-sphere' }),
    })
    const tube = createPart({
      id: 'part-tube',
      name: 'Tube',
      transform: transformWith({ position: { x: 6, y: 0, z: 0 } }),
      mesh: createTubeMesh({ idPrefix: 'part-tube' }),
    })
    const cylinder = createPart({
      id: 'part-cylinder',
      name: 'Cylinder',
      transform: transformWith({ position: { x: 9, y: 0, z: 0 } }),
      mesh: createCylinderMesh({ idPrefix: 'part-cylinder' }),
    })
    const document = createProject({
      parts: [destination, sphere, tube, cylinder],
    })

    const result = expectOk(
      prepareWeldOperands(
        document,
        [destination.id, sphere.id, tube.id, cylinder.id],
        destination.id,
      ),
    )
    for (const operand of result.operands) {
      expect(operand.signedVolume).toBeGreaterThan(0)
    }
  })

  it('rejects an open shell and identifies the source part', () => {
    const destination = boxPart('part-destination')
    const openMesh = createBoxMesh({ idPrefix: 'part-open' })
    openMesh.faces.pop()
    const source = boxPart('part-open', undefined, openMesh)
    const document = createProject({ parts: [destination, source] })

    const result = prepareWeldOperands(
      document,
      [destination.id, source.id],
      destination.id,
    )
    expectFailure(result, source.id, 'open-shell')
  })

  it('rejects a non-manifold edge from a duplicated face', () => {
    const destination = boxPart('part-destination')
    const mesh = createBoxMesh({ idPrefix: 'part-duplicated' })
    mesh.faces.push({ ...mesh.faces[0], id: 'part-duplicated-face-copy' })
    const source = boxPart('part-duplicated', undefined, mesh)
    const document = createProject({ parts: [destination, source] })

    const result = prepareWeldOperands(
      document,
      [destination.id, source.id],
      destination.id,
    )
    expectFailure(result, source.id, 'non-manifold')
  })

  it('rejects a part holding two disconnected shells', () => {
    const first = createBoxMesh({ idPrefix: 'part-double-a' })
    const second = createBoxMesh({ idPrefix: 'part-double-b' })
    for (const vertex of second.vertices) {
      vertex.position = { ...vertex.position, x: vertex.position.x + 3 }
    }
    const destination = boxPart('part-destination')
    const source = boxPart('part-double', undefined, {
      vertices: [...first.vertices, ...second.vertices],
      faces: [...first.faces, ...second.faces],
    })
    const document = createProject({ parts: [destination, source] })

    const result = prepareWeldOperands(
      document,
      [destination.id, source.id],
      destination.id,
    )
    expectFailure(result, source.id, 'disconnected-shell')
  })

  it('rejects a self-intersecting shell', () => {
    const destination = boxPart('part-destination')
    // Box authored as 12 triangles with one corner pushed through the
    // bottom: topology stays closed and consistently wound, but the front
    // triangles fold over each other and the top triangles pierce the
    // bottom. Authored triangles keep the fixture independent of how the
    // editor triangulates a bowtie quad.
    const quadMesh = createBoxMesh({ idPrefix: 'part-spiked' })
    const faces: Mesh['faces'] = quadMesh.faces.flatMap((face) => {
      const [a, b, c, d] = face.vertexIds
      return [
        {
          ...face,
          id: `${face.id}-a`,
          vertexIds: [a, b, c],
        },
        {
          ...face,
          id: `${face.id}-b`,
          vertexIds: [a, c, d],
        },
      ]
    })
    const spike = quadMesh.vertices.find(
      (vertex) => vertex.id === 'part-spiked-vertex-6',
    )!
    spike.position = { x: 0.5, y: -1, z: 0.5 }
    const source = boxPart('part-spiked', undefined, {
      vertices: quadMesh.vertices,
      faces,
    })
    const document = createProject({ parts: [destination, source] })

    const result = prepareWeldOperands(
      document,
      [destination.id, source.id],
      destination.id,
    )
    expectFailure(result, source.id, 'self-intersecting')
  })

  it('rejects singular source and destination transforms', () => {
    const destination = boxPart('part-destination')
    const singularSource = boxPart(
      'part-singular-source',
      transformWith({ scale: { x: 0, y: 1, z: 1 } }),
    )
    const document = createProject({
      parts: [destination, singularSource],
    })
    expectFailure(
      prepareWeldOperands(
        document,
        [destination.id, singularSource.id],
        destination.id,
      ),
      singularSource.id,
      'singular-transform',
    )

    const singularDestination = boxPart(
      'part-singular-destination',
      transformWith({ scale: { x: 1, y: 0, z: 1 } }),
    )
    const other = boxPart('part-other')
    const secondDocument = createProject({
      parts: [singularDestination, other],
    })
    expectFailure(
      prepareWeldOperands(
        secondDocument,
        [singularDestination.id, other.id],
        singularDestination.id,
      ),
      singularDestination.id,
      'singular-transform',
    )
  })

  it('rejects unusable geometry with the offending face', () => {
    const destination = boxPart('part-destination')
    const mesh = createBoxMesh({ idPrefix: 'part-broken' })
    mesh.faces[0] = {
      ...mesh.faces[0],
      vertexIds: ['vertex-missing', ...mesh.faces[0].vertexIds.slice(1)],
    }
    const source = boxPart('part-broken', undefined, mesh)
    const document = createProject({ parts: [destination, source] })

    const result = prepareWeldOperands(
      document,
      [destination.id, source.id],
      destination.id,
    )
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.failures).toContainEqual(
        expect.objectContaining({
          partId: source.id,
          kind: 'invalid-geometry',
          faceId: mesh.faces[0].id,
        }),
      )
    }
  })

  it('rejects invalid selections without producing operands', () => {
    const destination = boxPart('part-destination')
    const source = boxPart('part-source')
    const bystander = boxPart('part-bystander')
    const document = createProject({
      parts: [destination, source, bystander],
    })

    expectFailure(
      prepareWeldOperands(document, [destination.id], destination.id),
      null,
      'invalid-selection',
    )
    expectFailure(
      prepareWeldOperands(
        document,
        [destination.id, destination.id],
        destination.id,
      ),
      destination.id,
      'invalid-selection',
    )
    expectFailure(
      prepareWeldOperands(
        document,
        [destination.id, 'part-missing'],
        destination.id,
      ),
      'part-missing',
      'unknown-part',
    )
    expectFailure(
      prepareWeldOperands(
        document,
        [destination.id, source.id],
        bystander.id,
      ),
      bystander.id,
      'invalid-selection',
    )
  })
})
