import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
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
} from '../editor/document'
import { EditorSession } from '../editor/session'
import {
  decodeProjectArchive,
  encodeProjectArchive,
} from '../storage/projectArchive'
import {
  packTextureSheet,
  planPackTextureSheet,
} from './packTextureSheet'

const NEUTRAL = [200, 200, 200, 255] as const

type Color = readonly [number, number, number, number]

function importedTexture(
  id: string,
  name: string,
  width: number,
  height: number,
  ownerPartId: string,
): TextureRecord {
  const pixels = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 4
      pixels[offset] = (x * 29 + y * 7 + 11) & 255
      pixels[offset + 1] = (x * 5 + y * 31 + 23) & 255
      pixels[offset + 2] = (x * 17 + y * 13 + 47) & 255
      pixels[offset + 3] = 255
    }
  }
  return {
    id,
    ownerPartId,
    width,
    height,
    pixels,
    kind: 'imported',
    source: {
      name,
      uri: null,
      mimeType: 'image/png',
      width,
      height,
      wrap: 'clamp',
    },
  }
}

function fullUvs(): Uv[] {
  return [
    { u: 0, v: 0 },
    { u: 1, v: 0 },
    { u: 1, v: 1 },
    { u: 0, v: 1 },
  ]
}

/** A one-face quad at `z`, optionally mapped. */
function quadPart(
  partId: string,
  faceId: string,
  options: {
    textureId: string | null
    uvs?: Uv[]
    baseColor?: Color
    z?: number
  },
): PartRecord {
  const z = options.z ?? 0
  const vertexIds = ['a', 'b', 'c', 'd'].map((corner) => `${partId}-${corner}`)
  const positions = [
    { x: 0, y: 0, z },
    { x: 1, y: 0, z },
    { x: 1, y: 1, z },
    { x: 0, y: 1, z },
  ]
  const face: Face =
    options.textureId === null
      ? {
          id: faceId,
          vertexIds,
          baseColor: options.baseColor ?? NEUTRAL,
          textureId: null,
          slot: null,
          uvs: null,
        }
      : {
          id: faceId,
          vertexIds,
          baseColor: options.baseColor ?? NEUTRAL,
          textureId: options.textureId,
          slot: 0,
          uvs: options.uvs ?? fullUvs(),
        }

  return createPart({
    id: partId,
    name: partId,
    mesh: {
      vertices: positions.map((position, index) => ({
        id: vertexIds[index],
        position,
      })),
      faces: [face],
    },
  })
}

function camperDocument(): {
  document: ProjectDocument
  side: TextureRecord
  front: TextureRecord
  scope: string[]
} {
  const side = importedTexture(
    'tex-side',
    'bosozoku-camper-side',
    512,
    256,
    'side-part',
  )
  const front = importedTexture(
    'tex-front',
    'bosozoku-camper-front',
    256,
    128,
    'front-part',
  )
  const document = createProject({
    id: 'project-pack',
    name: 'Pack',
    parts: [
      quadPart('side-part', 'side-face', { textureId: side.id }),
      quadPart('front-part', 'front-face', { textureId: front.id }),
      quadPart('solid-one', 'solid-one', {
        textureId: null,
        baseColor: [10, 20, 30, 255],
        z: 0,
      }),
      quadPart('solid-two', 'solid-two', {
        textureId: null,
        baseColor: [40, 50, 60, 255],
        z: 1,
      }),
    ],
    textures: [side, front],
  })
  return {
    document,
    side,
    front,
    scope: ['side-part', 'front-part', 'solid-one', 'solid-two'],
  }
}

function sourcePixel(
  texture: TextureRecord,
  x: number,
  y: number,
): readonly [number, number, number, number] {
  const offset = (y * texture.width + x) * 4
  return [
    texture.pixels[offset],
    texture.pixels[offset + 1],
    texture.pixels[offset + 2],
    texture.pixels[offset + 3],
  ]
}

function sheetPixel(
  document: ProjectDocument,
  sheetId: string,
  x: number,
  y: number,
): readonly [number, number, number, number] {
  const sheet = document.textures.find((texture) => texture.id === sheetId)!
  return sourcePixel(sheet, x, y)
}

function mappedFace(part: PartRecord, faceId: string): MappedFace {
  const face = part.mesh.faces.find((candidate) => candidate.id === faceId)
  if (face === undefined || face.textureId === null) {
    throw new Error(`missing mapped face ${faceId}`)
  }
  return face as MappedFace
}

