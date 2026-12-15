import { encode as encodePng } from 'fast-png'
import { strToU8, unzipSync, zipSync } from 'fflate'
import { describe, expect, it } from 'vitest'
import {
  createPart,
  createProject,
  type ProjectDocument,
  type TextureRecord,
} from '../editor/document'
import {
  createHeightMap,
  encodeHeightMapPng,
  heightPixelsOf,
  withHeightPixels,
} from '../paint/heightMap'
import {
  ProjectArchiveError,
  decodeProjectArchive,
  encodeProjectArchive,
} from './projectArchive'
import { decodeProjectArchiveMessage } from './projectArchive.worker'
import {
  serializeProjectManifest,
  validateProjectManifest,
} from './projectManifest'

const WIDTH = 8
const HEIGHT = 8

function patternedPixels(seed: number): Uint8Array {
  const pixels = new Uint8Array(WIDTH * HEIGHT * 4)
  for (let index = 0; index < pixels.length; index += 4) {
    pixels[index] = (seed + index) % 256
    pixels[index + 1] = (seed * 3 + index * 2) % 256
    pixels[index + 2] = 128
    pixels[index + 3] = 255
  }
  return pixels
}

function mappedPart(id: string, textureId: string) {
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
          baseColor: [200, 190, 180, 255] as const,
          textureId,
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
}

function heightPattern(): Uint8Array {
  const pixels = new Uint8Array(WIDTH * HEIGHT)
  for (let y = 0; y < HEIGHT; y += 1) {
    for (let x = 0; x < WIDTH; x += 1) {
      pixels[y * WIDTH + x] = x < 4 ? 64 : 200
    }
  }
  return pixels
}

function mixedDocument(): ProjectDocument {
  const mapped: TextureRecord = {
    id: 'page-mapped',
    ownerPartId: 'part-a',
    width: WIDTH,
    height: HEIGHT,
    pixels: patternedPixels(7),
  }
  const plain: TextureRecord = {
    id: 'page-plain',
    ownerPartId: 'part-b',
    width: WIDTH,
    height: HEIGHT,
    pixels: patternedPixels(99),
  }
  const doc = createProject({
    id: 'height-storage',
    name: 'Height storage',
    parts: [
      mappedPart('part-a', 'page-mapped'),
      mappedPart('part-b', 'page-plain'),
    ],
    textures: [mapped, plain],
    materials: [
      {
        id: 'mat-red',
        name: 'Red',
        color: [255, 0, 0, 255],
        metallic: 0.25,
        roughness: 0.5,
      },
    ],
    presentation: {
      background: [24, 24, 28],
      directional: {
        color: [255, 255, 255],
        intensity: 1,
        direction: { x: 0.8, y: 1, z: 0.9 },
      },
    },
  })
  const withLayer = createHeightMap(doc, 'page-mapped', { strength: 2.25 })
  return withHeightPixels(withLayer, 'page-mapped', heightPattern())
}

