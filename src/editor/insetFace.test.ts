import { describe, expect, it } from 'vitest'
import {
  assertValidProjectDocument,
  createPart,
  createProject,
  type Face,
  type PartRecord,
  type ProjectDocument,
  type Vec3,
} from './document'
import { createSampleDocument } from './document.fixtures'
import { faceNormal } from './faceGeometry'
import { INSET_FACE_SCALE, insetFace } from './insetFace'
import { createBoxMesh, createPyramidMesh } from './primitives'
import { EditorSession } from './session'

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

function cornerPositions(part: PartRecord, face: Face): Vec3[] {
  const positions = positionMap(part)
  return face.vertexIds.map((vertexId) => positions.get(vertexId)!)
}

function centroid(corners: readonly Vec3[]): Vec3 {
  return corners.reduce<Vec3>(
    (sum, corner) => ({
      x: sum.x + corner.x / corners.length,
      y: sum.y + corner.y / corners.length,
      z: sum.z + corner.z / corners.length,
    }),
    { x: 0, y: 0, z: 0 },
  )
}

function dot(left: Vec3, right: Vec3): number {
  return left.x * right.x + left.y * right.y + left.z * right.z
}

function boxDocument(): ProjectDocument {
  return createProject({
    id: 'project-inset',
    name: 'Inset quads',
    parts: [
      createPart({
        id: 'box',
        name: 'Box',
        mesh: createBoxMesh({ idPrefix: 'box' }),
      }),
    ],
  })
}

function pyramidDocument(): ProjectDocument {
  return createProject({
    id: 'project-inset-triangle',
    name: 'Inset triangle',
    parts: [
      createPart({
        id: 'pyramid',
        name: 'Pyramid',
        mesh: createPyramidMesh({ idPrefix: 'pyramid' }),
      }),
    ],
  })
}

function customQuadDocument(
  id: string,
  corners: readonly [Vec3, Vec3, Vec3, Vec3],
): ProjectDocument {
  return createProject({
    id: `project-${id}`,
    name: id,
    parts: [
      createPart({
        id,
        name: id,
        mesh: {
          vertices: corners.map((position, index) => ({
            id: `${id}-vertex-${index}`,
            position,
          })),
          faces: [
            {
              id: `${id}-face`,
              vertexIds: corners.map((_, index) => `${id}-vertex-${index}`),
              baseColor: [200, 200, 200, 255],
              textureId: null,
              slot: null,
              uvs: null,
            },
          ],
        },
      }),
    ],
  })
}

