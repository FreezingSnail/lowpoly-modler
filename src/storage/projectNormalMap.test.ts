import { encode as encodePng } from 'fast-png'
import { strToU8, unzipSync, zipSync } from 'fflate'
import { describe, expect, it } from 'vitest'
import {
  createPart,
  createProject,
  type ProjectDocument,
  type TextureRecord,
} from '../editor/document'
import { assignNormalMap } from '../paint/normalMap'
import {
  PROJECT_MANIFEST_ENTRY,
  ProjectArchiveError,
  decodeProjectArchive,
  encodeProjectArchive,
} from './projectArchive'
import { decodeProjectArchiveMessage } from './projectArchive.worker'
import {
  PROJECT_FORMAT_VERSION,
  parseProjectManifest,
  serializeProjectManifest,
  validateProjectManifest,
} from './projectManifest'

const WIDTH = 4
const HEIGHT = 4

function solidPixels(r: number, g: number, b: number): Uint8Array {
  const pixels = new Uint8Array(WIDTH * HEIGHT * 4)
  for (let index = 0; index < pixels.length; index += 4) {
    pixels[index] = r
    pixels[index + 1] = g
    pixels[index + 2] = b
    pixels[index + 3] = 255
  }
  return pixels
}

function ridgePng(): Uint8Array {
  const data = new Uint8Array(WIDTH * HEIGHT * 3)
  for (let y = 0; y < HEIGHT; y += 1) {
    for (let x = 0; x < WIDTH; x += 1) {
      const offset = (y * WIDTH + x) * 3
      data[offset] = x < 2 ? 37 : 218
      data[offset + 1] = 128
      data[offset + 2] = 218
    }
  }
  return encodePng({ width: WIDTH, height: HEIGHT, data, channels: 3, depth: 8 })
}

