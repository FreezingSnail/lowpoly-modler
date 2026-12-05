import { describe, expect, it } from 'vitest'
import {
  assertValidProjectDocument,
  createPart,
  createProject,
  type Face,
  type MappedFace,
  type Mesh,
  type PartRecord,
  type ProjectDocument,
  type TextureRecord,
  type Vec3,
} from './document'
import { triangulateFace } from './faceGeometry'
import { joinFaces } from './joinFaces'
import { pullFace } from './pullFace'
import { createBoxMesh } from './primitives'
import { EditorSession } from './session'
import { allocateUv, paintSlotLocation, PAINT_SLOT_SIZE } from '../paint/allocateUv'

const NEUTRAL = [200, 200, 200, 255] as const
const MAGENTA = [255, 0, 255, 255] as const

function boxPart(id = 'box'): PartRecord {
  return createPart({
    id,
    name: id,
    mesh: createBoxMesh({ idPrefix: id, baseColor: NEUTRAL }),
  })
}

function documentWith(part: PartRecord): ProjectDocument {
  return createProject({
    id: 'project-join',
    name: 'Join faces',
    parts: [part],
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

function findTexture(
  document: ProjectDocument,
  textureId: string,
): TextureRecord {
  const texture = document.textures.find(
    (candidate) => candidate.id === textureId,
  )
  if (texture === undefined) {
    throw new Error(`missing texture ${textureId}`)
  }
  return texture
}

function paintSlot(
  document: ProjectDocument,
  face: MappedFace,
  color: readonly [number, number, number, number],
): ProjectDocument {
  const texture = findTexture(document, face.textureId)
  const location = paintSlotLocation(face.slot)
  const pixels = texture.pixels.slice()
  for (let y = location.y; y < location.y + PAINT_SLOT_SIZE; y += 1) {
    for (let x = location.x; x < location.x + PAINT_SLOT_SIZE; x += 1) {
      const offset = (y * texture.width + x) * 4
      pixels.set(color, offset)
    }
  }
  return {
    ...document,
    textures: document.textures.map((candidate) =>
      candidate.id === texture.id ? { ...candidate, pixels } : candidate,
    ),
  }
}

function slotHasColor(
  document: ProjectDocument,
  face: MappedFace,
  color: readonly [number, number, number, number],
): boolean {
  const texture = findTexture(document, face.textureId)
  const location = paintSlotLocation(face.slot)
  for (let y = location.y; y < location.y + PAINT_SLOT_SIZE; y += 1) {
    for (let x = location.x; x < location.x + PAINT_SLOT_SIZE; x += 1) {
      const offset = (y * texture.width + x) * 4
      if (
        texture.pixels[offset] === color[0] &&
        texture.pixels[offset + 1] === color[1] &&
        texture.pixels[offset + 2] === color[2] &&
        texture.pixels[offset + 3] === color[3]
      ) {
        return true
      }
    }
  }
  return false
}

function gridPart(
  id: string,
  include: (x: number, y: number) => boolean,
): PartRecord {
  const vertices: Mesh['vertices'] = []
  const vertexId = (x: number, y: number): string => `${id}-v-${x}-${y}`
  for (let y = 0; y <= 3; y += 1) {
    for (let x = 0; x <= 3; x += 1) {
      vertices.push({
        id: vertexId(x, y),
        position: { x, y, z: 0 },
      })
    }
  }

  const faces: Face[] = []
  for (let y = 0; y < 3; y += 1) {
    for (let x = 0; x < 3; x += 1) {
      if (!include(x, y)) {
        continue
      }
      faces.push({
        id: `${id}-cell-${x}-${y}`,
        vertexIds: [
          vertexId(x, y),
          vertexId(x + 1, y),
          vertexId(x + 1, y + 1),
          vertexId(x, y + 1),
        ],
        baseColor: NEUTRAL,
        textureId: null,
        slot: null,
        uvs: null,
      })
    }
  }

  return createPart({ id, name: id, mesh: { vertices, faces } })
}

function signedArea2(a: Vec3, b: Vec3, c: Vec3): number {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)
}

describe('joinFaces', () => {
  it('joins a box side with its coplanar extrusion and keeps shared corners', () => {
    let document = documentWith(boxPart())
    const box = findPart(document, 'box')
    const topId = 'box-face-top'
    const top = findFace(box, topId)
    const sharedCornerIds = [...top.vertexIds]

    document = pullFace(document, 'box', 'box-face-right', 1).document
    const extensionId = 'box-face-right-pull-side-2'
    const joinedDocument = joinFaces(document, 'box', [topId, extensionId])
    assertValidProjectDocument(joinedDocument)

    const joinedPart = findPart(joinedDocument, 'box')
    const joined = findFace(joinedPart, topId)
    expect(joined.textureId).not.toBeNull()
    expect(joined.vertexIds.length).toBeGreaterThanOrEqual(6)

    for (const cornerId of sharedCornerIds) {
      expect(joined.vertexIds).toContain(cornerId)
      expect(
        joinedPart.mesh.vertices.some((vertex) => vertex.id === cornerId),
      ).toBe(true)
      expect(
        joinedPart.mesh.faces.some(
          (face) => face.id !== topId && face.vertexIds.includes(cornerId),
        ),
      ).toBe(true)
    }
    expect(
      joinedPart.mesh.faces.some((face) => face.id === extensionId),
    ).toBe(false)
  })

  it('resamples the source face paint into the joined face atlas slot', () => {
    let document = documentWith(boxPart())
    const box = findPart(document, 'box')
    const allFaceIds = box.mesh.faces.map((face) => face.id)
    document = allocateUv(document, 'box', allFaceIds).document

    const topId = 'box-face-top'
    const top = findFace(document.parts[0], topId) as MappedFace
    document = paintSlot(document, top, MAGENTA)

    document = pullFace(document, 'box', 'box-face-right', 1).document
    const extensionId = 'box-face-right-pull-side-2'
    const joinedDocument = joinFaces(document, 'box', [topId, extensionId])

    const joined = findFace(findPart(joinedDocument, 'box'), topId) as MappedFace
    expect(joined.textureId).not.toBeNull()
    expect(joined.uvs).toHaveLength(joined.vertexIds.length)
    expect(slotHasColor(joinedDocument, joined, MAGENTA)).toBe(true)
  })

  it('records the join as exactly one undo step', () => {
    const pulled = pullFace(
      documentWith(boxPart()),
      'box',
      'box-face-right',
      1,
    ).document
    const session = new EditorSession(pulled)
    const before = session.document

    expect(
      session.apply((current) =>
        joinFaces(current, 'box', [
          'box-face-top',
          'box-face-right-pull-side-2',
        ]),
      ),
    ).toBe(true)

    expect(session.canUndo).toBe(true)
    expect(session.document).not.toBe(before)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(before)
    expect(session.canUndo).toBe(false)
  })

  it('joins a concave U-shaped set and triangulates its real outline', () => {
    const part = gridPart('u', (x, y) => !(x === 1 && (y === 1 || y === 2)))
    const faceIds = part.mesh.faces.map((face) => face.id)

    const joinedDocument = joinFaces(documentWith(part), 'u', faceIds)
    assertValidProjectDocument(joinedDocument)

    const joinedPart = findPart(joinedDocument, 'u')
    const joined = joinedPart.mesh.faces[0]
    expect(joined.vertexIds).toHaveLength(8)

    const positions = new Map(
      joinedPart.mesh.vertices.map((vertex) => [vertex.id, vertex.position]),
    )
    const corners = joined.vertexIds.map((id) => positions.get(id)!)
    const triangles = triangulateFace(corners, { x: 0, y: 0, z: 1 })
    expect(triangles).toHaveLength(6)

    let area = 0
    for (const [a, b, c] of triangles) {
      const signed = signedArea2(corners[a], corners[b], corners[c])
      expect(signed).toBeGreaterThan(0)
      area += signed / 2
    }
    expect(area).toBeCloseTo(7, 6)
  })

  it('rejects disconnected, bent, and hole-forming selections without editing', () => {
    const disconnected = gridPart(
      'split',
      (x, y) => (x === 0 && y === 0) || (x === 2 && y === 2),
    )
    expect(() =>
      joinFaces(
        documentWith(disconnected),
        'split',
        disconnected.mesh.faces.map((face) => face.id),
      ),
    ).toThrow(/touch along shared edges/)

    const boxDocument = documentWith(boxPart())
    expect(() =>
      joinFaces(boxDocument, 'box', ['box-face-top', 'box-face-right']),
    ).toThrow(/flat together/)

    const ring = gridPart('ring', (x, y) => !(x === 1 && y === 1))
    const ringFaces = ring.mesh.faces.map((face) => face.id)
    const ringDocument = documentWith(ring)
    expect(() => joinFaces(ringDocument, 'ring', ringFaces)).toThrow(
      /continuous outline/,
    )
    expect(findPart(ringDocument, 'ring')).toBe(ring)
  })
})
