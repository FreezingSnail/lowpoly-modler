import { describe, expect, it } from 'vitest'
import {
  assertValidProjectDocument,
  createPart,
  createProject,
  type Face,
  type MappedFace,
  type PartRecord,
  type ProjectDocument,
  type TextureRecord,
  type Uv,
  type Vec3,
} from './document'
import { pullFace } from './pullFace'
import { createBoxMesh, createCylinderMesh } from './primitives'
import { EditorSession } from './session'

function mappedFace(
  source: Face,
  textureId: string,
  uvs: Uv[],
): MappedFace {
  return {
    id: source.id,
    vertexIds: [...source.vertexIds],
    baseColor: source.baseColor,
    textureId,
    slot: 0,
    uvs,
  }
}

function boxUvs(): Uv[] {
  return [
    { u: 0, v: 0 },
    { u: 1, v: 0 },
    { u: 1, v: 1 },
    { u: 0, v: 1 },
  ]
}

function cylinderUvs(count: number): Uv[] {
  return Array.from({ length: count }, (_, index) => ({
    u: index / count,
    v: 0,
  }))
}

function mappedBoxPart(id: string, textureId: string): PartRecord {
  const mesh = createBoxMesh({ idPrefix: id })
  const top = mesh.faces.find((face) => face.id === `${id}-face-top`)!
  return createPart({
    id,
    name: id,
    mesh: {
      vertices: mesh.vertices,
      faces: mesh.faces.map((face) =>
        face.id === top.id ? mappedFace(face, textureId, boxUvs()) : face,
      ),
    },
  })
}

function mappedCylinderPart(id: string, textureId: string): PartRecord {
  const mesh = createCylinderMesh({ idPrefix: id })
  const cap = mesh.faces.find((face) => face.id === `${id}-face-top-cap`)!
  return createPart({
    id,
    name: id,
    mesh: {
      vertices: mesh.vertices,
      faces: mesh.faces.map((face) =>
        face.id === cap.id
          ? mappedFace(face, textureId, cylinderUvs(face.vertexIds.length))
          : face,
      ),
    },
  })
}

function textureRecord(id: string, ownerPartId: string): TextureRecord {
  return {
    id,
    ownerPartId,
    width: 2,
    height: 2,
    pixels: Uint8Array.of(
      255, 255, 255, 255,
      255, 0, 0, 255,
      0, 255, 0, 255,
      0, 0, 255, 255,
    ),
  }
}

function createMappedDocument(): ProjectDocument {
  const box = mappedBoxPart('box', 'texture-shared')
  const cylinder = mappedCylinderPart('cylinder', 'texture-shared')
  return createProject({
    id: 'project-pull',
    name: 'Face pulls',
    parts: [box, cylinder],
    textures: [textureRecord('texture-shared', box.id)],
  })
}

function findPart(document: ProjectDocument, partId: string): PartRecord {
  const part = document.parts.find((candidate) => candidate.id === partId)
  if (part === undefined) {
    throw new Error(`missing part ${partId}`)
  }
  return part
}

function findFace(part: PartRecord, faceId: string): Face {
  const face = part.mesh.faces.find((candidate) => candidate.id === faceId)
  if (face === undefined) {
    throw new Error(`missing face ${faceId}`)
  }
  return face
}

function positionMap(part: PartRecord): Map<string, Vec3> {
  return new Map(
    part.mesh.vertices.map((vertex) => [vertex.id, vertex.position]),
  )
}

function subtract(left: Vec3, right: Vec3): Vec3 {
  return {
    x: left.x - right.x,
    y: left.y - right.y,
    z: left.z - right.z,
  }
}

function cross(left: Vec3, right: Vec3): Vec3 {
  return {
    x: left.y * right.z - left.z * right.y,
    y: left.z * right.x - left.x * right.z,
    z: left.x * right.y - left.y * right.x,
  }
}

/** Normal of a planar quad from its first three corners. */
function quadNormal(part: PartRecord, face: Face): Vec3 {
  const positions = positionMap(part)
  const [first, second, third] = face.vertexIds.map((id) => positions.get(id)!)
  return cross(subtract(second, first), subtract(third, first))
}