describe('packTextureSheet source regions', () => {
  it('copies both imported images at source resolution and remaps every scoped face', () => {
    const { document, side, front, scope } = camperDocument()
    const result = packTextureSheet(document, scope)
    expect(result.ok).toBe(true)
    if (!result.ok) return

    assertValidProjectDocument(result.document)
    expect(result.report.sourceRegions).toBe(2)
    expect(result.report.solidIslands).toBe(2)
    expect(result.report.inScopeFaces).toBe(4)
    expect(result.report.mappedFaces).toBe(2)
    expect(result.report.solidFaces).toBe(2)

    const sideRegion = result.report.regions.find(
      (region) => region.textureId === side.id,
    )!
    const frontRegion = result.report.regions.find(
      (region) => region.textureId === front.id,
    )!
    expect(sideRegion.sheetRect.width).toBe(512)
    expect(sideRegion.sheetRect.height).toBe(256)
    expect(frontRegion.sheetRect.width).toBe(256)
    expect(frontRegion.sheetRect.height).toBe(128)

    for (let y = 0; y < side.height; y += 1) {
      for (let x = 0; x < side.width; x += 1) {
        expect(
          sheetPixel(
            result.document,
            result.report.sheetTextureId,
            sideRegion.sheetRect.x + x,
            sideRegion.sheetRect.y + y,
          ),
        ).toEqual(sourcePixel(side, x, y))
      }
    }
    for (let y = 0; y < front.height; y += 1) {
      for (let x = 0; x < front.width; x += 1) {
        expect(
          sheetPixel(
            result.document,
            result.report.sheetTextureId,
            frontRegion.sheetRect.x + x,
            frontRegion.sheetRect.y + y,
          ),
        ).toEqual(sourcePixel(front, x, y))
      }
    }

    for (const part of result.document.parts) {
      for (const face of part.mesh.faces) {
        expect(face.textureId).toBe(result.report.sheetTextureId)
      }
    }

    const sheet = result.document.textures.find(
      (texture) => texture.id === result.report.sheetTextureId,
    )!
    expect(sheet.kind).toBe('imported')
    expect(sheet.source?.name).toBe('Packed simplify sheet')
    expect(sheet.source?.uri).toBeNull()
    expect(sheet.source?.mimeType).toBe('image/png')
    expect(sheet.source?.wrap).toBe('clamp')
    expect(sheet.width).toBe(result.report.width)
    expect(sheet.height).toBe(result.report.height)
    expect(result.report.removedTextureIds.sort()).toEqual(
      [side.id, front.id].sort(),
    )
  })

  it('replicates region edges into the one-pixel gutter', () => {
    const { document, side, scope } = camperDocument()
    const result = packTextureSheet(document, scope)
    expect(result.ok).toBe(true)
    if (!result.ok) return

    const region = result.report.regions.find(
      (candidate) => candidate.textureId === side.id,
    )!
    const { x, y, width, height } = region.sheetRect
    for (let offset = 0; offset < width; offset += 1) {
      expect(
        sheetPixel(result.document, result.report.sheetTextureId, x + offset, y - 1),
      ).toEqual(sourcePixel(side, offset, 0))
      expect(
        sheetPixel(
          result.document,
          result.report.sheetTextureId,
          x + offset,
          y + height,
        ),
      ).toEqual(sourcePixel(side, offset, side.height - 1))
    }
    for (let offset = 0; offset < height; offset += 1) {
      expect(
        sheetPixel(result.document, result.report.sheetTextureId, x - 1, y + offset),
      ).toEqual(sourcePixel(side, 0, offset))
      expect(
        sheetPixel(
          result.document,
          result.report.sheetTextureId,
          x + width,
          y + offset,
        ),
      ).toEqual(sourcePixel(side, side.width - 1, offset))
    }
  })

  it('keeps overlapping source faces in one region and on identical sheet pixels', () => {
    const texture = importedTexture('tex-overlap', 'overlap', 8, 8, 'overlap-part')
    const vertexIds = ['a', 'b', 'c', 'd'].map((corner) => `overlap-${corner}`)
    const full: Face = {
      id: 'full-face',
      vertexIds,
      baseColor: NEUTRAL,
      textureId: texture.id,
      slot: 0,
      uvs: fullUvs(),
    }
    const cropped: Face = {
      id: 'cropped-face',
      vertexIds,
      baseColor: NEUTRAL,
      textureId: texture.id,
      slot: 1,
      uvs: [
        { u: 0.5, v: 0.5 },
        { u: 1, v: 0.5 },
        { u: 1, v: 1 },
        { u: 0.5, v: 1 },
      ],
    }
    const part = createPart({
      id: 'overlap-part',
      name: 'Overlap',
      mesh: {
        vertices: vertexIds.map((id, index) => ({
          id,
          position: { x: index === 1 || index === 2 ? 1 : 0, y: index >= 2 ? 1 : 0, z: 0 },
        })),
        faces: [full, cropped],
      },
    })
    const document = createProject({
      id: 'project-overlap',
      name: 'Overlap',
      parts: [part],
      textures: [texture],
    })

    const result = packTextureSheet(document, ['overlap-part'])
    expect(result.ok).toBe(true)
    if (!result.ok) return

    expect(result.report.sourceRegions).toBe(1)
    const region = result.report.regions[0]
    expect(region.faceIds.sort()).toEqual(['cropped-face', 'full-face'])
    expect(region.sourceRect).toEqual({ x: 0, y: 0, width: 8, height: 8 })
    expect(region.sheetRect.width).toBe(8)
    expect(region.sheetRect.height).toBe(8)

    const sheet = result.document.textures.find(
      (candidate) => candidate.id === result.report.sheetTextureId,
    )!
    const packedPart = result.document.parts[0]
    const packedFull = mappedFace(packedPart, 'full-face')
    const packedCropped = mappedFace(packedPart, 'cropped-face')
    const sharedSource = { u: 1, v: 1 }
    const expected = {
      u: (region.sheetRect.x + sharedSource.u * texture.width - region.sourceRect!.x) / sheet.width,
      v: (region.sheetRect.y + sharedSource.v * texture.height - region.sourceRect!.y) / sheet.height,
    }
    expect(packedFull.uvs[2]).toEqual(expected)
    expect(packedCropped.uvs[2]).toEqual(expected)

    for (let y = 0; y < 8; y += 1) {
      for (let x = 0; x < 8; x += 1) {
        expect(
          sheetPixel(result.document, result.report.sheetTextureId, region.sheetRect.x + x, region.sheetRect.y + y),
        ).toEqual(sourcePixel(texture, x, y))
      }
    }
  })

  it('preserves clamp-to-edge appearance for raw UVs outside the image', () => {
    const texture = importedTexture('tex-clamp', 'clamp', 4, 4, 'clamp-part')
    const part = quadPart('clamp-part', 'clamp-face', {
      textureId: texture.id,
      uvs: [
        { u: -0.5, v: -0.5 },
        { u: 1.5, v: -0.5 },
        { u: 1.5, v: 1.5 },
        { u: -0.5, v: 1.5 },
      ],
    })
    const document = createProject({
      id: 'project-clamp',
      name: 'Clamp',
      parts: [part],
      textures: [texture],
    })

    const result = packTextureSheet(document, ['clamp-part'])
    expect(result.ok).toBe(true)
    if (!result.ok) return

    const region = result.report.regions[0]
    expect(region.sourceRect).toEqual({ x: -2, y: -2, width: 8, height: 8 })
    const { x, y } = region.sheetRect

    expect(
      sheetPixel(result.document, result.report.sheetTextureId, x, y),
    ).toEqual(sourcePixel(texture, 0, 0))
    expect(
      sheetPixel(result.document, result.report.sheetTextureId, x + 7, y + 7),
    ).toEqual(sourcePixel(texture, 3, 3))
    expect(
      sheetPixel(result.document, result.report.sheetTextureId, x, y + 7),
    ).toEqual(sourcePixel(texture, 0, 3))

    // Gutter replicates the region edge, not a neighbouring source texel.
    expect(
      sheetPixel(result.document, result.report.sheetTextureId, x - 1, y + 3),
    ).toEqual(sheetPixel(result.document, result.report.sheetTextureId, x, y + 3))

    const sheet = result.document.textures.find(
      (candidate) => candidate.id === result.report.sheetTextureId,
    )!
    const face = mappedFace(result.document.parts[0], 'clamp-face')
    expect(face.uvs[0].u).toBeCloseTo(x / sheet.width, 12)
    expect(face.uvs[0].v).toBeCloseTo(y / sheet.height, 12)
    expect(face.uvs[2].u).toBeCloseTo((x + 8) / sheet.width, 12)
  })
})

