import { describe, expect, it } from 'vitest'
import {
  createPart,
  createProject,
  type MappedFace,
  type ProjectDocument,
  type SolidFace,
  type TextureRecord,
} from '../editor/document'
import { createPlaneMesh } from '../editor/primitives'
import { EditorSession } from '../editor/session'
import { PROJECT_ATLAS_TEXTURE_ID } from './allocateUv'
import { makeFacesPaintable } from './makePaintable'
import { slotPixelRect } from './pixelCoordinates'
import { beginStroke } from './stroke'

const IMPORTED_PIXELS = Uint8Array.of(
  10, 20, 30, 255,
  40, 50, 60, 255,
  70, 80, 90, 255,
  100, 110, 120, 255,
)

function importedTexture(): TextureRecord {
  return {
    id: 'imported-image',
    ownerPartId: 'part-chair',
    width: 2,
    height: 2,
    pixels: IMPORTED_PIXELS,
    kind: 'imported',
    source: {
      name: 'chair.png',
      uri: 'chair.png',
      mimeType: 'image/png',
      width: 2,
      height: 2,
      wrap: 'clamp',
    },
  }
}

function solidFace(id: string, prefix: string): SolidFace {
  return {
    id,
    vertexIds: [0, 1, 2, 3].map((corner) => `${prefix}-${corner}`),
    baseColor: [120, 90, 60, 255],
    textureId: null,
    slot: null,
    uvs: null,
  }
}

function importedMappedFace(
  id: string,
  prefix: string,
): MappedFace {
  return {
    id,
    vertexIds: [0, 1, 2, 3].map((corner) => `${prefix}-${corner}`),
    baseColor: [255, 255, 255, 255],
    textureId: 'imported-image',
    slot: 0,
    uvs: [
      { u: 0, v: 0 },
      { u: 1, v: 0 },
      { u: 1, v: 1 },
      { u: 0, v: 1 },
    ],
  }
}

function quadVertices(prefix: string) {
  return [
    { x: 0, y: 0 },
    { x: 1, y: 0 },
    { x: 1, y: 1 },
    { x: 0, y: 1 },
  ].map((position, corner) => ({
    id: `${prefix}-${corner}`,
    position: { ...position, z: 0 },
  }))
}

function chairDocument(options: {
  includeMapped?: boolean
  includeSolid?: boolean
} = {}): ProjectDocument {
  const faces: Array<SolidFace | MappedFace> = []
  const vertices = [...quadVertices('solid'), ...quadVertices('mapped')]
  if (options.includeSolid ?? true) {
    faces.push(solidFace('solid-face', 'solid'))
  }
  if (options.includeMapped ?? true) {
    faces.push(importedMappedFace('mapped-face', 'mapped'))
  }

  return createProject({
    id: 'project-chair',
    name: 'Chair import',
    parts: [
      createPart({
        id: 'part-chair',
        name: 'Chair',
        mesh: { vertices, faces },
      }),
    ],
    textures: [importedTexture()],
  })
}

