import { decode as decodePng, encode as encodePng } from 'fast-png'
import { strToU8, unzipSync, zipSync } from 'fflate'
import { describe, expect, it } from 'vitest'
import v1PaintedFixtureDataUrl from '../../test/fixtures/storefront.lowpoly?inline'
import {
  createGroup,
  createPart,
  createProject,
  patchProjectPresentation,
  type ProjectDocument,
} from '../editor/document'
import { createPrimitivePart } from '../editor/primitives'
import { captureSharedRig } from '../editor/sharedRig'
import { allocateUv, PROJECT_ATLAS_TEXTURE_ID } from '../paint/allocateUv'
import {
  PROJECT_MANIFEST_ENTRY,
  ProjectArchiveError,
  decodeProjectArchive,
  encodeProjectArchive,
} from './projectArchive'
import {
  serializeProjectManifest,
  type ProjectManifest,
} from './projectManifest'

const TEXTURE_WIDTH = 256
const TEXTURE_HEIGHT = 265
const TEXTURE_ID = 'texture-storefront'

/**
 * Non-uniform pixels with asymmetric marks and several alpha values. Explicit
 * marks sit off-centre so a flipped, transposed, or colour-swizzled image
 * cannot pass the round-trip assertions.
 */
function fixturePixels(): Uint8Array {
  const pixels = new Uint8Array(TEXTURE_WIDTH * TEXTURE_HEIGHT * 4)

  for (let y = 0; y < TEXTURE_HEIGHT; y += 1) {
    for (let x = 0; x < TEXTURE_WIDTH; x += 1) {
      const offset = (y * TEXTURE_WIDTH + x) * 4
      pixels[offset] = (x * 7 + y * 3) & 0xff
      pixels[offset + 1] = (x * x + y * 11) & 0xff
      pixels[offset + 2] = (x * 13 + y * y) & 0xff
      pixels[offset + 3] =
        x < 32 ? 0 : (x + y) % 3 === 0 ? 64 : (x * 5 + y) % 4 === 0 ? 128 : 255
    }
  }

  const mark = (x: number, y: number, rgba: readonly number[]) => {
    const offset = (y * TEXTURE_WIDTH + x) * 4
    pixels.set(rgba, offset)
  }
  mark(3, 4, [12, 34, 56, 78])
  mark(250, 7, [200, 10, 90, 0])
  mark(17, 260, [1, 2, 3, 4])
  mark(255, 264, [255, 0, 128, 200])

  return pixels
}

function createFixtureDocument(): ProjectDocument {
  const cutout = createGroup({ id: 'group-cutout', name: 'Cutout' })
  cutout.position = { x: -4.5, y: 0.25, z: 12 }
  cutout.rotation = { x: 0, y: 0.38268343, z: 0, w: 0.92387953 }
  cutout.scale = { x: 1.5, y: 2, z: 1 }
  cutout.pivot = { x: 0.125, y: -0.5, z: 3.75 }

  const awning = createGroup({
    id: 'group-awning',
    name: 'Awning',
    parentGroupId: cutout.id,
  })
  awning.pivot = { x: 2, y: 0.75, z: -1 }

  const sign = createPart({
    id: 'part-sign',
    name: 'Sign',
    parentGroupId: awning.id,
    mesh: {
      vertices: [
        { id: 'vertex-sign-0', position: { x: 0, y: 0, z: 0 } },
        { id: 'vertex-sign-1', position: { x: 8, y: 0, z: 0 } },
        { id: 'vertex-sign-2', position: { x: 8, y: 4, z: 0 } },
        { id: 'vertex-sign-3', position: { x: 0, y: 4, z: 0 } },
      ],
      faces: [
        {
          id: 'face-sign-front',
          vertexIds: [
            'vertex-sign-0',
            'vertex-sign-1',
            'vertex-sign-2',
            'vertex-sign-3',
          ],
          baseColor: [180, 170, 150, 255],
          textureId: TEXTURE_ID,
          slot: 3,
          uvs: [
            { u: 0.125, v: 0.25 },
            { u: 0.75, v: 0.125 },
            { u: 0.875, v: 0.9 },
            { u: 0.25, v: 0.625 },
          ],
        },
        {
          id: 'face-sign-back',
          vertexIds: ['vertex-sign-3', 'vertex-sign-2', 'vertex-sign-1'],
          baseColor: [40, 60, 90, 255],
          textureId: null,
          slot: null,
          uvs: null,
        },
      ],
    },
  })
  sign.position = { x: 0.5, y: 1, z: -0.25 }
  sign.rotation = { x: 0.13052619, y: 0, z: 0, w: 0.99144486 }
  sign.scale = { x: 2, y: 1, z: 1 }
  sign.pivot = { x: 4, y: 2, z: 0 }

  return createProject({
    id: 'project-storefront',
    name: 'Storefront archive fixture',
    groups: [cutout, awning],
    parts: [sign],
    textures: [
      {
        id: TEXTURE_ID,
        ownerPartId: sign.id,
        width: TEXTURE_WIDTH,
        height: TEXTURE_HEIGHT,
        pixels: fixturePixels(),
      },
    ],
  })
}