describe('packTextureSheet solid islands', () => {
  it('gives every solid face an independent padded island with texel-centre UVs', () => {
    const { document, scope } = camperDocument()
    const result = packTextureSheet(document, scope)
    expect(result.ok).toBe(true)
    if (!result.ok) return

    const sheet = result.document.textures.find(
      (candidate) => candidate.id === result.report.sheetTextureId,
    )!
    const solids = result.report.regions.filter((region) => region.kind === 'solid')
    expect(solids).toHaveLength(2)
    expect(solids[0].sheetRect).not.toEqual(solids[1].sheetRect)

    for (const region of solids) {
      const { x, y, width, height } = region.sheetRect
      expect(width).toBe(32)
      expect(height).toBe(32)
      const face = result.document.parts
        .flatMap((part) => part.mesh.faces)
        .find((candidate) => candidate.id === region.faceIds[0]) as MappedFace
      const color = face.baseColor
      for (let row = 0; row < height; row += 1) {
        for (let column = 0; column < width; column += 1) {
          expect(
            sheetPixel(
              result.document,
              result.report.sheetTextureId,
              x + column,
              y + row,
            ),
          ).toEqual(color)
        }
      }
      // The gutter uses the same solid colour, so neighbours cannot bleed in.
      expect(
        sheetPixel(result.document, result.report.sheetTextureId, x - 1, y - 1),
      ).toEqual(color)

      for (const uv of face.uvs) {
        const pixelX = uv.u * sheet.width - 0.5
        const pixelY = uv.v * sheet.height - 0.5
        expect(pixelX).toBeGreaterThanOrEqual(x - 1e-9)
        expect(pixelX).toBeLessThanOrEqual(x + width - 1 + 1e-9)
        expect(pixelY).toBeGreaterThanOrEqual(y - 1e-9)
        expect(pixelY).toBeLessThanOrEqual(y + height - 1 + 1e-9)
      }
    }
  })
})