describe('makeFacesPaintable', () => {
  it('keeps a solid face named-material binding and emissive carrier when mapping it', () => {
    const start = chairDocument()
    const withBinding: ProjectDocument = {
      ...start,
      materials: [
        { id: 'mat-steel', name: 'Steel', color: [100, 110, 120, 255] },
      ],
      parts: start.parts.map((part) => ({
        ...part,
        mesh: {
          ...part.mesh,
          faces: part.mesh.faces.map((face) =>
            face.id === 'solid-face'
              ? {
                  ...face,
                  materialId: 'mat-steel',
                  emissive: [0.3, 0.5, 0.7] as [number, number, number],
                }
              : face,
          ),
        },
      })),
    }

    const result = makeFacesPaintable(withBinding, 'part-chair', ['solid-face'])

    expect(result.ok).toBe(true)
    const created = result.document.parts[0].mesh.faces.find(
      (face) => face.id === 'solid-face',
    )!
    expect(created.textureId).toBe(PROJECT_ATLAS_TEXTURE_ID)
    expect(created.materialId).toBe('mat-steel')
    expect(created.emissive).toEqual([0.3, 0.5, 0.7])
  })

  it('allocates a project-atlas region for a selected solid imported face', () => {
    const start = chairDocument()
    const importedBefore = start.textures[0].pixels
    const result = makeFacesPaintable(start, 'part-chair', ['solid-face'])

    expect(result.ok).toBe(true)
    expect(result.allocations).toHaveLength(1)
    expect(result.message).toContain('paintable')

    const part = result.document.parts[0]
    const created = part.mesh.faces.find((face) => face.id === 'solid-face')!
    expect(created.textureId).toBe(PROJECT_ATLAS_TEXTURE_ID)
    expect(created.slot).not.toBeNull()
    expect(created.uvs).not.toBeNull()

    const atlas = result.document.textures.find(
      (texture) => texture.id === PROJECT_ATLAS_TEXTURE_ID,
    )!
    expect(atlas.width).toBe(256)
    expect(atlas.height).toBe(265)

    const imported = result.document.textures.find(
      (texture) => texture.id === 'imported-image',
    )!
    expect(imported.pixels).toBe(importedBefore)
    expect(imported.kind).toBe('imported')
  })

  it('leaves imported mapped faces and their pixels out of the allocation', () => {
    const start = chairDocument()
    const result = makeFacesPaintable(start, 'part-chair', [
      'solid-face',
      'mapped-face',
    ])

    expect(result.ok).toBe(true)
    expect(result.allocations).toHaveLength(1)
    expect(result.message).toContain('already textured')
    const mapped = result.document.parts[0].mesh.faces.find(
      (face) => face.id === 'mapped-face',
    )!
    expect(mapped).toEqual(
      start.parts[0].mesh.faces.find((face) => face.id === 'mapped-face'),
    )
    expect(
      result.document.textures.find(
        (texture) => texture.id === 'imported-image',
      )!.pixels,
    ).toBe(start.textures[0].pixels)
  })

  it('returns an actionable result without changing the document', () => {
    const onlyMapped = chairDocument({ includeSolid: false })
    const textureOnly = makeFacesPaintable(onlyMapped, 'part-chair', [
      'mapped-face',
    ])
    expect(textureOnly.ok).toBe(false)
    expect(textureOnly.document).toBe(onlyMapped)
    expect(textureOnly.message).toContain('already use a texture')

    const missingPart = makeFacesPaintable(onlyMapped, 'missing', [
      'mapped-face',
    ])
    expect(missingPart.ok).toBe(false)
    expect(missingPart.document).toBe(onlyMapped)

    const empty = makeFacesPaintable(onlyMapped, 'part-chair', [])
    expect(empty.ok).toBe(false)
    expect(empty.document).toBe(onlyMapped)

    const noPart = makeFacesPaintable(onlyMapped, null, ['mapped-face'])
    expect(noPart.ok).toBe(false)
    expect(noPart.document).toBe(onlyMapped)
  })

  it('paints a previously solid chair face after allocation', () => {
    const start = chairDocument()
    const session = new EditorSession(start)
    const result = makeFacesPaintable(start, 'part-chair', ['solid-face'])
    expect(result.ok).toBe(true)
    expect(session.apply(() => result.document)).toBe(true)

    const allocated = session.document.parts[0].mesh.faces.find(
      (face) => face.id === 'solid-face',
    )!
    if (
      allocated.textureId === null ||
      allocated.slot === null ||
      allocated.uvs === null
    ) {
      throw new Error('expected an allocated face')
    }
    const rect = slotPixelRect(allocated.slot)
    const stroke = beginStroke(session, {
      tool: 'pencil',
      color: [5, 6, 7, 255],
    })
    expect(
      stroke.addSample({
        textureId: allocated.textureId,
        slot: allocated.slot,
        faceId: allocated.id,
        x: rect.x + 7,
        y: rect.y + 9,
      }),
    ).toBe(true)
    expect(stroke.commit()).toBe(true)

    const atlas = session.document.textures.find(
      (texture) => texture.id === PROJECT_ATLAS_TEXTURE_ID,
    )!
    const offset = ((rect.y + 9) * atlas.width + rect.x + 7) * 4
    expect(Array.from(atlas.pixels.slice(offset, offset + 4))).toEqual([
      5, 6, 7, 255,
    ])
  })

  it('uses the regular allocator for a primitive made entirely of solid faces', () => {
    const mesh = createPlaneMesh({ idPrefix: 'plane' })
    const part = createPart({ id: 'plane', name: 'Plane', mesh })
    const start = createProject({ parts: [part] })

    const result = makeFacesPaintable(
      start,
      part.id,
      mesh.faces.map((face) => face.id),
    )
    expect(result.ok).toBe(true)
    expect(result.allocations).toHaveLength(1)
    expect(result.document.textures[0].id).toBe(PROJECT_ATLAS_TEXTURE_ID)
  })
})
