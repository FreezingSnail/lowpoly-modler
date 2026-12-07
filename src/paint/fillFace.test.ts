import { describe, expect, it } from 'vitest'
import {
  createPart,
  createProject,
  type MappedFace,
  type ProjectDocument,
  type Rgba,
  type TextureRecord,
  type Uv,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import {
  PAINT_PAGE_HEIGHT,
  PAINT_PAGE_WIDTH,
  projectAtlasTextureId,
} from './allocateUv'
import {
  facePaintBounds,
  facePaintWindow,
  fillFaceInDocument,
  fillFaceInSession,
  paintFacePixels,
  pointInPolygon,
  pointOnSegment,
  type PaintFacePixelsResult,
} from './fillFace'
import { slotPixelRect } from './pixelCoordinates'

const SENTINEL: Rgba = [9, 9, 9, 255]
const FILL: Rgba = [200, 50, 25, 255]

function solidPixels(width: number, height: number, color: Rgba): Uint8Array {
  const pixels = new Uint8Array(width * height * 4)
  for (let offset = 0; offset < pixels.length; offset += 4) {
    pixels[offset] = color[0]
    pixels[offset + 1] = color[1]
    pixels[offset + 2] = color[2]
    pixels[offset + 3] = color[3]
  }
  return pixels
}

function texel(pixels: Uint8Array, width: number, x: number, y: number): number[] {
  const offset = (y * width + x) * 4
  return Array.from(pixels.slice(offset, offset + 4))
}

function atlasPage(
  id = 'project-atlas',
  width = PAINT_PAGE_WIDTH,
  height = PAINT_PAGE_HEIGHT,
): TextureRecord {
  return {
    id,
    ownerPartId: 'part-paint',
    width,
    height,
    pixels: solidPixels(width, height, SENTINEL),
  }
}

function uvFromPixel(
  x: number,
  y: number,
  width: number,
  height: number,
): Uv {
  return { u: x / width, v: y / height }
}

function mappedFace(
  overrides: Partial<MappedFace> & Pick<MappedFace, 'uvs'>,
): MappedFace {
  return {
    id: 'face-target',
    vertexIds: ['v0', 'v1', 'v2', 'v3'],
    baseColor: [180, 170, 150, 255],
    textureId: 'project-atlas',
    slot: 3,
    ...overrides,
  }
}

function paint(
  texture: TextureRecord,
  face: MappedFace,
  color: Rgba = FILL,
): PaintFacePixelsResult {
  return paintFacePixels(texture, face, color)
}

function documentWith(
  texture: TextureRecord,
  face: MappedFace,
  extraFaces: MappedFace[] = [],
  extraTextures: TextureRecord[] = [],
): ProjectDocument {
  return createProject({
    id: 'project-fill',
    name: 'Fill face',
    parts: [
      createPart({
        id: 'part-paint',
        name: 'Paint target',
        mesh: {
          vertices: [
            { id: 'v0', position: { x: 0, y: 0, z: 0 } },
            { id: 'v1', position: { x: 1, y: 0, z: 0 } },
            { id: 'v2', position: { x: 1, y: 1, z: 0 } },
            { id: 'v3', position: { x: 0, y: 1, z: 0 } },
          ],
          faces: [face, ...extraFaces],
        },
      }),
    ],
    textures: [texture, ...extraTextures],
  })
}

/**
 * Right triangle in slot 3 (x 96..128, y 0..32) with a 45-degree sloped edge
 * that passes exactly through texel centres. The triangle deliberately stops
 * short of the slot's right and bottom padding.
 */
function slopedTriangleFace(): MappedFace {
  return mappedFace({
    vertexIds: ['v0', 'v1', 'v2'],
    uvs: [
      uvFromPixel(96.5, 0.5, PAINT_PAGE_WIDTH, PAINT_PAGE_HEIGHT),
      uvFromPixel(120.5, 0.5, PAINT_PAGE_WIDTH, PAINT_PAGE_HEIGHT),
      uvFromPixel(96.5, 24.5, PAINT_PAGE_WIDTH, PAINT_PAGE_HEIGHT),
    ],
  })
}

describe('paintFacePixels atlas coverage', () => {
  it('fills only texel centres inside a sloped triangle and its atlas slot', () => {
    const texture = atlasPage()
    const face = slopedTriangleFace()
    const original = Uint8Array.from(texture.pixels)
    const result = paint(texture, face)

    expect(result.changed).toBe(true)
    expect(result.pixels).not.toBe(texture.pixels)
    expect(texture.pixels).toEqual(original)

    // Vertex and edge centres are included: (96,0), (120,0), (96,24) and
    // (104,16) all lie on the hypotenuse x + y = 120.
    for (const [x, y] of [
      [96, 0],
      [120, 0],
      [96, 24],
      [104, 16],
    ]) {
      expect(texel(result.pixels, texture.width, x, y)).toEqual([...FILL])
    }

    // Padding, neighbouring slot, and pixels outside the polygon never move.
    for (const [x, y] of [
      [0, 0],
      [95, 0],
      [121, 0],
      [127, 0],
      [96, 25],
      [127, 31],
      [128, 0],
      [159, 31],
    ]) {
      expect(texel(result.pixels, texture.width, x, y)).toEqual([...SENTINEL])
    }

    // Independently enumerate the expected half-open triangle x 96..120,
    // y 0..24, x + y <= 120.
    for (let y = 0; y < texture.height; y += 1) {
      for (let x = 0; x < texture.width; x += 1) {
        const expectedFilled =
          x >= 96 && x <= 120 && y >= 0 && y <= 24 && x + y <= 120
        expect(texel(result.pixels, texture.width, x, y)).toEqual(
          expectedFilled ? [...FILL] : [...SENTINEL],
        )
      }
    }
  })

  it('preserves a neighbouring face and an unrelated texture byte-for-byte', () => {
    const texture = atlasPage()
    const neighbourFace = mappedFace({
      id: 'face-neighbour',
      slot: 4,
      uvs: [
        uvFromPixel(128.5, 0.5, PAINT_PAGE_WIDTH, PAINT_PAGE_HEIGHT),
        uvFromPixel(159.5, 0.5, PAINT_PAGE_WIDTH, PAINT_PAGE_HEIGHT),
        uvFromPixel(159.5, 31.5, PAINT_PAGE_WIDTH, PAINT_PAGE_HEIGHT),
        uvFromPixel(128.5, 31.5, PAINT_PAGE_WIDTH, PAINT_PAGE_HEIGHT),
      ],
    })
    const unrelated = {
      id: 'unrelated',
      ownerPartId: 'part-paint',
      width: 2,
      height: 2,
      pixels: Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8),
    }
    const target = slopedTriangleFace()
    const document = documentWith(texture, target, [neighbourFace], [unrelated])
    const before = Uint8Array.from(texture.pixels)
    const next = fillFaceInDocument(document, target.id, FILL)
    const after = next.textures.find((candidate) => candidate.id === texture.id)!
    const neighbourSlots = [
      slotPixelRect(neighbourFace.slot),
      // The target's own right/bottom slot padding also stays untouched.
      { x: 121, y: 0, width: 7, height: 32 },
    ]

    for (const rect of neighbourSlots) {
      for (let y = rect.y; y < rect.y + rect.height; y += 1) {
        for (let x = rect.x; x < rect.x + rect.width; x += 1) {
          expect(texel(after.pixels, texture.width, x, y)).toEqual(
            texel(before, texture.width, x, y),
          )
        }
      }
    }

    expect(next.textures.find((candidate) => candidate.id === 'unrelated')).toBe(
      unrelated,
    )
    expect(
      next.parts[0].mesh.faces.find((candidate) => candidate.id === target.id)
        ?.baseColor,
    ).toEqual([180, 170, 150, 255])
  })

  it('paints texels shared deliberately with another face UV loop', () => {
    const texture = atlasPage()
    const target = mappedFace({
      vertexIds: ['v0', 'v1', 'v2', 'v3'],
      uvs: [
        uvFromPixel(96.5, 0.5, PAINT_PAGE_WIDTH, PAINT_PAGE_HEIGHT),
        uvFromPixel(110.5, 0.5, PAINT_PAGE_WIDTH, PAINT_PAGE_HEIGHT),
        uvFromPixel(110.5, 14.5, PAINT_PAGE_WIDTH, PAINT_PAGE_HEIGHT),
        uvFromPixel(96.5, 14.5, PAINT_PAGE_WIDTH, PAINT_PAGE_HEIGHT),
      ],
    })
    const sharing = mappedFace({
      id: 'face-sharing',
      slot: target.slot,
      vertexIds: ['v0', 'v1', 'v2', 'v3'],
      uvs: target.uvs.map((uv) => ({ ...uv })),
    })
    const document = documentWith(texture, target, [sharing])

    const next = fillFaceInDocument(document, target.id, FILL)
    const pixels = next.textures[0].pixels

    // The second face does not own or reserve these texels; the shared
    // pixels are painted and therefore display the new colour through both.
    expect(texel(pixels, texture.width, 96, 0)).toEqual([...FILL])
    expect(texel(pixels, texture.width, 110, 14)).toEqual([...FILL])
    expect(texel(pixels, texture.width, 111, 0)).toEqual([...SENTINEL])
  })

  it('writes an overflow atlas page through its own slot window', () => {
    const page = atlasPage(projectAtlasTextureId(1))
    const face = mappedFace({
      textureId: page.id,
      slot: 64,
      uvs: [
        uvFromPixel(0.5, 0.5, PAINT_PAGE_WIDTH, PAINT_PAGE_HEIGHT),
        uvFromPixel(31.5, 0.5, PAINT_PAGE_WIDTH, PAINT_PAGE_HEIGHT),
        uvFromPixel(31.5, 31.5, PAINT_PAGE_WIDTH, PAINT_PAGE_HEIGHT),
        uvFromPixel(0.5, 31.5, PAINT_PAGE_WIDTH, PAINT_PAGE_HEIGHT),
      ],
    })

    const result = paint(page, face)

    expect(result.changed).toBe(true)
    expect(texel(result.pixels, page.width, 0, 0)).toEqual([...FILL])
    expect(texel(result.pixels, page.width, 31, 31)).toEqual([...FILL])
    expect(texel(result.pixels, page.width, 32, 0)).toEqual([...SENTINEL])
    expect(texel(result.pixels, page.width, 0, 32)).toEqual([...SENTINEL])
  })
})

