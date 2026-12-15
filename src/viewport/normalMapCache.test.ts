import * as THREE from 'three'
import { encode as encodePng } from 'fast-png'
import { describe, expect, it } from 'vitest'
import {
  createPart,
  createProject,
  type ProjectDocument,
  type TextureRecord,
} from '../editor/document'
import { assignNormalMap } from '../paint/normalMap'
import {
  TextureCache,
  createPartObject,
  decodeNormalMapPixels,
  flipRgbaRows,
  normalTextureCacheStats,
} from './sceneObjects'

function solidPixels(width: number, height: number, v = 200): Uint8Array {
  const pixels = new Uint8Array(width * height * 4)
  for (let index = 0; index < pixels.length; index += 4) {
    pixels[index] = v
    pixels[index + 1] = v
    pixels[index + 2] = v
    pixels[index + 3] = 255
  }
  return pixels
}

/** 2x2 RGB normal PNG: top row tilts -x, bottom row tilts +x. */
function ridgePng2x2(): Uint8Array {
  const data = Uint8Array.of(
    37, 128, 218, 37, 128, 218,
    218, 128, 218, 218, 128, 218,
  )
  return encodePng({ width: 2, height: 2, data, channels: 3, depth: 8 })
}

function neutralPng2x2(): Uint8Array {
  const data = new Uint8Array(2 * 2 * 3)
  for (let index = 0; index < data.length; index += 3) {
    data[index] = 128
    data[index + 1] = 128
    data[index + 2] = 255
  }
  return encodePng({ width: 2, height: 2, data, channels: 3, depth: 8 })
}

function record(
  id: string,
  normalBytes?: Uint8Array,
  options?: { enabled?: boolean; strength?: number },
): TextureRecord {
  return {
    id,
    ownerPartId: 'part-a',
    width: 2,
    height: 2,
    pixels: solidPixels(2, 2),
    ...(normalBytes === undefined
      ? {}
      : {
          normalMap: {
            kind: 'png' as const,
            enabled: options?.enabled ?? true,
            strength: options?.strength ?? 1,
            sourceBytes: normalBytes,
            width: 2,
            height: 2,
          },
        }),
  }
}

describe('normal pixel decode', () => {
  it('decodes RGB verbatim with opaque alpha', () => {
    const pixels = decodeNormalMapPixels(ridgePng2x2(), 2, 2)
    expect(pixels).not.toBeNull()
    expect([...pixels!.slice(0, 4)]).toEqual([37, 128, 218, 255])
    expect([...pixels!.slice(8, 12)]).toEqual([218, 128, 218, 255])
  })

  it('flips rows exactly once', () => {
    const pixels = decodeNormalMapPixels(ridgePng2x2(), 2, 2)!
    const flipped = flipRgbaRows(pixels, 2, 2)
    expect(flipped[0]).toBe(218)
    expect(flipped[8]).toBe(37)
  })

  it('returns null for corrupt or mismatched bytes', () => {
    expect(
      decodeNormalMapPixels(new Uint8Array([0x89, 0x50, 1, 2]), 2, 2),
    ).toBeNull()
    expect(decodeNormalMapPixels(ridgePng2x2(), 4, 2)).toBeNull()
  })
})

