import * as THREE from 'three'
import { describe, expect, it } from 'vitest'
import {
  createPart,
  createProject,
  type ProjectDocument,
} from '../editor/document'
import {
  buildTextureIslandIds,
  createHeightMap,
  deriveHeightNormals,
  heightPixelsOf,
  withHeightPixels,
} from '../paint/heightMap'
import { setNormalMapStrength } from '../paint/normalMap'
import { derivePartGeometry } from './meshGeometry'
import {
  TextureCache,
  flipRgbaRows,
  normalChangeRect,
  normalTextureCacheStats,
} from './sceneObjects'

/**
 * Memory/lifecycle accounting for normal layers (7t3.10): per-page GPU
 * bytes, bounded partial uploads for localized edits, strength-only
 * no-regeneration, and allocation return-to-baseline across replace /
 * undo / project-switch / dispose cycles.
 */

function flatPart(id: string, textureId: string) {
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
          id: `${id}-face-front`,
          vertexIds: [`${id}-v0`, `${id}-v1`, `${id}-v2`, `${id}-v3`],
          baseColor: [190, 180, 170, 255] as const,
          textureId,
          slot: 0,
          uvs: [
            { u: 0, v: 0 },
            { u: 1, v: 0 },
            { u: 1, v: 1 },
            { u: 0, v: 1 },
          ] as never,
        },
      ],
    },
  })
}

function solidPixels(size: number): Uint8Array {
  const pixels = new Uint8Array(size * size * 4)
  for (let i = 0; i < pixels.length; i += 4) {
    pixels[i] = 190
    pixels[i + 1] = 180
    pixels[i + 2] = 170
    pixels[i + 3] = 255
  }
  return pixels
}

function stepHeights(size: number, variant: number): Uint8Array {
  const pixels = new Uint8Array(size * size).fill(128)
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      pixels[y * size + x] = x < size / 2 ? 96 + variant : 224 - variant
    }
  }
  return pixels
}

function multiPageDocument(size: number, pageCount: number): ProjectDocument {
  const parts = []
  const textures = []
  for (let i = 0; i < pageCount; i += 1) {
    parts.push(flatPart(`part-${i}`, `page-${i}`))
    textures.push({
      id: `page-${i}`,
      ownerPartId: `part-${i}`,
      width: size,
      height: size,
      pixels: solidPixels(size),
    })
  }
  return createProject({
    id: 'memory-lifecycle',
    name: 'Memory lifecycle',
    parts,
    textures,
  })
}

function withStepHeight(
  doc: ProjectDocument,
  pageId: string,
  size: number,
  variant: number,
): ProjectDocument {
  return withHeightPixels(
    createHeightMap(doc, pageId),
    pageId,
    stepHeights(size, variant),
  )
}

/** Simulate the first real GPU upload completing (three calls onUpdate). */
function simulateUploaded(texture: THREE.DataTexture): void {
  texture.onUpdate?.(texture)
}

function rangeBytes(texture: THREE.DataTexture): number {
  return texture.updateRanges.reduce((sum, range) => sum + range.count, 0)
}

describe('normalChangeRect', () => {
  it('returns null for equal fields and clamps the halo at page corners', () => {
    const a = new Uint8Array(4 * 4 * 4).fill(7)
    expect(normalChangeRect(a, a.slice(), 4, 4)).toBeNull()
    const b = a.slice()
    b[0] = 9
    expect(normalChangeRect(a, b, 4, 4)).toEqual({
      x: 0,
      y: 0,
      width: 2,
      height: 2,
    })
    expect(normalChangeRect(a, new Uint8Array(3), 4, 4)).toBeNull()
  })
})

describe('plain versus mapped GPU bytes at 1024x1024', () => {
  it('plain pages allocate no normal bytes; mapped pages allocate one page each', () => {
    const size = 1024
    const doc = withStepHeight(multiPageDocument(size, 2), 'page-0', size, 0)
    const cache = new TextureCache()
    const createdBefore = normalTextureCacheStats.created
    cache.sync(doc.textures, doc)
    expect(cache.normalAllocations()).toEqual({
      logicalIds: 1,
      distinctTextures: 1,
      sharedIds: 0,
      logicalBytes: size * size * 4,
      allocatedBytes: size * size * 4,
    })
    expect(normalTextureCacheStats.created - createdBefore).toBe(1)
    expect(cache.allocations().logicalBytes).toBe(2 * size * size * 4)
    cache.dispose()
    expect(cache.normalAllocations().distinctTextures).toBe(0)
  })
})