describe('packTextureSheet scope and cleanup', () => {
  it('leaves out-of-scope, hidden and locked parts and their referenced bytes untouched', () => {
    const solo = importedTexture('tex-solo', 'solo', 8, 8, 'scope-a')
    const shared = importedTexture('tex-shared', 'shared', 8, 8, 'scope-b')
    const document = createProject({
      id: 'project-scope',
      name: 'Scope',
      parts: [
        quadPart('scope-a', 'scope-a-face', { textureId: solo.id }),
        quadPart('scope-b', 'scope-b-face', { textureId: shared.id }),
        quadPart('hidden-part', 'hidden-face', {
          textureId: shared.id,
          z: 2,
        }),
        quadPart('locked-part', 'locked-face', {
          textureId: null,
          baseColor: [1, 2, 3, 255],
          z: 3,
        }),
      ],
      textures: [solo, shared],
    })
    const beforeHidden = document.parts.find((part) => part.id === 'hidden-part')!
    const beforeLocked = document.parts.find((part) => part.id === 'locked-part')!
    const beforeShared = document.textures.find(
      (texture) => texture.id === shared.id,
    )!

    const result = packTextureSheet(document, ['scope-a', 'scope-b'])
    expect(result.ok).toBe(true)
    if (!result.ok) return

    assertValidProjectDocument(result.document)
    expect(
      result.document.parts.find((part) => part.id === 'hidden-part'),
    ).toBe(beforeHidden)
    expect(
      result.document.parts.find((part) => part.id === 'locked-part'),
    ).toBe(beforeLocked)

    const keptShared = result.document.textures.find(
      (texture) => texture.id === shared.id,
    )!
    expect(keptShared.pixels).toBe(beforeShared.pixels)
    expect(keptShared.width).toBe(beforeShared.width)
    expect(keptShared.height).toBe(beforeShared.height)
    expect(keptShared.source).toEqual(beforeShared.source)
    // scope-b owned the shared image but now uses the sheet; the retained
    // record is reassigned to the first part that still references it.
    expect(keptShared.ownerPartId).toBe('hidden-part')
    expect(result.report.removedTextureIds).toEqual([solo.id])
    expect(result.report.retainedTextureIds).toContain(shared.id)
    expect(
      mappedFace(
        result.document.parts.find((part) => part.id === 'hidden-part')!,
        'hidden-face',
      ).textureId,
    ).toBe(shared.id)
  })
})

