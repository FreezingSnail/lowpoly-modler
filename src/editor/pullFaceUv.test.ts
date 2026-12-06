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

describe('pullFaceWithUvs imported cap', () => {
  it('keeps the imported cap mapping and pixels while allocating atlas sides', () => {
    const mesh = createCylinderMesh({ idPrefix: 'imported-cylinder' })
    const part = createPart({
      id: 'imported-cylinder',
      name: 'Imported cylinder',
      mesh,
    })
    const cap = part.mesh.faces.find(
      (face) => face.id === 'imported-cylinder-face-top-cap',
    )!
    const existing = part.mesh.faces.find(
      (face) => face.id === 'imported-cylinder-face-bottom-cap',
    )!
    const importedPixels = Uint8Array.of(
      10, 20, 30, 255,
      40, 50, 60, 255,
      70, 80, 90, 255,
      100, 110, 120, 255,
    )
    const imported: MappedFace = {
      id: cap.id,
      vertexIds: [...cap.vertexIds],
      baseColor: [255, 255, 255, 255],
      textureId: 'roadliner-image',
      slot: 0,
      uvs: cap.vertexIds.map((_, index) => ({
        u: index / cap.vertexIds.length,
        v: 0.25,
      })),
    }
    const atlasPixels = new Uint8Array(256 * 265 * 4)
    for (let y = 0; y < 32; y += 1) {
      for (let x = 0; x < 32; x += 1) {
        const offset = (y * 256 + x) * 4
        atlasPixels[offset] = 200
        atlasPixels[offset + 1] = 10
        atlasPixels[offset + 2] = 10
        atlasPixels[offset + 3] = 255
      }
    }
    const atlasPainted: MappedFace = {
      id: existing.id,
      vertexIds: [...existing.vertexIds],
      baseColor: [200, 10, 10, 255],
      textureId: 'project-atlas',
      slot: 0,
      uvs: [
        { u: 0.01, v: 0.01 },
        { u: 0.1, v: 0.01 },
        { u: 0.1, v: 0.1 },
      ],
    }
    const start = createProject({
      id: 'project-imported-pull',
      name: 'Imported pull',
      parts: [
        {
          ...part,
          mesh: {
            vertices: part.mesh.vertices,
            faces: part.mesh.faces.map((face) =>
              face.id === cap.id
                ? imported
                : face.id === existing.id
                  ? atlasPainted
                  : face,
            ),
          },
        },
      ],
      textures: [
        {
          id: 'roadliner-image',
          ownerPartId: part.id,
          width: 2,
          height: 2,
          pixels: importedPixels,
          kind: 'imported',
          source: {
            name: 'roadliner.png',
            uri: 'roadliner.png',
            mimeType: 'image/png',
            width: 2,
            height: 2,
            wrap: 'clamp',
          },
        },
        {
          id: 'project-atlas',
          ownerPartId: part.id,
          width: 256,
          height: 265,
          pixels: atlasPixels,
        },
      ],
    })

    const result = pullFaceWithUvs(start, part.id, cap.id, 0.4)

    expect(result.uvAllocated).toBe(true)
    expect(result.uvWarning).toBeNull()
    const pulled = findPart(result.document, part.id)
    const pulledCap = pulled.mesh.faces.find((face) => face.id === cap.id)!
    expect(pulledCap.textureId).toBe('roadliner-image')
    expect(pulledCap.uvs).toBe(imported.uvs)

    const importedAfter = result.document.textures.find(
      (texture) => texture.id === 'roadliner-image',
    )!
    expect(importedAfter.pixels).toBe(importedPixels)

    const atlasAfter = result.document.textures.find(
      (texture) => texture.id === 'project-atlas',
    )!
    expect(atlasAfter.pixels).not.toBe(atlasPixels)
    for (const [x, y] of [
      [0, 0],
      [31, 0],
      [0, 31],
      [31, 31],
    ] as const) {
      const offset = (y * 256 + x) * 4
      expect([
        atlasAfter.pixels[offset],
        atlasAfter.pixels[offset + 1],
        atlasAfter.pixels[offset + 2],
        atlasAfter.pixels[offset + 3],
      ]).toEqual([200, 10, 10, 255])
    }

    const sides = result.sideFaceIds.map(
      (faceId) => pulled.mesh.faces.find((face) => face.id === faceId)!,
    )
    expect(sides.every((face) => face.textureId === 'project-atlas')).toBe(true)
  })
})