describe('paintFacePixels legacy coverage', () => {
  it('uses the valid page window instead of an atlas slot for legacy faces', () => {
    const legacy: TextureRecord = {
      id: 'legacy-wall-texture',
      ownerPartId: 'part-paint',
      width: 8,
      height: 6,
      pixels: solidPixels(8, 6, SENTINEL),
    }
    const face = mappedFace({
      textureId: legacy.id,
      // A stale/non-atlas slot would clip this face out entirely.
      slot: 5,
      vertexIds: ['v0', 'v1', 'v2'],
      uvs: [
        uvFromPixel(0.5, 0.5, legacy.width, legacy.height),
        uvFromPixel(7.5, 0.5, legacy.width, legacy.height),
        uvFromPixel(0.5, 5.5, legacy.width, legacy.height),
      ],
    })

    expect(facePaintWindow(legacy, face)).toEqual({
      x: 0,
      y: 0,
      width: 8,
      height: 6,
    })

    const result = paint(legacy, face)

    expect(result.changed).toBe(true)
    for (let y = 0; y < legacy.height; y += 1) {
      for (let x = 0; x < legacy.width; x += 1) {
        // The sloped edge runs 5x + 7y = 41 in image coordinates, so a texel
        // centre at (x + 0.5, y + 0.5) is covered when 5x + 7y <= 35. The
        // boundary centres (0,5) and (7,0) are included.
        const expectedFilled = 5 * x + 7 * y <= 35
        expect(texel(result.pixels, legacy.width, x, y)).toEqual(
          expectedFilled ? [...FILL] : [...SENTINEL],
        )
      }
    }
  })

  it('clips an oversized legacy UV loop to the image page', () => {
    const legacy: TextureRecord = {
      id: 'legacy-tiled-texture',
      ownerPartId: 'part-paint',
      width: 4,
      height: 3,
      pixels: solidPixels(4, 3, SENTINEL),
    }
    const face = mappedFace({
      textureId: legacy.id,
      slot: 0,
      uvs: [
        { u: -1, v: -1 },
        { u: 2, v: -1 },
        { u: 2, v: 2 },
        { u: -1, v: 2 },
      ],
    })

    const result = paint(legacy, face)

    expect(result.changed).toBe(true)
    for (let y = 0; y < legacy.height; y += 1) {
      for (let x = 0; x < legacy.width; x += 1) {
        expect(texel(result.pixels, legacy.width, x, y)).toEqual([...FILL])
      }
    }
  })
})