type ArchiveMutator = (
  entries: Record<string, Uint8Array>,
  manifest: ProjectManifest,
) => void

/** Build an archive payload with optional damage for rejection tests. */
function createArchive(
  document: ProjectDocument,
  mutate?: ArchiveMutator,
): Uint8Array {
  const manifest = serializeProjectManifest(document)
  const entries: Record<string, Uint8Array> = {
    [PROJECT_MANIFEST_ENTRY]: strToU8(JSON.stringify(manifest)),
  }

  for (const texture of document.textures) {
    entries[`textures/${texture.id}.png`] = encodePng({
      width: texture.width,
      height: texture.height,
      data: texture.pixels,
      channels: 4,
      depth: 8,
    })
  }

  mutate?.(entries, manifest)
  return zipSync(entries)
}

function expectArchiveError(
  bytes: Uint8Array,
  code: ProjectArchiveError['code'],
): ProjectArchiveError {
  try {
    decodeProjectArchive(bytes)
  } catch (error) {
    expect(error).toBeInstanceOf(ProjectArchiveError)
    const archiveError = error as ProjectArchiveError
    expect(archiveError.code).toBe(code)
    expect(archiveError.message.length).toBeGreaterThan(0)
    return archiveError
  }
  throw new Error('expected decodeProjectArchive to throw')
}

describe('encodeProjectArchive', () => {
  it('writes a manifest and one canonical PNG per texture', () => {
    const document = createFixtureDocument()
    const entries = unzipSync(encodeProjectArchive(document))

    expect(Object.keys(entries).sort()).toEqual([
      PROJECT_MANIFEST_ENTRY,
      `textures/${TEXTURE_ID}.png`,
    ])

    const manifest = JSON.parse(
      new TextDecoder().decode(entries[PROJECT_MANIFEST_ENTRY]),
    ) as ProjectManifest
    expect(manifest.textures).toEqual([
      {
        id: TEXTURE_ID,
        ownerPartId: 'part-sign',
        width: TEXTURE_WIDTH,
        height: TEXTURE_HEIGHT,
        image: `textures/${TEXTURE_ID}.png`,
      },
    ])
  })
})