describe('packTextureSheet layout and limits', () => {
  it('is deterministic for the same document, scope and options', () => {
    const { document, scope } = camperDocument()
    const first = packTextureSheet(document, scope)
    const second = packTextureSheet(document, scope)
    expect(first.ok).toBe(true)
    expect(second.ok).toBe(true)
    if (!first.ok || !second.ok) return

    expect(second.report).toEqual(first.report)
    const firstSheet = first.document.textures.find(
      (texture) => texture.id === first.report.sheetTextureId,
    )!
    const secondSheet = second.document.textures.find(
      (texture) => texture.id === second.report.sheetTextureId,
    )!
    expect(secondSheet.pixels).toEqual(firstSheet.pixels)
    expect(second.report.width).toBe(first.report.width)
    expect(second.report.height).toBe(first.report.height)
  })

  it('fails overflow before allocating a sheet and reports the required size', () => {
    const { document, scope } = camperDocument()
    const beforeTextures = document.textures
    const textureCount = beforeTextures.length
    const result = packTextureSheet(document, scope, {
      maxAxis: 256,
      maxPixels: 256 * 256,
    })

    expect(result.ok).toBe(false)
    if (result.ok || result.code !== 'overflow') return
    expect(result.required.width).toBeGreaterThan(256)
    expect(result.required.height).toBeGreaterThan(0)
    expect(result.limits).toEqual({ maxAxis: 256, maxPixels: 256 * 256 })
    expect(result.retry).toContain('Retry with solidIslandSize 16')
    expect(result.retry).toContain('Retry with solidIslandSize 8')
    expect(result.message).toContain('at least')
    expect(result.message).toContain('solid islands')

    // The failed plan never mutates or extends the input document.
    expect(document.textures).toBe(beforeTextures)
    expect(document.textures).toHaveLength(textureCount)
  })

  it('fails unsupported UV extents before mutation', () => {
    const texture = importedTexture('tex-huge', 'huge', 4, 4, 'huge-part')
    const part = quadPart('huge-part', 'huge-face', {
      textureId: texture.id,
      uvs: [
        { u: 0, v: 0 },
        { u: 1e16, v: 0 },
        { u: 1e16, v: 1 },
        { u: 0, v: 1 },
      ],
    })
    const document = createProject({
      id: 'project-huge',
      name: 'Huge',
      parts: [part],
      textures: [texture],
    })
    const beforeParts = document.parts
    const beforeTextures = document.textures

    const result = packTextureSheet(document, ['huge-part'])
    expect(result.ok).toBe(false)
    if (result.ok || result.code !== 'unsupported-uv') return
    expect(result.partId).toBe('huge-part')
    expect(result.faceId).toBe('huge-face')
    expect(result.retry.length).toBeGreaterThan(0)
    expect(document.parts).toBe(beforeParts)
    expect(document.textures).toBe(beforeTextures)
  })

  it('retries at 16 or 8 px solid islands when 32 px overflows', () => {
    const parts = [0, 1, 2, 3].map((index) =>
      quadPart(`block-${index}`, `block-${index}-face`, {
        textureId: null,
        baseColor: [index * 10, 20, 30, 255],
        z: index,
      }),
    )
    const document = createProject({
      id: 'project-retry',
      name: 'Retry',
      parts,
    })
    const scope = parts.map((part) => part.id)
    const limits = { maxAxis: 128, maxPixels: 8000 }

    const full = packTextureSheet(document, scope, {
      ...limits,
      solidIslandSize: 32,
    })
    expect(full.ok).toBe(false)
    if (!full.ok) {
      expect(full.code).toBe('overflow')
    }

    for (const solidIslandSize of [16, 8] as const) {
      const retried = packTextureSheet(document, scope, {
        ...limits,
        solidIslandSize,
      })
      expect(retried.ok).toBe(true)
      if (!retried.ok) continue
      expect(retried.report.width).toBeLessThanOrEqual(limits.maxAxis)
      expect(retried.report.height).toBeLessThanOrEqual(limits.maxAxis)
      expect(retried.report.width * retried.report.height).toBeLessThanOrEqual(
        limits.maxPixels,
      )
      expect(retried.report.solidIslands).toBe(4)
      expect(retried.report.regions).toHaveLength(4)
    }
  })

  it('returns no-scope when the requested parts carry no faces', () => {
    const document = createProject({
      id: 'project-empty',
      name: 'Empty',
      parts: [
        createPart({ id: 'empty-part', name: 'Empty part' }),
      ],
    })
    const result = packTextureSheet(document, ['empty-part'])
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe('no-scope')
    }
  })
})