describe('insetFace', () => {
  it('insets a quad into a smaller centre and four border quads', () => {
    const start = boxDocument()
    const beforeBox = findPart(start, 'box')
    const beforeTop = findFace(beforeBox, 'box-face-top')
    const beforeCorners = cornerPositions(beforeBox, beforeTop)
    const beforeCenter = centroid(beforeCorners)
    const beforeNormal = faceNormal(beforeCorners)!

    const result = insetFace(start, 'box', 'box-face-top')

    assertValidProjectDocument(result.document)
    const box = findPart(result.document, 'box')

    expect(result.centerFaceId).toBe('box-face-top')
    expect(result.centerVertexIds).toHaveLength(4)
    expect(result.borderFaceIds).toHaveLength(4)
    expect(result.corners).toHaveLength(4)
    expect(box.mesh.vertices.length).toBe(beforeBox.mesh.vertices.length + 4)
    expect(box.mesh.faces.length).toBe(beforeBox.mesh.faces.length + 4)

    const center = findFace(box, 'box-face-top')
    expect(center.vertexIds).toEqual(result.centerVertexIds)
    expect(center.baseColor).toBe(beforeTop.baseColor)

    const afterVertices = positionMap(box)
    result.centerVertexIds.forEach((vertexId, index) => {
      const source = beforeCorners[index]
      expect(afterVertices.get(vertexId)).toEqual({
        x: beforeCenter.x + (source.x - beforeCenter.x) * INSET_FACE_SCALE,
        y: beforeCenter.y + (source.y - beforeCenter.y) * INSET_FACE_SCALE,
        z: beforeCenter.z + (source.z - beforeCenter.z) * INSET_FACE_SCALE,
      })
      expect(result.corners[index]).toEqual({
        outerVertexId: beforeTop.vertexIds[index],
        innerVertexId: vertexId,
        borderFaceId: result.borderFaceIds[index],
      })
    })

    // Every generated loop keeps the source face's outward winding/normal.
    expect(dot(faceNormal(cornerPositions(box, center))!, beforeNormal))
      .toBeCloseTo(1, 10)
    result.borderFaceIds.forEach((borderFaceId, index) => {
      const border = findFace(box, borderFaceId)
      const next = (index + 1) % 4
      expect(border.vertexIds).toEqual([
        beforeTop.vertexIds[index],
        beforeTop.vertexIds[next],
        result.centerVertexIds[next],
        result.centerVertexIds[index],
      ])
      expect(border.baseColor).toBe(beforeTop.baseColor)
      expect(border.textureId).toBe(null)
      expect(border.slot).toBe(null)
      expect(border.uvs).toBe(null)
      expect(dot(faceNormal(cornerPositions(box, border))!, beforeNormal))
        .toBeCloseTo(1, 10)
    })
  })

  it('shares the outer ring with adjacent faces without changing them', () => {
    const start = boxDocument()
    const beforeBox = findPart(start, 'box')
    const beforeTop = findFace(beforeBox, 'box-face-top')
    const beforeVertices = positionMap(beforeBox)
    const neighbourIds = [
      'box-face-bottom',
      'box-face-front',
      'box-face-back',
      'box-face-right',
      'box-face-left',
    ]

    const result = insetFace(start, 'box', 'box-face-top')
    const box = findPart(result.document, 'box')

    for (const faceId of neighbourIds) {
      expect(findFace(box, faceId)).toBe(findFace(beforeBox, faceId))
    }

    const afterVertices = positionMap(box)
    for (const vertexId of beforeTop.vertexIds) {
      expect(afterVertices.has(vertexId)).toBe(true)
      expect(afterVertices.get(vertexId)).toEqual(beforeVertices.get(vertexId))
    }

    const remaining = new Set(findFace(box, 'box-face-top').vertexIds)
    for (const vertexId of beforeTop.vertexIds) {
      expect(remaining.has(vertexId)).toBe(false)
    }
  })

  it('insets a triangle into a centre triangle and three border quads', () => {
    const start = pyramidDocument()
    const beforePyramid = findPart(start, 'pyramid')
    const beforeFace = findFace(beforePyramid, 'pyramid-face-front')
    const beforeNormal = faceNormal(cornerPositions(beforePyramid, beforeFace))!

    const result = insetFace(start, 'pyramid', 'pyramid-face-front')

    assertValidProjectDocument(result.document)
    const pyramid = findPart(result.document, 'pyramid')
    const center = findFace(pyramid, 'pyramid-face-front')

    expect(center.vertexIds).toHaveLength(3)
    expect(result.centerVertexIds).toHaveLength(3)
    expect(result.borderFaceIds).toHaveLength(3)
    expect(result.corners).toHaveLength(3)
    expect(pyramid.mesh.faces.length).toBe(
      beforePyramid.mesh.faces.length + 3,
    )
    expect(pyramid.mesh.vertices.length).toBe(
      beforePyramid.mesh.vertices.length + 3,
    )
    expect(dot(faceNormal(cornerPositions(pyramid, center))!, beforeNormal))
      .toBeCloseTo(1, 10)

    result.borderFaceIds.forEach((borderFaceId) => {
      const border = findFace(pyramid, borderFaceId)
      expect(border.vertexIds).toHaveLength(4)
      expect(dot(faceNormal(cornerPositions(pyramid, border))!, beforeNormal))
        .toBeCloseTo(1, 10)
    })
  })

  it('keeps a mapped centre face’s paint mapping and texture bytes', () => {
    const start = createSampleDocument()
    const beforeWall = findPart(start, 'part-wall')
    const beforeFace = findFace(beforeWall, 'face-wall-front')

    const result = insetFace(start, 'part-wall', 'face-wall-front')

    assertValidProjectDocument(result.document)
    const wall = findPart(result.document, 'part-wall')
    const center = findFace(wall, 'face-wall-front')

    expect(center.textureId).toBe(beforeFace.textureId)
    expect(center.textureId === null ? null : center.uvs).toBe(
      beforeFace.textureId === null ? null : beforeFace.uvs,
    )
    expect(center.baseColor).toBe(beforeFace.baseColor)
    expect(result.document.textures).toBe(start.textures)
    expect(result.document.textures[0].pixels).toBe(start.textures[0].pixels)
    for (const borderFaceId of result.borderFaceIds) {
      expect(findFace(wall, borderFaceId).textureId).toBe(null)
    }
  })

  it('keeps generated ids unique across repeated insets', () => {
    const first = insetFace(boxDocument(), 'box', 'box-face-top')
    const second = insetFace(
      first.document,
      'box',
      'box-face-top',
    )

    assertValidProjectDocument(second.document)
    const box = findPart(second.document, 'box')
    const faceIds = box.mesh.faces.map((face) => face.id)
    const vertexIds = box.mesh.vertices.map((vertex) => vertex.id)

    expect(second.centerFaceId).toBe('box-face-top')
    expect(new Set(faceIds).size).toBe(faceIds.length)
    expect(new Set(vertexIds).size).toBe(vertexIds.length)
    expect(second.centerVertexIds).not.toEqual(first.centerVertexIds)
    expect(second.borderFaceIds).not.toEqual(first.borderFaceIds)
  })
})

