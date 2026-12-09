import { describe, expect, it } from 'vitest'
import {
  createPart,
  createProject,
  type MappedFace,
  type ProjectDocument,
  type SolidFace,
  type TextureRecord,
} from '../editor/document'
import { createPrimitivePart } from '../editor/primitives'
import {
  PAINT_PAGE_HEIGHT,
  PAINT_PAGE_WIDTH,
  allocateUv,
  PROJECT_ATLAS_TEXTURE_ID,
} from '../paint/allocateUv'
import { slotPixelRect } from '../paint/pixelCoordinates'
import {
  clampTextureZoom,
  displayPointToImagePoint,
  faceGuideEmphasis,
  faceSharesUvPixels,
  faceSlotOutline,
  faceUvPolygonPixels,
  fitTextureScale,
  imagePointToDisplayPoint,
  mappedFacesOnTexture,
  resolveFaceAtImagePixel,
  resolveMappedFaceAtImagePixel,
  texturePageLabel,
  texturePageLabels,
  texturePagesForPart,
  TEXTURE_ZOOM_MAX,
  TEXTURE_ZOOM_MIN,
  uvPolygonsOverlap,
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

function importedTexture(
  id: string,
  name: string,
  width = 512,
  height = 256,
  ownerPartId = 'part-unrelated',
): TextureRecord {
  return {
    id,
    ownerPartId,
    width,
    height,
    pixels: new Uint8Array(width * height * 4),
    kind: 'imported',
    source: {
      name,
      uri: `${name}.png`,
      mimeType: 'image/png',
      width,
      height,
      wrap: 'clamp',
    },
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

  it('keeps the shared atlas first across selected parts', () => {
    const partA = createPrimitivePart({
      id: 'part-a',
      name: 'Box A',
      kind: 'box',
    })
    const partB = createPrimitivePart({
      id: 'part-b',
      name: 'Cylinder B',
      kind: 'cylinder',
    })
    const start = createProject({ parts: [partA, partB] })
    const first = allocateUv(
      start,
      partA.id,
      partA.mesh.faces.map((face) => face.id),
    )
    const second = allocateUv(
      first.document,
      partB.id,
      partB.mesh.faces.map((face) => face.id),
    )

    expect(second.document.textures).toHaveLength(1)
    const atlas = second.document.textures[0]
    expect(atlas.id).toBe(PROJECT_ATLAS_TEXTURE_ID)
    expect(texturePagesForPart(second.document, partA.id)[0]).toEqual(atlas)
    expect(texturePagesForPart(second.document, partB.id)[0]).toEqual(atlas)
  })

  it('lists a legacy page after the shared atlas without dropping it', () => {
    const part = createPrimitivePart({
      id: 'part-legacy',
      name: 'Legacy box',
      kind: 'box',
    })
    const [front, ...rest] = part.mesh.faces
    const legacyMapped: MappedFace = {
      ...front,
      textureId: 'legacy-map',
      slot: 0,
      uvs: front.vertexIds.map(() => ({ u: 0.5, v: 0.5 })),
    }
    const legacy = {
      id: 'legacy-map',
      ownerPartId: part.id,
      width: 4,
      height: 4,
      pixels: new Uint8Array(4 * 4 * 4),
    }
    const start = createProject({
      parts: [
        {
          ...part,
          mesh: {
            ...part.mesh,
            faces: [legacyMapped, ...rest],
          },
        },
      ],
      textures: [legacy],
    })

    const allocated = allocateUv(
      start,
      part.id,
      rest.map((face) => face.id),
    )
    const pages = texturePagesForPart(allocated.document, part.id)
    expect(pages.map((page) => page.id)).toEqual([
      PROJECT_ATLAS_TEXTURE_ID,
      legacy.id,
    ])
  })

  it('returns every referenced page and resolves slots on later pages', () => {
    const pixels = new Uint8Array(PAINT_PAGE_WIDTH * PAINT_PAGE_HEIGHT * 4)
    const pageA = {
      id: 'page-a',
      ownerPartId: 'part-multi',
      width: PAINT_PAGE_WIDTH,
      height: PAINT_PAGE_HEIGHT,
      pixels,
    }
    const pageB = {
      id: 'page-b',
      ownerPartId: 'part-multi',
      width: PAINT_PAGE_WIDTH,
      height: PAINT_PAGE_HEIGHT,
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

  it('lists every imported source image for a part that uses none', () => {
    const part = createPrimitivePart({
      id: 'part-unrelated',
      name: 'Unrelated box',
      kind: 'box',
    })
    const side = importedTexture(
      'tex-side',
      'bosozoku-camper-side',
      512,
      256,
    )
    const front = importedTexture(
      'tex-front',
      'bosozoku-camper-front',
      256,
      128,
    )
    const document = createProject({
      parts: [part],
      textures: [side, front],
    })

    const pages = texturePagesForPart(document, part.id)
    expect(pages.map((page) => page.id)).toEqual([side.id, front.id])
    expect(
      pages.map((page) => [
        page.source?.name,
        page.width,
        page.height,
      ]),
    ).toEqual([
      ['bosozoku-camper-side', 512, 256],
      ['bosozoku-camper-front', 256, 128],
    ])
    expect(texturePageLabels(pages)).toEqual([
      'bosozoku-camper-side',
      'bosozoku-camper-front',
    ])
  })

  it('keeps imported images after the shared atlas and before legacy pages', () => {
    const { document, partId } = createMappedBox()
    const side = importedTexture('tex-side', 'side', 512, 256, partId)
    const front = importedTexture('tex-front', 'front', 256, 128, partId)
    const combined = createProject({
      ...document,
      textures: [...document.textures, side, front],
    })

    const pages = texturePagesForPart(combined, partId)
    expect(pages.map((page) => page.id)).toEqual([
      PROJECT_ATLAS_TEXTURE_ID,
      side.id,
      front.id,
    ])
  })

  it('keeps a part-referenced imported page selectable after the picker list', () => {
    const base = createPrimitivePart({
      id: 'part-map-front',
      name: 'Mapped front',
      kind: 'box',
    })
    const [front, back, ...rest] = base.mesh.faces
    const side = importedTexture('tex-side', 'side', 512, 256, base.id)
    const frontImage = importedTexture(
      'tex-front',
      'front',
      256,
      128,
      base.id,
    )
    const mapped: MappedFace = {
      ...front,
      textureId: frontImage.id,
      slot: 0,
      uvs: front.vertexIds.map(() => ({ u: 0.5, v: 0.5 })),
    }
    const document = createProject({
      parts: [
        {
          ...base,
          mesh: { ...base.mesh, faces: [mapped, back, ...rest] },
        },
      ],
      textures: [side, frontImage],
    })

    const pages = texturePagesForPart(document, base.id)
    expect(pages.map((page) => page.id)).toEqual([side.id, frontImage.id])
    expect(texturePageLabels(pages)[1]).toBe('front')
  })

  it('labels imported images from source names and disambiguates repeats', () => {
    const wallA = importedTexture('tex-wall-a', 'wall')
    const wallB = importedTexture('tex-wall-b', 'wall')
    const blank = importedTexture('tex-blank', '   ', 64, 64)

    expect(texturePageLabels([wallA, wallB])).toEqual([
      'wall',
      'wall (2)',
    ])
    expect(texturePageLabel(blank, 0)).toBe('Image 1')
    expect(texturePageLabel(wallA, 0)).toBe('wall')
    expect(texturePageLabel({ ...wallB, kind: 'slot' }, 4)).toBe('5')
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

    expect(faceSlotOutline(face, texture)).toEqual(
      slotPixelRect(allocation.slot, texture.width, texture.height),
    )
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

describe('texture face guides', () => {
  it('collects mapped boundaries across parts sharing the atlas', () => {
    const partA = createPrimitivePart({
      id: 'part-guide-a',
      name: 'Box A',
      kind: 'box',
    })
    const partB = createPrimitivePart({
      id: 'part-guide-b',
      name: 'Box B',
      kind: 'box',
    })
    const start = createProject({ parts: [partA, partB] })
    const first = allocateUv(
      start,
      partA.id,
      partA.mesh.faces.map((face) => face.id),
    )
    const second = allocateUv(
      first.document,
      partB.id,
      partB.mesh.faces.map((face) => face.id),
    )
    const atlas = second.document.textures.find(
      (texture) => texture.id === PROJECT_ATLAS_TEXTURE_ID,
    )!

    const mapped = mappedFacesOnTexture(second.document, atlas.id)
    expect(mapped).toHaveLength(
      partA.mesh.faces.length + partB.mesh.faces.length,
    )
    expect(new Set(mapped.map((entry) => entry.partId))).toEqual(
      new Set([partA.id, partB.id]),
    )
    expect(
      mapped.every((entry) => entry.face.textureId === atlas.id),
    ).toBe(true)
  })

  it('omits hidden part guides and inspection targets', () => {
    const partA = createPrimitivePart({
      id: 'part-hidden-guide',
      name: 'Hidden box',
      kind: 'box',
    })
    const partB = createPrimitivePart({
      id: 'part-visible-guide',
      name: 'Visible box',
      kind: 'box',
    })
    const start = createProject({ parts: [partA, partB] })
    const first = allocateUv(
      start,
      partA.id,
      partA.mesh.faces.map((face) => face.id),
    )
    const second = allocateUv(
      first.document,
      partB.id,
      partB.mesh.faces.map((face) => face.id),
    )
    const atlas = second.document.textures.find(
      (texture) => texture.id === PROJECT_ATLAS_TEXTURE_ID,
    )!
    const hidden = new Set([partA.id])

    const mapped = mappedFacesOnTexture(second.document, atlas.id, hidden)
    expect(mapped.length).toBe(partB.mesh.faces.length)
    expect(mapped.every((entry) => entry.partId === partB.id)).toBe(true)

    const hiddenSlot = slotPixelRect(first.allocations[0].slot)
    expect(
      resolveMappedFaceAtImagePixel(
        second.document,
        atlas.id,
        hiddenSlot.x + hiddenSlot.width / 2,
        hiddenSlot.y + hiddenSlot.height / 2,
        hidden,
      ),
    ).toBeNull()
  })

  it('shows mapped boundaries on a blank image before any paint', () => {
    const face: MappedFace = {
      id: 'face-blank',
      vertexIds: ['v0', 'v1', 'v2'],
      baseColor: [220, 220, 220, 255],
      textureId: 'blank-texture',
      slot: 0,
      uvs: [
        { u: 0.1, v: 0.1 },
        { u: 0.4, v: 0.1 },
        { u: 0.2, v: 0.4 },
      ],
    }
    const part = createPart({
      id: 'part-blank',
      name: 'Blank',
      mesh: {
        vertices: [
          { id: 'v0', position: { x: 0, y: 0, z: 0 } },
          { id: 'v1', position: { x: 1, y: 0, z: 0 } },
          { id: 'v2', position: { x: 0, y: 1, z: 0 } },
        ],
        faces: [face],
      },
    })
    const blank = {
      id: 'blank-texture',
      ownerPartId: part.id,
      width: 256,
      height: 265,
      pixels: new Uint8Array(256 * 265 * 4),
    }
    const document = createProject({ parts: [part], textures: [blank] })

    const mapped = mappedFacesOnTexture(document, blank.id)
    expect(mapped).toEqual([{ partId: part.id, face }])
    expect(
      mapped[0].face.uvs!.length,
    ).toBe(mapped[0].face.vertexIds.length)
  })

  it('resolves inspection targets across parts without touching pixels', () => {
    const partA = createPrimitivePart({
      id: 'part-inspect-a',
      name: 'Box A',
      kind: 'box',
    })
    const partB = createPrimitivePart({
      id: 'part-inspect-b',
      name: 'Box B',
      kind: 'box',
    })
    const start = createProject({ parts: [partA, partB] })
    const first = allocateUv(
      start,
      partA.id,
      partA.mesh.faces.map((face) => face.id),
    )
    const second = allocateUv(
      first.document,
      partB.id,
      partB.mesh.faces.map((face) => face.id),
    )
    const atlas = second.document.textures.find(
      (texture) => texture.id === PROJECT_ATLAS_TEXTURE_ID,
    )!
    const pixelsBefore = new Uint8Array(atlas.pixels)
    const allocation = second.allocations[0]
    const rect = slotPixelRect(allocation.slot)

    const target = resolveMappedFaceAtImagePixel(
      second.document,
      atlas.id,
      rect.x + rect.width / 2,
      rect.y + rect.height / 2,
    )
    expect(target?.partId).toBe(partB.id)
    expect(target?.face.id).toBe(allocation.faceId)
    expect(atlas.pixels).toEqual(pixelsBefore)
    expect(
      resolveMappedFaceAtImagePixel(second.document, atlas.id, -1, -1),
    ).toBeNull()
  })

  it('ranks selected over hovered over default guide emphasis', () => {
    expect(faceGuideEmphasis('face-a', 'face-a', 'face-b')).toBe('selected')
    expect(faceGuideEmphasis('face-b', 'face-a', 'face-b')).toBe('hovered')
    expect(faceGuideEmphasis('face-c', 'face-a', 'face-b')).toBe('mapped')
    expect(faceGuideEmphasis('face-c', null, null)).toBe('mapped')
  })
})

function importedMeshDocument(
  faces: MappedFace[],
  width = 100,
  height = 80,
): ProjectDocument {
  const vertices = faces.flatMap((_, index) =>
    [0, 1, 2, 3].map((corner) => ({
      id: `imported-${index}-${corner}`,
      position: { x: corner % 2, y: Math.floor(corner / 2), z: 0 },
    })),
  )
  return createProject({
    id: 'project-imported-canvas',
    name: 'Imported canvas',
    parts: [
      createPart({
        id: 'part-imported',
        name: 'Imported',
        mesh: { vertices, faces },
      }),
    ],
    textures: [
      {
        id: 'imported-image',
        ownerPartId: 'part-imported',
        width,
        height,
        pixels: new Uint8Array(width * height * 4),
        kind: 'imported',
        source: {
          name: 'source.png',
          uri: 'source.png',
          mimeType: 'image/png',
          width,
          height,
          wrap: 'clamp',
        },
      },
    ],
  })
}

function importedFace(
  id: string,
  prefix: string,
  box: { left: number; top: number; right: number; bottom: number },
  width = 100,
  height = 80,
): MappedFace {
  return {
    id,
    vertexIds: [0, 1, 2, 3].map((corner) => `${prefix}-${corner}`),
    baseColor: [255, 255, 255, 255],
    textureId: 'imported-image',
    slot: 0,
    uvs: [
      { u: box.left / width, v: box.top / height },
      { u: box.right / width, v: box.top / height },
      { u: box.right / width, v: box.bottom / height },
      { u: box.left / width, v: box.bottom / height },
    ],
  }
}

describe('imported texture canvas', () => {
  it('fits large source images and leaves small ones at source resolution', () => {
    expect(
      fitTextureScale(1024, 512, { width: 344, height: 262 }),
    ).toBeCloseTo(344 / 1024)
    expect(fitTextureScale(16, 16, { width: 344, height: 262 })).toBe(1)
    expect(fitTextureScale(0, 16, { width: 344, height: 262 })).toBe(1)
    expect(fitTextureScale(16, 16, { width: 0, height: 262 })).toBe(1)
  })

  it('resolves imported paint targets by UV loop instead of the 32px slot', () => {
    const face = importedFace('face-imported', 'imported-0', {
      left: 60,
      top: 40,
      right: 80,
      bottom: 60,
    })
    const document = importedMeshDocument([face])

    expect(
      resolveFaceAtImagePixel(
        document,
        'part-imported',
        'imported-image',
        70,
        50,
      )?.id,
    ).toBe('face-imported')
    expect(
      resolveFaceAtImagePixel(
        document,
        'part-imported',
        'imported-image',
        10,
        10,
      ),
    ).toBeNull()
    expect(
      resolveMappedFaceAtImagePixel(
        document,
        'imported-image',
        70,
        50,
      )?.face.id,
    ).toBe('face-imported')
  })

  it('keeps an imported image inspectable but unpaintable for an unrelated part', () => {
    const face = importedFace('face-side', 'imported-0', {
      left: 60,
      top: 40,
      right: 80,
      bottom: 60,
    })
    const imported = importedMeshDocument([face])
    const unrelated = createPrimitivePart({
      id: 'part-unrelated-paint',
      name: 'Unrelated',
      kind: 'box',
    })
    const document = createProject({
      ...imported,
      parts: [...imported.parts, unrelated],
    })
    const side = imported.textures[0]

    // The unrelated part still lists and can inspect the imported image.
    expect(
      texturePagesForPart(document, unrelated.id).map((page) => page.id),
    ).toEqual([side.id])
    expect(mappedFacesOnTexture(document, side.id)).toEqual([
      { partId: 'part-imported', face },
    ])
    expect(
      resolveFaceAtImagePixel(document, unrelated.id, side.id, 70, 50),
    ).toBeNull()

    // A part with a mapped face on the image can paint it.
    expect(
      resolveFaceAtImagePixel(document, 'part-imported', side.id, 70, 50)?.id,
    ).toBe(face.id)
  })

  it('detects UV loops that share pixels across faces', () => {
    const box = { left: 60, top: 40, right: 80, bottom: 60 }
    const shared = importedFace('face-shared', 'imported-0', box)
    const sameBox = importedFace('face-same', 'imported-1', box)
    const away = importedFace('face-away', 'imported-2', {
      left: 0,
      top: 0,
      right: 20,
      bottom: 20,
    })
    const overlap = importedMeshDocument([shared, sameBox, away])

    expect(
      faceSharesUvPixels(overlap, 'imported-image', 'face-shared'),
    ).toBe(true)
    expect(
      faceSharesUvPixels(overlap, 'imported-image', 'face-away'),
    ).toBe(false)
    expect(
      uvPolygonsOverlap(
        faceUvPolygonPixels(shared, 100, 80),
        faceUvPolygonPixels(sameBox, 100, 80),
      ),
    ).toBe(true)
    expect(
      uvPolygonsOverlap(
        faceUvPolygonPixels(shared, 100, 80),
        faceUvPolygonPixels(away, 100, 80),
      ),
    ).toBe(false)
  })
})