describe('facePaintBounds', () => {
  it('returns the exact UV bounding rectangle on a compact atlas page', () => {
    const compact = atlasPage('project-atlas', 128, 128)
    const face = mappedFace({
      textureId: compact.id,
      slot: 5,
      vertexIds: ['v0', 'v1', 'v2'],
      uvs: [
        uvFromPixel(34.5, 34.5, compact.width, compact.height),
        uvFromPixel(62.5, 34.5, compact.width, compact.height),
        uvFromPixel(34.5, 62.5, compact.width, compact.height),
      ],
    })

    expect(facePaintBounds(compact, face)).toEqual({
      x: 34,
      y: 34,
      width: 29,
      height: 29,
    })

    const result = paint(compact, face)
    const slot = slotPixelRect(face.slot, compact.width, compact.height)
    expect(texel(result.pixels, compact.width, 34, 34)).toEqual([...FILL])
    expect(texel(result.pixels, compact.width, 33, 34)).toEqual([...SENTINEL])
    expect(texel(result.pixels, compact.width, 63, 34)).toEqual([...SENTINEL])
    // Byte-for-byte preservation outside the target slot.
    for (let y = 0; y < compact.height; y += 1) {
      for (let x = 0; x < compact.width; x += 1) {
        if (
          x >= slot.x &&
          x < slot.x + slot.width &&
          y >= slot.y &&
          y < slot.y + slot.height
        ) {
          continue
        }
        expect(texel(result.pixels, compact.width, x, y)).toEqual([...SENTINEL])
      }
    }
  })

  it('uses the local slot on an overflow atlas page', () => {
    const page = atlasPage(projectAtlasTextureId(1))
    const face = mappedFace({
      textureId: page.id,
      slot: 64,
      vertexIds: ['v0', 'v1', 'v2'],
      uvs: [
        uvFromPixel(0.5, 0.5, page.width, page.height),
        uvFromPixel(31.5, 0.5, page.width, page.height),
        uvFromPixel(0.5, 31.5, page.width, page.height),
      ],
    })

    expect(facePaintBounds(page, face)).toEqual({
      x: 0,
      y: 0,
      width: 32,
      height: 32,
    })
    const result = paint(page, face)
    expect(texel(result.pixels, page.width, 31, 0)).toEqual([...FILL])
    expect(texel(result.pixels, page.width, 31, 31)).toEqual([...SENTINEL])
    expect(texel(result.pixels, page.width, 32, 0)).toEqual([...SENTINEL])
  })

  it('uses the whole image for a legacy per-part page', () => {
    const legacy: TextureRecord = {
      id: 'legacy-wall-texture',
      ownerPartId: 'part-paint',
      width: 8,
      height: 6,
      pixels: solidPixels(8, 6, SENTINEL),
    }
    const face = mappedFace({
      textureId: legacy.id,
      slot: 5,
      vertexIds: ['v0', 'v1', 'v2'],
      uvs: [
        uvFromPixel(0.5, 0.5, legacy.width, legacy.height),
        uvFromPixel(7.5, 0.5, legacy.width, legacy.height),
        uvFromPixel(0.5, 5.5, legacy.width, legacy.height),
      ],
    })

    expect(facePaintBounds(legacy, face)).toEqual({
      x: 0,
      y: 0,
      width: 8,
      height: 6,
    })
    expect(facePaintWindow(legacy, face)).toEqual(facePaintBounds(legacy, face))
  })

  it('clamps the UV bounding rectangle to the image edges', () => {
    const imported: TextureRecord = {
      id: 'imported-photo',
      ownerPartId: 'part-paint',
      width: 10,
      height: 8,
      kind: 'imported',
      pixels: solidPixels(10, 8, SENTINEL),
    }
    const face = mappedFace({
      textureId: imported.id,
      slot: 0,
      vertexIds: ['v0', 'v1', 'v2', 'v3'],
      uvs: [
        uvFromPixel(-3, -2, imported.width, imported.height),
        uvFromPixel(12, -2, imported.width, imported.height),
        uvFromPixel(12, 9, imported.width, imported.height),
        uvFromPixel(-3, 9, imported.width, imported.height),
      ],
    })

    expect(facePaintBounds(imported, face)).toEqual({
      x: 0,
      y: 0,
      width: 10,
      height: 8,
    })
    const result = paint(imported, face)
    for (let y = 0; y < imported.height; y += 1) {
      for (let x = 0; x < imported.width; x += 1) {
        expect(texel(result.pixels, imported.width, x, y)).toEqual([...FILL])
      }
    }
  })

  it('returns a one-texel rectangle for a sub-texel UV span', () => {
    const imported: TextureRecord = {
      id: 'imported-tile',
      ownerPartId: 'part-paint',
      width: 16,
      height: 16,
      kind: 'imported',
      pixels: solidPixels(16, 16, SENTINEL),
    }
    const face = mappedFace({
      textureId: imported.id,
      slot: 0,
      vertexIds: ['v0', 'v1', 'v2', 'v3'],
      uvs: [
        uvFromPixel(4.2, 4.2, imported.width, imported.height),
        uvFromPixel(4.8, 4.2, imported.width, imported.height),
        uvFromPixel(4.8, 4.8, imported.width, imported.height),
        uvFromPixel(4.2, 4.8, imported.width, imported.height),
      ],
    })

    expect(facePaintBounds(imported, face)).toEqual({
      x: 4,
      y: 4,
      width: 1,
      height: 1,
    })
    const result = paint(imported, face)
    expect(texel(result.pixels, imported.width, 4, 4)).toEqual([...FILL])
    expect(texel(result.pixels, imported.width, 3, 4)).toEqual([...SENTINEL])
    expect(texel(result.pixels, imported.width, 5, 4)).toEqual([...SENTINEL])
  })

  it('returns null when the UV bounds miss the image', () => {
    const imported: TextureRecord = {
      id: 'imported-offset',
      ownerPartId: 'part-paint',
      width: 16,
      height: 16,
      kind: 'imported',
      pixels: solidPixels(16, 16, SENTINEL),
    }
    const offImage = mappedFace({
      textureId: imported.id,
      slot: 0,
      vertexIds: ['v0', 'v1', 'v2'],
      uvs: [
        uvFromPixel(20.5, 20.5, imported.width, imported.height),
        uvFromPixel(24.5, 20.5, imported.width, imported.height),
        uvFromPixel(20.5, 24.5, imported.width, imported.height),
      ],
    })

    expect(facePaintBounds(imported, offImage)).toBeNull()
    expect(paint(imported, offImage).changed).toBe(false)

    const collapsed = mappedFace({
      textureId: imported.id,
      slot: 0,
      vertexIds: ['v0', 'v1', 'v2'],
      uvs: [
        uvFromPixel(4, 4, imported.width, imported.height),
        uvFromPixel(4, 4, imported.width, imported.height),
        uvFromPixel(4, 4, imported.width, imported.height),
      ],
    })
    expect(facePaintBounds(imported, collapsed)).toBeNull()
    expect(paint(imported, collapsed).changed).toBe(false)
  })

  it('returns a finite image rectangle for huge finite legacy UV extents', () => {
    const imported: TextureRecord = {
      id: 'imported-extreme',
      ownerPartId: 'part-paint',
      width: 64,
      height: 64,
      kind: 'imported',
      pixels: solidPixels(64, 64, SENTINEL),
    }
    const face = mappedFace({
      textureId: imported.id,
      slot: 0,
      vertexIds: ['v0', 'v1', 'v2', 'v3'],
      uvs: [
        { u: -Number.MAX_VALUE, v: 0 },
        { u: Number.MAX_VALUE, v: 0 },
        { u: Number.MAX_VALUE, v: 1 },
        { u: -Number.MAX_VALUE, v: 1 },
      ],
    })

    const bounds = facePaintBounds(imported, face)
    expect(bounds).toEqual({ x: 0, y: 0, width: 64, height: 64 })
    expect(Number.isFinite(bounds!.width)).toBe(true)
    expect(Number.isFinite(bounds!.height)).toBe(true)
  })
})