function mappedPart(id: string, textureId: string): ReturnType<typeof createPart> {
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
          baseColor: [200, 190, 180, 255],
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

/** Mixed document: one mapped page with a normal layer, one plain page,
 * plus named materials, a saved camera, a locked layout and lighting. */
function mixedDocument(): ProjectDocument {
  const mapped: TextureRecord = {
    id: 'page-mapped',
    ownerPartId: 'part-a',
    width: WIDTH,
    height: HEIGHT,
    pixels: solidPixels(200, 190, 180),
    layout: {
      regions: [{ name: 'front', x: 0, y: 0, width: 2, height: 2 }],
      locked: true,
    },
  }
  const plain: TextureRecord = {
    id: 'page-plain',
    ownerPartId: 'part-b',
    width: WIDTH,
    height: HEIGHT,
    pixels: solidPixels(90, 100, 110),
  }
  const doc = createProject({
    id: 'normal-storage',
    name: 'Normal storage',
    parts: [mappedPart('part-a', 'page-mapped'), mappedPart('part-b', 'page-plain')],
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
    cameras: [
      {
        id: 'cam-main',
        name: 'Main',
        position: { x: 4, y: 3, z: 8 },
        target: { x: 0, y: 0, z: 0 },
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
  return assignNormalMap(doc, 'page-mapped', ridgePng(), { strength: 1.5 })
}

function plainDocument(): ProjectDocument {
  const doc = mixedDocument()
  return {
    ...doc,
    textures: doc.textures.map((texture) =>
      texture.id === 'page-mapped'
        ? { ...texture, normalMap: undefined }
        : texture,
    ),
  }
}

describe('manifest version selection', () => {
  it('plain projects stay below 26 and carry no normal field', () => {
    const manifest = serializeProjectManifest(plainDocument())
    expect(manifest.formatVersion).toBeLessThan(26)
    for (const texture of manifest.textures) {
      expect(texture.normalMap).toBeUndefined()
    }
  })

  it('mixed projects allocate version 26 with a canonical surfaces path', () => {
    const manifest = serializeProjectManifest(mixedDocument())
    expect(manifest.formatVersion).toBe(26)
    const mapped = manifest.textures.find((t) => t.id === 'page-mapped')!
    expect(mapped.normalMap).toEqual({
      kind: 'png',
      enabled: true,
      strength: 1.5,
      image: 'surfaces/page-mapped-normal.png',
      width: WIDTH,
      height: HEIGHT,
    })
    expect(
      manifest.textures.find((t) => t.id === 'page-plain')!.normalMap,
    ).toBeUndefined()
  })

  it('layouts, materials and cameras survive version 26 emission', () => {
    const manifest = serializeProjectManifest(mixedDocument())
    const mapped = manifest.textures.find((t) => t.id === 'page-mapped')!
    expect(mapped.layout).toEqual({
      regions: [{ name: 'front', x: 0, y: 0, width: 2, height: 2 }],
      locked: true,
    })
    expect(manifest.materials).toHaveLength(1)
    expect(manifest.materials![0]).toMatchObject({
      id: 'mat-red',
      metallic: 0.25,
      roughness: 0.5,
    })
    expect(manifest.cameras).toEqual([
      expect.objectContaining({ id: 'cam-main', name: 'Main' }),
    ])
    expect(manifest.presentation?.directional).toBeDefined()
  })

  it('rejects a normal field below version 26 and unknown versions', () => {
    const manifest = serializeProjectManifest(mixedDocument())
    const downgraded = { ...manifest, formatVersion: 25 }
    const issues = validateProjectManifest(downgraded)
    expect(issues.some((i) => i.path.includes('normalMap'))).toBe(true)
    const future = { ...manifest, formatVersion: PROJECT_FORMAT_VERSION + 1 }
    expect(
      validateProjectManifest(future).some((i) => i.path === 'formatVersion'),
    ).toBe(true)
  })
})

describe('archive round trips', () => {
  it('save/reopen preserves bytes, layout, materials, cameras; plain page untouched', () => {
    const doc = mixedDocument()
    const reopened = decodeProjectArchive(encodeProjectArchive(doc))
    const mapped = reopened.textures.find((t) => t.id === 'page-mapped')!
    expect(mapped.normalMap).toBeDefined()
    expect(mapped.normalMap!.sourceBytes).toEqual(ridgePng())
    expect(mapped.normalMap!.strength).toBe(1.5)
    expect(mapped.layout).toEqual(doc.textures[0]!.layout)
    expect(reopened.materials).toEqual(doc.materials)
    expect(reopened.cameras).toEqual(doc.cameras)
    expect(reopened.presentation).toEqual(doc.presentation)
    expect(
      reopened.textures.find((t) => t.id === 'page-plain')!.normalMap,
    ).toBeUndefined()
    // Triangle-relevant structure identical.
    expect(reopened.parts.map((p) => p.mesh.faces.length)).toEqual(
      doc.parts.map((p) => p.mesh.faces.length),
    )
  })

  it('legacy (plain) archives decode quietly with no normal layer', () => {
    const reopened = decodeProjectArchive(
      encodeProjectArchive(plainDocument()),
    )
    expect(reopened.textures.every((t) => t.normalMap === undefined)).toBe(
      true,
    )
  })

  it('manifest parse without a normal reader fails precisely, not silently', () => {
    const manifest = serializeProjectManifest(mixedDocument())
    expect(() =>
      parseProjectManifest(manifest, () => solidPixels(1, 2, 3)),
    ).toThrow(/normal map/)
  })

  it('corrupt declared normal image fails the open with a precise error', () => {
    const entries = unzipSync(encodeProjectArchive(mixedDocument()))
    entries['surfaces/page-mapped-normal.png'] = strToU8('not a png at all')
    const repacked = zipSync(entries)
    let caught: unknown
    try {
      decodeProjectArchive(repacked)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(ProjectArchiveError)
    expect((caught as ProjectArchiveError).code).toBe('invalid-texture')
    expect((caught as Error).message).toMatch(/Normal map/)
  })

  it('missing declared normal image fails the open', () => {
    const entries = unzipSync(encodeProjectArchive(mixedDocument()))
    delete entries['surfaces/page-mapped-normal.png']
    let caught: unknown
    try {
      decodeProjectArchive(zipSync(entries))
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(ProjectArchiveError)
    expect((caught as ProjectArchiveError).code).toBe('missing-texture')
    expect((caught as Error).message).toMatch(/normal map/i)
  })

  it('dimension-mismatched declared normal image fails the open', () => {
    const entries = unzipSync(encodeProjectArchive(mixedDocument()))
    entries['surfaces/page-mapped-normal.png'] = Uint8Array.from(
      encodePng({
        width: 2,
        height: 2,
        data: new Uint8Array(2 * 2 * 3).fill(128),
        channels: 3,
        depth: 8,
      }),
    )
    expect(() => decodeProjectArchive(zipSync(entries))).toThrow(
      /dimension|2x2.*4x4|Normal map/,
    )
  })

  it('worker decode transfers normal bytes alongside colour buffers', () => {
    const { response, transfer } = decodeProjectArchiveMessage({
      type: 'decode-project-archive',
      requestId: 7,
      bytes: encodeProjectArchive(mixedDocument()),
    })
    expect(response.ok).toBe(true)
    if (!response.ok) throw new Error('expected success')
    const mapped = response.document.textures.find(
      (t) => t.id === 'page-mapped',
    )!
    expect(mapped.normalMap!.sourceBytes).toEqual(ridgePng())
    // Two colour buffers + one normal buffer transferred.
    expect(transfer).toHaveLength(3)
    expect(transfer).toContain(mapped.normalMap!.sourceBytes.buffer)
    expect(transfer).toContain(mapped.pixels.buffer)
    expect(entriesHaveNoManifest(transfer)).toBe(true)
  })
})

function entriesHaveNoManifest(transfer: ArrayBuffer[]): boolean {
  return transfer.every((buffer) => buffer.byteLength > 0)
}

describe('archive entry accounting', () => {
  it('plain archives contain no surfaces entries', () => {
    const entries = unzipSync(encodeProjectArchive(plainDocument()))
    expect(Object.keys(entries)).not.toContain(
      'surfaces/page-mapped-normal.png',
    )
    expect(entries[PROJECT_MANIFEST_ENTRY]).toBeDefined()
  })

  it('unexpected stray surfaces entries are rejected', () => {
    const entries = unzipSync(encodeProjectArchive(plainDocument()))
    entries['surfaces/page-mapped-normal.png'] = new Uint8Array(ridgePng())
    expect(() => decodeProjectArchive(zipSync(entries))).toThrow(
      /unexpected entry/i,
    )
  })
})