describe('decodeProjectArchive', () => {
  it('round-trips exact RGBA pixels, stable ids, hierarchy, pivots, and UVs', () => {
    const document = createFixtureDocument()
    const decoded = decodeProjectArchive(encodeProjectArchive(document))

    expect(decoded.id).toBe('project-storefront')
    expect(decoded.name).toBe('Storefront archive fixture')
    expect(decoded.groups.map((group) => group.id)).toEqual([
      'group-cutout',
      'group-awning',
    ])
    expect(decoded.groups[1].parentGroupId).toBe('group-cutout')
    expect(decoded.groups[0].position).toEqual({ x: -4.5, y: 0.25, z: 12 })
    expect(decoded.groups[0].rotation).toEqual({
      x: 0,
      y: 0.38268343,
      z: 0,
      w: 0.92387953,
    })
    expect(decoded.groups[0].scale).toEqual({ x: 1.5, y: 2, z: 1 })
    expect(decoded.groups[0].pivot).toEqual({
      x: 0.125,
      y: -0.5,
      z: 3.75,
    })
    expect(decoded.parts[0].pivot).toEqual({ x: 4, y: 2, z: 0 })

    const decodedFace = decoded.parts[0].mesh.faces[0]
    const sourceFace = document.parts[0].mesh.faces[0]
    expect(decodedFace.id).toBe('face-sign-front')
    expect(decodedFace.textureId).toBe(TEXTURE_ID)
    expect(decodedFace.slot).toBe(3)
    expect(decodedFace.uvs).toEqual(sourceFace.uvs)

    expect(decoded.textures).toHaveLength(1)
    const decodedTexture = decoded.textures[0]
    expect(decodedTexture.id).toBe(TEXTURE_ID)
    expect(decodedTexture.ownerPartId).toBe('part-sign')
    expect(decodedTexture.width).toBe(TEXTURE_WIDTH)
    expect(decodedTexture.height).toBe(TEXTURE_HEIGHT)
    expect(decodedTexture.pixels.length).toBe(
      TEXTURE_WIDTH * TEXTURE_HEIGHT * 4,
    )

    // Compare every byte, including partially transparent marks.
    const source = document.textures[0].pixels
    expect(decodedTexture.pixels).toEqual(source)
    expect(decodedTexture.pixels).toEqual(fixturePixels())

    expect(decoded).toEqual(document)
  })

  it('round-trips one shared atlas across several parts', () => {
    const box = createPrimitivePart({
      id: 'atlas-box',
      name: 'Atlas box',
      kind: 'box',
    })
    const cylinder = createPrimitivePart({
      id: 'atlas-cylinder',
      name: 'Atlas cylinder',
      kind: 'cylinder',
    })
    const start = createProject({
      id: 'project-shared-atlas',
      name: 'Shared atlas project',
      parts: [box, cylinder],
    })
    const first = allocateUv(
      start,
      box.id,
      box.mesh.faces.map((face) => face.id),
    )
    const second = allocateUv(
      first.document,
      cylinder.id,
      cylinder.mesh.faces.map((face) => face.id),
    )

    expect(second.document.textures).toHaveLength(1)
    const atlas = second.document.textures[0]
    expect(atlas.id).toBe(PROJECT_ATLAS_TEXTURE_ID)
    const pixels = atlas.pixels.slice()
    pixels[0] = 123
    pixels[1] = 45
    pixels[2] = 67
    pixels[3] = 200
    const painted: ProjectDocument = {
      ...second.document,
      textures: [{ ...atlas, pixels }, ...second.document.textures.slice(1)],
    }

    const decoded = decodeProjectArchive(encodeProjectArchive(painted))

    expect(decoded.textures).toHaveLength(1)
    expect(decoded.textures[0].id).toBe(PROJECT_ATLAS_TEXTURE_ID)
    expect(decoded.textures[0].width).toBe(TEXTURE_WIDTH)
    expect(decoded.textures[0].height).toBe(TEXTURE_HEIGHT)
    expect(decoded.textures[0].pixels).toEqual(pixels)

    for (const part of painted.parts) {
      const decodedPart = decoded.parts.find(
        (candidate) => candidate.id === part.id,
      )!
      const sourceMapped = part.mesh.faces.filter(
        (face) => face.textureId !== null,
      )
      const decodedMapped = decodedPart.mesh.faces.filter(
        (face) => face.textureId !== null,
      )
      expect(decodedMapped).toEqual(sourceMapped)
      for (const face of decodedMapped) {
        expect(face.textureId).toBe(PROJECT_ATLAS_TEXTURE_ID)
      }
    }
  })

  it('round-trips imported images with kind, source metadata, and pixels', () => {
    const base = createFixtureDocument()
    const document: ProjectDocument = {
      ...base,
      textures: [
        {
          ...base.textures[0],
          kind: 'imported',
          source: {
            name: 'sign.png',
            uri: 'sign.png',
            mimeType: 'image/png',
            width: TEXTURE_WIDTH,
            height: TEXTURE_HEIGHT,
            wrap: 'clamp',
          },
        },
      ],
    }

    const entries = unzipSync(encodeProjectArchive(document))
    const manifest = JSON.parse(
      new TextDecoder().decode(entries[PROJECT_MANIFEST_ENTRY]),
    ) as ProjectManifest

    expect(manifest.formatVersion).toBe(2)
    expect(manifest.textures[0]).toMatchObject({
      kind: 'imported',
      image: `textures/${TEXTURE_ID}.png`,
      source: {
        name: 'sign.png',
        mimeType: 'image/png',
        width: TEXTURE_WIDTH,
        height: TEXTURE_HEIGHT,
        wrap: 'clamp',
      },
    })

    const decoded = decodeProjectArchive(encodeProjectArchive(document))
    expect(decoded).toEqual(document)
    expect(decoded.textures[0].kind).toBe('imported')
    expect(decoded.textures[0].source).toEqual(
      document.textures[0].source,
    )
  })

  it('rejects an empty or damaged ZIP payload', () => {
    expectArchiveError(new Uint8Array(), 'invalid-archive')
    expectArchiveError(Uint8Array.of(0x50, 0x4b, 0x03, 0x04), 'invalid-archive')

    const valid = encodeProjectArchive(createFixtureDocument())
    expectArchiveError(valid.subarray(0, valid.length - 64), 'invalid-archive')
  })

  it('rejects an archive without a manifest entry', () => {
    const document = createFixtureDocument()
    const archive = createArchive(document, (entries) => {
      delete entries[PROJECT_MANIFEST_ENTRY]
    })

    expectArchiveError(archive, 'missing-manifest')
  })

  it('rejects unreadable or unsupported manifests', () => {
    const document = createFixtureDocument()

    expectArchiveError(
      createArchive(document, (entries) => {
        entries[PROJECT_MANIFEST_ENTRY] = strToU8('{"format":')
      }),
      'invalid-manifest',
    )

    const unsupported = createArchive(document, (entries, manifest) => {
      manifest.formatVersion = 99 as unknown as ProjectManifest['formatVersion']
      entries[PROJECT_MANIFEST_ENTRY] = strToU8(JSON.stringify(manifest))
    })
    const versionError = expectArchiveError(unsupported, 'invalid-manifest')
    expect(versionError.message).toContain('unsupported formatVersion 99')
  })

  it('rejects a missing referenced PNG', () => {
    const document = createFixtureDocument()
    const archive = createArchive(document, (entries) => {
      delete entries[`textures/${TEXTURE_ID}.png`]
    })

    const error = expectArchiveError(archive, 'missing-texture')
    expect(error.message).toContain(`textures/${TEXTURE_ID}.png`)
  })

  it('rejects unexpected extra image entries', () => {
    const document = createFixtureDocument()
    const archive = createArchive(document, (entries) => {
      entries['textures/texture-extra.png'] = encodePng({
        width: 2,
        height: 2,
        data: Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16),
        channels: 4,
        depth: 8,
      })
    })

    const error = expectArchiveError(archive, 'unexpected-entry')
    expect(error.message).toContain('textures/texture-extra.png')
  })

  it('rejects unreadable PNG payloads', () => {
    const document = createFixtureDocument()
    const archive = createArchive(document, (entries) => {
      entries[`textures/${TEXTURE_ID}.png`] = strToU8('not a png')
    })

    const error = expectArchiveError(archive, 'invalid-texture')
    expect(error.message).toContain(`textures/${TEXTURE_ID}.png`)
  })

  it('rejects PNGs whose dimensions differ from the manifest', () => {
    const document = createFixtureDocument()
    const archive = createArchive(document, (entries) => {
      entries[`textures/${TEXTURE_ID}.png`] = encodePng({
        width: 2,
        height: 2,
        data: Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16),
        channels: 4,
        depth: 8,
      })
    })

    const error = expectArchiveError(archive, 'dimension-mismatch')
    expect(error.message).toContain(
      `Texture "textures/${TEXTURE_ID}.png" is 2x2 but the manifest declares ${TEXTURE_WIDTH}x${TEXTURE_HEIGHT}`,
    )
  })
})

