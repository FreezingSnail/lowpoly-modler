import { describe, expect, it } from 'vitest'
import {
  createProject,
  type MappedFace,
  type ProjectDocument,
  type Rgba,
  type TextureRecord,
} from '../editor/document'
import { createPrimitivePart } from '../editor/primitives'
import { encodeProjectArchive, decodeProjectArchive } from '../storage/projectArchive'
import {
  PAINT_SLOT_SIZE,
  PROJECT_ATLAS_TEXTURE_ID,
  allocateUv,
  paintSlotLocation,
  projectAtlasPages,
  projectAtlasTextureId,
} from './allocateUv'
import { resizeProjectTexture } from './resizeTexture'
import { PaintStroke } from './stroke'
import { facePaintWindow } from './fillFace'
import { slotPixelRect } from './pixelCoordinates'
import {
  PAINT_SLOT_SIZE as SLOT_SIZE,
  paintPageCapacity,
  projectTextureSize,
} from './textureSize'
import { resolveFaceAtImagePixel } from '../ui/textureCanvasGeometry'

const RED: Rgba = [220, 40, 30, 255]
const BLUE: Rgba = [20, 80, 220, 255]

function boxPart(id: string) {
  return createPrimitivePart({ id, name: id, kind: 'box' })
}

function allFaceIds(part: ReturnType<typeof boxPart>): string[] {
  return part.mesh.faces.map((face) => face.id)
}

function mappedFace(
  document: ProjectDocument,
  faceId: string,
): { partId: string; face: MappedFace } {
  for (const part of document.parts) {
    const face = part.mesh.faces.find((candidate) => candidate.id === faceId)
    if (face !== undefined) {
      if (face.textureId === null) {
        throw new Error(`face ${faceId} is not mapped`)
      }
      return { partId: part.id, face }
    }
  }
  throw new Error(`missing face ${faceId}`)
}

function textureFor(
  document: ProjectDocument,
  face: MappedFace,
): TextureRecord {
  const texture = document.textures.find(
    (candidate) => candidate.id === face.textureId,
  )
  if (texture === undefined) {
    throw new Error(`missing texture ${face.textureId}`)
  }
  return texture
}

function slotBlock(
  texture: TextureRecord,
  slot: number,
): Uint8Array {
  const location = paintSlotLocation(slot, texture.width, texture.height)
  const block = new Uint8Array(PAINT_SLOT_SIZE * PAINT_SLOT_SIZE * 4)
  for (let row = 0; row < PAINT_SLOT_SIZE; row += 1) {
    const start =
      ((location.y + row) * texture.width + location.x) * 4
    block.set(
      texture.pixels.subarray(start, start + PAINT_SLOT_SIZE * 4),
      row * PAINT_SLOT_SIZE * 4,
    )
  }
  return block
}

function paintSlot(
  document: ProjectDocument,
  textureId: string,
  slot: number,
  color: Rgba,
): ProjectDocument {
  return {
    ...document,
    textures: document.textures.map((texture) => {
      if (texture.id !== textureId) {
        return texture
      }
      const location = paintSlotLocation(
        slot,
        texture.width,
        texture.height,
      )
      const pixels = texture.pixels.slice()
      for (let row = 0; row < PAINT_SLOT_SIZE; row += 1) {
        for (let column = 0; column < PAINT_SLOT_SIZE; column += 1) {
          const offset =
            ((location.y + row) * texture.width +
              location.x +
              column) *
            4
          pixels.set(color, offset)
        }
      }
      return { ...texture, pixels }
    }),
  }
}