describe('TextureCache normal bindings', () => {
  it('allocates nothing for plain pages', () => {
    const cache = new TextureCache()
    const before = normalTextureCacheStats.created
    cache.sync([record('plain')])
    expect(cache.getNormal('plain')).toBeNull()
    expect(cache.normalAllocations()).toEqual({
      logicalIds: 0,
      distinctTextures: 0,
      sharedIds: 0,
      logicalBytes: 0,
      allocatedBytes: 0,
    })
    expect(normalTextureCacheStats.created).toBe(before)
    cache.dispose()
  })

  it('binds linear data (no sRGB) with rows flipped once', () => {
    const cache = new TextureCache()
    cache.sync([record('mapped', ridgePng2x2())])
    const binding = cache.getNormal('mapped')
    expect(binding).not.toBeNull()
    expect(binding!.texture.colorSpace).toBe(THREE.NoColorSpace)
    expect(binding!.texture.colorSpace).not.toBe(THREE.SRGBColorSpace)
    const data = (binding!.texture.image as { data: Uint8Array }).data
    // Bottom source row (218) uploads first after the single flip.
    expect(data[0]).toBe(218)
    expect(data[8]).toBe(37)
    expect(cache.normalAllocations().distinctTextures).toBe(1)
    cache.dispose()
  })

  it('keeps distinct maps on identical paint independent', () => {
    const cache = new TextureCache()
    cache.sync([
      record('a', ridgePng2x2()),
      record('b', neutralPng2x2()),
    ])
    const a = cache.getNormal('a')
    const b = cache.getNormal('b')
    expect(a).not.toBeNull()
    expect(b).not.toBeNull()
    expect(a!.texture).not.toBe(b!.texture)
    expect(cache.normalAllocations().distinctTextures).toBe(2)
    cache.dispose()
  })

  it('disabled and zero-strength layers allocate nothing and render flat', () => {
    const cache = new TextureCache()
    cache.sync([
      record('off', ridgePng2x2(), { enabled: false }),
      record('zero', ridgePng2x2(), { strength: 0 }),
    ])
    expect(cache.getNormal('off')).toBeNull()
    expect(cache.getNormal('zero')).toBeNull()
    expect(cache.normalAllocations().distinctTextures).toBe(0)
    cache.dispose()
  })

  it('strength-only change keeps the texture object and reports the id changed', () => {
    const cache = new TextureCache()
    cache.sync([record('mapped', ridgePng2x2(), { strength: 1 })])
    const first = cache.getNormal('mapped')!
    cache.clearChangedTextureIds()
    cache.sync([record('mapped', ridgePng2x2(), { strength: 2.5 })])
    const second = cache.getNormal('mapped')!
    expect(second.texture).toBe(first.texture)
    expect(second.strength).toBe(2.5)
    expect(cache.changedTextureIds().has('mapped')).toBe(true)
    cache.dispose()
  })

  it('removal and dispose release the GPU texture exactly once', () => {
    const cache = new TextureCache()
    cache.sync([record('mapped', ridgePng2x2())])
    expect(cache.getNormal('mapped')).not.toBeNull()
    const disposedBefore = normalTextureCacheStats.disposed
    cache.sync([record('mapped')])
    expect(cache.getNormal('mapped')).toBeNull()
    expect(normalTextureCacheStats.disposed).toBe(disposedBefore + 1)
    cache.dispose()
    expect(normalTextureCacheStats.disposed).toBe(disposedBefore + 1)
  })

  it('corrupt declared bytes fall back flat without throwing', () => {
    const cache = new TextureCache()
    const corrupt = ridgePng2x2().slice(0, 30)
    expect(() => cache.sync([record('mapped', corrupt)])).not.toThrow()
    expect(cache.getNormal('mapped')).toBeNull()
    cache.dispose()
  })
})

function mappedDocument(options?: {
  unlit?: boolean
  withNormal?: boolean
}): ProjectDocument {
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
          baseColor: [200, 200, 200, 255],
          textureId: 'page',
          slot: 0,
          uvs: [
            { u: 0, v: 0 },
            { u: 1, v: 0 },
            { u: 1, v: 1 },
            { u: 0, v: 1 },
          ],
          ...(options?.unlit === true ? { unlit: true as const } : {}),
        },
      ],
    },
  })
  const texture: TextureRecord = {
    id: 'page',
    ownerPartId: 'part-a',
    width: 2,
    height: 2,
    pixels: solidPixels(2, 2),
  }
  const doc = createProject({
    id: 'normal-material',
    name: 'Normal material',
    parts: [part],
    textures: [texture],
  })
  return options?.withNormal === false
    ? doc
    : assignNormalMap(doc, 'page', ridgePng2x2())
}

describe('lit materials bind the normal layer; unlit stays flat', () => {
  it('lit mapped material carries USE_NORMAL_MAP, texture and strength', () => {
    const doc = mappedDocument()
    const cache = new TextureCache()
    cache.sync(doc.textures)
    const partObject = createPartObject(doc.parts[0]!, {
      document: doc,
      textureFor: (id) => cache.get(id),
      normalFor: (id) => cache.getNormal(id),
    })
    const material = partObject.materials[0]! as THREE.ShaderMaterial
    expect(material.defines?.USE_NORMAL_MAP).toBeDefined()
    expect(material.uniforms.uNormalMap?.value).toBe(
      cache.getNormal('page')!.texture,
    )
    expect(material.uniforms.uNormalStrength?.value).toBe(1)
    expect(partObject.normalBindings?.get('page')?.texture).toBe(
      cache.getNormal('page')!.texture,
    )
    partObject.dispose()
    cache.dispose()
  })

  it('plain mapped material has no normal define', () => {
    const doc = mappedDocument({ withNormal: false })
    const cache = new TextureCache()
    cache.sync(doc.textures)
    const partObject = createPartObject(doc.parts[0]!, {
      document: doc,
      textureFor: (id) => cache.get(id),
      normalFor: (id) => cache.getNormal(id),
    })
    const material = partObject.materials[0]! as THREE.ShaderMaterial
    expect(material.defines?.USE_NORMAL_MAP).toBeUndefined()
    expect(cache.normalAllocations().distinctTextures).toBe(0)
    partObject.dispose()
    cache.dispose()
  })

  it('unlit mapped material stays a flat basic material', () => {
    const doc = mappedDocument({ unlit: true })
    const cache = new TextureCache()
    cache.sync(doc.textures)
    const partObject = createPartObject(doc.parts[0]!, {
      document: doc,
      textureFor: (id) => cache.get(id),
      normalFor: (id) => cache.getNormal(id),
    })
    const material = partObject.materials[0]!
    expect(material).toBeInstanceOf(THREE.MeshBasicMaterial)
    expect((material as THREE.ShaderMaterial).defines?.USE_NORMAL_MAP).toBeUndefined()
    partObject.dispose()
    cache.dispose()
  })
})