function decodeDataUrl(dataUrl: string): Uint8Array {
  const comma = dataUrl.indexOf(',')
  if (comma < 0) {
    throw new Error('expected a base64 data URL')
  }
  const binary = atob(dataUrl.slice(comma + 1))
  return Uint8Array.from(binary, (character) => character.charCodeAt(0))
}

describe('version 1 painted archive compatibility', () => {
  it('opens an existing painted fixture with stable ids, pivots, UVs and pixel bytes', () => {
    const bytes = decodeDataUrl(v1PaintedFixtureDataUrl)
    const entries = unzipSync(bytes)
    const manifest = JSON.parse(
      new TextDecoder().decode(entries[PROJECT_MANIFEST_ENTRY]),
    ) as ProjectManifest

    expect(manifest.formatVersion).toBe(1)
    expect(manifest).not.toHaveProperty('clips')

    const decoded = decodeProjectArchive(bytes)

    expect(decoded.clips).toEqual([])
    expect(decoded.groups.map((group) => group.id)).toEqual([
      'group-e6d88003-49ef-4a10-bfbd-ead99d1b7399',
    ])
    expect(decoded.parts.map((part) => part.id)).toEqual([
      'part-box-af2066c5-0320-42db-b3ed-b6d092afc8f1',
      'part-box-346371de-8a2f-4ca6-afd1-44008d001b27',
      'part-box-e6956872-b541-466b-b7fe-73d33a2f9e08',
    ])
    expect(decoded.parts.map((part) => part.pivot)).toEqual([
      { x: 0, y: 0, z: 0 },
      { x: 0, y: 0, z: 0 },
      { x: 0, y: 0, z: 0 },
    ])

    const firstFace = decoded.parts[0].mesh.faces[0]
    expect(firstFace.uvs).toEqual([
      { u: 0.001953125, v: 0.11886792452830189 },
      { u: 0.123046875, v: 0.11886792452830189 },
      { u: 0.123046875, v: 0.0018867924528301887 },
      { u: 0.001953125, v: 0.0018867924528301887 },
    ])

    for (const texture of decoded.textures) {
      const png = entries[`textures/${texture.id}.png`]
      expect(png).toBeDefined()
      const direct = decodePng(png!)
      expect(texture.pixels).toEqual(new Uint8Array(direct.data))
    }
  })
})

