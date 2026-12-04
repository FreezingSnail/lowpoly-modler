import { describe, expect, it } from 'vitest'
import {
  createPart,
  createProject,
  type MappedFace,
  type SolidFace,
} from '../editor/document'
import { createPrimitivePart } from '../editor/primitives'
import { allocateUv } from '../paint/allocateUv'
import { slotPixelRect } from '../paint/pixelCoordinates'
import {
  clampTextureZoom,
  displayPointToImagePoint,
  faceSlotOutline,
  faceUvPolygonPixels,
  imagePointToDisplayPoint,
  resolveFaceAtImagePixel,
  texturePagesForPart,
  TEXTURE_ZOOM_MAX,
  TEXTURE_ZOOM_MIN,
} from './textureCanvasGeometry'

function createMappedBox() {
  const part = createPrimitivePart({
    id: 'part-box',
    name: 'Box',
    kind: 'box',
  })
  const document = createProject({ parts: [part] })
  const allocated = allocateUv(
    document,
    part.id,
    part.mesh.faces.map((face) => face.id),
  )
  return {
    document: allocated.document,
    partId: part.id,
    texture: allocated.document.textures[0],
    allocations: allocated.allocations,
  }
}

describe('texture canvas coordinates', () => {
  it('maps displayed CSS pixels to continuous image pixels', () => {
    const rect = { left: 100, top: 50, width: 512, height: 530 }
    expect(displayPointToImagePoint(100, 50, rect, 256, 265)).toEqual({
      x: 0,
      y: 0,
    })
    expect(displayPointToImagePoint(356, 315, rect, 256, 265)).toEqual({
      x: 128,
      y: 132.5,
    })
    expect(displayPointToImagePoint(99, 50, rect, 256, 265)).toBeNull()
    expect(displayPointToImagePoint(612, 315, rect, 256, 265)).toBeNull()
    expect(
      displayPointToImagePoint(100, 50, { ...rect, width: 0 }, 256, 265),
    ).toBeNull()
  })

  it('inverts the display mapping and keeps texel centres intact', () => {
    const rect = { left: 20, top: 30, width: 1024, height: 1060 }
    const display = imagePointToDisplayPoint(64.5, 32.5, rect, 256, 265)
    expect(display).toEqual({ x: 278, y: 160 })
    const image = displayPointToImagePoint(
      display.x,
      display.y,
      rect,
      256,
      265,
    )
    expect(image!.x).toBeCloseTo(64.5)
    expect(image!.y).toBeCloseTo(32.5)
  })

  it('clamps zoom to integer levels', () => {
    expect(clampTextureZoom(0)).toBe(TEXTURE_ZOOM_MIN)
    expect(clampTextureZoom(4.4)).toBe(4)
    expect(clampTextureZoom(99)).toBe(TEXTURE_ZOOM_MAX)
    expect(clampTextureZoom(Number.NaN)).toBe(TEXTURE_ZOOM_MIN)
  })
})

describe('texture page lookup', () => {
  it('lists the pages referenced by a part in first-reference order', () => {
    const { document, partId, texture } = createMappedBox()
    expect(texturePagesForPart(document, partId)).toEqual([texture])
    expect(texturePagesForPart(document, 'missing-part')).toEqual([])
  })

  it('returns every referenced page and resolves slots on later pages', () => {
    const pixels = new Uint8Array(4 * 4 * 4)
    const pageA = {
      id: 'page-a',
      ownerPartId: 'part-multi',
      width: 4,
      height: 4,
      pixels,
    }
    const pageB = {
      id: 'page-b',
      ownerPartId: 'part-multi',
      width: 4,
      height: 4,
      pixels,
    }
    const solid: SolidFace = {
      id: 'face-a',
      vertexIds: ['v0', 'v1', 'v2'],
      baseColor: [200, 200, 200, 255],
      textureId: null,
      slot: null,
      uvs: null,
    }
    const mappedFace = (
      id: string,
      textureId: string,
      slot: number,
    ): MappedFace => ({
      ...solid,
      id,
      textureId,
      slot,
      uvs: [
        { u: 0.1, v: 0.1 },
        { u: 0.4, v: 0.1 },
        { u: 0.2, v: 0.4 },
      ],
    })
    const part = createPart({
      id: 'part-multi',
      name: 'Multi page',
      mesh: {
        vertices: [
          { id: 'v0', position: { x: 0, y: 0, z: 0 } },
          { id: 'v1', position: { x: 1, y: 0, z: 0 } },
          { id: 'v2', position: { x: 0, y: 1, z: 0 } },
        ],
        faces: [
          mappedFace('face-a', pageA.id, 0),
          mappedFace('face-b', pageB.id, 64),
        ],
      },
    })
    const document = createProject({
      parts: [part],
      textures: [pageA, pageB],
    })

    expect(texturePagesForPart(document, part.id)).toEqual([pageA, pageB])
    expect(
      resolveFaceAtImagePixel(document, part.id, pageB.id, 0.5, 0.5)?.id,
    ).toBe('face-b')
    expect(
      resolveFaceAtImagePixel(document, part.id, pageB.id, 40, 40),
    ).toBeNull()
  })
})

describe('face slot resolution', () => {
  it('resolves an image pixel to the mapped face that owns the slot', () => {
    const { document, partId, texture, allocations } = createMappedBox()
    const allocation = allocations[0]
    const rect = slotPixelRect(allocation.slot)

    expect(
      resolveFaceAtImagePixel(
        document,
        partId,
        texture.id,
        rect.x + rect.width / 2,
        rect.y + rect.height / 2,
      )?.id,
    ).toBe(allocation.faceId)

    expect(
      resolveFaceAtImagePixel(
        document,
        partId,
        texture.id,
        rect.x - 1,
        rect.y - 1,
      ),
    ).toBeNull()
    expect(
      resolveFaceAtImagePixel(
        document,
        partId,
        'other-texture',
        rect.x + 1,
        rect.y + 1,
      ),
    ).toBeNull()
  })

  it('describes the selected face slot and UV loop in image pixels', () => {
    const { document, partId, texture, allocations } = createMappedBox()
    const allocation = allocations[0]
    const part = document.parts.find((candidate) => candidate.id === partId)!
    const face = part.mesh.faces.find(
      (candidate) => candidate.id === allocation.faceId,
    )!
    if (face.textureId === null || face.slot === null || face.uvs === null) {
      throw new Error('expected a mapped face')
    }

    expect(faceSlotOutline(face)).toEqual(slotPixelRect(allocation.slot))
    const polygon = faceUvPolygonPixels(
      face,
      texture.width,
      texture.height,
    )
    expect(polygon).toHaveLength(face.uvs.length)
    for (const point of polygon) {
      expect(point.x).toBeGreaterThanOrEqual(0)
      expect(point.x).toBeLessThanOrEqual(texture.width)
      expect(point.y).toBeGreaterThanOrEqual(0)
      expect(point.y).toBeLessThanOrEqual(texture.height)
    }
  })
})