describe('facePaintWindow imported classification', () => {
  it('treats an imported record as an image even when its ID resembles an atlas page', () => {
    const imported: TextureRecord = {
      id: 'project-atlas-page-2',
      ownerPartId: 'part-paint',
      width: 64,
      height: 64,
      kind: 'imported',
      pixels: solidPixels(64, 64, SENTINEL),
    }
    const face = mappedFace({
      textureId: imported.id,
      slot: 0,
      vertexIds: ['v0', 'v1', 'v2'],
      uvs: [
        uvFromPixel(40.5, 40.5, imported.width, imported.height),
        uvFromPixel(60.5, 40.5, imported.width, imported.height),
        uvFromPixel(40.5, 60.5, imported.width, imported.height),
      ],
    })

    expect(facePaintWindow(imported, face)).toEqual({
      x: 0,
      y: 0,
      width: 64,
      height: 64,
    })
    expect(facePaintBounds(imported, face)).toEqual({
      x: 40,
      y: 40,
      width: 21,
      height: 21,
    })
    expect(texel(paint(imported, face).pixels, imported.width, 40, 40)).toEqual([
      ...FILL,
    ])
  })
})

describe('paintFacePixels repeated UV corners', () => {
  it('paints only the triangle when imported UVs repeat an adjacent corner', () => {
    const imported: TextureRecord = {
      id: 'imported-scan',
      ownerPartId: 'part-paint',
      width: 12,
      height: 12,
      kind: 'imported',
      pixels: solidPixels(12, 12, SENTINEL),
    }
    const u = (x: number, y: number) =>
      uvFromPixel(x, y, imported.width, imported.height)
    const face = mappedFace({
      textureId: imported.id,
      slot: 0,
      vertexIds: ['v0', 'v1', 'v2', 'v3'],
      uvs: [u(2.5, 2.5), u(2.5, 2.5), u(9.5, 2.5), u(2.5, 9.5)],
    })

    expect(facePaintBounds(imported, face)).toEqual({
      x: 2,
      y: 2,
      width: 8,
      height: 8,
    })
    const result = paint(imported, face)

    // x + y <= 12 in texel-centre coordinates keeps the sloped edge inclusive.
    for (let y = 0; y < imported.height; y += 1) {
      for (let x = 0; x < imported.width; x += 1) {
        const inside = x >= 2 && y >= 2 && x + y <= 11
        expect(texel(result.pixels, imported.width, x, y)).toEqual(
          inside ? [...FILL] : [...SENTINEL],
        )
      }
    }
  })
})