describe('project texture size presets', () => {
  it('keeps 256 x 265 as the default and exposes a compact 128 x 128 preset', () => {
    const document = createProject()
    expect(projectTextureSize(document)).toEqual({
      width: 256,
      height: 265,
    })
    expect(paintPageCapacity(256, 265)).toBe(64)
    expect(paintPageCapacity(128, 128)).toBe(16)
    expect(SLOT_SIZE).toBe(32)
  })

  it('allocates compact pages at 128 x 128 and overflows at 16 faces', () => {
    const boxA = boxPart('box-a')
    const boxB = boxPart('box-b')
    const boxC = boxPart('box-c')
    const start = createProject({
      parts: [boxA, boxB, boxC],
      textureSize: { width: 128, height: 128 },
    })

    const first = allocateUv(start, boxA.id, allFaceIds(boxA))
    const second = allocateUv(first.document, boxB.id, allFaceIds(boxB))
    const third = allocateUv(second.document, boxC.id, allFaceIds(boxC))

    const pages = projectAtlasPages(third.document)
    expect(pages.map((page) => [page.width, page.height])).toEqual([
      [128, 128],
      [128, 128],
    ])
    expect(pages.map((page) => page.id)).toEqual([
      PROJECT_ATLAS_TEXTURE_ID,
      projectAtlasTextureId(1),
    ])

    const pageTwoFaces = third.document.parts.flatMap((part) =>
      part.mesh.faces.filter(
        (face) => face.textureId === projectAtlasTextureId(1),
      ),
    )
    expect(pageTwoFaces).toHaveLength(2)
    for (const face of pageTwoFaces) {
      const location = paintSlotLocation(face.slot!, 128, 128)
      expect(location.pageIndex).toBe(1)
      expect(location.localSlot).toBeLessThan(16)
      for (const uv of face.uvs!) {
        expect(uv.u * 128).toBeGreaterThanOrEqual(location.x)
        expect(uv.u * 128).toBeLessThanOrEqual(location.x + PAINT_SLOT_SIZE)
        expect(uv.v * 128).toBeGreaterThanOrEqual(location.y)
        expect(uv.v * 128).toBeLessThanOrEqual(location.y + PAINT_SLOT_SIZE)
      }
    }

    const reopened = decodeProjectArchive(encodeProjectArchive(third.document))
    const reopenedPages = projectAtlasPages(reopened)
    expect(reopenedPages.map((page) => [page.width, page.height])).toEqual([
      [128, 128],
      [128, 128],
    ])
    expect(reopened.textures.map((texture) => texture.pixels)).toEqual(
      third.document.textures.map((texture) => texture.pixels),
    )
    for (const part of third.document.parts) {
      expect(
        reopened.parts
          .find((candidate) => candidate.id === part.id)!
          .mesh.faces.filter((face) => face.textureId !== null),
      ).toEqual(part.mesh.faces.filter((face) => face.textureId !== null))
    }
  })

  it('paints compact atlas texels from 3D and 2D samples', () => {
    const box = boxPart('paint-box')
    const start = createProject({
      parts: [box],
      textureSize: { width: 128, height: 128 },
    })
    const allocated = allocateUv(start, box.id, allFaceIds(box))
    const faceId = allFaceIds(box)[0]
    const { partId, face } = mappedFace(allocated.document, faceId)
    const texture = textureFor(allocated.document, face)
    const location = paintSlotLocation(face.slot, texture.width, texture.height)
    const x = location.x + 8.5
    const y = location.y + 8.5

    expect(facePaintWindow(texture, face)).toEqual(
      slotPixelRect(face.slot, texture.width, texture.height),
    )

    const stroke = new PaintStroke(allocated.document, {
      tool: 'pencil',
      color: RED,
    })
    expect(
      stroke.addSample({
        textureId: texture.id,
        slot: face.slot,
        faceId: face.id,
        x,
        y,
        origin: '3d',
      }),
    ).toBe(true)

    const painted = stroke.document.textures.find(
      (candidate) => candidate.id === texture.id,
    )!
    const offset = (Math.floor(y) * painted.width + Math.floor(x)) * 4
    expect([...painted.pixels.subarray(offset, offset + 4)]).toEqual(RED)

    const second = new PaintStroke(stroke.document, {
      tool: 'pencil',
      color: BLUE,
    })
    expect(
      second.addSample({
        textureId: texture.id,
        slot: face.slot,
        faceId: face.id,
        x: x + 1,
        y: y + 1,
        origin: '2d',
      }),
    ).toBe(true)
    const secondPainted = second.document.textures.find(
      (candidate) => candidate.id === texture.id,
    )!
    const secondOffset =
      (Math.floor(y + 1) * secondPainted.width + Math.floor(x + 1)) * 4
    expect([...secondPainted.pixels.subarray(secondOffset, secondOffset + 4)]).toEqual(
      BLUE,
    )

    expect(
      resolveFaceAtImagePixel(
        allocated.document,
        partId,
        texture.id,
        x,
        y,
      )?.id,
    ).toBe(face.id)
    expect(
      resolveFaceAtImagePixel(
        allocated.document,
        partId,
        texture.id,
        x,
        -1,
      ),
    ).toBeNull()
  })
})