function centroid(part: PartRecord, face: Face): Vec3 {
  const positions = positionMap(part)
  return face.vertexIds.reduce<Vec3>(
    (sum, vertexId) => {
      const position = positions.get(vertexId)!
      return {
        x: sum.x + position.x / face.vertexIds.length,
        y: sum.y + position.y / face.vertexIds.length,
        z: sum.z + position.z / face.vertexIds.length,
      }
    },
    { x: 0, y: 0, z: 0 },
  )
}

describe('pullFace', () => {
  it('pulls a box top face and retains cap identity, colour and UVs', () => {
    const start = createMappedDocument()
    const beforeBox = findPart(start, 'box')
    const beforeCylinder = findPart(start, 'cylinder')
    const beforeTop = findFace(beforeBox, 'box-face-top')
    const beforeVertices = positionMap(beforeBox)

    const result = pullFace(start, 'box', 'box-face-top', 0.5)

    assertValidProjectDocument(result.document)
    const box = findPart(result.document, 'box')
    const cylinder = findPart(result.document, 'cylinder')

    // The pull adds one cap vertex per corner and one side quad per edge.
    expect(box.mesh.vertices.length).toBe(beforeBox.mesh.vertices.length + 4)
    expect(box.mesh.faces.length).toBe(beforeBox.mesh.faces.length + 4)
    expect(result.capFaceId).toBe('box-face-top')
    expect(result.capVertexIds).toHaveLength(4)
    expect(result.sideFaceIds).toHaveLength(4)

    const cap = findFace(box, 'box-face-top')
    expect(cap.vertexIds).toEqual(result.capVertexIds)
    expect(cap.textureId).toBe('texture-shared')
    expect(cap.textureId === null ? null : cap.uvs).toBe(
      beforeTop.textureId === null ? null : beforeTop.uvs,
    )
    expect(cap.baseColor).toBe(beforeTop.baseColor)

    // The cap moved straight up by the requested distance; its X/Z and own
    // corner order are unchanged.
    const capCentroid = centroid(box, cap)
    expect(capCentroid.y).toBeCloseTo(1, 10)
    expect(capCentroid.x).toBeCloseTo(0, 10)
    expect(capCentroid.z).toBeCloseTo(0, 10)

    const afterVertices = positionMap(box)
    result.capVertexIds.forEach((vertexId, index) => {
      const before = beforeVertices.get(beforeTop.vertexIds[index])!
      expect(afterVertices.get(vertexId)).toEqual({
        x: before.x,
        y: before.y + 0.5,
        z: before.z,
      })
    })

    // Neighbouring faces keep their exact records and old corner vertices.
    for (const faceId of [
      'box-face-bottom',
      'box-face-front',
      'box-face-back',
      'box-face-right',
      'box-face-left',
    ]) {
      expect(findFace(box, faceId)).toBe(findFace(beforeBox, faceId))
    }
    for (const vertexId of beforeTop.vertexIds) {
      expect(afterVertices.has(vertexId)).toBe(true)
    }

    // Every side is an untextured quad joining one old edge to one new edge.
    const oldEdge = (face: Face): string[] => face.vertexIds.slice(0, 2)
    const newEdge = (face: Face): string[] =>
      face.vertexIds.slice(2).reverse()
    result.sideFaceIds.forEach((sideFaceId, index) => {
      const side = findFace(box, sideFaceId)
      expect(side.vertexIds).toHaveLength(4)
      expect(side.textureId).toBe(null)
      expect(side.slot).toBe(null)
      expect(side.uvs).toBe(null)
      expect(oldEdge(side)).toEqual([
        beforeTop.vertexIds[index],
        beforeTop.vertexIds[(index + 1) % 4],
      ])
      expect(newEdge(side)).toEqual([
        result.capVertexIds[index],
        result.capVertexIds[(index + 1) % 4],
      ])

      // Side normals are horizontal and point away from the pull axis.
      const normal = quadNormal(box, side)
      const center = centroid(box, side)
      expect(normal.y).toBeCloseTo(0, 10)
      expect(normal.x * center.x + normal.z * center.z).toBeGreaterThan(0)
    })

    // Untouched part and shared texture bytes keep their identity.
    expect(cylinder).toBe(beforeCylinder)
    expect(result.document.textures).toBe(start.textures)
    expect(result.document.textures[0].pixels).toBe(
      start.textures[0].pixels,
    )
  })

  it('pulls an eight-corner cylinder cap and keeps the opposite cap intact', () => {
    const start = createMappedDocument()
    const beforeCylinder = findPart(start, 'cylinder')
    const beforeCap = findFace(beforeCylinder, 'cylinder-face-top-cap')
    const beforeBottom = findFace(beforeCylinder, 'cylinder-face-bottom-cap')
    const beforeVertices = positionMap(beforeCylinder)
    const beforeSideFaces = beforeCylinder.mesh.faces.filter((face) =>
      face.id.startsWith('cylinder-face-side-'),
    )

    const result = pullFace(
      start,
      'cylinder',
      'cylinder-face-top-cap',
      0.25,
    )

    assertValidProjectDocument(result.document)
    const cylinder = findPart(result.document, 'cylinder')

    expect(cylinder.mesh.vertices.length).toBe(
      beforeCylinder.mesh.vertices.length + 8,
    )
    expect(cylinder.mesh.faces.length).toBe(
      beforeCylinder.mesh.faces.length + 8,
    )
    expect(result.capVertexIds).toHaveLength(8)
    expect(result.sideFaceIds).toHaveLength(8)

    const cap = findFace(cylinder, 'cylinder-face-top-cap')
    expect(cap.vertexIds).toEqual(result.capVertexIds)
    expect(cap.textureId === null ? null : cap.uvs).toBe(
      beforeCap.textureId === null ? null : beforeCap.uvs,
    )

    const capCentroid = centroid(cylinder, cap)
    expect(capCentroid.y).toBeCloseTo(0.75, 10)

    // The bottom cap and the original ring of side faces are untouched.
    expect(findFace(cylinder, 'cylinder-face-bottom-cap')).toBe(beforeBottom)
    for (const side of beforeSideFaces) {
      expect(findFace(cylinder, side.id)).toBe(side)
    }

    const afterVertices = positionMap(cylinder)
    result.capVertexIds.forEach((vertexId, index) => {
      const before = beforeVertices.get(beforeCap.vertexIds[index])!
      expect(afterVertices.get(vertexId)).toEqual({
        x: before.x,
        y: before.y + 0.25,
        z: before.z,
      })
    })

    for (const sideFaceId of result.sideFaceIds) {
      const side = findFace(cylinder, sideFaceId)
      const normal = quadNormal(cylinder, side)
      const center = centroid(cylinder, side)
      // Cylinder sides face radially outward from the Y axis.
      expect(normal.x * center.x + normal.z * center.z).toBeGreaterThan(0)
      expect(normal.y).toBeCloseTo(0, 10)
    }
  })

  it('applies and undoes as one session step', () => {
    const start = createMappedDocument()
    const session = new EditorSession(start)

    const changed = session.apply(
      (document) =>
        pullFace(document, 'box', 'box-face-top', 0.5).document,
    )

    expect(changed).toBe(true)
    expect(session.canUndo).toBe(true)
    expect(findPart(session.document, 'box').mesh.vertices.length).toBe(12)

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
  })

  it('keeps generated ids unique across repeated pulls', () => {
    const start = createMappedDocument()
    const first = pullFace(start, 'box', 'box-face-top', 0.5)
    const second = pullFace(
      first.document,
      'box',
      'box-face-top',
      0.5,
    )

    assertValidProjectDocument(second.document)
    const box = findPart(second.document, 'box')
    const faceIds = box.mesh.faces.map((face) => face.id)
    const vertexIds = box.mesh.vertices.map((vertex) => vertex.id)
    expect(new Set(faceIds).size).toBe(faceIds.length)
    expect(new Set(vertexIds).size).toBe(vertexIds.length)
    expect(second.sideFaceIds).not.toEqual(first.sideFaceIds)
    expect(second.capVertexIds).not.toEqual(first.capVertexIds)
  })
})

