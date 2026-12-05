import { describe, expect, it } from 'vitest'
import {
  createProject,
  type ProjectDocument,
  type TextureRecord,
} from '../editor/document'
import { projectAtlasTextureId } from './allocateUv'
import {
  sampleDocumentColor,
  sampleTextureColor,
  sampledColorToHex,
} from './eyedropper'

function texture(overrides: Partial<TextureRecord> = {}): TextureRecord {
  return {
    id: 'texture-a',
    ownerPartId: 'part-a',
    width: 2,
    height: 2,
    pixels: Uint8Array.of(
      255, 255, 255, 255,
      255, 0, 0, 255,
      0, 255, 0, 255,
      0, 0, 255, 255,
    ),
    ...overrides,
  }
}

function documentWith(textures: TextureRecord[]): ProjectDocument {
  return createProject({
    id: 'project-eyedropper',
    name: 'Eyedropper',
    textures,
  })
}

describe('sampleTextureColor', () => {
  it('reads the exact raw RGBA texel that contains a continuous coordinate', () => {
    const page = texture()

    expect(sampleTextureColor(page, 0.2, 0.2)).toEqual([255, 255, 255, 255])
    expect(sampleTextureColor(page, 1.9, 0.1)).toEqual([255, 0, 0, 255])
    expect(sampleTextureColor(page, 0.1, 1.9)).toEqual([0, 255, 0, 255])
    expect(sampleTextureColor(page, 1, 1)).toEqual([0, 0, 255, 255])
  })

  it('returns null outside the image or for non-finite coordinates', () => {
    const page = texture()

    expect(sampleTextureColor(page, -0.01, 0)).toBeNull()
    expect(sampleTextureColor(page, 2, 1)).toBeNull()
    expect(sampleTextureColor(page, 1, 2)).toBeNull()
    expect(sampleTextureColor(page, Number.NaN, 1)).toBeNull()
    expect(sampleTextureColor(page, 1, Number.POSITIVE_INFINITY)).toBeNull()
  })

  it('reads an overflow atlas page without changing its bytes', () => {
    const page = texture({
      id: projectAtlasTextureId(1),
      ownerPartId: 'many',
    })
    const before = page.pixels.slice()
    const document = documentWith([page])

    expect(
      sampleDocumentColor(document, {
        textureId: projectAtlasTextureId(1),
        x: 1.5,
        y: 0.5,
      }),
    ).toEqual([255, 0, 0, 255])
    expect(document.textures[0]).toBe(page)
    expect(page.pixels).toEqual(before)
  })
})

describe('sampleDocumentColor', () => {
  it('resolves the requested page and returns null for unknown pages', () => {
    const document = documentWith([texture()])

    expect(
      sampleDocumentColor(document, { textureId: 'texture-a', x: 0, y: 0 }),
    ).toEqual([255, 255, 255, 255])
    expect(
      sampleDocumentColor(document, { textureId: 'missing', x: 0, y: 0 }),
    ).toBeNull()
  })

  it('returns transparent bytes unchanged so the caller can reject them', () => {
    const page = texture({
      pixels: Uint8Array.of(12, 34, 56, 0),
      width: 1,
      height: 1,
    })
    const document = documentWith([page])

    expect(
      sampleDocumentColor(document, { textureId: 'texture-a', x: 0, y: 0 }),
    ).toEqual([12, 34, 56, 0])
  })
})

describe('sampledColorToHex', () => {
  it('formats the RGB channels for the paint control', () => {
    expect(sampledColorToHex([18, 52, 86, 255])).toBe('#123456')
    expect(sampledColorToHex([0, 1, 255, 0])).toBe('#0001ff')
  })
})