describe('project texture resize', () => {
  it('reflows painted default atlas slots into a compact page without losing paint', () => {
    const box = boxPart('resize-box')
    let document = createProject({ parts: [box] })
    document = allocateUv(document, box.id, allFaceIds(box)).document

    const before = new Map<
      string,
      { block: Uint8Array; slot: number; location: ReturnType<typeof paintSlotLocation> }
    >()
    const texture = document.textures[0]
    document = paintSlot(document, texture.id, 0, RED)
    document = paintSlot(document, texture.id, 5, BLUE)

    for (const faceId of allFaceIds(box)) {
      const { face } = mappedFace(document, faceId)
      const source = textureFor(document, face)
      before.set(faceId, {
        block: slotBlock(source, face.slot),
        slot: face.slot,
        location: paintSlotLocation(face.slot, source.width, source.height),
      })
    }

    const resized = resizeProjectTexture(document, 128, 128)
    expect(projectTextureSize(resized)).toEqual({ width: 128, height: 128 })
    expect(resized.textures).toHaveLength(1)
    expect(resized.textures[0].width).toBe(128)
    expect(resized.textures[0].height).toBe(128)

    for (const [faceId, old] of before) {
      const { face } = mappedFace(resized, faceId)
      const target = textureFor(resized, face)
      expect(slotBlock(target, face.slot)).toEqual(old.block)
      const location = paintSlotLocation(
        face.slot,
        target.width,
        target.height,
      )
      expect(face.uvs).toHaveLength(4)
      for (const uv of face.uvs) {
        expect(uv.u * target.width).toBeGreaterThanOrEqual(location.x)
        expect(uv.u * target.width).toBeLessThanOrEqual(
          location.x + PAINT_SLOT_SIZE,
        )
        expect(uv.v * target.height).toBeGreaterThanOrEqual(location.y)
        expect(uv.v * target.height).toBeLessThanOrEqual(
          location.y + PAINT_SLOT_SIZE,
        )
      }
    }

    const reopened = decodeProjectArchive(encodeProjectArchive(resized))
    expect(projectTextureSize(reopened)).toEqual({ width: 128, height: 128 })
    expect(reopened.textures[0].width).toBe(128)
    expect(reopened.textures[0].height).toBe(128)
    expect(reopened.textures[0].pixels).toEqual(resized.textures[0].pixels)
    for (const faceId of allFaceIds(box)) {
      expect(mappedFace(reopened, faceId).face).toEqual(
        mappedFace(resized, faceId).face,
      )
    }
  })

  it('keeps named-material bindings and emissive carriers when reflowing slots', () => {
    const box = boxPart('resize-materials-box')
    let document = createProject({ parts: [box] })
    document = allocateUv(document, box.id, allFaceIds(box)).document
    const boundFaceId = allFaceIds(box)[0]
    document = {
      ...document,
      materials: [
        { id: 'mat-steel', name: 'Steel', color: [100, 110, 120, 255] },
      ],
      parts: document.parts.map((part) => ({
        ...part,
        mesh: {
          ...part.mesh,
          faces: part.mesh.faces.map((face) =>
            face.id === boundFaceId
              ? {
                  ...face,
                  materialId: 'mat-steel',
                  emissive: [0.25, 0.5, 0.75] as [number, number, number],
                }
              : face,
          ),
        },
      })),
    }

    const resized = resizeProjectTexture(document, 128, 128)
    const { face } = mappedFace(resized, boundFaceId)

    expect(face.materialId).toBe('mat-steel')
    expect(face.emissive).toEqual([0.25, 0.5, 0.75])
  })

  it('records a size on an unpainted project without touching other textures', () => {
    const box = boxPart('unpainted-box')
    const pixels = new Uint8Array(2 * 2 * 4)
    const imported: TextureRecord = {
      id: 'imported-image',
      ownerPartId: box.id,
      width: 2,
      height: 2,
      pixels,
      kind: 'imported',
      source: {
        name: 'image.png',
        uri: null,
        mimeType: 'image/png',
        width: 2,
        height: 2,
        wrap: 'clamp',
      },
    }
    const document = createProject({ parts: [box], textures: [imported] })
    const resized = resizeProjectTexture(document, 128, 128)

    expect(projectTextureSize(resized)).toEqual({ width: 128, height: 128 })
    expect(resized.textures).toEqual([imported])
  })

  it('refuses unsupported sizes and unsafe mappings before changing state', () => {
    const box = boxPart('unsafe-box')
    const start = createProject({ parts: [box] })
    const allocated = allocateUv(start, box.id, allFaceIds(box))

    expect(() => resizeProjectTexture(allocated.document, 100, 100)).toThrow(
      /Supported sizes/,
    )
    expect(allocated.document.textureSize).toEqual({
      width: 256,
      height: 265,
    })

    const [firstFaceId] = allFaceIds(box)
    const damaged: ProjectDocument = {
      ...allocated.document,
      parts: allocated.document.parts.map((part) => ({
        ...part,
        mesh: {
          ...part.mesh,
          faces: part.mesh.faces.map((face) =>
            face.id === firstFaceId && face.textureId !== null
              ? {
                  ...face,
                  uvs: face.uvs.map((uv) => ({
                    u: uv.u + 0.5,
                    v: uv.v,
                  })),
                }
              : face,
          ),
        },
      })),
    }

    expect(() => resizeProjectTexture(damaged, 128, 128)).toThrow(
      /UVs leave its 32 x 32 slot/,
    )
  })

  it('still treats a project with no explicit size as the 256 x 265 default', () => {
    const box = boxPart('legacy-box')
    const legacy = createProject({ parts: [box] })
    delete legacy.textureSize

    const allocated = allocateUv(legacy, box.id, allFaceIds(box))
    expect(allocated.document.textures[0].width).toBe(256)
    expect(allocated.document.textures[0].height).toBe(265)
    expect(projectTextureSize(allocated.document)).toEqual({
      width: 256,
      height: 265,
    })
  })
})