describe('animation clip archives', () => {
  it('round-trips a version 2 project with two clips, nested nodes and painted textures', () => {
    const document = createFixtureDocument()
    document.clips = [
      {
        id: 'clip-swing',
        name: 'Awning swing',
        endFrame: 24,
        loop: false,
        tracks: [
          {
            nodeId: 'group-awning',
            keys: [
              {
                frame: 0,
                position: { x: 0, y: 0, z: 0 },
                rotation: { x: 0, y: 0, z: 0, w: 1 },
              },
              {
                frame: 24,
                position: { x: 0, y: 0, z: 0 },
                rotation: {
                  x: 0,
                  y: 0.7071067811865475,
                  z: 0,
                  w: 0.7071067811865476,
                },
              },
            ],
          },
          {
            nodeId: 'part-sign',
            keys: [
              {
                frame: 12,
                position: { x: 0.5, y: 1, z: -0.25 },
                rotation: { x: 0, y: 0, z: 0, w: 1 },
              },
            ],
          },
        ],
      },
      {
        id: 'clip-bob',
        name: 'Cutout bob',
        endFrame: 24,
        loop: true,
        tracks: [
          {
            nodeId: 'group-cutout',
            keys: [
              {
                frame: 0,
                position: { x: -4.5, y: 0.25, z: 12 },
                rotation: { x: 0, y: 0, z: 0, w: 1 },
              },
              {
                frame: 12,
                position: { x: -4.5, y: 0.4, z: 12 },
                rotation: { x: 0, y: 0, z: 0, w: 1 },
              },
              {
                frame: 24,
                position: { x: -4.5, y: 0.25, z: 12 },
                rotation: { x: 0, y: 0, z: 0, w: 1 },
              },
            ],
          },
        ],
      },
    ]

    const entries = unzipSync(encodeProjectArchive(document))

    expect(Object.keys(entries).sort()).toEqual([
      PROJECT_MANIFEST_ENTRY,
      `textures/${TEXTURE_ID}.png`,
    ])

    const manifest = JSON.parse(
      new TextDecoder().decode(entries[PROJECT_MANIFEST_ENTRY]),
    ) as ProjectManifest
    expect(manifest.formatVersion).toBe(2)
    expect(manifest.clips).toEqual(document.clips)

    const decoded = decodeProjectArchive(encodeProjectArchive(document))
    expect(decoded).toEqual(document)
    expect(decoded.clips.map((clip) => clip.name)).toEqual([
      'Awning swing',
      'Cutout bob',
    ])
    expect(decoded.clips[1].loop).toBe(true)
    expect(decoded.textures[0].pixels).toEqual(fixturePixels())
  })

  it('writes version 3 and round-trips keyed scale without dropping it', () => {
    const document = createFixtureDocument()
    document.clips = [
      {
        id: 'clip-squash',
        name: 'Squash',
        endFrame: 24,
        loop: false,
        tracks: [
          {
            nodeId: 'part-sign',
            keys: [
              {
                frame: 0,
                position: { x: 0.5, y: 1, z: -0.25 },
                rotation: { x: 0, y: 0, z: 0, w: 1 },
                scale: { x: 1, y: 1, z: 1 },
              },
              {
                frame: 24,
                position: { x: 0.5, y: 1, z: -0.25 },
                rotation: { x: 0, y: 0, z: 0, w: 1 },
                scale: { x: 2, y: 0.5, z: 1.5 },
              },
            ],
          },
        ],
      },
    ]

    const archive = encodeProjectArchive(document)
    const entries = unzipSync(archive)
    const manifest = JSON.parse(
      new TextDecoder().decode(entries[PROJECT_MANIFEST_ENTRY]),
    ) as ProjectManifest

    expect(manifest.formatVersion).toBe(3)
    expect(manifest.clips).toEqual(document.clips)

    const decoded = decodeProjectArchive(archive)
    expect(decoded).toEqual(document)
    expect(decoded.clips[0].tracks[0].keys[1].scale).toEqual({
      x: 2,
      y: 0.5,
      z: 1.5,
    })
  })

  it('writes version 4 and round-trips authored face settings with pixels', () => {
    const document = createFixtureDocument()
    document.parts[0].mesh.faces[0].smoothShading = true
    document.parts[0].mesh.faces[0].twoSided = true
    document.parts[0].mesh.faces[1].twoSided = true

    const archive = encodeProjectArchive(document)
    const entries = unzipSync(archive)
    const manifest = JSON.parse(
      new TextDecoder().decode(entries[PROJECT_MANIFEST_ENTRY]),
    ) as ProjectManifest
    expect(manifest.formatVersion).toBe(4)
    expect(manifest.clips).toEqual([])

    const decoded = decodeProjectArchive(archive)
    expect(decoded).toEqual(document)
    expect(decoded.parts[0].mesh.faces[0].smoothShading).toBe(true)
    expect(decoded.parts[0].mesh.faces[0].twoSided).toBe(true)
    expect(decoded.parts[0].mesh.faces[1].twoSided).toBe(true)
    expect(decoded.textures[0].pixels).toEqual(fixturePixels())
  })

  it('writes version 5 and round-trips a shared rig declaration with pixels', () => {
    const document = captureSharedRig(
      createFixtureDocument(),
      'group-cutout',
      'storefront',
    )

    const archive = encodeProjectArchive(document)
    const entries = unzipSync(archive)
    const manifest = JSON.parse(
      new TextDecoder().decode(entries[PROJECT_MANIFEST_ENTRY]),
    ) as ProjectManifest
    expect(manifest.formatVersion).toBe(5)
    expect(manifest.sharedRig?.controls.map((control) => control.bindingName)).toEqual([
      'cutout',
      'awning',
    ])

    const decoded = decodeProjectArchive(archive)
    expect(decoded).toEqual(document)
    expect(decoded.textures[0].pixels).toEqual(fixturePixels())
  })

  it('writes version 1 for still-only projects', () => {
    const entries = unzipSync(encodeProjectArchive(createFixtureDocument()))
    const manifest = JSON.parse(
      new TextDecoder().decode(entries[PROJECT_MANIFEST_ENTRY]),
    ) as ProjectManifest

    expect(manifest.formatVersion).toBe(1)
    expect(manifest).not.toHaveProperty('clips')
  })
})

