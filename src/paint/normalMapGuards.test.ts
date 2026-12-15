import { encode as encodePng } from 'fast-png'
import { describe, expect, it } from 'vitest'
import {
  createPart,
  createProject,
  type MappedFace,
  type ProjectDocument,
  type TextureRecord,
} from '../editor/document'
import { duplicatePart } from '../editor/copyPart'
import { bakeWeldSurfaces } from './weldSurfaceBake'
import { assignNormalMap } from './normalMap'
import { packTextureSheet, planPackTextureSheet } from './packTextureSheet'
import { resizeProjectTexture } from './resizeTexture'
import { projectUvDocument, transformUvDocument } from './sheetOps'
import type { WeldSurfaceMappingSuccess } from './weldSurfaceMapping'

function solidPixels(width: number, height: number): Uint8Array {
  const pixels = new Uint8Array(width * height * 4)
  for (let index = 0; index < pixels.length; index += 4) {
    pixels[index] = 180
    pixels[index + 1] = 170
    pixels[index + 2] = 160
    pixels[index + 3] = 255
  }
  return pixels
}

function flatNormalPng(width: number, height: number): Uint8Array {
  const data = new Uint8Array(width * height * 3)
  for (let index = 0; index < data.length; index += 3) {
    data[index] = 128
    data[index + 1] = 128
    data[index + 2] = 255
  }
  return encodePng({ width, height, data, channels: 3, depth: 8 })
}

function mappedPart(
  id: string,
  textureId: string,
  options?: { slot?: number },
): ReturnType<typeof createPart> {
  return createPart({
    id,
    name: id,
    mesh: {
      vertices: [
        { id: `${id}-v0`, position: { x: -1, y: -1, z: 0 } },
        { id: `${id}-v1`, position: { x: 1, y: -1, z: 0 } },
        { id: `${id}-v2`, position: { x: 1, y: 1, z: 0 } },
        { id: `${id}-v3`, position: { x: -1, y: 1, z: 0 } },
      ],
      faces: [
        {
          id: `${id}-face`,
          vertexIds: [`${id}-v0`, `${id}-v1`, `${id}-v2`, `${id}-v3`],
          baseColor: [180, 170, 160, 255],
          textureId,
          slot: options?.slot ?? 0,
          uvs: [
            { u: 0, v: 0 },
            { u: 0.125, v: 0 },
            { u: 0.125, v: 0.125 },
            { u: 0, v: 0.125 },
          ],
        },
      ],
    },
  })
}

function solidPart(id: string): ReturnType<typeof createPart> {
  return createPart({
    id,
    name: id,
    mesh: {
      vertices: [
        { id: `${id}-v0`, position: { x: -1, y: -1, z: 0 } },
        { id: `${id}-v1`, position: { x: 1, y: -1, z: 0 } },
        { id: `${id}-v2`, position: { x: 1, y: 1, z: 0 } },
        { id: `${id}-v3`, position: { x: -1, y: 1, z: 0 } },
      ],
      faces: [
        {
          id: `${id}-face`,
          vertexIds: [`${id}-v0`, `${id}-v1`, `${id}-v2`, `${id}-v3`],
          baseColor: [180, 170, 160, 255],
          textureId: null,
          slot: null,
          uvs: null,
        },
      ],
    },
  })
}

function ownedDocument(): ProjectDocument {
  const texture: TextureRecord = {
    id: 'page-owned',
    ownerPartId: 'part-a',
    width: 8,
    height: 8,
    pixels: solidPixels(8, 8),
  }
  const doc = createProject({
    id: 'guard-fixture',
    name: 'Guard fixture',
    parts: [mappedPart('part-a', 'page-owned')],
    textures: [texture],
  })
  return assignNormalMap(doc, 'page-owned', flatNormalPng(8, 8))
}