describe('repeated parts keep independent normal allocations', () => {
  it('identical paint and identical height source still allocate per page', () => {
    const size = 64
    let doc = multiPageDocument(size, 6)
    // Pages 0 and 1: identical height source. Page 2: distinct variant.
    // Page 3: mapped then disabled below. Page 4: zero strength below.
    // Page 5: plain.
    doc = withStepHeight(doc, 'page-0', size, 0)
    doc = withStepHeight(doc, 'page-1', size, 0)
    doc = withStepHeight(doc, 'page-2', size, 40)
    doc = withStepHeight(doc, 'page-3', size, 7)
    doc = withStepHeight(doc, 'page-4', size, 9)
    doc = {
      ...doc,
      textures: doc.textures.map((texture) => {
        if (texture.id === 'page-3') {
          return {
            ...texture,
            normalMap: { ...texture.normalMap!, enabled: false },
          }
        }
        if (texture.id === 'page-4') {
          return {
            ...texture,
            normalMap: { ...texture.normalMap!, strength: 0 },
          }
        }
        return texture
      }),
    }
    const cache = new TextureCache()
    cache.sync(doc.textures, doc)
    const alloc = cache.normalAllocations()
    expect(alloc.distinctTextures).toBe(3)
    expect(alloc.allocatedBytes).toBe(3 * size * size * 4)
    const t0 = cache.getNormal('page-0')!.texture
    const t1 = cache.getNormal('page-1')!.texture
    expect(t0).not.toBe(t1)
    expect(cache.getNormal('page-3')).toBeNull()
    expect(cache.getNormal('page-4')).toBeNull()
    expect(cache.getNormal('page-5')).toBeNull()
    cache.dispose()
    expect(cache.normalAllocations().allocatedBytes).toBe(0)
  })
})

describe('bounded partial uploads', () => {
  it('uploads only the changed rect plus halo after first render', () => {
    const size = 256
    const doc = withStepHeight(multiPageDocument(size, 1), 'page-0', size, 0)
    const cache = new TextureCache()
    cache.sync(doc.textures, doc)
    const texture = cache.getNormal('page-0')!.texture
    simulateUploaded(texture)
    texture.clearUpdateRanges()

    const heights = stepHeights(size, 0)
    for (let y = 60; y < 64; y += 1) {
      for (let x = 50; x < 54; x += 1) heights[y * size + x] = 32
    }
    const edited = withHeightPixels(doc, 'page-0', heights)
    const partialBefore = normalTextureCacheStats.partialUploadBytes
    const partialCountBefore = normalTextureCacheStats.partialUpdates
    cache.sync(edited.textures, edited)

    expect(cache.getNormal('page-0')!.texture).toBe(texture)
    expect(normalTextureCacheStats.partialUpdates).toBe(partialCountBefore + 1)
    const uploaded = normalTextureCacheStats.partialUploadBytes - partialBefore
    expect(uploaded).toBe(rangeBytes(texture))
    expect(uploaded).toBeLessThan(size * size * 4 * 0.05)
    // Every queued range stays within one GPU row.
    for (const range of texture.updateRanges) {
      expect(range.start % (size * 4) + range.count).toBeLessThanOrEqual(size * 4)
    }
    // GPU bytes equal a full derivation of the edited field.
    const expected = deriveHeightNormals(
      heights,
      size,
      size,
      buildTextureIslandIds(edited, 'page-0')!,
    )
    expect((texture.image as { data: Uint8Array }).data).toEqual(
      flipRgbaRows(expected, size, size),
    )
    cache.dispose()
  })

  it('takes the full-page path before the first GPU upload', () => {
    const size = 64
    const doc = withStepHeight(multiPageDocument(size, 1), 'page-0', size, 0)
    const cache = new TextureCache()
    cache.sync(doc.textures, doc)
    const texture = cache.getNormal('page-0')!.texture
    const heights = stepHeights(size, 0)
    heights[10 * size + 10] = 10
    const edited = withHeightPixels(doc, 'page-0', heights)
    const fullBefore = normalTextureCacheStats.fullUploadBytes
    cache.sync(edited.textures, edited)
    expect(normalTextureCacheStats.fullUploadBytes - fullBefore).toBe(
      size * size * 4,
    )
    expect(texture.updateRanges).toHaveLength(0)
    const expected = deriveHeightNormals(
      heights,
      size,
      size,
      buildTextureIslandIds(edited, 'page-0')!,
    )
    expect((texture.image as { data: Uint8Array }).data).toEqual(
      flipRgbaRows(expected, size, size),
    )
    cache.dispose()
  })

  it('strength-only edits neither regenerate nor re-upload', () => {
    const size = 64
    const doc = withStepHeight(multiPageDocument(size, 1), 'page-0', size, 3)
    const cache = new TextureCache()
    cache.sync(doc.textures, doc)
    const binding = cache.getNormal('page-0')!
    simulateUploaded(binding.texture)
    binding.texture.clearUpdateRanges()
    const dataRef = (binding.texture.image as { data: Uint8Array }).data
    const version = binding.texture.version
    const counts = {
      inPlace: normalTextureCacheStats.inPlaceUpdates,
      partial: normalTextureCacheStats.partialUpdates,
      full: normalTextureCacheStats.fullUploadBytes,
      created: normalTextureCacheStats.created,
    }
    const stronger = setNormalMapStrength(doc, 'page-0', 2.5)
    cache.sync(stronger.textures, stronger)
    const rebound = cache.getNormal('page-0')!
    expect(rebound.texture).toBe(binding.texture)
    expect(rebound.strength).toBe(2.5)
    expect(rebound.texture.version).toBe(version)
    expect(rebound.texture.updateRanges).toHaveLength(0)
    expect((rebound.texture.image as { data: Uint8Array }).data).toBe(dataRef)
    expect(normalTextureCacheStats.inPlaceUpdates).toBe(counts.inPlace)
    expect(normalTextureCacheStats.partialUpdates).toBe(counts.partial)
    expect(normalTextureCacheStats.fullUploadBytes).toBe(counts.full)
    expect(normalTextureCacheStats.created).toBe(counts.created)
    cache.dispose()
  })
})