describe('shading profile archives (P02)', () => {
  const grain = { cellPx: 2, strength: 0.65, bands: 4 }

  function manifestOf(bytes: Uint8Array): ProjectManifest {
    const entries = unzipSync(bytes)
    return JSON.parse(
      new TextDecoder().decode(entries[PROJECT_MANIFEST_ENTRY]),
    ) as ProjectManifest
  }

  it('round-trips a profile-only archive at v23; clearing restores the plain version', () => {
    const document = createFixtureDocument()
    document.presentation = { grain: { ...grain } }
    const archive = encodeProjectArchive(document)
    expect(manifestOf(archive).formatVersion).toBe(23)

    const decoded = decodeProjectArchive(archive)
    expect(decoded.presentation).toEqual({ grain })
    expect(decoded.presentation?.grain).not.toBe(document.presentation?.grain)
    expect(decoded.textures[0].pixels).toEqual(fixturePixels())

    const cleared = patchProjectPresentation(decoded, { grain: null })
    expect(cleared.presentation).toBeUndefined()
    const clearedArchive = encodeProjectArchive(cleared)
    expect(manifestOf(clearedArchive).formatVersion).toBe(1)
    expect(manifestOf(clearedArchive).formatVersion).toBe(
      serializeProjectManifest(createFixtureDocument()).formatVersion,
    )
    expect(decodeProjectArchive(clearedArchive).presentation).toBeUndefined()
  })

  it('round-trips a fully lit archive at v23; clearing both additions downgrades to v22', () => {
    const document = createFixtureDocument()
    document.cameras = [{
      id: 'camera-hero',
      name: 'Hero',
      position: { x: 6, y: 4, z: 8 },
      target: { x: 0, y: 0.5, z: 0 },
      projection: 'perspective',
      fovDegrees: 55,
    }]
    document.presentation = {
      ditheredLighting: true,
      grain: { ...grain },
      directionSpace: 'camera',
      directional: {
        color: [255, 244, 230],
        intensity: 0.9,
        direction: { x: 0, y: 0.6, z: 0.8 },
      },
      ambient: { color: [218, 232, 255], intensity: 0.24 },
      pointLights: [{
        id: 'burst',
        color: [255, 180, 90],
        position: { x: 2, y: 1, z: 0 },
        intensity: 2,
        range: 6,
      }],
      defaultCameraId: 'camera-hero',
      glow: true,
    }
    const archive = encodeProjectArchive(document)
    const manifest = manifestOf(archive)
    expect(manifest.formatVersion).toBe(23)
    expect(manifest.presentation?.pointLights).toHaveLength(1)
    expect(manifest.presentation?.defaultCameraId).toBe('camera-hero')
    expect(manifest.presentation?.glow).toBe(true)
    expect(manifest.cameras).toHaveLength(1)

    const decoded = decodeProjectArchive(archive)
    expect(decoded.presentation).toEqual(document.presentation)
    expect(decoded.cameras).toEqual(document.cameras)

    const cleared = patchProjectPresentation(decoded, {
      grain: null,
      directionSpace: null,
    })
    const clearedManifest = manifestOf(encodeProjectArchive(cleared))
    expect(clearedManifest.formatVersion).toBe(22)
    expect(clearedManifest.presentation?.grain).toBeUndefined()
    expect(clearedManifest.presentation?.directionSpace).toBeUndefined()
    expect(clearedManifest.presentation?.directional).toEqual(
      document.presentation?.directional,
    )
    expect(clearedManifest.presentation?.glow).toBe(true)
  })

  it('round-trips linked per-instance paint overrides at v25 with pixels intact', () => {
    const document = createFixtureDocument()
    document.instanceLinks = [{
      sourceGroupId: 'group-awning',
      copyRootId: 'group-cutout',
      signature: 'f'.repeat(64),
      nodeIds: { 'group-awning': 'group-cutout' },
      faceIds: { 'face-sign-front': 'face-sign-back' },
      materialOverrides: { 'mat-source': 'mat-teal' },
      paintOverrides: { 'part-sign': ['face-sign-front'] },
    }]
    const archive = encodeProjectArchive(document)
    expect(manifestOf(archive).formatVersion).toBe(25)
    const decoded = decodeProjectArchive(archive)
    expect(decoded.instanceLinks).toEqual(document.instanceLinks)
    expect(decoded.textures[0].pixels).toEqual(fixturePixels())
    expect(manifestOf(encodeProjectArchive(decoded))).toEqual(manifestOf(archive))
  })

  it('old untouched archives retain their version (no migration on load/save)', () => {
    const plain = createFixtureDocument()
    const plainVersion = serializeProjectManifest(plain).formatVersion
    const decoded = decodeProjectArchive(encodeProjectArchive(plain))
    expect(manifestOf(encodeProjectArchive(decoded)).formatVersion).toBe(
      plainVersion,
    )
    expect(decoded.presentation).toBeUndefined()
  })
})