describe('packTextureSheet placement lookup scaling', () => {
  function manyRegionDocument(regionCount: number): {
    document: ProjectDocument
    scope: string[]
  } {
    const texture = importedTexture('tex-mixed', 'mixed', 8, 8, 'part-0')
    const parts = Array.from({ length: regionCount }, (_, index) =>
      quadPart(`part-${index}`, `face-${index}`, {
        textureId: index % 16 === 0 ? texture.id : null,
        baseColor: [index & 255, 20, 30, 255],
        z: index,
      }),
    )
    const document = createProject({
      id: `project-many-${regionCount}`,
      name: `Many ${regionCount}`,
      parts,
      textures: [texture],
    })
    return { document, scope: parts.map((part) => part.id) }
  }

  it('plans increasing region counts with zero placement scans per region', () => {
    const findCallsByRegionCount: Array<[number, number]> = []
    for (const regionCount of [120, 1200]) {
      const { document, scope } = manyRegionDocument(regionCount)
      const findSpy = vi.spyOn(Array.prototype, 'find')
      let findCalls = 0
      let result: ReturnType<typeof planPackTextureSheet>
      try {
        result = planPackTextureSheet(document, scope, {
          solidIslandSize: 8,
          maxAxis: 4096,
          maxPixels: 8_388_608,
        })
        findCalls = findSpy.mock.calls.length
      } finally {
        findSpy.mockRestore()
      }

      expect(result.ok).toBe(true)
      if (!result.ok) return
      const mappedFaces = Math.ceil(regionCount / 16)
      expect(result.plan.sourceRegions).toBe(1)
      expect(result.plan.solidIslands).toBe(regionCount - mappedFaces)
      expect(result.plan.regions).toHaveLength(regionCount - mappedFaces + 1)
      expect(findCalls).toBe(0)
      findCallsByRegionCount.push([result.plan.regions.length, findCalls])
      for (const region of result.plan.regions) {
        expect(region.sheetRect.x).toBeGreaterThanOrEqual(1)
        expect(region.sheetRect.y).toBeGreaterThanOrEqual(1)
        expect(region.sheetRect.x + region.sheetRect.width).toBeLessThan(
          result.plan.width,
        )
        expect(region.sheetRect.y + region.sheetRect.height).toBeLessThan(
          result.plan.height,
        )
      }
    }
    console.log(
      `a2y placement lookup probe: ${findCallsByRegionCount.map(([regions, calls]) => `${regions} regions -> ${calls} .find calls`).join(', ')}`,
    )
  })

  it('keeps mixed solid and mapped baseline plan, report, UVs, texture bytes and failures exact', () => {
    const base = camperDocument()
    const outside = quadPart('outside-part', 'outside-face', {
      textureId: 'tex-side',
      z: 5,
    })
    const document = createProject({
      id: base.document.id,
      name: base.document.name,
      parts: [...base.document.parts, outside],
      textures: base.document.textures.map((texture) =>
        texture.id === 'tex-side'
          ? { ...texture, ownerPartId: 'outside-part' }
          : texture,
      ),
    })
    const scope = base.scope
    const plan = planPackTextureSheet(document, scope)
    const packed = packTextureSheet(document, scope)
    const overflow = packTextureSheet(document, scope, {
      maxAxis: 16,
      maxPixels: 256,
    })
    expect(plan.ok).toBe(true)
    expect(packed.ok).toBe(true)
    if (!plan.ok || !packed.ok) return

    const digest = (bytes: Uint8Array): string =>
      createHash('sha256').update(bytes).digest('hex')
    const signature = {
      plan: plan.plan,
      report: packed.report,
      faces: packed.document.parts
        .filter((part) => scope.includes(part.id))
        .map((part) => ({
          id: part.id,
          faces: part.mesh.faces.map((face) => ({
            id: face.id,
            textureId: face.textureId,
            slot: face.slot,
            uvs: face.uvs,
          })),
        })),
      textures: packed.document.textures.map((texture) => ({
        id: texture.id,
        ownerPartId: texture.ownerPartId,
        width: texture.width,
        height: texture.height,
        pixels: digest(texture.pixels),
      })),
      overflow,
    }
    expect(digest(Buffer.from(JSON.stringify(signature)))).toBe(
      '0f6c1141be3be41887145bbb7c2b6c0ca2d6bbc42008d1d72c1df6aa0b739bef',
    )
  })
})