describe('lifecycle cycles return allocations to baseline', () => {
  it('repeated replace/undo/switch/dispose cycles leak nothing', () => {
    const size = 64
    const doc = withStepHeight(multiPageDocument(size, 2), 'page-0', size, 0)
    const heights = stepHeights(size, 0)
    heights[20 * size + 20] = 250
    const edited = withHeightPixels(doc, 'page-0', heights)
    const plain: ProjectDocument = {
      ...doc,
      textures: doc.textures.map((texture) => ({
        ...texture,
        normalMap: undefined,
      })),
    }
    const created0 = normalTextureCacheStats.created
    const disposed0 = normalTextureCacheStats.disposed
    for (let cycle = 0; cycle < 4; cycle += 1) {
      const cache = new TextureCache()
      cache.sync(doc.textures, doc)
      simulateUploaded(cache.getNormal('page-0')!.texture)
      cache.sync(edited.textures, edited) // replace
      cache.sync(doc.textures, doc) // undo-equivalent
      expect(cache.normalAllocations().distinctTextures).toBe(1)
      cache.sync(plain.textures, plain) // project switch
      expect(cache.normalAllocations().distinctTextures).toBe(0)
      cache.dispose()
      expect(cache.normalAllocations()).toEqual({
        logicalIds: 0,
        distinctTextures: 0,
        sharedIds: 0,
        logicalBytes: 0,
        allocatedBytes: 0,
      })
    }
    expect(normalTextureCacheStats.created - created0).toBe(
      normalTextureCacheStats.disposed - disposed0,
    )
    // Sanity: the cycles actually allocated and released.
    expect(normalTextureCacheStats.created - created0).toBeGreaterThanOrEqual(4)
  })

  it('island cache reuse stays correct when UVs change', () => {
    const size = 64
    const doc = withStepHeight(multiPageDocument(size, 1), 'page-0', size, 0)
    const cache = new TextureCache()
    cache.sync(doc.textures, doc)
    const texture = cache.getNormal('page-0')!.texture
    simulateUploaded(texture)
    // Same-UV height edit: cached islands, partial derivation.
    const heights = stepHeights(size, 0)
    heights[10 * size + 10] = 250
    const edited = withHeightPixels(doc, 'page-0', heights)
    cache.sync(edited.textures, edited)
    let expected = deriveHeightNormals(
      heights,
      size,
      size,
      buildTextureIslandIds(edited, 'page-0')!,
    )
    expect((texture.image as { data: Uint8Array }).data).toEqual(
      flipRgbaRows(expected, size, size),
    )
    // UV edit (face now covers left half only): islands rebuild and the
    // derived field matches a full derivation under the new islands.
    const remapped: ProjectDocument = {
      ...edited,
      parts: edited.parts.map((part) => ({
        ...part,
        mesh: {
          ...part.mesh,
          faces: part.mesh.faces.map((face) => ({
            ...face,
            uvs: [
              { u: 0, v: 0 },
              { u: 0.5, v: 0 },
              { u: 0.5, v: 1 },
              { u: 0, v: 1 },
            ] as never,
          })),
        },
      })),
    }
    cache.sync(remapped.textures, remapped)
    expected = deriveHeightNormals(
      heights,
      size,
      size,
      buildTextureIslandIds(remapped, 'page-0')!,
    )
    expect((texture.image as { data: Uint8Array }).data).toEqual(
      flipRgbaRows(expected, size, size),
    )
    cache.dispose()
  })

  it('normal edits never change geometry', () => {
    const size = 64
    const doc = withStepHeight(multiPageDocument(size, 2), 'page-0', size, 0)
    const triangles = (d: ProjectDocument) =>
      d.parts.map((part) =>
        derivePartGeometry(part, d.materials).triangles.length,
      )
    const before = triangles(doc)
    const heights = heightPixelsOf(doc.textures[0]!)!.slice()
    heights[5 * size + 5] = 200
    const edited = setNormalMapStrength(
      withHeightPixels(doc, 'page-0', heights),
      'page-0',
      3,
    )
    expect(triangles(edited)).toEqual(before)
    // Vertex counts are untouched as well.
    expect(edited.parts.map((p) => p.mesh.vertices.length)).toEqual(
      doc.parts.map((p) => p.mesh.vertices.length),
    )
  })
})