describe('camera extensions and output selection archives (FL8.4)', () => {
  function manifestOf(bytes: Uint8Array): ProjectManifest {
    const entries = unzipSync(bytes)
    return JSON.parse(
      new TextDecoder().decode(entries[PROJECT_MANIFEST_ENTRY]),
    ) as ProjectManifest
  }

  const extendedDocument = () => {
    const document = createFixtureDocument()
    document.cameras = [{
      id: 'camera-hero',
      name: 'Hero',
      position: { x: 6, y: 4, z: 8 },
      target: { x: 0, y: 0.5, z: 0 },
      up: { x: 0.2, y: 0.98, z: 0 },
      projection: 'perspective',
      fovDegrees: 55,
      locked: true,
      shift: { x: 0.25, y: -0.125 },
      near: 0.3,
      far: 90,
    }]
    document.presentation = {
      defaultCameraId: 'camera-hero',
      outputCameraId: 'camera-hero',
    }
    return document
  }

  it('round-trips extended cameras and outputCameraId at v27 with pixels intact', () => {
    const document = extendedDocument()
    const archive = encodeProjectArchive(document)
    const manifest = manifestOf(archive)
    expect(manifest.formatVersion).toBe(27)
    expect(manifest.cameras).toEqual(document.cameras)
    expect(manifest.presentation?.outputCameraId).toBe('camera-hero')

    const decoded = decodeProjectArchive(archive)
    expect(decoded).toEqual(document)
    expect(decoded.cameras).not.toBe(document.cameras)
    expect(decoded.cameras![0].shift).not.toBe(document.cameras![0].shift)
    expect(decoded.textures[0].pixels).toEqual(fixturePixels())
    expect(manifestOf(encodeProjectArchive(decoded))).toEqual(manifest)
  })

  it('rejects extended fields in a v26 archive manifest', () => {
    const document = extendedDocument()
    const archive = createArchive(document, (entries, manifest) => {
      manifest.formatVersion = 26 as ProjectManifest['formatVersion']
      entries[PROJECT_MANIFEST_ENTRY] = strToU8(JSON.stringify(manifest))
    })
    const error = expectArchiveError(archive, 'invalid-manifest')
    expect(error.message).toMatch(/formatVersion 27/)
  })

  it('legacy camera archives stay below v27 and unchanged after reopen', () => {
    const document = createFixtureDocument()
    document.cameras = [{
      id: 'camera-legacy',
      name: 'Legacy',
      position: { x: 0, y: 0, z: 10 },
      target: { x: 0, y: 0, z: 0 },
      projection: 'perspective',
      fovDegrees: 50,
    }]
    const archive = encodeProjectArchive(document)
    expect(manifestOf(archive).formatVersion).toBe(12)
    const decoded = decodeProjectArchive(archive)
    expect(decoded.cameras).toEqual(document.cameras)
    expect(manifestOf(encodeProjectArchive(decoded))).toEqual(manifestOf(archive))
  })
})

describe('camera animation tracks archive round-trip (FL8.10)', () => {
  function manifestOf(bytes: Uint8Array): ProjectManifest {
    const entries = unzipSync(bytes)
    return JSON.parse(
      new TextDecoder().decode(entries[PROJECT_MANIFEST_ENTRY]),
    ) as ProjectManifest
  }

  it('round-trips cameraTracks at v28 and rejects them in v27', () => {
    const base = createFixtureDocument()
    const document: ProjectDocument = {
      ...base,
      cameras: [
        {
          id: 'part-sign',
          name: 'Same-string camera',
          position: { x: 0, y: 2, z: 10 },
          target: { x: 0, y: 0, z: 0 },
          projection: 'perspective',
          fovDegrees: 50,
        },
      ],
      clips: [
        {
          id: 'clip-camera',
          name: 'Camera move',
          endFrame: 24,
          loop: false,
          tracks: [],
          cameraTracks: [
            {
              cameraId: 'part-sign',
              keys: [
                {
                  frame: 0,
                  eye: { x: 0, y: 2, z: 10 },
                  rotation: { x: 0, y: 0, z: 0, w: 1 },
                  focus: 10,
                  fovDegrees: 50,
                  shift: { x: 0.25, y: -0.1 },
                  hold: 2,
                  easing: 'eased',
                },
                {
                  frame: 24,
                  eye: { x: 4, y: 3, z: 6 },
                  rotation: { x: 0.13052619, y: 0, z: 0, w: 0.99144486 },
                  focus: 8,
                  fovDegrees: 70,
                },
              ],
            },
          ],
        },
      ],
    }
    const archive = encodeProjectArchive(document)
    const manifest = manifestOf(archive)
    expect(manifest.formatVersion).toBe(28)
    const decoded = decodeProjectArchive(archive)
    expect(decoded).toEqual(document)
    expect(decoded.clips[0].cameraTracks).toEqual(document.clips[0].cameraTracks)
    expect(decoded.clips[0].cameraTracks).not.toBe(document.clips[0].cameraTracks)
    expect(decoded.clips[0].cameraTracks![0].keys[0].eye).not.toBe(
      document.clips[0].cameraTracks![0].keys[0].eye,
    )
    expect(manifestOf(encodeProjectArchive(decoded))).toEqual(manifest)

    const lowered = createArchive(document, (entries, loweredManifest) => {
      loweredManifest.formatVersion = 27 as ProjectManifest['formatVersion']
      entries[PROJECT_MANIFEST_ENTRY] = strToU8(JSON.stringify(loweredManifest))
    })
    expectArchiveError(lowered, 'invalid-manifest')

    const missingCamera = createArchive(document, (entries, tampered) => {
      delete tampered.cameras
      entries[PROJECT_MANIFEST_ENTRY] = strToU8(JSON.stringify(tampered))
    })
    const missingError = expectArchiveError(missingCamera, 'invalid-manifest')
    expect(missingError.issues).toContainEqual(
      expect.objectContaining({
        path: 'clips[0].cameraTracks[0].cameraId',
        message: 'references unknown camera "part-sign"',
      }),
    )

    const incompatibleProjection = createArchive(document, (entries, tampered) => {
      tampered.cameras![0].projection = 'orthographic'
      delete tampered.cameras![0].fovDegrees
      tampered.cameras![0].orthoHeight = 6
      entries[PROJECT_MANIFEST_ENTRY] = strToU8(JSON.stringify(tampered))
    })
    const projectionError = expectArchiveError(
      incompatibleProjection,
      'invalid-manifest',
    )
    expect(projectionError.issues).toContainEqual(
      expect.objectContaining({
        path: 'clips[0].cameraTracks[0].keys[0].fovDegrees',
        message: 'fovDegrees is incompatible with orthographic projection',
      }),
    )
  })
})