describe('height manifest + archive roundtrip', () => {
  it('plain projects stay below 26; height allocates 26 with canonical path', () => {
    const doc = mixedDocument()
    const plain = {
      ...doc,
      textures: doc.textures.map((texture) =>
        texture.id === 'page-mapped'
          ? { ...texture, normalMap: undefined }
          : texture,
      ),
    }
    expect(serializeProjectManifest(plain).formatVersion).toBeLessThan(26)
    const manifest = serializeProjectManifest(doc)
    expect(manifest.formatVersion).toBe(26)
    expect(
      manifest.textures.find((t) => t.id === 'page-mapped')!.normalMap,
    ).toEqual({
      kind: 'height',
      enabled: true,
      strength: 2.25,
      image: 'surfaces/page-mapped-height.png',
      width: WIDTH,
      height: HEIGHT,
    })
    expect(
      manifest.textures.find((t) => t.id === 'page-plain')!.normalMap,
    ).toBeUndefined()
  })

  it('archive reopen is byte-identical for colour and height', () => {
    const doc = mixedDocument()
    const reopened = decodeProjectArchive(encodeProjectArchive(doc))
    const before = doc.textures.find((t) => t.id === 'page-mapped')!
    const after = reopened.textures.find((t) => t.id === 'page-mapped')!
    expect(after.pixels).toEqual(before.pixels)
    expect(after.normalMap!.kind).toBe('height')
    expect(after.normalMap!.sourceBytes).toEqual(before.normalMap!.sourceBytes)
    expect(heightPixelsOf(after)).toEqual(heightPattern())
    expect(after.normalMap!.strength).toBe(2.25)
    expect(
      reopened.textures.find((t) => t.id === 'page-plain')!.normalMap,
    ).toBeUndefined()
    // Materials/lighting survive the v26 gate.
    expect(reopened.materials).toEqual(doc.materials)
    expect(reopened.presentation).toEqual(doc.presentation)
  })

  it('worker decode transfers the height buffer and preserves bytes', () => {
    const doc = mixedDocument()
    const bytes = encodeProjectArchive(doc)
    const message = decodeProjectArchiveMessage({
      type: 'decode-project-archive',
      requestId: 9,
      bytes: bytes.slice(),
    })
    expect(message.response.type).toBe('decode-project-archive-result')
    if (message.response.type !== 'decode-project-archive-result') {
      throw new Error('unreachable')
    }
    expect(message.response.ok).toBe(true)
    if (!message.response.ok) {
      throw new Error(message.response.error.message)
    }
    const decoded = message.response.document
    const texture = decoded.textures.find((t) => t.id === 'page-mapped')!
    expect(texture.normalMap!.sourceBytes).toEqual(
      doc.textures.find((t) => t.id === 'page-mapped')!.normalMap!.sourceBytes,
    )
    expect(
      message.transfer,
    ).toContain(texture.normalMap!.sourceBytes.buffer)
  })

  it('RGB bytes under a height declaration reject at the archive boundary', () => {
    const doc = mixedDocument()
    const archive = encodeProjectArchive(doc)
    const entries = unzipSync(archive)
    const rgb = encodePng({
      width: WIDTH,
      height: HEIGHT,
      data: new Uint8Array(WIDTH * HEIGHT * 3).fill(128),
      channels: 3,
      depth: 8,
    })
    entries['surfaces/page-mapped-height.png'] = new Uint8Array(rgb)
    const tampered = zipSync(entries)
    expect(() => decodeProjectArchive(tampered)).toThrow(ProjectArchiveError)
    try {
      decodeProjectArchive(tampered)
    } catch (error) {
      expect((error as ProjectArchiveError).message).toMatch(
        /single-channel grayscale/,
      )
    }
  })

  it('non-canonical height path rejects in manifest validation', () => {
    const doc = mixedDocument()
    const manifest = serializeProjectManifest(doc)
    const tampered = JSON.parse(JSON.stringify(manifest)) as typeof manifest
    tampered.textures[0]!.normalMap!.image =
      'surfaces/page-mapped-normal.png'
    const issues = validateProjectManifest(tampered)
    expect(issues.some((i) => i.path.includes('normalMap.image'))).toBe(true)
    // A height entry under a v25 header also rejects (field gated to 26).
    const downgraded = JSON.parse(JSON.stringify(manifest)) as typeof manifest
    downgraded.formatVersion = 25 as never
    expect(validateProjectManifest(downgraded).length).toBeGreaterThan(0)
    void strToU8
  })

  it('grayscale PNG bytes survive verbatim (no re-encode on reopen)', () => {
    const doc = mixedDocument()
    const expected = encodeHeightMapPng(heightPattern(), WIDTH, HEIGHT)
    expect(
      doc.textures.find((t) => t.id === 'page-mapped')!.normalMap!.sourceBytes,
    ).toEqual(expected)
  })
})