describe('invalid face pulls', () => {
  it('rejects zero, negative and non-finite distances', () => {
    const start = createMappedDocument()

    expect(() => pullFace(start, 'box', 'box-face-top', 0)).toThrow(
      'greater than zero',
    )
    expect(() => pullFace(start, 'box', 'box-face-top', -0.5)).toThrow(
      'greater than zero',
    )
    expect(() => pullFace(start, 'box', 'box-face-top', Number.NaN)).toThrow(
      'finite number',
    )
    expect(() =>
      pullFace(start, 'box', 'box-face-top', Number.POSITIVE_INFINITY),
    ).toThrow('finite number')
  })

  it('rejects unknown parts, faces and corner vertices', () => {
    const start = createMappedDocument()

    expect(() => pullFace(start, 'missing', 'box-face-top', 0.5)).toThrow(
      'unknown part',
    )
    expect(() => pullFace(start, 'box', 'missing-face', 0.5)).toThrow(
      'unknown face',
    )

    const broken = createPart({
      id: 'broken',
      name: 'Broken',
      mesh: {
        vertices: [
          { id: 'broken-a', position: { x: 0, y: 0, z: 0 } },
          { id: 'broken-b', position: { x: 1, y: 0, z: 0 } },
          { id: 'broken-c', position: { x: 1, y: 1, z: 0 } },
        ],
        faces: [
          {
            id: 'broken-face',
            vertexIds: ['broken-a', 'broken-b', 'broken-missing'],
            baseColor: [200, 200, 200, 255],
            textureId: null,
            slot: null,
            uvs: null,
          },
        ],
      },
    })
    const brokenDocument = createProject({
      id: 'project-broken',
      name: 'Broken',
      parts: [broken],
    })

    expect(() =>
      pullFace(brokenDocument, 'broken', 'broken-face', 0.5),
    ).toThrow('unknown corner vertex')
  })

  it('rejects degenerate and thin faces', () => {
    const collinear = createPart({
      id: 'flat',
      name: 'Flat',
      mesh: {
        vertices: [
          { id: 'flat-a', position: { x: 0, y: 0, z: 0 } },
          { id: 'flat-b', position: { x: 1, y: 0, z: 0 } },
          { id: 'flat-c', position: { x: 2, y: 0, z: 0 } },
        ],
        faces: [
          {
            id: 'flat-face',
            vertexIds: ['flat-a', 'flat-b', 'flat-c'],
            baseColor: [200, 200, 200, 255],
            textureId: null,
            slot: null,
            uvs: null,
          },
        ],
      },
    })
    const collinearDocument = createProject({
      id: 'project-flat',
      name: 'Flat',
      parts: [collinear],
    })

    expect(() =>
      pullFace(collinearDocument, 'flat', 'flat-face', 0.5),
    ).toThrow('degenerate')

    const thin = createPart({
      id: 'thin',
      name: 'Thin',
      mesh: {
        vertices: [
          { id: 'thin-a', position: { x: 0, y: 0, z: 0 } },
          { id: 'thin-b', position: { x: 1, y: 0, z: 0 } },
        ],
        faces: [
          {
            id: 'thin-face',
            vertexIds: ['thin-a', 'thin-b'],
            baseColor: [200, 200, 200, 255],
            textureId: null,
            slot: null,
            uvs: null,
          },
        ],
      },
    })
    const thinDocument = createProject({
      id: 'project-thin',
      name: 'Thin',
      parts: [thin],
    })

    expect(() =>
      pullFace(thinDocument, 'thin', 'thin-face', 0.5),
    ).toThrow('fewer than three corners')
  })

  it('leaves the session unchanged after a rejected pull', () => {
    const start = createMappedDocument()
    const session = new EditorSession(start)

    expect(() =>
      session.apply(
        (document) =>
          pullFace(document, 'box', 'box-face-top', 0).document,
      ),
    ).toThrow('greater than zero')

    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })
})