function atlasDocument(): ProjectDocument {
  const texture: TextureRecord = {
    id: 'project-atlas',
    ownerPartId: 'part-a',
    width: 256,
    height: 256,
    pixels: solidPixels(256, 256),
  }
  const doc = createProject({
    id: 'guard-fixture',
    name: 'Guard fixture',
    parts: [mappedPart('part-a', 'project-atlas')],
    textures: [texture],
  })
  return assignNormalMap(doc, 'project-atlas', flatNormalPng(256, 256))
}

describe('copyPart normal-map handling', () => {
  it('owned copies carry an independent normal layer', () => {
    const doc = ownedDocument()
    const result = duplicatePart(doc, 'part-a', { id: 'part-copy' })
    const copy = result.document.textures.find(
      (t) => t.ownerPartId === 'part-copy',
    )!
    expect(copy).toBeDefined()
    expect(copy.normalMap!.sourceBytes).toEqual(flatNormalPng(8, 8))
    expect(copy.normalMap!.sourceBytes).not.toBe(
      doc.textures[0]!.normalMap!.sourceBytes,
    )
    // Original untouched.
    expect(doc.textures[0]!.normalMap).toBeDefined()
  })

  it('atlas copies carry relief into the fresh slot (7t3.5)', () => {
    const doc = atlasDocument()
    const result = duplicatePart(doc, 'part-a', { id: 'part-copy' })
    const copyPart = result.document.parts.find((p) => p.id === 'part-copy')!
    const copyFace = copyPart.mesh.faces[0] as MappedFace
    expect(copyFace.slot).not.toBe(0)
    // Source page keeps its layer; the copy samples a fresh slot whose
    // relief block the transfer filled from the source slot.
    expect(doc.textures[0]!.normalMap).toBeDefined()
    expect(doc.parts).toHaveLength(1)
    const page = result.document.textures.find(
      (t) => t.id === copyFace.textureId,
    )!
    expect(page.normalMap).toBeDefined()
    expect(page.normalMap!.sourceBytes).toEqual(
      doc.textures[0]!.normalMap!.sourceBytes,
    )
  })
})

describe('resize / pack preservation (7t3.5)', () => {
  it('resize reflows a normal-mapped atlas page at the new size', () => {
    const doc = atlasDocument()
    const resized = resizeProjectTexture(doc, 128, 128)
    const page = resized.textures.find((t) => t.normalMap !== undefined)!
    expect(page.width).toBe(128)
    expect(page.normalMap!.width).toBe(128)
    expect(page.normalMap!.height).toBe(128)
    // Original untouched.
    expect(doc.textures[0]!.normalMap).toBeDefined()
    expect(doc.textures[0]!.width).toBe(256)
  })

  it('pack plans and applies with relief carried onto the sheet', () => {
    const doc = ownedDocument()
    const plan = planPackTextureSheet(doc, ['part-a'])
    expect(plan.ok).toBe(true)
    const packed = packTextureSheet(doc, ['part-a'])
    expect(packed.ok).toBe(true)
    if (packed.ok) {
      const sheet = packed.document.textures.find(
        (t) => t.id === packed.report.sheetTextureId,
      )!
      expect(sheet.normalMap).toBeDefined()
      expect(sheet.normalMap!.width).toBe(sheet.width)
    }
    expect(doc.textures[0]!.normalMap).toBeDefined()
  })
})