describe('camera cuts archive round-trip (FL8.19)', () => {
  function manifestOf(bytes: Uint8Array): ProjectManifest {
    const entries = unzipSync(bytes)
    return JSON.parse(
      new TextDecoder().decode(entries[PROJECT_MANIFEST_ENTRY]),
    ) as ProjectManifest
  }

  function cameraDocument(): ProjectDocument {
    const base = createFixtureDocument()
    return {
      ...base,
      cameras: [
        {
          id: 'camera-wide',
          name: 'Wide',
          position: { x: 0, y: 2, z: 10 },
          target: { x: 0, y: 0, z: 0 },
          projection: 'perspective',
          fovDegrees: 45,
          locked: true,
        },
        {
          id: 'camera-escort',
          name: 'Escort',
          position: { x: 3, y: 1.5, z: 8 },
          target: { x: 0, y: 0, z: 0 },
          projection: 'perspective',
          fovDegrees: 50,
        },
      ],
      clips: [
        {
          id: 'clip-cuts',
          name: 'Cut sequence',
          endFrame: 24,
          loop: true,
          tracks: [],
          cameraCuts: [
            { frame: 0, cameraId: 'camera-wide' },
            { frame: 12, cameraId: 'camera-escort' },
            { frame: 24, cameraId: 'camera-wide' },
          ],
        },
      ],
    }
  }

  it('round-trips cameraCuts at v30 and rejects them in v29 and below', () => {
    const document = cameraDocument()
    const archive = encodeProjectArchive(document)
    const manifest = manifestOf(archive)
    expect(manifest.formatVersion).toBe(30)
    expect(manifest.clips?.[0].cameraCuts).toEqual(
      document.clips[0].cameraCuts,
    )

    const decoded = decodeProjectArchive(archive)
    expect(decoded.clips[0].cameraCuts).toEqual(document.clips[0].cameraCuts)
    expect(decoded.clips[0].cameraCuts).not.toBe(document.clips[0].cameraCuts)
    expect(decoded.clips[0].cameraCuts![0]).not.toBe(
      document.clips[0].cameraCuts![0],
    )
    expect(decoded.cameras).toEqual(document.cameras)
    expect(manifestOf(encodeProjectArchive(decoded))).toEqual(manifest)

    const lowered = createArchive(document, (entries, loweredManifest) => {
      loweredManifest.formatVersion = 29 as ProjectManifest['formatVersion']
      entries[PROJECT_MANIFEST_ENTRY] = strToU8(JSON.stringify(loweredManifest))
    })
    const error = expectArchiveError(lowered, 'invalid-manifest')
    expect(error.issues).toContainEqual(
      expect.objectContaining({
        path: 'clips[0].cameraCuts',
        message: 'camera cuts require formatVersion 30, received 29',
      }),
    )
  })

  it('keeps cut-free projects below v30 and omits an empty cut lane', () => {
    const plain = createFixtureDocument()
    const plainManifest = serializeProjectManifest(plain)
    expect(plainManifest.formatVersion).toBeLessThan(30)
    expect(plainManifest.clips ?? []).toEqual([])

    const emptyCuts = {
      ...cameraDocument(),
      clips: [{ ...cameraDocument().clips[0], cameraCuts: [] }],
    }
    const emptyManifest = serializeProjectManifest(emptyCuts)
    expect(emptyManifest.formatVersion).toBeLessThan(30)
    expect(emptyManifest.clips?.[0]).not.toHaveProperty('cameraCuts')
  })
})
