import { describe, expect, it } from 'vitest'
import {
  assertValidProjectDocument,
  createPart,
  createProject,
  type MappedFace,
  type PartRecord,
  type ProjectDocument,
} from './document'
import {
  pullFaceWithUvs,
  pullFaceWithUvsEdit,
} from './pullFaceUv'
import { createCylinderMesh } from './primitives'
import { EditorSession } from './session'
import { PAINT_PAGE_HEIGHT, PAINT_PAGE_WIDTH } from '../paint/allocateUv'

function cylinderDocument(): ProjectDocument {
  const mesh = createCylinderMesh({ idPrefix: 'cylinder' })
  const part = createPart({
    id: 'cylinder',
    name: 'Cylinder',
    mesh,
  })
  return createProject({
    id: 'project-pull-uv',
    name: 'Pull with side UVs',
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

function mappedFaces(part: PartRecord): MappedFace[] {
  return part.mesh.faces.filter(
    (face): face is MappedFace => face.textureId !== null,
  )
}

describe('pullFaceWithUvs', () => {
  it('maps each new cylinder side into a paint region in the same document', () => {
    const start = cylinderDocument()
    const result = pullFaceWithUvs(
      start,
      'cylinder',
      'cylinder-face-top-cap',
      0.5,
    )

    expect(result.uvAllocated).toBe(true)
    expect(result.uvWarning).toBeNull()
    assertValidProjectDocument(result.document)

    const cylinder = findPart(result.document, 'cylinder')
    const sideFaces = result.sideFaceIds.map(
      (faceId) => cylinder.mesh.faces.find((face) => face.id === faceId)!,
    )

    expect(sideFaces).toHaveLength(8)
    for (const side of sideFaces) {
      expect(side.textureId).not.toBeNull()
      expect(side.slot).not.toBeNull()
      expect(side.uvs).not.toBeNull()
      expect(side.uvs!).toHaveLength(side.vertexIds.length)
      for (const uv of side.uvs!) {
        expect(Number.isFinite(uv.u)).toBe(true)
        expect(Number.isFinite(uv.v)).toBe(true)
        expect(uv.u).toBeGreaterThanOrEqual(0)
        expect(uv.u).toBeLessThanOrEqual(1)
        expect(uv.v).toBeGreaterThanOrEqual(0)
        expect(uv.v).toBeLessThanOrEqual(1)
      }
    }

    // Every side gets its own slot on the new 256 x 265 page.
    const slots = sideFaces.map((face) => face.slot)
    expect(new Set(slots).size).toBe(slots.length)

    const textures = result.document.textures
    expect(textures).toHaveLength(1)
    expect(textures[0].width).toBe(PAINT_PAGE_WIDTH)
    expect(textures[0].height).toBe(PAINT_PAGE_HEIGHT)
    expect(textures[0].ownerPartId).toBe('cylinder')
    expect(textures[0].pixels.some((byte) => byte !== 0)).toBe(true)

    // The pulled cap stays solid and keeps its identity.
    const cap = cylinder.mesh.faces.find(
      (face) => face.id === 'cylinder-face-top-cap',
    )!
    expect(cap.textureId).toBeNull()
    expect(cap.vertexIds).toEqual(result.capVertexIds)
  })

  it('applies and undoes cap, sides and texture pages as one step', () => {
    const start = cylinderDocument()
    const session = new EditorSession(start)

    const applied = session.apply(
      pullFaceWithUvsEdit('cylinder', 'cylinder-face-top-cap', 0.5),
    )

    expect(applied).toBe(true)
    expect(session.canUndo).toBe(true)
    expect(session.document.textures).toHaveLength(1)
    expect(mappedFaces(findPart(session.document, 'cylinder'))).toHaveLength(8)

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.document.textures).toHaveLength(0)
  })

  it('keeps existing mappings untouched when a cap already has paint', () => {
    const start = cylinderDocument()
    const cylinder = findPart(start, 'cylinder')
    const cap = cylinder.mesh.faces.find(
      (face) => face.id === 'cylinder-face-top-cap',
    )!
    const mappedCap: MappedFace = {
      id: cap.id,
      vertexIds: [...cap.vertexIds],
      baseColor: cap.baseColor,
      textureId: 'cap-texture',
      slot: 0,
      uvs: cap.vertexIds.map((_, index) => ({ u: index / 8, v: 0.5 })),
    }
    const mappedStart = createProject({
      ...start,
      parts: [
        {
          ...cylinder,
          mesh: {
            ...cylinder.mesh,
            faces: cylinder.mesh.faces.map((face) =>
              face.id === cap.id ? mappedCap : face,
            ),
          },
        },
      ],
      textures: [
        {
          id: 'cap-texture',
          ownerPartId: 'cylinder',
          width: 2,
          height: 2,
          pixels: Uint8Array.of(
            255, 255, 255, 255,
            255, 0, 0, 255,
            0, 255, 0, 255,
            0, 0, 255, 255,
          ),
        },
      ],
    })

    const result = pullFaceWithUvs(
      mappedStart,
      'cylinder',
      'cylinder-face-top-cap',
      0.25,
    )

    expect(result.uvAllocated).toBe(true)
    const pulled = findPart(result.document, 'cylinder')
    const pulledCap = pulled.mesh.faces.find((face) => face.id === cap.id)!
    expect(pulledCap.textureId).toBe('cap-texture')
    expect(pulledCap.uvs).toBe(mappedCap.uvs)

    const capTexture = result.document.textures.find(
      (texture) => texture.id === 'cap-texture',
    )!
    expect(capTexture.pixels).toBe(mappedStart.textures[0].pixels)
  })
})