describe('sheet UV guards', () => {
  function sheetDocument(): ProjectDocument {
    const sheet: TextureRecord = {
      id: 'sheet-1',
      ownerPartId: 'part-a',
      width: 16,
      height: 16,
      pixels: solidPixels(16, 16),
      kind: 'imported',
      source: {
        name: 'Sheet',
        uri: null,
        mimeType: 'image/png',
        width: 16,
        height: 16,
        wrap: 'clamp',
      },
    }
    const doc = createProject({
      id: 'guard-fixture',
      name: 'Guard fixture',
      parts: [solidPart('part-a')],
      textures: [sheet],
    })
    return assignNormalMap(doc, 'sheet-1', flatNormalPng(16, 16))
  }

  it('projectUv preserves the sheet relief layer (7t3.5)', () => {
    const doc = sheetDocument()
    const result = projectUvDocument(doc, {
      partId: 'part-a',
      faceIds: ['part-a-face'],
      textureId: 'sheet-1',
      plane: 'XY',
      rect: { x: 0, y: 0, width: 16, height: 16 },
    })
    const sheet = result.document.textures.find((t) => t.id === 'sheet-1')!
    expect(sheet.normalMap!.sourceBytes).toBe(
      doc.textures[0]!.normalMap!.sourceBytes,
    )
  })

  it('transformUv preserves the sheet relief layer (7t3.5)', () => {
    const mapped = mappedPart('part-a', 'sheet-1')
    const sheet: TextureRecord = {
      id: 'sheet-1',
      ownerPartId: 'part-a',
      width: 16,
      height: 16,
      pixels: solidPixels(16, 16),
      kind: 'imported',
      source: {
        name: 'Sheet',
        uri: null,
        mimeType: 'image/png',
        width: 16,
        height: 16,
        wrap: 'clamp',
      },
    }
    const doc = assignNormalMap(
      createProject({
        id: 'guard-fixture',
        name: 'Guard fixture',
        parts: [mapped],
        textures: [sheet],
      }),
      'sheet-1',
      flatNormalPng(16, 16),
    )
    const before = doc.textures[0]!.normalMap!.sourceBytes
    const result = transformUvDocument(doc, {
      partId: 'part-a',
      faceIds: ['part-a-face'],
      pivotPx: { x: 1, y: 1 },
      scale: { x: 1, y: 1 },
      quarterTurns: 1,
      offsetPx: { x: 0, y: 0 },
    })
    const sheetAfter = result.document.textures.find((t) => t.id === 'sheet-1')!
    expect(sheetAfter.normalMap!.sourceBytes).toBe(before)
  })
})

describe('weld bake guard', () => {
  it('refuses to bake fragments whose texture has a normal layer', () => {
    const doc = ownedDocument()
    const surfaces: WeldSurfaceMappingSuccess = {
      ok: true,
      mesh: {
        vertices: [
          { id: 'w0', position: { x: 0, y: 0, z: 0 } },
          { id: 'w1', position: { x: 2, y: 0, z: 0 } },
          { id: 'w2', position: { x: 2, y: 2, z: 0 } },
          { id: 'w3', position: { x: 0, y: 2, z: 0 } },
        ],
        faces: [
          {
            id: 'weld-face',
            vertexIds: ['w0', 'w1', 'w2', 'w3'],
            baseColor: [180, 170, 160, 255],
            textureId: null,
            slot: null,
            uvs: null,
          },
        ],
      },
      mappings: [
        {
          kind: 'bake',
          faceId: 'weld-face',
          reason: 'mixed-textures',
          fragments: [
            {
              triangleIndex: 0,
              sourceTriangleIndex: 0,
              partId: 'part-a',
              faceId: 'part-a-face',
              faceTriangleIndex: 0,
              baseColor: [180, 170, 160, 255],
              textureId: 'page-owned',
              slot: 0,
              positions: [
                { x: 0, y: 0, z: 0 },
                { x: 2, y: 0, z: 0 },
                { x: 2, y: 2, z: 0 },
              ],
              sourcePositions: [
                { x: 0, y: 0, z: 0 },
                { x: 2, y: 0, z: 0 },
                { x: 2, y: 2, z: 0 },
              ],
              sourceUvs: [
                { u: 0, v: 0 },
                { u: 1, v: 0 },
                { u: 1, v: 1 },
              ],
              uvs: [
                { u: 0, v: 0 },
                { u: 1, v: 0 },
                { u: 1, v: 1 },
              ],
              visibleArea: 2,
            },
          ],
        },
      ],
      solidCount: 0,
      textureCount: 0,
      bakeCount: 1,
    }
    const result = bakeWeldSurfaces(surfaces, doc.textures, {
      ownerPartId: 'part-a',
    })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.message).toMatch(/normal map/)
    }
    // No sheet allocated in the failure.
    expect(result.ok).toBe(false)
  })
})