describe('invalid face insets', () => {
  it('rejects a nonplanar face and leaves the session unchanged', () => {
    const start = customQuadDocument('nonplanar', [
      { x: 0, y: 0, z: 0 },
      { x: 1, y: 0, z: 0 },
      { x: 1, y: 1, z: 0 },
      { x: 0, y: 1, z: 0.1 },
    ])
    const session = new EditorSession(start)

    expect(() =>
      session.apply((document) =>
        insetFace(document, 'nonplanar', 'nonplanar-face').document),
    ).toThrow('nonplanar')
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('rejects a concave face and leaves the session unchanged', () => {
    const start = customQuadDocument('concave', [
      { x: 0, y: 0, z: 0 },
      { x: 2, y: 0, z: 0 },
      { x: 2, y: 2, z: 0 },
      { x: 1, y: 0.5, z: 0 },
    ])
    const session = new EditorSession(start)

    expect(() =>
      session.apply((document) =>
        insetFace(document, 'concave', 'concave-face').document),
    ).toThrow('concave')
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('rejects degenerate faces and leaves the document unchanged', () => {
    const collinear = createProject({
      id: 'project-collinear',
      name: 'Collinear',
      parts: [
        createPart({
          id: 'collinear',
          name: 'Collinear',
          mesh: {
            vertices: [
              { id: 'collinear-a', position: { x: 0, y: 0, z: 0 } },
              { id: 'collinear-b', position: { x: 1, y: 0, z: 0 } },
              { id: 'collinear-c', position: { x: 2, y: 0, z: 0 } },
            ],
            faces: [
              {
                id: 'collinear-face',
                vertexIds: ['collinear-a', 'collinear-b', 'collinear-c'],
                baseColor: [200, 200, 200, 255],
                textureId: null,
                slot: null,
                uvs: null,
              },
            ],
          },
        }),
      ],
    })

    expect(() =>
      insetFace(collinear, 'collinear', 'collinear-face'),
    ).toThrow('degenerate')

    const repeated = customQuadDocument('repeated', [
      { x: 0, y: 0, z: 0 },
      { x: 1, y: 0, z: 0 },
      { x: 1, y: 1, z: 0 },
      { x: 1, y: 1, z: 0 },
    ])
    expect(() =>
      insetFace(repeated, 'repeated', 'repeated-face'),
    ).toThrow('degenerate')
  })
})