describe('fillFaceInSession', () => {
  it('records one undo step, skips same-colour and empty fills, and restores bytes', () => {
    const texture = atlasPage()
    const emptyFace = mappedFace({
      id: 'face-empty',
      slot: 60,
      vertexIds: ['v0', 'v1', 'v2'],
      uvs: [
        uvFromPixel(10.5, 10.5, PAINT_PAGE_WIDTH, PAINT_PAGE_HEIGHT),
        uvFromPixel(12.5, 10.5, PAINT_PAGE_WIDTH, PAINT_PAGE_HEIGHT),
        uvFromPixel(10.5, 12.5, PAINT_PAGE_WIDTH, PAINT_PAGE_HEIGHT),
      ],
    })
    const document = documentWith(texture, slopedTriangleFace(), [emptyFace])
    const original = Uint8Array.from(texture.pixels)
    const session = new EditorSession(document)

    expect(fillFaceInSession(session, 'face-target', FILL)).toBe(true)
    expect(session.revision).toBe(1)
    expect(session.canUndo).toBe(true)
    const filled = session.document.textures[0].pixels
    expect(filled).not.toBe(texture.pixels)

    expect(fillFaceInSession(session, 'face-target', FILL)).toBe(false)
    expect(fillFaceInSession(session, 'face-empty', FILL)).toBe(false)
    expect(session.revision).toBe(1)

    expect(session.undo()).toBe(true)
    expect(session.revision).toBe(2)
    expect(session.document.textures[0].pixels).toEqual(original)
    expect(session.canUndo).toBe(false)
  })
})

describe('pointInPolygon', () => {
  it('keeps real short segments as segments', () => {
    const a = { x: 1, y: 1 }
    const b = { x: 1.0005, y: 1 }

    expect(pointOnSegment({ x: 1.00025, y: 1 }, a, b)).toBe(true)
    expect(pointOnSegment({ x: 1.00025, y: 1.01 }, a, b)).toBe(false)
  })

  it('includes boundary centres and rejects outside points', () => {
    const polygon = [
      { x: 0, y: 0 },
      { x: 4, y: 0 },
      { x: 0, y: 4 },
    ]

    expect(pointInPolygon({ x: 0.5, y: 0.5 }, polygon)).toBe(true)
    expect(pointInPolygon({ x: 2, y: 2 }, polygon)).toBe(true)
    expect(pointInPolygon({ x: 4.5, y: 0.5 }, polygon)).toBe(false)
    expect(pointInPolygon({ x: 0.5, y: 4.5 }, polygon)).toBe(false)
  })
})
