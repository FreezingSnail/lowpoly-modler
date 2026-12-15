import * as THREE from 'three'
import { describe, expect, it } from 'vitest'
import {
  createPart,
  createProject,
  type ProjectDocument,
  type TextureRecord,
} from '../editor/document'
import {
  buildTextureIslandIds,
  createHeightMap,
  deriveHeightNormals,
  heightPixelsOf,
  withHeightPixels,
} from '../paint/heightMap'
import { setNormalMapStrength } from '../paint/normalMap'
import { TextureCache } from './sceneObjects'

function solidPixels(width: number, height: number): Uint8Array {
  const pixels = new Uint8Array(width * height * 4)
  for (let index = 0; index < pixels.length; index += 4) {
    pixels[index] = 190
    pixels[index + 1] = 180
    pixels[index + 2] = 170
    pixels[index + 3] = 255
  }
  return pixels
}

function stepHeights(width: number, height: number): Uint8Array {
  const pixels = new Uint8Array(width * height)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      pixels[y * width + x] = x < width / 2 ? 96 : 224
    }
  }
  return pixels
}

function documentWithHeight(width = 8, height = 8): ProjectDocument {
  const part = createPart({
    id: 'part-a',
    name: 'A',
    mesh: {
      vertices: [
        { id: 'v0', position: { x: -1, y: -1, z: 0 } },
        { id: 'v1', position: { x: 1, y: -1, z: 0 } },
        { id: 'v2', position: { x: 1, y: 1, z: 0 } },
        { id: 'v3', position: { x: -1, y: 1, z: 0 } },
      ],
      faces: [
        {
          id: 'face-front',
          vertexIds: ['v0', 'v1', 'v2', 'v3'],
          baseColor: [190, 180, 170, 255],
          textureId: 'page',
          slot: 0,
          uvs: [
            { u: 0, v: 0 },
            { u: 1, v: 0 },
            { u: 1, v: 1 },
            { u: 0, v: 1 },
          ],
        },
      ],
    },
  })
  const texture: TextureRecord = {
    id: 'page',
    ownerPartId: 'part-a',
    width,
    height,
    pixels: solidPixels(width, height),
  }
  const doc = createProject({
    id: 'height-cache',
    name: 'Height cache',
    parts: [part],
    textures: [texture],
  })
  return withHeightPixels(
    createHeightMap(doc, 'page'),
    'page',
    stepHeights(width, height),
  )
}

describe('TextureCache height resolution', () => {
  it('derives linear normals from height; strength is uniform-only', () => {
    const doc = documentWithHeight()
    const cache = new TextureCache()
    cache.sync(doc.textures, doc)
    const binding = cache.getNormal('page')!
    expect(binding).not.toBeNull()
    expect(binding.texture.colorSpace).toBe(THREE.NoColorSpace)
    const islands = buildTextureIslandIds(doc, 'page')!
    const expected = deriveHeightNormals(
      heightPixelsOf(doc.textures[0]!)!,
      8,
      8,
      islands,
    )
    // GPU copy is the derived field flipped once (top row uploads last).
    const flippedTopRow = expected.slice((8 - 1) * 8 * 4, 8 * 8 * 4)
    const gpu = (binding.texture.image as { data: Uint8Array }).data
    expect(gpu.slice(0, 32)).toEqual(flippedTopRow)

    cache.clearChangedTextureIds()
    const stronger = setNormalMapStrength(doc, 'page', 3)
    cache.sync(stronger.textures, stronger)
    const rebound = cache.getNormal('page')!
    expect(rebound.texture).toBe(binding.texture)
    expect(rebound.strength).toBe(3)
    expect(cache.changedTextureIds().has('page')).toBe(true)
    expect(
      (rebound.texture.image as { data: Uint8Array }).data,
    ).toEqual(gpu)
    cache.dispose()
  })

  it('height edit updates the same texture object in place, byte-equal to full derivation', () => {
    const doc = documentWithHeight()
    const cache = new TextureCache()
    cache.sync(doc.textures, doc)
    const first = cache.getNormal('page')!.texture
    const editedHeights = stepHeights(8, 8)
    for (let y = 2; y <= 5; y += 1) editedHeights[y * 8 + 6] = 40
    const edited = withHeightPixels(doc, 'page', editedHeights)
    cache.sync(edited.textures, edited)
    const second = cache.getNormal('page')!.texture
    expect(second).toBe(first)
    const expected = deriveHeightNormals(
      editedHeights,
      8,
      8,
      buildTextureIslandIds(edited, 'page')!,
    )
    const gpu = (second.image as { data: Uint8Array }).data
    // Bottom source row uploads first after the single flip.
    expect(gpu.slice(0, 32)).toEqual(expected.slice(7 * 32, 8 * 32))
    expect(gpu.slice(7 * 32)).toEqual(expected.slice(0, 32))
    cache.dispose()
  })

  it('plain pages allocate no normal texture; height layer does', () => {
    const base = documentWithHeight()
    const plain: ProjectDocument = {
      ...base,
      textures: base.textures.map((texture) => ({
        ...texture,
        normalMap: undefined,
      })),
    }
    const cache = new TextureCache()
    cache.sync(plain.textures, plain)
    expect(cache.getNormal('page')).toBeNull()
    expect(cache.normalAllocations().distinctTextures).toBe(0)
    cache.sync(base.textures, base)
    expect(cache.getNormal('page')).not.toBeNull()
    expect(cache.normalAllocations().distinctTextures).toBe(1)
    cache.dispose()
  })
})