describe('packTextureSheet Meridian plan probe', () => {
  const COLONY_PATH = fileURLToPath(
    new URL(
      '../../docs/planning/2026-12-13-meridian-viewport-performance/research/meridian-colony.lowpoly',
      import.meta.url,
    ),
  )
  const COLONY_SHA256 =
    '729141761263f77237eadf614e609119c01967786ccc990d90c90fb2b4a0a028'

  it('plans the Meridian colony at 8 px with linear lookups (in-memory fixture)', () => {
    const bytes = new Uint8Array(readFileSync(COLONY_PATH))
    expect(
      createHash('sha256').update(bytes).digest('hex'),
    ).toBe(COLONY_SHA256)
    const document = decodeProjectArchive(bytes)
    const scope = document.parts.map((part) => part.id)

    const findSpy = vi.spyOn(Array.prototype, 'find')
    let findCalls = 0
    const samples: number[] = []
    let result: ReturnType<typeof planPackTextureSheet>
    try {
      const warm = performance.now()
      result = planPackTextureSheet(document, scope, {
        solidIslandSize: 8,
      })
      performance.now() - warm
      for (let run = 0; run < 3; run += 1) {
        const started = performance.now()
        result = planPackTextureSheet(document, scope, {
          solidIslandSize: 8,
        })
        samples.push(performance.now() - started)
      }
      findCalls = findSpy.mock.calls.length
    } finally {
      findSpy.mockRestore()
    }
    samples.sort((a, b) => a - b)

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.plan.sourceRegions).toBe(118)
    expect(result.plan.solidIslands).toBe(34696)
    expect(result.plan.regions).toHaveLength(34814)
    expect(findCalls).toBe(0)
    console.log(
      `a2y Meridian 8 px plan (${process.platform}/${process.arch}): ${result.plan.regions.length} regions, ${result.plan.width}x${result.plan.height}, median ${samples[1].toFixed(1)}ms (samples ${samples.map((sample) => sample.toFixed(1)).join('/')}ms), placement .find calls ${findCalls}`,
    )
  })
})

describe('packTextureSheet save and undo boundaries', () => {
  it('round-trips sheet pixels and UVs through the project archive', () => {
    const { document, scope } = camperDocument()
    const result = packTextureSheet(document, scope)
    expect(result.ok).toBe(true)
    if (!result.ok) return

    const reopened = decodeProjectArchive(encodeProjectArchive(result.document))
    assertValidProjectDocument(reopened)

    const originalSheet = result.document.textures.find(
      (texture) => texture.id === result.report.sheetTextureId,
    )!
    const reopenedSheet = reopened.textures.find(
      (texture) => texture.id === result.report.sheetTextureId,
    )!
    expect(reopenedSheet.pixels).toEqual(originalSheet.pixels)
    expect(reopenedSheet.width).toBe(originalSheet.width)
    expect(reopenedSheet.height).toBe(originalSheet.height)
    expect(reopenedSheet.source).toEqual(originalSheet.source)

    for (const part of result.document.parts) {
      const reopenedPart = reopened.parts.find(
        (candidate) => candidate.id === part.id,
      )!
      part.mesh.faces.forEach((face, index) => {
        const reopenedFace = reopenedPart.mesh.faces[index]
        expect(reopenedFace.textureId).toBe(face.textureId)
        if (
          face.textureId !== null &&
          face.uvs !== null &&
          reopenedFace.uvs !== null
        ) {
          expect(reopenedFace.uvs).toEqual(face.uvs)
        }
      })
    }
  })

  it('commits as exactly one undo step and restores the prior snapshot', () => {
    const { document, scope } = camperDocument()
    const session = new EditorSession(document)
    const before = session.document

    const result = packTextureSheet(session.document, scope)
    expect(result.ok).toBe(true)
    if (!result.ok) return

    expect(session.apply(() => result.document)).toBe(true)
    expect(session.revision).toBe(1)
    expect(session.canUndo).toBe(true)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(before)
    expect(session.canUndo).toBe(false)
  })
})
