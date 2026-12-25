import { describe, expect, it, vi } from 'vitest'
import {
  ProjectDocumentValidationError,
  cloneProjectPresentation,
  patchMaterialRecordCinematic,
  createGroup,
  createPart,
  createProject,
  patchProjectPresentation,
  validateProjectDocument,
  type ProjectDocument,
  type ValidationIssue,
} from '../editor/document'
import {
  captureSharedRig,
  evaluateSharedRigCompatibility,
} from '../editor/sharedRig'
import {
  PROJECT_FORMAT,
  PROJECT_FORMAT_VERSION,
  ProjectManifestValidationError,
  parseProjectManifest,
  serializeProjectManifest,
  validateProjectManifest,
  type ProjectManifest,
} from './projectManifest'
import { DocumentScene, createPartObject, partRenderKey } from '../viewport/sceneObjects'

const signPixels = () =>
  Uint8Array.of(
    255, 255, 255, 255,
    255, 0, 0, 255,
    0, 255, 0, 255,
    0, 0, 255, 255,
  )

function createRoundTripDocument(): ProjectDocument {
  const building = createGroup({ id: 'group-building', name: 'Building' })
  building.position = { x: 2, y: 1, z: -3 }
  building.rotation = { x: 0, y: 0.70710678, z: 0, w: 0.70710678 }
  building.scale = { x: 2, y: 1, z: 1 }
  building.pivot = { x: 0.5, y: -0.25, z: 0.75 }

  const wing = createGroup({
    id: 'group-wing',
    name: 'Wing',
    parentGroupId: building.id,
  })
  wing.pivot = { x: -1, y: 0.5, z: 2 }

  const wall = createPart({
    id: 'part-wall',
    name: 'Wall',
    parentGroupId: wing.id,
    mesh: {
      vertices: [
        { id: 'vertex-wall-0', position: { x: -1, y: 0, z: 0 } },
        { id: 'vertex-wall-1', position: { x: 1, y: 0, z: 0 } },
        { id: 'vertex-wall-2', position: { x: 1, y: 2, z: 0 } },
        { id: 'vertex-wall-3', position: { x: -1, y: 2, z: 0 } },
      ],
      faces: [
        {
          id: 'face-wall-front',
          vertexIds: [
            'vertex-wall-0',
            'vertex-wall-1',
            'vertex-wall-2',
            'vertex-wall-3',
          ],
          baseColor: [180, 170, 150, 255],
          textureId: 'texture-sign',
          slot: 2,
          uvs: [
            { u: 0, v: 0 },
            { u: 0.5, v: 0 },
            { u: 1, v: 1 },
            { u: 0.25, v: 0.75 },
          ],
        },
        {
          id: 'face-wall-back',
          vertexIds: ['vertex-wall-3', 'vertex-wall-2', 'vertex-wall-1'],
          baseColor: [40, 60, 90, 255],
          textureId: null,
          slot: null,
          uvs: null,
        },
      ],
    },
  })
  wall.position = { x: 0.25, y: 0.5, z: -0.75 }
  wall.rotation = { x: 0.13052619, y: 0, z: 0, w: 0.99144486 }
  wall.scale = { x: 1, y: 1.5, z: 1 }
  wall.pivot = { x: 0.125, y: 0.25, z: -0.5 }

  return createProject({
    id: 'project-nested',
    name: 'Nested fixture',
    groups: [building, wing],
    parts: [wall],
    textures: [
      {
        id: 'texture-sign',
        ownerPartId: 'part-wall',
        width: 2,
        height: 2,
        pixels: signPixels(),
      },
    ],
  })
}

function validManifest(): ProjectManifest {
  return serializeProjectManifest(createRoundTripDocument())
}

function parseIssues(value: unknown): ValidationIssue[] {
  try {
    parseProjectManifest(value, () => signPixels())
  } catch (error) {
    if (error instanceof ProjectManifestValidationError) {
      return error.issues
    }
    throw error
  }
  throw new Error('expected parseProjectManifest to throw')
}

describe('serializeProjectManifest', () => {
  it('round-trips a nested fixture with pivots and per-corner UVs through JSON', () => {
    const document = createRoundTripDocument()
    const manifest = serializeProjectManifest(document)

    expect(manifest.format).toBe(PROJECT_FORMAT)
    expect(manifest.formatVersion).toBe(1)
    expect(manifest.textures[0].image).toBe('textures/texture-sign.png')
    expect(manifest.textures[0]).not.toHaveProperty('pixels')
    expect(JSON.parse(JSON.stringify(manifest))).toEqual(manifest)

    const seenPaths: string[] = []
    const parsed = parseProjectManifest(JSON.parse(JSON.stringify(manifest)), (imagePath) => {
      seenPaths.push(imagePath)
      return signPixels()
    })

    expect(seenPaths).toEqual(['textures/texture-sign.png'])
    expect(parsed).toEqual(document)
  })

  it('rejects an invalid source document', () => {
    const document = createRoundTripDocument()
    document.parts[0].mesh.faces[0].vertexIds.push('vertex-missing')

    expect(() => serializeProjectManifest(document)).toThrow(
      ProjectDocumentValidationError,
    )
  })
})

describe('validateProjectManifest', () => {
  it('accepts a valid manifest', () => {
    expect(validateProjectManifest(validManifest())).toEqual([])
  })

  it('rejects unknown versions, wrong formats, and malformed top levels', () => {
    const unknownVersion = validManifest()
    unknownVersion.formatVersion = 99 as unknown as ProjectManifest['formatVersion']

    expect(
      validateProjectManifest(unknownVersion).some(
        (issue) => issue.path === 'formatVersion',
      ),
    ).toBe(true)
    expect(() =>
      parseProjectManifest(unknownVersion, () => signPixels()),
    ).toThrow(ProjectManifestValidationError)

    const wrongFormat = validManifest() as unknown as Record<string, unknown>
    wrongFormat.format = 'other-project'

    expect(
      validateProjectManifest(wrongFormat).some(
        (issue) => issue.path === 'format',
      ),
    ).toBe(true)

    expect(validateProjectManifest(null)).not.toEqual([])
    expect(validateProjectManifest([])).not.toEqual([])
    expect(validateProjectManifest({})).not.toEqual([])
    expect(validateProjectManifest('not-a-manifest')).not.toEqual([])

    const missingGroups = validManifest() as unknown as Record<string, unknown>
    delete missingGroups.groups
    expect(
      validateProjectManifest(missingGroups).some(
        (issue) => issue.path === 'groups',
      ),
    ).toBe(true)

    const missingMesh = validManifest() as unknown as {
      parts: Array<Record<string, unknown>>
    }
    delete missingMesh.parts[0].mesh
    expect(
      validateProjectManifest(missingMesh).some((issue) =>
        issue.path.startsWith('parts[0].mesh'),
      ),
    ).toBe(true)
  })
})

describe('texture image paths', () => {
  it.each([
    'textures/../evil.png',
    '/textures/texture-sign.png',
    'textures/other.png',
    'textures\\texture-sign.png',
    'C:\\textures\\texture-sign.png',
    'https://example.com/textures/texture-sign.png',
    'file:///textures/texture-sign.png',
    'textures/texture-sign.png?cache=1',
    'textures//texture-sign.png',
  ])('rejects noncanonical path %s', (image) => {
    const manifest = validManifest()
    manifest.textures[0].image = image
    const read = vi.fn(() => signPixels())

    expect(() => parseProjectManifest(manifest, read)).toThrow(
      ProjectManifestValidationError,
    )
    const issues = parseIssues(manifest)
    expect(
      issues.some((issue) => issue.path === 'textures[0].image'),
    ).toBe(true)
    expect(read).not.toHaveBeenCalled()
  })

  it('rejects an unsafe texture id even when the path matches it', () => {
    const manifest = validManifest()
    manifest.textures[0].id = '../evil'
    manifest.textures[0].image = 'textures/../evil.png'

    const issues = validateProjectManifest(manifest)

    expect(issues.some((issue) => issue.path === 'textures[0].id')).toBe(true)
  })
})

describe('imported texture records', () => {
  function importedDocument(): ProjectDocument {
    const document = createRoundTripDocument()
    document.textures[0] = {
      ...document.textures[0],
      kind: 'imported',
      source: {
        name: 'sign.png',
        uri: 'textures/sign.png',
        mimeType: 'image/png',
        width: 2,
        height: 2,
        wrap: 'clamp',
      },
    }
    return document
  }

  it('writes version 2 and round-trips kind and source metadata', () => {
    const document = importedDocument()
    const manifest = serializeProjectManifest(document)

    expect(manifest.formatVersion).toBe(2)
    expect(manifest.textures[0]).toMatchObject({
      kind: 'imported',
      image: 'textures/texture-sign.png',
      source: {
        name: 'sign.png',
        uri: 'textures/sign.png',
        mimeType: 'image/png',
        width: 2,
        height: 2,
        wrap: 'clamp',
      },
    })
    expect(manifest.textures[0]).not.toHaveProperty('pixels')

    const parsed = parseProjectManifest(
      JSON.parse(JSON.stringify(manifest)),
      () => signPixels(),
    )
    expect(parsed).toEqual(document)
  })

  it('round-trips a version 2 archive that mixes imported and slot textures', () => {
    const document = importedDocument()
    document.textures.push({
      id: 'texture-slot-mixed',
      ownerPartId: 'part-wall',
      width: 2,
      height: 2,
      pixels: signPixels(),
    })

    const manifest = serializeProjectManifest(document)
    expect(manifest.formatVersion).toBe(2)
    expect(manifest.textures[1].kind).toBeUndefined()
    expect(manifest.textures[0].kind).toBe('imported')

    const parsed = parseProjectManifest(
      JSON.parse(JSON.stringify(manifest)),
      () => signPixels(),
    )
    expect(parsed).toEqual(document)
  })

  it('rejects imported textures in a version 1 manifest', () => {
    const manifest = serializeProjectManifest(importedDocument())
    manifest.formatVersion = 1
    const issues = validateProjectManifest(manifest)
    expect(
      issues.some((issue) => issue.path === 'textures[0].kind'),
    ).toBe(true)
  })

  it('rejects source dimensions that disagree with the texture record', () => {
    const manifest = serializeProjectManifest(importedDocument())
    manifest.textures[0].source!.width = 4
    const issues = validateProjectManifest(manifest)
    expect(
      issues.some((issue) => issue.path === 'textures[0].source.width'),
    ).toBe(true)
  })

  it('rejects source metadata on a slot texture', () => {
    const manifest = validManifest()
    manifest.textures[0].source = {
      name: 'sign.png',
      uri: null,
      mimeType: 'image/png',
      width: 2,
      height: 2,
      wrap: 'clamp',
    }
    const issues = validateProjectManifest(manifest)
    expect(
      issues.some((issue) => issue.path === 'textures[0].source'),
    ).toBe(true)
  })
})

describe('parseProjectManifest', () => {
  it('rejects invalid references and duplicate ids during reconstruction', () => {
    const wrongOwner = validManifest()
    wrongOwner.textures[0].ownerPartId = 'part-missing'
    const ownerIssues = parseIssues(wrongOwner)
    expect(
      ownerIssues.some((issue) =>
        issue.message.includes('references unknown owner part'),
      ),
    ).toBe(true)

    const wrongReference = validManifest()
    const mappedFace = wrongReference.parts[0].mesh.faces[0]
    if (mappedFace.textureId === null) {
      throw new Error('fixture face should be mapped')
    }
    mappedFace.textureId = 'texture-missing'
    const referenceIssues = parseIssues(wrongReference)
    expect(
      referenceIssues.some((issue) =>
        issue.message.includes('references unknown texture'),
      ),
    ).toBe(true)

    const mismatchedUvs = validManifest()
    const uvFace = mismatchedUvs.parts[0].mesh.faces[0]
    if (uvFace.textureId === null) {
      throw new Error('fixture face should be mapped')
    }
    uvFace.uvs.pop()
    const uvIssues = parseIssues(mismatchedUvs)
    expect(
      uvIssues.some((issue) =>
        issue.message.includes('expected 4 UV pairs for 4 corners, received 3'),
      ),
    ).toBe(true)

    const duplicateIds = validManifest()
    duplicateIds.textures.push({ ...duplicateIds.textures[0] })
    const duplicateIssues = parseIssues(duplicateIds)
    expect(
      duplicateIssues.some((issue) =>
        issue.message.includes('duplicate texture id "texture-sign"'),
      ),
    ).toBe(true)
  })

  it('reads pixels through the canonical path and preserves the Uint8Array', () => {
    const manifest = validManifest()
    const pixels = signPixels()
    const read = vi.fn(() => pixels)

    const document = parseProjectManifest(manifest, read)

    expect(read).toHaveBeenCalledTimes(1)
    expect(read).toHaveBeenCalledWith('textures/texture-sign.png')
    expect(document.textures[0].pixels).toBe(pixels)
    expect(document.textures[0].pixels).toEqual(signPixels())
    expect(validateProjectDocument(document)).toEqual([])
  })

  it('surfaces a missing texture payload as a clear error', () => {
    const issues = (() => {
      try {
        parseProjectManifest(validManifest(), () => {
          throw new Error('archive entry is missing')
        })
      } catch (error) {
        if (error instanceof ProjectManifestValidationError) {
          return error.issues
        }
        throw error
      }
      throw new Error('expected parseProjectManifest to throw')
    })()

    expect(
      issues.some((issue) =>
        issue.message.includes('archive entry is missing'),
      ),
    ).toBe(true)
  })
})

function animatedDocument(): ProjectDocument {
  const document = createRoundTripDocument()
  document.clips = [
    {
      id: 'clip-door',
      name: 'Door swing',
      endFrame: 24,
      loop: false,
      tracks: [
        {
          nodeId: 'group-wing',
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
          nodeId: 'part-wall',
          keys: [
            {
              frame: 12,
              position: { x: 0.5, y: 0.25, z: 0 },
              rotation: { x: 0, y: 0, z: 0, w: 1 },
            },
          ],
        },
      ],
    },
    {
      id: 'clip-idle',
      name: 'Idle loop',
      endFrame: 24,
      loop: true,
      tracks: [
        {
          nodeId: 'group-building',
          keys: [
            {
              frame: 0,
              position: { x: 2, y: 1, z: -3 },
              rotation: { x: 0, y: 0, z: 0, w: 1 },
            },
            {
              frame: 24,
              position: { x: 2, y: 1, z: -3 },
              rotation: { x: 0, y: 0, z: 0, w: 1 },
            },
          ],
        },
      ],
    },
  ]
  return document
}

function animatedManifest(): ProjectManifest {
  return serializeProjectManifest(animatedDocument())
}

describe('animation clips', () => {
  it('writes version 2 and round-trips two named clips with nested targets', () => {
    const document = animatedDocument()
    const manifest = animatedManifest()

    expect(manifest.formatVersion).toBe(2)
    expect(manifest.clips).toEqual(document.clips)
    expect(JSON.parse(JSON.stringify(manifest))).toEqual(manifest)

    const parsed = parseProjectManifest(
      JSON.parse(JSON.stringify(manifest)),
      () => signPixels(),
    )

    expect(parsed.clips).toEqual(document.clips)
    expect(parsed.clips.map((clip) => clip.name)).toEqual([
      'Door swing',
      'Idle loop',
    ])
    expect(parsed.clips[1].loop).toBe(true)
    expect(parsed.clips[0].tracks.map((track) => track.nodeId)).toEqual([
      'group-wing',
      'part-wall',
    ])
    expect(parsed).toEqual(document)
  })

  it('keeps clips without keyed scale byte-compatible on version 2', () => {
    const manifest = animatedManifest()
    const keys = manifest.clips!.flatMap((clip) =>
      clip.tracks.flatMap((track) => track.keys),
    )

    expect(manifest.formatVersion).toBe(2)
    for (const key of keys) {
      expect(key).not.toHaveProperty('scale')
    }
  })

  it('writes version 3 and round-trips keyed scale', () => {
    const document = animatedDocument()
    document.clips[0].tracks[1].keys[0].scale = { x: 2, y: 3, z: 0.5 }
    const manifest = serializeProjectManifest(document)

    expect(manifest.formatVersion).toBe(3)
    expect(manifest.clips).toEqual(document.clips)
    expect(JSON.parse(JSON.stringify(manifest))).toEqual(manifest)

    const parsed = parseProjectManifest(
      JSON.parse(JSON.stringify(manifest)),
      () => signPixels(),
    )

    expect(parsed.clips).toEqual(document.clips)
    expect(parsed.clips[0].tracks[1].keys[0].scale).toEqual({
      x: 2,
      y: 3,
      z: 0.5,
    })
    expect(parsed).toEqual(document)

    const legacyKey = parsed.clips[0].tracks[0].keys[0]
    expect(legacyKey).not.toHaveProperty('scale')
  })

  it('requires explicit clips for version 3', () => {
    const manifest = animatedManifest() as unknown as Record<string, unknown>
    manifest.formatVersion = 3
    delete manifest.clips

    expect(validateProjectManifest(manifest)).toContainEqual({
      path: 'clips',
      message: 'expected a clips array for formatVersion 3',
    })
  })

  it('rejects a non-finite keyed scale in a version 3 manifest', () => {
    const manifest = animatedManifest()
    manifest.clips![0].tracks[0].keys[0].scale = {
      x: 1,
      y: Number.POSITIVE_INFINITY,
      z: 1,
    }
    manifest.formatVersion = 3

    expect(validateProjectManifest(manifest)).toContainEqual({
      path: 'clips[0].tracks[0].keys[0].scale.y',
      message: 'expected a finite number',
    })
  })

  it('writes version 1 without clips for a still-only project', () => {
    const manifest = validManifest()

    expect(manifest.formatVersion).toBe(1)
    expect(manifest).not.toHaveProperty('clips')

    const parsed = parseProjectManifest(manifest, () => signPixels())
    expect(parsed.clips).toEqual([])
  })

  it('normalizes a version 1 manifest to an empty clip list', () => {
    const manifest = validManifest() as ProjectManifest
    manifest.clips = animatedManifest().clips

    const parsed = parseProjectManifest(manifest, () => signPixels())

    expect(parsed.clips).toEqual([])
  })

  it('writes an explicit empty clips array in a version 2 still project', () => {
    const document = createRoundTripDocument()
    document.textures[0] = {
      ...document.textures[0],
      kind: 'imported',
      source: {
        name: 'sign.png',
        uri: null,
        mimeType: 'image/png',
        width: 2,
        height: 2,
        wrap: 'clamp',
      },
    }

    const manifest = serializeProjectManifest(document)

    expect(manifest.formatVersion).toBe(2)
    expect(manifest.clips).toEqual([])
    expect(
      parseProjectManifest(manifest, () => signPixels()).clips,
    ).toEqual([])
  })

  it('round-trips a compact project texture size', () => {
    const document = createRoundTripDocument()
    document.textureSize = { width: 128, height: 128 }

    const manifest = serializeProjectManifest(document)
    expect(manifest.formatVersion).toBe(2)
    expect(manifest.textureSize).toEqual({ width: 128, height: 128 })

    const parsed = parseProjectManifest(
      JSON.parse(JSON.stringify(manifest)),
      () => signPixels(),
    )
    expect(parsed.textureSize).toEqual({ width: 128, height: 128 })
    expect(parsed).toEqual(document)
  })

  it('defaults a project without a persisted texture size to 256 x 265', () => {
    const manifest = validManifest()
    delete manifest.textureSize

    const parsed = parseProjectManifest(manifest, () => signPixels())
    expect(parsed.textureSize).toEqual({ width: 256, height: 265 })
  })

  it('requires explicit clips for version 2', () => {
    const manifest = animatedManifest() as unknown as Record<string, unknown>
    delete manifest.clips

    expect(validateProjectManifest(manifest)).toContainEqual({
      path: 'clips',
      message: 'expected a clips array for formatVersion 2',
    })
    expect(() =>
      parseProjectManifest(manifest, () => signPixels()),
    ).toThrow(ProjectManifestValidationError)
  })

  it('accepts an empty version 2 clip list', () => {
    const manifest = animatedManifest()
    manifest.clips = []

    expect(validateProjectManifest(manifest)).toEqual([])
    expect(
      parseProjectManifest(manifest, () => signPixels()).clips,
    ).toEqual([])
  })

  it('rejects invalid clip records before reconstructing the document', () => {
    const cases: Array<{
      label: string
      mutate: (manifest: ProjectManifest) => void
      path: string
    }> = [
      {
        label: 'missing target',
        mutate: (manifest) => {
          manifest.clips![0].tracks[0].nodeId = 'node-missing'
        },
        path: 'clips[0].tracks[0].nodeId',
      },
      {
        label: 'duplicate clip id',
        mutate: (manifest) => {
          manifest.clips![1].id = manifest.clips![0].id
        },
        path: 'clips[1].id',
      },
      {
        label: 'duplicate channel',
        mutate: (manifest) => {
          manifest.clips![0].tracks[1].nodeId =
            manifest.clips![0].tracks[0].nodeId
        },
        path: 'clips[0].tracks[1].nodeId',
      },
      {
        label: 'duplicate frame',
        mutate: (manifest) => {
          manifest.clips![0].tracks[0].keys[1].frame = 0
        },
        path: 'clips[0].tracks[0].keys[1].frame',
      },
      {
        label: 'out-of-range frame',
        mutate: (manifest) => {
          manifest.clips![0].tracks[0].keys[1].frame = 25
        },
        path: 'clips[0].tracks[0].keys[1].frame',
      },
      {
        label: 'non-finite position',
        mutate: (manifest) => {
          manifest.clips![0].tracks[1].keys[0].position.x =
            Number.POSITIVE_INFINITY
        },
        path: 'clips[0].tracks[1].keys[0].position.x',
      },
      {
        label: 'zero rotation',
        mutate: (manifest) => {
          manifest.clips![0].tracks[1].keys[0].rotation = {
            x: 0,
            y: 0,
            z: 0,
            w: 0,
          }
        },
        path: 'clips[0].tracks[1].keys[0].rotation',
      },
      {
        label: 'non-normalized rotation',
        mutate: (manifest) => {
          manifest.clips![0].tracks[1].keys[0].rotation = {
            x: 0,
            y: 0,
            z: 0,
            w: 3,
          }
        },
        path: 'clips[0].tracks[1].keys[0].rotation',
      },
    ]

    for (const testCase of cases) {
      const manifest = animatedManifest()
      testCase.mutate(manifest)

      const issues = validateProjectManifest(manifest)
      expect(issues, testCase.label).toContainEqual(
        expect.objectContaining({ path: testCase.path }),
      )
      expect(
        () => parseProjectManifest(manifest, () => signPixels()),
        testCase.label,
      ).toThrow(ProjectManifestValidationError)
    }
  })

  it('leaves a previously opened document untouched when a clip record is rejected', () => {
    const open = animatedDocument()
    const manifest = animatedManifest()
    manifest.clips![0].tracks[0].nodeId = 'node-missing'

    expect(() =>
      parseProjectManifest(manifest, () => signPixels()),
    ).toThrow(ProjectManifestValidationError)
    expect(open).toEqual(animatedDocument())
    expect(validateProjectDocument(open)).toEqual([])
  })
})

describe('authored face settings (format version 4)', () => {
  function taggedDocument(): ProjectDocument {
    const document = createRoundTripDocument()
    document.parts[0].mesh.faces[0].smoothShading = true
    document.parts[0].mesh.faces[0].twoSided = true
    document.parts[0].mesh.faces[1].smoothShading = true
    return document
  }

  it('writes version 4 only when a face carries an authored setting', () => {
    expect(serializeProjectManifest(createRoundTripDocument()).formatVersion).toBe(1)

    const document = taggedDocument()
    const manifest = serializeProjectManifest(document)
    expect(manifest.formatVersion).toBe(4)
    expect(manifest.clips).toEqual([])
    expect(manifest.parts[0].mesh.faces[0]).toMatchObject({
      smoothShading: true,
      twoSided: true,
    })
    expect(manifest.parts[0].mesh.faces[1]).toMatchObject({
      smoothShading: true,
    })
    expect(manifest.parts[0].mesh.faces[1]).not.toHaveProperty('twoSided')
    expect(JSON.parse(JSON.stringify(manifest))).toEqual(manifest)

    const parsed = parseProjectManifest(
      JSON.parse(JSON.stringify(manifest)),
      () => signPixels(),
    )
    expect(parsed).toEqual(document)
  })

  it('round-trips version 4 with both tags, keyed scale, and an imported texture', () => {
    const document = animatedDocument()
    document.clips[0].tracks[1].keys[0].scale = { x: 2, y: 3, z: 0.5 }
    document.textures[0] = {
      ...document.textures[0],
      kind: 'imported',
      source: {
        name: 'sign.png',
        uri: null,
        mimeType: 'image/png',
        width: 2,
        height: 2,
        wrap: 'clamp',
      },
    }
    document.parts[0].mesh.faces[0].smoothShading = true
    document.parts[0].mesh.faces[0].twoSided = true

    const manifest = serializeProjectManifest(document)
    expect(manifest.formatVersion).toBe(4)
    expect(manifest.clips).toEqual(document.clips)
    expect(manifest.textures[0].kind).toBe('imported')

    const parsed = parseProjectManifest(
      JSON.parse(JSON.stringify(manifest)),
      () => signPixels(),
    )
    expect(parsed).toEqual(document)
    expect(parsed.parts[0].mesh.faces[0].smoothShading).toBe(true)
    expect(parsed.parts[0].mesh.faces[0].twoSided).toBe(true)
    expect(parsed.clips[0].tracks[1].keys[0].scale).toEqual({ x: 2, y: 3, z: 0.5 })
  })

  it('reads versions 1-3 without tags and keeps faces flat', () => {
    const v1 = parseProjectManifest(validManifest(), () => signPixels())
    expect(v1.parts[0].mesh.faces.every((face) => !('smoothShading' in face))).toBe(true)

    const v2 = parseProjectManifest(animatedManifest(), () => signPixels())
    expect(v2.parts[0].mesh.faces.every((face) => !('smoothShading' in face))).toBe(true)

    const scaled = animatedDocument()
    scaled.clips[0].tracks[1].keys[0].scale = { x: 2, y: 3, z: 0.5 }
    const v3Manifest = serializeProjectManifest(scaled)
    expect(v3Manifest.formatVersion).toBe(3)
    const v3 = parseProjectManifest(v3Manifest, () => signPixels())
    expect(v3.parts[0].mesh.faces.every((face) => !('twoSided' in face))).toBe(true)
    expect(v3.clips[0].tracks[1].keys[0].scale).toEqual({ x: 2, y: 3, z: 0.5 })
  })

  it('rejects authored settings in versions below 4', () => {
    const scaled = animatedDocument()
    scaled.clips[0].tracks[1].keys[0].scale = { x: 2, y: 3, z: 0.5 }
    const manifest = serializeProjectManifest(scaled)
    expect(manifest.formatVersion).toBe(3)
    manifest.parts[0].mesh.faces[0].smoothShading = true

    expect(validateProjectManifest(manifest)).toContainEqual(
      expect.objectContaining({
        path: 'parts[0].mesh.faces[0].smoothShading',
      }),
    )
    expect(() => parseProjectManifest(manifest, () => signPixels())).toThrow(
      ProjectManifestValidationError,
    )
  })

  it('rejects non-true authored values in manifests and documents', () => {
    const manifest = serializeProjectManifest(taggedDocument())
    const bad = JSON.parse(JSON.stringify(manifest)) as ProjectManifest
    ;(bad.parts[0].mesh.faces[0] as { smoothShading: unknown }).smoothShading = false
    ;(bad.parts[0].mesh.faces[1] as { twoSided: unknown }).twoSided = 'yes'
    const issues = validateProjectManifest(bad)
    expect(issues).toContainEqual(
      expect.objectContaining({ path: 'parts[0].mesh.faces[0].smoothShading' }),
    )
    expect(issues).toContainEqual(
      expect.objectContaining({ path: 'parts[0].mesh.faces[1].twoSided' }),
    )

    const document = taggedDocument()
    ;(document.parts[0].mesh.faces[0] as { smoothShading: unknown }).smoothShading = false
    expect(validateProjectDocument(document)).toContainEqual(
      expect.objectContaining({
        path: 'parts[0].mesh.faces[0].smoothShading',
      }),
    )
    expect(() => serializeProjectManifest(document)).toThrow(
      ProjectDocumentValidationError,
    )
  })

  it('requires explicit clips for version 4', () => {
    const manifest = serializeProjectManifest(taggedDocument()) as unknown as Record<
      string,
      unknown
    >
    delete manifest.clips
    expect(validateProjectManifest(manifest)).toContainEqual({
      path: 'clips',
      message: 'expected a clips array for formatVersion 4',
    })
  })
})

describe('shared rig declaration (format version 5)', () => {
  function riggedDocument(): ProjectDocument {
    return captureSharedRig(createRoundTripDocument(), 'group-building', 'building')
  }

  it('writes version 5 only when a shared rig is declared', () => {
    expect(serializeProjectManifest(createRoundTripDocument()).formatVersion).toBe(1)

    const document = riggedDocument()
    const manifest = serializeProjectManifest(document)
    expect(manifest.formatVersion).toBe(5)
    expect(manifest.clips).toEqual([])
    expect(manifest.sharedRig).toEqual(document.sharedRig)
    expect(JSON.parse(JSON.stringify(manifest))).toEqual(manifest)

    const parsed = parseProjectManifest(
      JSON.parse(JSON.stringify(manifest)),
      () => signPixels(),
    )
    expect(parsed).toEqual(document)
    expect(evaluateSharedRigCompatibility(parsed)?.status).toBe('compatible')
  })

  it('round-trips version 5 with clips, keyed scale and authored face settings', () => {
    const animated = animatedDocument()
    animated.clips[0].tracks[1].keys[0].scale = { x: 2, y: 3, z: 0.5 }
    animated.parts[0].mesh.faces[0].smoothShading = true
    const document = captureSharedRig(animated, 'group-building', 'building')

    const manifest = serializeProjectManifest(document)
    expect(manifest.formatVersion).toBe(5)

    const parsed = parseProjectManifest(
      JSON.parse(JSON.stringify(manifest)),
      () => signPixels(),
    )
    expect(parsed).toEqual(document)
    expect(parsed.clips[0].tracks[1].keys[0].scale).toEqual({ x: 2, y: 3, z: 0.5 })
    expect(parsed.parts[0].mesh.faces[0].smoothShading).toBe(true)
  })

  it('reads versions 1-4 with no shared rig declaration', () => {
    const v1 = parseProjectManifest(validManifest(), () => signPixels())
    expect(v1.sharedRig).toBeUndefined()
    expect('sharedRig' in v1).toBe(false)

    const v2 = parseProjectManifest(animatedManifest(), () => signPixels())
    expect(v2.sharedRig).toBeUndefined()
    expect(v2.clips).toHaveLength(2)
  })

  it('rejects a shared rig declaration in versions below 5', () => {
    const manifest = serializeProjectManifest(riggedDocument())
    manifest.formatVersion = 4

    expect(validateProjectManifest(manifest)).toContainEqual(
      expect.objectContaining({ path: 'sharedRig' }),
    )
    expect(() => parseProjectManifest(manifest, () => signPixels())).toThrow(
      ProjectManifestValidationError,
    )
  })

  it('requires explicit clips for version 5', () => {
    const manifest = serializeProjectManifest(riggedDocument()) as unknown as Record<
      string,
      unknown
    >
    delete manifest.clips
    expect(validateProjectManifest(manifest)).toContainEqual({
      path: 'clips',
      message: 'expected a clips array for formatVersion 5',
    })
  })

  it('keeps a stale declaration readable and round-trips it unchanged', () => {
    const document = riggedDocument()
    const stale: ProjectDocument = {
      ...document,
      groups: document.groups.filter((group) => group.id !== 'group-wing'),
      parts: [],
      textures: [],
    }
    expect(validateProjectDocument(stale)).toEqual([])

    const manifest = serializeProjectManifest(stale)
    expect(manifest.formatVersion).toBe(5)
    expect(manifest.sharedRig).toEqual(document.sharedRig)

    const parsed = parseProjectManifest(
      JSON.parse(JSON.stringify(manifest)),
      () => signPixels(),
    )
    expect(parsed.sharedRig).toEqual(document.sharedRig)
    expect(evaluateSharedRigCompatibility(parsed)?.diagnostics).toContainEqual(
      expect.objectContaining({
        kind: 'missing-control',
        bindingName: 'wing',
        groupId: 'group-wing',
      }),
    )

    // And it serializes back out identically.
    expect(serializeProjectManifest(parsed).sharedRig).toEqual(document.sharedRig)
  })

  it('rejects a structurally invalid declaration in a version 5 manifest', () => {
    const manifest = serializeProjectManifest(riggedDocument()) as unknown as {
      sharedRig: { controls: { bindingName: string }[] }
    }
    manifest.sharedRig.controls[1].bindingName = 'building'

    expect(validateProjectManifest(manifest)).toContainEqual(
      expect.objectContaining({ path: 'sharedRig.controls[1].bindingName' }),
    )
    expect(() => parseProjectManifest(manifest, () => signPixels())).toThrow(
      ProjectManifestValidationError,
    )
  })
})

describe('named cameras (R06)', () => {
  const cameras = [
    {
      id: 'camera-front',
      name: 'Front',
      position: { x: 0, y: 2, z: 10 },
      target: { x: 0, y: 0, z: 0 },
      projection: 'perspective' as const,
      fovDegrees: 50,
    },
    {
      id: 'camera-top',
      name: 'Top orthographic',
      position: { x: 0, y: 10, z: 0.001 },
      target: { x: 0, y: 0, z: 0 },
      up: { x: 0, y: 0, z: -1 },
      projection: 'orthographic' as const,
      orthoHeight: 8,
    },
  ]

  it('round-trips two named poses through the manifest at version 12', () => {
    const document = createRoundTripDocument()
    document.cameras = cameras.map((camera) => structuredClone(camera))
    const manifest = serializeProjectManifest(document)
    expect(manifest.formatVersion).toBe(12)
    expect(manifest.cameras).toEqual(cameras)

    const parsed = parseProjectManifest(
      JSON.parse(JSON.stringify(manifest)),
      () => signPixels(),
    )
    expect(parsed.cameras).toEqual(cameras)
    expect(serializeProjectManifest(parsed)).toEqual(manifest)
  })

  it('keeps camera-less projects on their legacy manifest shape', () => {
    const manifest = serializeProjectManifest(createRoundTripDocument())
    expect(manifest).not.toHaveProperty('cameras')
    expect(manifest.formatVersion).toBeLessThan(12)
    const parsed = parseProjectManifest(
      JSON.parse(JSON.stringify(manifest)),
      () => signPixels(),
    )
    expect(parsed.cameras).toBeUndefined()
  })

  it('rejects camera records in older manifest versions', () => {
    const document = createRoundTripDocument()
    document.cameras = cameras.map((camera) => structuredClone(camera))
    const manifest = serializeProjectManifest(document) as unknown as Record<
      string,
      unknown
    >
    manifest.formatVersion = 11
    expect(validateProjectManifest(manifest).length).toBeGreaterThan(0)
    expect(() =>
      parseProjectManifest(manifest, () => signPixels()),
    ).toThrow(ProjectManifestValidationError)
  })
})

describe('presentation lighting (M08)', () => {
  it('round-trips ambient/directional at version 17 and rejects zero direction', () => {
    const document = createRoundTripDocument()
    document.presentation = {
      ambient: { color: [255, 128, 0], intensity: 0.5 },
      directional: { color: [255, 255, 255], intensity: 2, direction: { x: -4, y: 0, z: 0 } },
    }
    const manifest = serializeProjectManifest(document)
    expect(manifest.formatVersion).toBe(17)
    const parsed = parseProjectManifest(
      JSON.parse(JSON.stringify(manifest)),
      () => signPixels(),
    )
    expect(parsed.presentation).toEqual(document.presentation)
    expect(serializeProjectManifest(parsed)).toEqual(manifest)

    const zeroed = JSON.parse(JSON.stringify(manifest))
    zeroed.presentation.directional.direction = { x: 0, y: 0, z: 0 }
    expect(() => parseProjectManifest(zeroed, () => signPixels()))
      .toThrowError(/direction/)
  })

  it('legacy presentation without lighting stays version 14', () => {
    const document = createRoundTripDocument()
    document.presentation = { background: [0, 0, 0] }
    expect(serializeProjectManifest(document).formatVersion).toBe(14)
  })

  it('round-trips instance links at version 18; broken links load with geometry intact', () => {
    const document = createRoundTripDocument()
    document.instanceLinks = [{
      sourceGroupId: 'group-wing',
      copyRootId: 'wing-a-group-wing',
      signature: 'a'.repeat(64),
      nodeIds: { 'group-wing': 'wing-a-group-wing', 'part-keel': 'wing-a-part-keel' },
      faceIds: { 'face-keel': 'wing-a-face-keel' },
    }]
    const manifest = serializeProjectManifest(document)
    expect(manifest.formatVersion).toBe(18)
    const parsed = parseProjectManifest(
      JSON.parse(JSON.stringify(manifest)),
      () => signPixels(),
    )
    expect(parsed.instanceLinks).toEqual(document.instanceLinks)
    expect(serializeProjectManifest(parsed)).toEqual(manifest)

    // A link whose source is gone still loads; ordinary geometry survives.
    const broken = parseProjectManifest(
      JSON.parse(JSON.stringify({
        ...manifest,
        instanceLinks: [{
          sourceGroupId: 'group-missing',
          copyRootId: 'wing-a-group-wing',
          signature: 'b'.repeat(64),
          nodeIds: {},
          faceIds: {},
        }],
      })),
      () => signPixels(),
    )
    expect(broken.instanceLinks?.[0].sourceGroupId).toBe('group-missing')
    expect(broken.parts.length).toBe(document.parts.length)
  })

  it('round-trips material overrides at version 19 (I07)', () => {
    const document = createRoundTripDocument()
    document.instanceLinks = [{
      sourceGroupId: 'group-wing',
      copyRootId: 'wing-a-group-wing',
      signature: 'c'.repeat(64),
      nodeIds: { 'group-wing': 'wing-a-group-wing' },
      faceIds: {},
      materialOverrides: { 'mat-source': 'mat-teal' },
    }]
    const manifest = serializeProjectManifest(document)
    expect(manifest.formatVersion).toBe(19)
    const parsed = parseProjectManifest(
      JSON.parse(JSON.stringify(manifest)),
      () => signPixels(),
    )
    expect(parsed.instanceLinks).toEqual(document.instanceLinks)
    expect(serializeProjectManifest(parsed)).toEqual(manifest)

    const atV18 = JSON.parse(JSON.stringify(manifest))
    atV18.formatVersion = 18
    expect(() => parseProjectManifest(atV18, () => signPixels()))
      .toThrowError(/materialOverrides.*19|formatVersion 19/)
  })

  it('round-trips paint overrides at version 25 and rejects them below it (I09)', () => {
    const document = createRoundTripDocument()
    document.instanceLinks = [{
      sourceGroupId: 'group-wing',
      copyRootId: 'wing-a-group-wing',
      signature: 'd'.repeat(64),
      nodeIds: { 'group-wing': 'wing-a-group-wing', 'part-keel': 'wing-a-part-keel' },
      faceIds: { 'face-keel': 'wing-a-face-keel' },
      materialOverrides: { 'mat-source': 'mat-teal' },
      paintOverrides: { 'part-keel': ['face-keel', 'face-keel-top'] },
    }]
    const manifest = serializeProjectManifest(document)
    expect(manifest.formatVersion).toBe(25)
    const parsed = parseProjectManifest(
      JSON.parse(JSON.stringify(manifest)),
      () => signPixels(),
    )
    expect(parsed.instanceLinks).toEqual(document.instanceLinks)
    expect(serializeProjectManifest(parsed)).toEqual(manifest)

    const atV24 = JSON.parse(JSON.stringify(manifest))
    atV24.formatVersion = 24
    expect(() => parseProjectManifest(atV24, () => signPixels()))
      .toThrowError(/paintOverrides.*25|formatVersion 25/)
  })

  it('legacy links without paint overrides stay byte-identical at version 18 (I09)', () => {
    const document = createRoundTripDocument()
    document.instanceLinks = [{
      sourceGroupId: 'group-wing',
      copyRootId: 'wing-a-group-wing',
      signature: 'e'.repeat(64),
      nodeIds: { 'group-wing': 'wing-a-group-wing' },
      faceIds: {},
    }]
    const manifest = serializeProjectManifest(document)
    expect(manifest.formatVersion).toBe(18)
    expect(manifest.instanceLinks?.[0].paintOverrides).toBeUndefined()
    expect(serializeProjectManifest(
      parseProjectManifest(JSON.parse(JSON.stringify(manifest)), () => signPixels()),
    )).toEqual(manifest)
  })
})

describe('project presentation (R12)', () => {
  it('round-trips presentation at version 14 and re-serializes identically', () => {
    const document = createRoundTripDocument()
    document.presentation = {
      background: [0, 0, 0],
      ditheredLighting: false,
      antialias: false,
    }
    const manifest = serializeProjectManifest(document)
    expect(manifest.formatVersion).toBe(14)
    expect(manifest.presentation).toEqual({
      background: [0, 0, 0],
      ditheredLighting: false,
      antialias: false,
    })
    const parsed = parseProjectManifest(
      JSON.parse(JSON.stringify(manifest)),
      () => signPixels(),
    )
    expect(parsed.presentation).toEqual(document.presentation)
    expect(serializeProjectManifest(parsed)).toEqual(manifest)
  })

  it('round-trips outlines presentation (R13) and reads legacy v14 without it', () => {
    const document = createRoundTripDocument()
    document.presentation = { outlines: true }
    const manifest = serializeProjectManifest(document)
    expect(manifest.formatVersion).toBe(14)
    expect(manifest.presentation).toEqual({ outlines: true })
    const parsed = parseProjectManifest(
      JSON.parse(JSON.stringify(manifest)),
      () => signPixels(),
    )
    expect(parsed.presentation).toEqual({ outlines: true })

    const legacy = createRoundTripDocument()
    legacy.presentation = { background: [0, 0, 0] }
    const legacyManifest = serializeProjectManifest(legacy) as unknown as Record<string, unknown>
    const legacyParsed = parseProjectManifest(
      JSON.parse(JSON.stringify(legacyManifest)),
      () => signPixels(),
    )
    expect(legacyParsed.presentation).toEqual({ background: [0, 0, 0] })
    expect(legacyParsed.presentation).not.toHaveProperty('outlines')
  })

  it('keeps camera-less presentation-less projects below version 14', () => {
    const manifest = serializeProjectManifest(createRoundTripDocument())
    expect(manifest).not.toHaveProperty('presentation')
    expect(manifest.formatVersion).toBeLessThan(14)
  })

  it('rejects presentation in older manifest versions', () => {
    const document = createRoundTripDocument()
    document.presentation = { background: [0, 0, 0] }
    const manifest = serializeProjectManifest(document) as unknown as Record<
      string,
      unknown
    >
    manifest.formatVersion = 13
    expect(validateProjectManifest(manifest).length).toBeGreaterThan(0)
    expect(() =>
      parseProjectManifest(manifest, () => signPixels()),
    ).toThrow(ProjectManifestValidationError)
  })
})

describe('emission strength (M05)', () => {
  it('round-trips emissiveStrength at version 16 and re-serializes identically', () => {
    const document = createRoundTripDocument()
    document.materials = [{
      id: 'mat-lamp', name: 'Lamp', color: [255, 200, 120, 255],
      emissive: [0.25, 0.5, 1], emissiveStrength: 3,
    }]
    const manifest = serializeProjectManifest(document)
    expect(manifest.formatVersion).toBe(16)
    const parsed = parseProjectManifest(
      JSON.parse(JSON.stringify(manifest)),
      () => signPixels(),
    )
    expect(parsed.materials![0]).toMatchObject({ emissiveStrength: 3 })
    expect(serializeProjectManifest(parsed)).toEqual(manifest)
  })

  it('keeps strength-less documents at version 15 and rejects the field below 16', () => {
    const document = createRoundTripDocument()
    document.materials = [{
      id: 'mat-lamp', name: 'Lamp', color: [255, 200, 120, 255],
      emissive: [0.25, 0.5, 1],
    }]
    const manifest = serializeProjectManifest(document)
    expect(manifest.formatVersion).toBeLessThan(16)
    expect(manifest.materials![0]).not.toHaveProperty('emissiveStrength')

    const strengthened = createRoundTripDocument()
    strengthened.materials = [{
      id: 'mat-lamp', name: 'Lamp', color: [255, 200, 120, 255],
      emissive: [0.25, 0.5, 1], emissiveStrength: 3,
    }]
    const lowered = serializeProjectManifest(strengthened) as unknown as Record<string, unknown>
    lowered.formatVersion = 15
    expect(validateProjectManifest(lowered).length).toBeGreaterThan(0)
    expect(() =>
      parseProjectManifest(lowered, () => signPixels()),
    ).toThrow(ProjectManifestValidationError)
  })
})

describe('point lights (M09)', () => {
  it('round-trips pointLights at version 20 and re-serializes identically', () => {
    const document = createRoundTripDocument()
    document.presentation = {
      pointLights: [{
        id: 'burst',
        color: [255, 180, 90],
        position: { x: 2, y: 1, z: 0 },
        intensity: 2,
        range: 6,
      }],
    }
    const manifest = serializeProjectManifest(document)
    expect(manifest.formatVersion).toBe(20)
    const parsed = parseProjectManifest(
      JSON.parse(JSON.stringify(manifest)),
      () => signPixels(),
    )
    expect(parsed.presentation).toEqual(document.presentation)
    expect(serializeProjectManifest(parsed)).toEqual(manifest)
  })

  it('keeps point-light-less documents below v20 and rejects the field below 20', () => {
    const plain = serializeProjectManifest(createRoundTripDocument())
    expect(plain.formatVersion).toBeLessThan(20)

    const document = createRoundTripDocument()
    document.presentation = {
      pointLights: [{
        id: 'burst',
        color: [255, 180, 90],
        position: { x: 2, y: 1, z: 0 },
        intensity: 2,
        range: 6,
      }],
    }
    const lowered = serializeProjectManifest(document) as unknown as Record<string, unknown>
    lowered.formatVersion = 19
    expect(validateProjectManifest(lowered).length).toBeGreaterThan(0)
    expect(() =>
      parseProjectManifest(lowered, () => signPixels()),
    ).toThrow(ProjectManifestValidationError)
  })
})

describe('startup camera (R08)', () => {
  const heroCamera = {
    id: 'camera-hero',
    name: 'Hero',
    position: { x: 6, y: 4, z: 8 },
    target: { x: 0, y: 0.5, z: 0 },
    projection: 'perspective' as const,
    fovDegrees: 55,
  }

  it('round-trips presentation.defaultCameraId at version 21 and re-serializes identically', () => {
    const document = createRoundTripDocument()
    document.cameras = [structuredClone(heroCamera)]
    document.presentation = { defaultCameraId: 'camera-hero' }
    const manifest = serializeProjectManifest(document)
    expect(manifest.formatVersion).toBe(21)
    expect(manifest.presentation).toEqual({ defaultCameraId: 'camera-hero' })
    expect(manifest.cameras).toEqual([heroCamera])
    const parsed = parseProjectManifest(
      JSON.parse(JSON.stringify(manifest)),
      () => signPixels(),
    )
    expect(parsed.presentation).toEqual({ defaultCameraId: 'camera-hero' })
    expect(serializeProjectManifest(parsed)).toEqual(manifest)
  })

  it('keeps startup-less documents below v21; legacy manifests read unchanged', () => {
    const document = createRoundTripDocument()
    document.cameras = [structuredClone(heroCamera)]
    const manifest = serializeProjectManifest(document)
    expect(manifest.formatVersion).toBeLessThan(21)
    expect(manifest.presentation?.defaultCameraId).toBeUndefined()
    const parsed = parseProjectManifest(
      JSON.parse(JSON.stringify(manifest)),
      () => signPixels(),
    )
    expect(parsed.presentation?.defaultCameraId).toBeUndefined()
  })

  it('rejects defaultCameraId below version 21 and when not a string id', () => {
    const document = createRoundTripDocument()
    document.cameras = [structuredClone(heroCamera)]
    document.presentation = { defaultCameraId: 'camera-hero' }
    const lowered = serializeProjectManifest(document) as unknown as Record<string, unknown>
    lowered.formatVersion = 20
    expect(validateProjectManifest(lowered).length).toBeGreaterThan(0)
    expect(() =>
      parseProjectManifest(lowered, () => signPixels()),
    ).toThrow(ProjectManifestValidationError)

    const malformed = serializeProjectManifest(document) as unknown as {
      presentation: Record<string, unknown>
    }
    malformed.presentation.defaultCameraId = 42
    expect(validateProjectManifest(malformed).length).toBeGreaterThan(0)
  })
})

describe('presentation glow (M10)', () => {
  it('round-trips glow at version 22 and re-serializes identically', () => {
    const document = createRoundTripDocument()
    document.presentation = { glow: true }
    const manifest = serializeProjectManifest(document)
    expect(manifest.formatVersion).toBe(22)
    const parsed = parseProjectManifest(JSON.parse(JSON.stringify(manifest)), () => signPixels())
    expect(parsed.presentation).toEqual({ glow: true })
    expect(serializeProjectManifest(parsed)).toEqual(manifest)
  })

  it('keeps glow-less documents below v22 and rejects glow below 22', () => {
    const plain = serializeProjectManifest(createRoundTripDocument())
    expect(plain.formatVersion).toBeLessThan(22)
    const document = createRoundTripDocument()
    document.presentation = { glow: true }
    const lowered = serializeProjectManifest(document) as unknown as Record<string, unknown>
    lowered.formatVersion = 21
    expect(validateProjectManifest(lowered).length).toBeGreaterThan(0)
    expect(() => parseProjectManifest(lowered, () => signPixels())).toThrow(ProjectManifestValidationError)
  })
})

describe('shading profile (P02)', () => {
  const grain = { cellPx: 2, strength: 0.65, bands: 4 }
  const directional = {
    color: [255, 244, 230] as [number, number, number],
    intensity: 0.9,
    direction: { x: 0, y: 0.6, z: 0.8 },
  }
  const heroCamera = {
    id: 'camera-hero',
    name: 'Hero',
    position: { x: 6, y: 4, z: 8 },
    target: { x: 0, y: 0.5, z: 0 },
    projection: 'perspective' as const,
    fovDegrees: 55,
  }

  function fullyLitDocument(): ProjectDocument {
    const document = createRoundTripDocument()
    document.cameras = [structuredClone(heroCamera)]
    document.presentation = {
      ditheredLighting: true,
      grain: { ...grain },
      directionSpace: 'camera',
      directional: structuredClone(directional),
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
    return document
  }

  it('round-trips a profile-only document at v23; clearing it restores the former minimum version', () => {
    const document = createRoundTripDocument()
    document.presentation = { grain: { ...grain } }
    const manifest = serializeProjectManifest(document)
    expect(manifest.formatVersion).toBe(23)
    expect(manifest.presentation).toEqual({ grain })

    const parsed = parseProjectManifest(
      JSON.parse(JSON.stringify(manifest)),
      () => signPixels(),
    )
    expect(parsed.presentation).toEqual({ grain })
    // Deep copies at every boundary: no shared grain record.
    expect(parsed.presentation?.grain).not.toBe(document.presentation?.grain)
    expect(manifest.presentation?.grain).not.toBe(document.presentation?.grain)
    parsed.presentation!.grain!.cellPx = 6
    expect(document.presentation?.grain?.cellPx).toBe(2)
    expect(manifest.presentation?.grain?.cellPx).toBe(2)

    const reparsed = parseProjectManifest(
      JSON.parse(JSON.stringify(manifest)),
      () => signPixels(),
    )
    expect(serializeProjectManifest(reparsed)).toEqual(manifest)

    const cleared = patchProjectPresentation(reparsed, { grain: null })
    expect(cleared.presentation).toBeUndefined()
    expect(serializeProjectManifest(cleared).formatVersion).toBe(
      serializeProjectManifest(createRoundTripDocument()).formatVersion,
    )
    expect(serializeProjectManifest(cleared).formatVersion).toBeLessThan(23)
  })

  it('v23 writer retains grain/camera space alongside v20 points, v21 camera and v22 glow', () => {
    const document = fullyLitDocument()
    const manifest = serializeProjectManifest(document)
    expect(manifest.formatVersion).toBe(23)
    expect(manifest.presentation?.grain).toEqual(grain)
    expect(manifest.presentation?.directionSpace).toBe('camera')
    expect(manifest.presentation?.pointLights).toHaveLength(1)
    expect(manifest.presentation?.defaultCameraId).toBe('camera-hero')
    expect(manifest.presentation?.glow).toBe(true)
    expect(manifest.cameras).toEqual([heroCamera])

    const parsed = parseProjectManifest(
      JSON.parse(JSON.stringify(manifest)),
      () => signPixels(),
    )
    expect(parsed.presentation).toEqual(document.presentation)
    expect(parsed.cameras).toEqual([heroCamera])
    expect(serializeProjectManifest(parsed)).toEqual(manifest)

    // directionSpace alone (grain cleared) still carries v23.
    expect(
      serializeProjectManifest(
        patchProjectPresentation(parsed, { grain: null }),
      ).formatVersion,
    ).toBe(23)

    // Clearing both P02 additions downgrades to the glow minimum (22).
    const cleared = patchProjectPresentation(parsed, {
      grain: null,
      directionSpace: null,
    })
    expect(cleared.presentation?.grain).toBeUndefined()
    expect(cleared.presentation?.directionSpace).toBeUndefined()
    expect(cleared.presentation?.directional).toEqual(directional)
    expect(serializeProjectManifest(cleared).formatVersion).toBe(22)
  })

  it('explicit v22 manifests still load when they carry no P02 fields', () => {
    const document = createRoundTripDocument()
    document.presentation = { glow: true }
    const manifest = serializeProjectManifest(document)
    expect(manifest.formatVersion).toBe(22)
    // Force the explicit version-22 writer path (no higher features).
    const parsed = parseProjectManifest(
      JSON.parse(JSON.stringify(manifest)),
      () => signPixels(),
    )
    expect(parsed.presentation).toEqual({ glow: true })
    expect(serializeProjectManifest(parsed).formatVersion).toBe(22)
  })

  it('rejects injected grain/directionSpace below v23 with exact paths (incl. explicit 22)', () => {
    const document = fullyLitDocument()
    const base = serializeProjectManifest(document) as unknown as {
      formatVersion: number
      presentation: Record<string, unknown>
    }
    for (const version of [1, 14, 17, 20, 21, 22]) {
      const lowered = JSON.parse(JSON.stringify(base)) as typeof base
      lowered.formatVersion = version
      const paths = validateProjectManifest(lowered).map((issue) => issue.path)
      expect(paths).toContain('presentation.grain')
      expect(paths).toContain('presentation.directionSpace')
      expect(() =>
        parseProjectManifest(lowered, () => signPixels()),
      ).toThrow(ProjectManifestValidationError)
    }
  })

  it('rejects camera space without a directional record at presentation.directionSpace', () => {
    const document = createRoundTripDocument()
    document.presentation = {
      grain: { ...grain },
      directionSpace: 'camera',
    }
    expect(
      validateProjectDocument(document).map((issue) => issue.path),
    ).toContain('presentation.directionSpace')
    expect(() => serializeProjectManifest(document)).toThrow(
      ProjectDocumentValidationError,
    )

    const manifest = serializeProjectManifest(fullyLitDocument()) as unknown as {
      presentation: Record<string, unknown>
    }
    delete manifest.presentation.directional
    const paths = validateProjectManifest(manifest).map((issue) => issue.path)
    expect(paths).toContain('presentation.directionSpace')
    expect(() =>
      parseProjectManifest(manifest, () => signPixels()),
    ).toThrow(ProjectManifestValidationError)
  })

  it('rejects stored "world" directionSpace (only "camera" persists)', () => {
    const document = fullyLitDocument()
    const manifest = serializeProjectManifest(document) as unknown as {
      presentation: Record<string, unknown>
    }
    manifest.presentation.directionSpace = 'world'
    const paths = validateProjectManifest(manifest).map((issue) => issue.path)
    expect(paths).toContain('presentation.directionSpace')

    const docWorld = fullyLitDocument()
    ;(docWorld.presentation as unknown as Record<string, unknown>).directionSpace =
      'world'
    expect(
      validateProjectDocument(docWorld).map((issue) => issue.path),
    ).toContain('presentation.directionSpace')
  })

  it('validates grain fields with exact paths at document and manifest level', () => {
    const cases: Array<[unknown, string]> = [
      [{ cellPx: 0, strength: 0.5, bands: 4 }, 'presentation.grain.cellPx'],
      [{ cellPx: 7, strength: 0.5, bands: 4 }, 'presentation.grain.cellPx'],
      [
        { cellPx: Number.NaN, strength: 0.5, bands: 4 },
        'presentation.grain.cellPx',
      ],
      [{ cellPx: 2, strength: -0.1, bands: 4 }, 'presentation.grain.strength'],
      [{ cellPx: 2, strength: 1.5, bands: 4 }, 'presentation.grain.strength'],
      [{ cellPx: 2, strength: 0.5, bands: 1 }, 'presentation.grain.bands'],
      [{ cellPx: 2, strength: 0.5, bands: 17 }, 'presentation.grain.bands'],
      [{ cellPx: 2, strength: 0.5, bands: 2.5 }, 'presentation.grain.bands'],
      [{ strength: 0.5, bands: 4 }, 'presentation.grain.cellPx'],
      [42, 'presentation.grain'],
    ]
    for (const [badGrain, path] of cases) {
      const document = createRoundTripDocument()
      document.presentation = { grain: badGrain } as unknown as NonNullable<
        ProjectDocument['presentation']
      >
      expect(
        validateProjectDocument(document).map((issue) => issue.path),
      ).toContain(path)

      const manifest = serializeProjectManifest(fullyLitDocument()) as unknown as {
        presentation: Record<string, unknown>
      }
      manifest.presentation.grain = badGrain
      expect(
        validateProjectManifest(manifest).map((issue) => issue.path),
      ).toContain(path)
    }
  })

  it('accepts grain boundary values (cellPx 1/6, strength 0/1, bands 2/16)', () => {
    for (const boundary of [
      { cellPx: 1, strength: 0, bands: 2 },
      { cellPx: 6, strength: 1, bands: 16 },
    ]) {
      const document = createRoundTripDocument()
      document.presentation = { grain: boundary }
      const manifest = serializeProjectManifest(document)
      expect(manifest.formatVersion).toBe(23)
      const parsed = parseProjectManifest(
        JSON.parse(JSON.stringify(manifest)),
        () => signPixels(),
      )
      expect(parsed.presentation).toEqual({ grain: boundary })
    }
  })

  it('cloneProjectPresentation deep-copies the grain record', () => {
    const presentation = { grain: { ...grain }, directionSpace: 'camera' as const }
    const clone = cloneProjectPresentation(presentation)
    expect(clone).toEqual(presentation)
    expect(clone.grain).not.toBe(presentation.grain)
    clone.grain!.bands = 16
    expect(presentation.grain.bands).toBe(4)
  })

  it('patch: equal grain/space patches preserve document identity', () => {
    const document = fullyLitDocument()
    expect(
      patchProjectPresentation(document, {
        grain: { ...grain },
        directionSpace: 'camera',
      }),
    ).toBe(document)
    expect(patchProjectPresentation(document, {})).toBe(document)
  })

  it('patch: "world" canonicalizes to absent and clearing direction clears space', () => {
    const document = fullyLitDocument()
    const world = patchProjectPresentation(document, { directionSpace: 'world' })
    expect(world).not.toBe(document)
    expect(world.presentation?.directionSpace).toBeUndefined()
    expect(world.presentation?.directional).toEqual(directional)
    // Already world: canonicalizing again is a no-op (same reference).
    expect(patchProjectPresentation(world, { directionSpace: 'world' })).toBe(world)
    expect(patchProjectPresentation(world, { directionSpace: null })).toBe(world)

    const noDirection = patchProjectPresentation(document, { directional: null })
    expect(noDirection.presentation?.directional).toBeUndefined()
    expect(noDirection.presentation?.directionSpace).toBeUndefined()
  })

  it('patch: a new directional inherits the current camera space', () => {
    const document = fullyLitDocument()
    const replacement = {
      color: [255, 255, 255] as [number, number, number],
      intensity: 1.2,
      direction: { x: 1, y: 2, z: 0 },
    }
    const patched = patchProjectPresentation(document, { directional: replacement })
    expect(patched.presentation?.directional).toEqual(replacement)
    expect(patched.presentation?.directionSpace).toBe('camera')

    // Simultaneous camera space + new directional in one patch is valid.
    const world = patchProjectPresentation(document, { directionSpace: 'world' })
    const simultaneous = patchProjectPresentation(world, {
      directional: replacement,
      directionSpace: 'camera',
    })
    expect(simultaneous.presentation?.directionSpace).toBe('camera')
    expect(validateProjectDocument(simultaneous)).toEqual([])
    // The patched-in record is cloned, not aliased.
    expect(patched.presentation?.directional).not.toBe(replacement)
  })

  it('patch: camera + clearing direction resolves against the candidate and rejects there', () => {
    const document = fullyLitDocument()
    const candidate = patchProjectPresentation(document, {
      directional: null,
      directionSpace: 'camera',
    })
    expect(candidate.presentation?.directional).toBeUndefined()
    expect(candidate.presentation?.directionSpace).toBe('camera')
    expect(
      validateProjectDocument(candidate).map((issue) => issue.path),
    ).toContain('presentation.directionSpace')
    expect(() => serializeProjectManifest(candidate)).toThrow(
      ProjectDocumentValidationError,
    )
  })

  it('patch: clearing grain never forces the enabled flag, and empty elision removes the record', () => {
    const document = createRoundTripDocument()
    document.presentation = { ditheredLighting: true, grain: { ...grain } }
    const cleared = patchProjectPresentation(document, { grain: null })
    expect(cleared.presentation).toEqual({ ditheredLighting: true })

    const profileOnly = createRoundTripDocument()
    profileOnly.presentation = { grain: { ...grain } }
    const grainInput = { cellPx: 3, strength: 1, bands: 3 }
    const patched = patchProjectPresentation(profileOnly, { grain: grainInput })
    expect(patched.presentation?.grain).toEqual(grainInput)
    expect(patched.presentation?.grain).not.toBe(grainInput)
    expect(
      patchProjectPresentation(patched, { grain: null }).presentation,
    ).toBeUndefined()
  })
})

describe('camera lock, shift, depth planes and output selection (FL8.4)', () => {
  const extendedCamera = {
    id: 'camera-hero',
    name: 'Hero shifted',
    position: { x: 6, y: 4, z: 8 },
    target: { x: 0, y: 0.5, z: 0 },
    up: { x: 0.2, y: 0.98, z: 0 },
    projection: 'perspective' as const,
    fovDegrees: 55,
    locked: true,
    shift: { x: 0.25, y: -0.1 },
    near: 0.25,
    far: 120,
  }

  it('round-trips extended camera fields and outputCameraId at version 27', () => {
    const document = createRoundTripDocument()
    document.cameras = [structuredClone(extendedCamera)]
    document.presentation = {
      defaultCameraId: 'camera-hero',
      outputCameraId: 'camera-hero',
    }
    const manifest = serializeProjectManifest(document)
    expect(manifest.formatVersion).toBe(27)
    expect(manifest.cameras).toEqual([extendedCamera])
    expect(manifest.presentation).toEqual({
      defaultCameraId: 'camera-hero',
      outputCameraId: 'camera-hero',
    })
    const parsed = parseProjectManifest(
      JSON.parse(JSON.stringify(manifest)),
      () => signPixels(),
    )
    expect(parsed.cameras).toEqual([extendedCamera])
    expect(parsed.presentation?.outputCameraId).toBe('camera-hero')
    expect(serializeProjectManifest(parsed)).toEqual(manifest)
  })

  it('keeps legacy documents without extended fields byte-identical below 27', () => {
    const document = createRoundTripDocument()
    document.cameras = [{
      id: 'camera-legacy',
      name: 'Legacy',
      position: { x: 0, y: 0, z: 10 },
      target: { x: 0, y: 0, z: 0 },
      projection: 'perspective',
      fovDegrees: 50,
    }]
    document.presentation = { defaultCameraId: 'camera-legacy' }
    const manifest = serializeProjectManifest(document)
    expect(manifest.formatVersion).toBe(21)
    expect(manifest.cameras?.[0]).not.toHaveProperty('locked')
    expect(manifest.cameras?.[0]).not.toHaveProperty('shift')
    expect(manifest.cameras?.[0]).not.toHaveProperty('near')
    expect(manifest.presentation).not.toHaveProperty('outputCameraId')
    expect(serializeProjectManifest(
      parseProjectManifest(JSON.parse(JSON.stringify(manifest)), () => signPixels()),
    )).toEqual(manifest)
  })

  it('rejects each new field below version 27 with its path', () => {
    const document = createRoundTripDocument()
    document.cameras = [structuredClone(extendedCamera)]
    document.presentation = { outputCameraId: 'camera-hero' }
    const baseline = serializeProjectManifest(document)
    for (const field of ['locked', 'shift', 'near'] as const) {
      const lowered = JSON.parse(JSON.stringify(baseline)) as ProjectManifest
      lowered.formatVersion = 26 as ProjectManifest['formatVersion']
      if (field === 'locked') {
        delete lowered.cameras![0].far
      } else if (field === 'near') {
        // Keep a complete pair so the gate, not the pair rule, is observed.
      }
      const issues = validateProjectManifest(lowered)
      expect(
        issues.some((issue) => issue.path.includes(field) && issue.message.includes('formatVersion 27')),
        `${field}: ${JSON.stringify(issues)}`,
      ).toBe(true)
    }
    const loweredOutput = JSON.parse(JSON.stringify(baseline)) as ProjectManifest
    loweredOutput.formatVersion = 26 as ProjectManifest['formatVersion']
    expect(
      validateProjectManifest(loweredOutput).some(
        (issue) =>
          issue.path === 'presentation.outputCameraId' &&
          issue.message.includes('formatVersion 27'),
      ),
    ).toBe(true)
    expect(() =>
      parseProjectManifest(loweredOutput, () => signPixels()),
    ).toThrow(ProjectManifestValidationError)
  })

  it('rejects malformed shift and invalid depth planes', () => {
    const make = (mutate: (manifest: ProjectManifest) => void) => {
      const document = createRoundTripDocument()
      document.cameras = [structuredClone(extendedCamera)]
      const manifest = JSON.parse(
        JSON.stringify(serializeProjectManifest(document)),
      ) as ProjectManifest
      mutate(manifest)
      return validateProjectManifest(manifest)
    }
    expect(
      make((manifest) => {
        manifest.cameras![0].shift = { x: 1, y: Number.NaN }
      }).some((issue) => issue.path === 'cameras[0].shift'),
    ).toBe(true)
    expect(
      make((manifest) => {
        manifest.cameras![0].shift = { x: 1, y: 2, z: 3 } as never
      }).some((issue) => issue.path === 'cameras[0].shift'),
    ).toBe(true)
    expect(
      make((manifest) => {
        manifest.cameras![0].near = 5
        manifest.cameras![0].far = 5
      }).some((issue) => issue.path === 'cameras[0].far' && issue.message.includes('greater than near')),
    ).toBe(true)
    expect(
      make((manifest) => {
        manifest.cameras![0].near = -1
      }).some((issue) => issue.path === 'cameras[0].near'),
    ).toBe(true)
    expect(
      make((manifest) => {
        delete manifest.cameras![0].far
      }).some((issue) => issue.path === 'cameras[0].far'),
    ).toBe(true)
    expect(
      make((manifest) => {
        manifest.presentation = { outputCameraId: 42 as never }
      }).some((issue) => issue.path === 'presentation.outputCameraId'),
    ).toBe(true)
    expect(
      make((manifest) => {
        manifest.presentation = { outputCameraId: '' }
      }).some((issue) => issue.path === 'presentation.outputCameraId'),
    ).toBe(true)
  })

  it('v27 combined features retain layouts, materials, cameras and presentation', () => {
    const document = createRoundTripDocument()
    document.textures[0].layout = {
      regions: [{ name: 'front', x: 0, y: 0, width: 1, height: 1 }],
      locked: true,
    }
    document.materials = [
      { id: 'mat-teal', name: 'Teal', color: [20, 120, 130, 255], metallic: 0.4 },
    ]
    document.parts[0].mesh.faces[0].materialId = 'mat-teal'
    document.cameras = [structuredClone(extendedCamera)]
    document.presentation = {
      defaultCameraId: 'camera-hero',
      outputCameraId: 'camera-hero',
      background: [12, 14, 18],
      glow: true,
    }
    const manifest = serializeProjectManifest(document)
    expect(manifest.formatVersion).toBe(27)
    const parsed = parseProjectManifest(
      JSON.parse(JSON.stringify(manifest)),
      () => signPixels(),
    )
    expect(parsed.textures[0].layout).toEqual(document.textures[0].layout)
    expect(parsed.materials).toEqual(document.materials)
    expect(parsed.cameras).toEqual(document.cameras)
    expect(parsed.presentation).toEqual(document.presentation)
    expect(serializeProjectManifest(parsed)).toEqual(manifest)
  })
})

describe('outputCameraId presentation patch (FL8.4)', () => {
  it('sets, clears and preserves outputCameraId independently from startup', () => {
    const document = createRoundTripDocument()
    const withOutput = patchProjectPresentation(document, {
      outputCameraId: 'camera-out',
    })
    expect(withOutput.presentation).toEqual({ outputCameraId: 'camera-out' })
    expect(document.presentation).toBeUndefined()
    const both = patchProjectPresentation(withOutput, {
      defaultCameraId: 'camera-start',
    })
    expect(both.presentation).toEqual({
      outputCameraId: 'camera-out',
      defaultCameraId: 'camera-start',
    })
    const cleared = patchProjectPresentation(both, { outputCameraId: null })
    expect(cleared.presentation).toEqual({ defaultCameraId: 'camera-start' })
    expect(patchProjectPresentation(withOutput, { outputCameraId: null }).presentation).toBeUndefined()
    expect(patchProjectPresentation(withOutput, { outputCameraId: 'camera-out' })).toBe(withOutput)
    expect(cloneProjectPresentation({
      defaultCameraId: 'camera-start',
      outputCameraId: 'camera-out',
    })).toEqual({
      defaultCameraId: 'camera-start',
      outputCameraId: 'camera-out',
    })
    expect(validateProjectDocument({
      ...document,
      presentation: { outputCameraId: '' },
    }).map((issue) => issue.path)).toContain('presentation.outputCameraId')
  })
})

describe('camera animation tracks (FL8.10)', () => {
  const camera = {
    id: 'camera-hero',
    name: 'Hero',
    position: { x: 0, y: 2, z: 10 },
    target: { x: 0, y: 0, z: 0 },
    projection: 'perspective' as const,
    fovDegrees: 50,
  }
  const cameraTracks = [
    {
      cameraId: 'camera-hero',
      keys: [
        {
          frame: 0,
          eye: { x: 0, y: 2, z: 10 },
          rotation: { x: 0, y: 0, z: 0, w: 1 },
          focus: 10,
          fovDegrees: 50,
          shift: { x: 0.1, y: 0 },
          hold: 2,
          easing: 'eased' as const,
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
  ]

  it('round-trips cameraTracks at version 28 with deep copies', () => {
    const document = createRoundTripDocument()
    document.cameras = [structuredClone(camera)]
    document.clips = [
      {
        id: 'clip-camera',
        name: 'Camera move',
        endFrame: 24,
        loop: false,
        tracks: [],
        cameraTracks: structuredClone(cameraTracks),
      },
    ]
    const manifest = serializeProjectManifest(document)
    expect(manifest.formatVersion).toBe(28)
    expect(manifest.clips?.[0].cameraTracks).toEqual(cameraTracks)
    const parsed = parseProjectManifest(
      JSON.parse(JSON.stringify(manifest)),
      () => signPixels(),
    )
    expect(parsed.clips[0].cameraTracks).toEqual(cameraTracks)
    expect(parsed.clips[0].cameraTracks).not.toBe(document.clips[0].cameraTracks)
    expect(parsed.clips[0].cameraTracks![0].keys[0].eye).not.toBe(
      document.clips[0].cameraTracks![0].keys[0].eye,
    )
    expect(serializeProjectManifest(parsed)).toEqual(manifest)
  })

  it('keeps legacy documents byte-identical below version 28', () => {
    const document = createRoundTripDocument()
    document.cameras = [structuredClone(camera)]
    document.clips = [
      {
        id: 'clip-model',
        name: 'Model move',
        endFrame: 24,
        loop: false,
        tracks: [
          {
            nodeId: 'part-wall',
            keys: [
              {
                frame: 0,
                position: { x: 0, y: 0, z: 0 },
                rotation: { x: 0, y: 0, z: 0, w: 1 },
              },
            ],
          },
        ],
      },
    ]
    const manifest = serializeProjectManifest(document)
    expect(manifest.formatVersion).toBe(12)
    expect(manifest.clips?.[0]).not.toHaveProperty('cameraTracks')
    expect(serializeProjectManifest(
      parseProjectManifest(JSON.parse(JSON.stringify(manifest)), () => signPixels()),
    )).toEqual(manifest)
  })

  it('rejects cameraTracks below version 28 with a versioned path', () => {
    const document = createRoundTripDocument()
    document.cameras = [structuredClone(camera)]
    document.clips = [
      {
        id: 'clip-camera',
        name: 'Camera move',
        endFrame: 24,
        loop: false,
        tracks: [],
        cameraTracks: structuredClone(cameraTracks),
      },
    ]
    const manifest = JSON.parse(
      JSON.stringify(serializeProjectManifest(document)),
    ) as ProjectManifest
    manifest.formatVersion = 27
    const issues = validateProjectManifest(manifest)
    expect(
      issues.some(
        (issue) =>
          issue.path === 'clips[0].cameraTracks' &&
          issue.message.includes('formatVersion 28'),
      ),
    ).toBe(true)
    expect(() =>
      parseProjectManifest(manifest, () => signPixels()),
    ).toThrow(ProjectManifestValidationError)
  })

  it('validates camera references and lens projection through document and manifest', () => {
    const document = createRoundTripDocument()
    document.cameras = [structuredClone(camera)]
    document.clips = [
      {
        id: 'clip-camera',
        name: 'Camera move',
        endFrame: 24,
        loop: false,
        tracks: [],
        cameraTracks: structuredClone(cameraTracks),
      },
    ]
    const manifest = JSON.parse(
      JSON.stringify(serializeProjectManifest(document)),
    ) as ProjectManifest
    manifest.clips![0].cameraTracks![0].cameraId = 'camera-missing'
    expect(
      validateProjectManifest(manifest).some(
        (issue) =>
          issue.path === 'clips[0].cameraTracks[0].cameraId' &&
          issue.message.includes('unknown camera'),
      ),
    ).toBe(true)

    const parsed = parseProjectManifest(
      JSON.parse(JSON.stringify(serializeProjectManifest(document))),
      () => signPixels(),
    )
    parsed.cameras = [{ ...parsed.cameras![0], projection: 'orthographic', orthoHeight: 6 }]
    expect(validateProjectDocument(parsed).map((issue) => issue.path)).toContain(
      'clips[0].cameraTracks[0].keys[0].fovDegrees',
    )
  })
})

describe('cinematic tone presentation (R05 wiring, formatVersion 37)', () => {
  const tone = {
    enabled: true,
    blackPoint: 0.05,
    shadowFloor: 0.02,
    exposure: 2.5,
    shoulder: 0.6,
    bands: 5,
    strength: 0.75,
    cellPx: 3,
    restCellSize: 0.25,
    anchor: 'screen' as const,
    localCoupling: 'legacy' as const,
  }

  it('round-trips a tone-only document at v37; clearing restores the former minimum', () => {
    const document = createRoundTripDocument()
    document.presentation = { cinematicTone: { ...tone } }
    const manifest = serializeProjectManifest(document)
    expect(manifest.formatVersion).toBe(37)
    expect(manifest.presentation).toEqual({ cinematicTone: tone })

    const parsed = parseProjectManifest(
      JSON.parse(JSON.stringify(manifest)),
      () => signPixels(),
    )
    expect(parsed.presentation).toEqual({ cinematicTone: tone })
    // Deep copies at every boundary: no shared tone record.
    expect(parsed.presentation?.cinematicTone).not.toBe(
      document.presentation?.cinematicTone,
    )
    expect(manifest.presentation?.cinematicTone).not.toBe(
      document.presentation?.cinematicTone,
    )
    parsed.presentation!.cinematicTone!.exposure = 9
    expect(document.presentation?.cinematicTone?.exposure).toBe(2.5)
    expect(manifest.presentation?.cinematicTone?.exposure).toBe(2.5)

    const reparsed = parseProjectManifest(
      JSON.parse(JSON.stringify(manifest)),
      () => signPixels(),
    )
    expect(serializeProjectManifest(reparsed)).toEqual(manifest)

    const cleared = patchProjectPresentation(reparsed, { cinematicTone: null })
    expect(cleared.presentation).toBeUndefined()
    expect(serializeProjectManifest(cleared).formatVersion).toBe(
      serializeProjectManifest(createRoundTripDocument()).formatVersion,
    )
    expect(serializeProjectManifest(cleared).formatVersion).toBeLessThan(37)
  })

  it('legacy documents stay below v37 with no cinematicTone bytes', () => {
    const legacy = serializeProjectManifest(createRoundTripDocument())
    expect(legacy.formatVersion).toBeLessThan(37)
    expect(JSON.stringify(legacy)).not.toContain('cinematicTone')
    const parsed = parseProjectManifest(
      JSON.parse(JSON.stringify(legacy)),
      () => signPixels(),
    )
    expect(parsed.presentation?.cinematicTone).toBeUndefined()
    expect(serializeProjectManifest(parsed)).toEqual(legacy)
  })

  it('tone composes with v36 typed lights at v37 and both round-trip', () => {
    const document = createRoundTripDocument()
    document.presentation = { cinematicTone: { ...tone } }
    document.lights = [
      {
        id: 'lamp-point',
        kind: 'point',
        parentNodeId: null,
        position: { x: 0, y: 2, z: 0 },
        rotation: { x: 0, y: 0, z: 0, w: 1 },
        enabled: true,
        intensity: 2,
        color: [255, 220, 160],
        range: 8,
      },
    ]
    const manifest = serializeProjectManifest(document)
    expect(manifest.formatVersion).toBe(37)
    expect(manifest.lights).toHaveLength(1)
    expect(manifest.presentation?.cinematicTone).toEqual(tone)
    const parsed = parseProjectManifest(
      JSON.parse(JSON.stringify(manifest)),
      () => signPixels(),
    )
    expect(parsed.lights).toEqual(document.lights)
    expect(parsed.presentation?.cinematicTone).toEqual(tone)
    expect(serializeProjectManifest(parsed)).toEqual(manifest)

    // Clearing the tone drops back to exactly the v36 typed-lights form.
    const toneCleared = patchProjectPresentation(parsed, {
      cinematicTone: null,
    })
    expect(toneCleared.presentation).toBeUndefined()
    expect(serializeProjectManifest(toneCleared).formatVersion).toBe(36)
  })

  it('rejects injected cinematicTone below v37 with the exact path', () => {
    const document = createRoundTripDocument()
    document.presentation = { cinematicTone: { ...tone } }
    const base = serializeProjectManifest(document) as unknown as {
      formatVersion: number
      presentation: Record<string, unknown>
    }
    for (const version of [1, 14, 23, 36]) {
      const lowered = JSON.parse(JSON.stringify(base)) as typeof base
      lowered.formatVersion = version
      const issues = validateProjectManifest(lowered)
      expect(
        issues.some(
          (issue) =>
            issue.path === 'presentation.cinematicTone' &&
            issue.message.includes('formatVersion 37'),
        ),
      ).toBe(true)
      expect(() =>
        parseProjectManifest(lowered, () => signPixels()),
      ).toThrow(ProjectManifestValidationError)
    }
  })

  it('validates tone fields with exact paths at document and manifest level', () => {
    const cases: Array<[unknown, string]> = [
      [{ exposure: 33 }, 'presentation.cinematicTone.exposure'],
      [{ blackPoint: 1 }, 'presentation.cinematicTone.blackPoint'],
      [{ bands: 2.5 }, 'presentation.cinematicTone.bands'],
      [{ bands: 33 }, 'presentation.cinematicTone.bands'],
      [{ cellPx: 17 }, 'presentation.cinematicTone.cellPx'],
      [{ restCellSize: 0 }, 'presentation.cinematicTone.restCellSize'],
      [{ anchor: 'world' }, 'presentation.cinematicTone.anchor'],
      [{ localCoupling: 'coupled' }, 'presentation.cinematicTone.localCoupling'],
      [{ enabled: 'yes' }, 'presentation.cinematicTone.enabled'],
      [42, 'presentation.cinematicTone'],
    ]
    for (const [badTone, path] of cases) {
      const document = createRoundTripDocument()
      document.presentation = {
        cinematicTone: badTone,
      } as unknown as NonNullable<ProjectDocument['presentation']>
      expect(
        validateProjectDocument(document).map((issue) => issue.path),
      ).toContain(path)

      const manifest = serializeProjectManifest(
        (() => {
          const ok = createRoundTripDocument()
          ok.presentation = { cinematicTone: { ...tone } }
          return ok
        })(),
      ) as unknown as { presentation: Record<string, unknown> }
      manifest.presentation.cinematicTone = badTone
      expect(
        validateProjectManifest(manifest).map((issue) => issue.path),
      ).toContain(path)
    }
  })

  it('accepts tone boundary values at v37', () => {
    const document = createRoundTripDocument()
    document.presentation = {
      cinematicTone: {
        blackPoint: 0.999,
        shadowFloor: 1,
        exposure: 32,
        shoulder: 0,
        bands: 32,
        strength: 0,
        cellPx: 16,
        restCellSize: 10,
      },
    }
    const manifest = serializeProjectManifest(document)
    expect(manifest.formatVersion).toBe(37)
    const parsed = parseProjectManifest(
      JSON.parse(JSON.stringify(manifest)),
      () => signPixels(),
    )
    expect(parsed.presentation?.cinematicTone).toEqual({
      blackPoint: 0.999,
      shadowFloor: 1,
      exposure: 32,
      shoulder: 0,
      bands: 32,
      strength: 0,
      cellPx: 16,
      restCellSize: 10,
    })
  })
})

describe('clip property tracks and fps (M03, formatVersion 38)', () => {
  function propertyDocument(): ProjectDocument {
    const document = createRoundTripDocument()
    document.materials = [
      { id: 'mat-eye', name: 'Eye', color: [40, 30, 20, 255], emissiveStrength: 0 },
    ]
    const part = document.parts[0]
    if (part.mesh.faces[0]) {
      part.mesh.faces[0] = { ...part.mesh.faces[0], materialId: 'mat-eye' }
    }
    document.clips = [
      {
        id: 'clip-awaken',
        name: 'Awaken',
        endFrame: 24,
        fps: 30,
        loop: false,
        tracks: [],
        propertyTracks: [
          {
            targetKind: 'material',
            targetId: 'mat-eye',
            property: 'emissiveStrength',
            keys: [
              { frame: 0, value: 0 },
              { frame: 24, value: 2.5 },
            ],
          },
          {
            targetKind: 'node',
            targetId: part.id,
            property: 'visible',
            keys: [{ frame: 12, value: false }],
          },
        ],
      },
    ]
    return document
  }

  it('serializes lanes and fps at v38 and round-trips them exactly', () => {
    const document = propertyDocument()
    const manifest = serializeProjectManifest(document)
    expect(manifest.formatVersion).toBe(38)
    expect(manifest.clips![0].fps).toBe(30)
    expect(manifest.clips![0].propertyTracks).toHaveLength(2)
    const parsed = parseProjectManifest(
      JSON.parse(JSON.stringify(manifest)),
      () => signPixels(),
    )
    expect(parsed.clips[0].fps).toBe(30)
    expect(parsed.clips[0].propertyTracks).toEqual(document.clips[0].propertyTracks)
    expect(serializeProjectManifest(parsed)).toEqual(manifest)
  })

  it('rejects injected propertyTracks/fps below v38 with exact paths (older-reader gate)', () => {
    const base = serializeProjectManifest(propertyDocument()) as unknown as {
      formatVersion: number
      clips: Array<Record<string, unknown>>
    }
    for (const version of [24, 36, 37]) {
      const lowered = JSON.parse(JSON.stringify(base)) as typeof base
      lowered.formatVersion = version
      const issues = validateProjectManifest(lowered)
      expect(issues.some((i) => i.path === 'clips[0].propertyTracks' && i.message.includes('formatVersion 38'))).toBe(true)
      expect(issues.some((i) => i.path === 'clips[0].fps' && i.message.includes('formatVersion 38'))).toBe(true)
      expect(() => parseProjectManifest(lowered, () => signPixels())).toThrow(ProjectManifestValidationError)
    }
  })

  it('rejects unknown-material lanes at manifest and document load (materials arg wired)', () => {
    const document = propertyDocument()
    document.clips[0].propertyTracks = [
      {
        targetKind: 'material',
        targetId: 'mat-missing',
        property: 'emissiveStrength',
        keys: [{ frame: 0, value: 1 }],
      },
    ]
    expect(
      validateProjectDocument(document).some(
        (i) => i.path === 'clips[0].propertyTracks[0].targetId' && i.message.includes('unknown material'),
      ),
    ).toBe(true)
    const manifest = JSON.parse(
      JSON.stringify(serializeProjectManifest(propertyDocument())),
    ) as ProjectManifest
    manifest.clips![0].propertyTracks = [
      {
        targetKind: 'material',
        targetId: 'mat-missing',
        property: 'emissiveStrength',
        keys: [{ frame: 0, value: 1 }],
      },
    ]
    expect(
      validateProjectManifest(manifest).some(
        (i) => i.path === 'clips[0].propertyTracks[0].targetId' && i.message.includes('unknown material'),
      ),
    ).toBe(true)
    expect(() => parseProjectManifest(manifest, () => signPixels())).toThrow(ProjectManifestValidationError)
  })

  it('legacy documents without lanes/fps stay byte-identical below v38', () => {
    const legacy = serializeProjectManifest(createRoundTripDocument())
    expect(legacy.formatVersion).toBeLessThan(38)
    expect(JSON.stringify(legacy)).not.toContain('propertyTracks')
    const parsed = parseProjectManifest(JSON.parse(JSON.stringify(legacy)), () => signPixels())
    expect(parsed.clips[0]?.propertyTracks).toBeUndefined()
    expect(serializeProjectManifest(parsed)).toEqual(legacy)
  })

  it('fps-only clips also require and serialize at v38', () => {
    const document = createRoundTripDocument()
    document.clips = [{ id: 'clip-fps', name: 'Fps', endFrame: 48, fps: 48, loop: false, tracks: [] }]
    const manifest = serializeProjectManifest(document)
    expect(manifest.formatVersion).toBe(38)
    const parsed = parseProjectManifest(JSON.parse(JSON.stringify(manifest)), () => signPixels())
    expect(parsed.clips[0].fps).toBe(48)
    expect(serializeProjectManifest(parsed)).toEqual(manifest)
  })
})

describe('ordered fog presentation (R06 wiring, formatVersion 39)', () => {
  // Fog holds its own gate (v39) even though local fog now holds the
  // newest (v40, R07 wiring): fog-only documents keep emitting 39, so
  // the pin is the literal gate version, not the current constant.
  const FOG_FORMAT_VERSION = 39
  const fog = {
    enabled: true,
    density: 0.06,
    heightDensity: 0.02,
    clearDistance: 2,
    farDistance: 40,
    skyDistance: 80,
    levels: 4,
    orderedStrength: 0.9,
    cellPx: 2,
    worldCellSize: 0.25,
    anchor: 'screen' as const,
    tint: [128, 140, 160] as [number, number, number],
    scattering: 1.1,
    referenceHeight: 0,
    heightScale: 4,
    driftX: 0.5,
    driftY: -0.25,
    alphaPolicy: 'preserve' as const,
    backgroundPolicy: 'clear' as const,
  }

  it('round-trips a fog-only document at v39; clearing restores the former minimum', () => {
    const document = createRoundTripDocument()
    document.presentation = { orderedFog: { ...fog, tint: [...fog.tint] as [number, number, number] } }
    const manifest = serializeProjectManifest(document)
    expect(manifest.formatVersion).toBe(FOG_FORMAT_VERSION)
    expect(manifest.presentation).toEqual({ orderedFog: fog })

    const parsed = parseProjectManifest(
      JSON.parse(JSON.stringify(manifest)),
      () => signPixels(),
    )
    expect(parsed.presentation).toEqual({ orderedFog: fog })
    // Deep copies at every boundary: no shared fog record or tint.
    expect(parsed.presentation?.orderedFog).not.toBe(
      document.presentation?.orderedFog,
    )
    expect(manifest.presentation?.orderedFog).not.toBe(
      document.presentation?.orderedFog,
    )
    parsed.presentation!.orderedFog!.density = 9
    ;(parsed.presentation!.orderedFog!.tint as [number, number, number])[0] = 3
    expect(document.presentation?.orderedFog?.density).toBe(0.06)
    expect(manifest.presentation?.orderedFog?.density).toBe(0.06)
    expect(document.presentation?.orderedFog?.tint?.[0]).toBe(128)

    const reparsed = parseProjectManifest(
      JSON.parse(JSON.stringify(manifest)),
      () => signPixels(),
    )
    expect(serializeProjectManifest(reparsed)).toEqual(manifest)

    const cleared = patchProjectPresentation(reparsed, { orderedFog: null })
    expect(cleared.presentation).toBeUndefined()
    expect(serializeProjectManifest(cleared).formatVersion).toBe(
      serializeProjectManifest(createRoundTripDocument()).formatVersion,
    )
    expect(serializeProjectManifest(cleared).formatVersion).toBeLessThan(FOG_FORMAT_VERSION)
  })

  it('legacy documents stay below v39 with no orderedFog bytes', () => {
    const legacy = serializeProjectManifest(createRoundTripDocument())
    expect(legacy.formatVersion).toBeLessThan(FOG_FORMAT_VERSION)
    expect(JSON.stringify(legacy)).not.toContain('orderedFog')
    const parsed = parseProjectManifest(
      JSON.parse(JSON.stringify(legacy)),
      () => signPixels(),
    )
    expect(parsed.presentation?.orderedFog).toBeUndefined()
    expect(serializeProjectManifest(parsed)).toEqual(legacy)
  })

  it('fog composes with v36 typed lights: clearing fog downgrades to exactly 36', () => {
    const document = createRoundTripDocument()
    document.presentation = { orderedFog: { ...fog } }
    document.lights = [
      {
        id: 'lamp-point',
        kind: 'point',
        parentNodeId: null,
        position: { x: 0, y: 2, z: 0 },
        rotation: { x: 0, y: 0, z: 0, w: 1 },
        enabled: true,
        intensity: 2,
        color: [255, 220, 160],
        range: 8,
      },
    ]
    const manifest = serializeProjectManifest(document)
    expect(manifest.formatVersion).toBe(FOG_FORMAT_VERSION)
    expect(manifest.lights).toHaveLength(1)
    expect(manifest.presentation?.orderedFog).toEqual(fog)
    const parsed = parseProjectManifest(
      JSON.parse(JSON.stringify(manifest)),
      () => signPixels(),
    )
    expect(parsed.lights).toEqual(document.lights)
    expect(parsed.presentation?.orderedFog).toEqual(fog)
    expect(serializeProjectManifest(parsed)).toEqual(manifest)

    const fogCleared = patchProjectPresentation(parsed, { orderedFog: null })
    expect(fogCleared.presentation).toBeUndefined()
    expect(serializeProjectManifest(fogCleared).formatVersion).toBe(36)
  })

  it('fog composes with v37 tone at v39 and clearing fog restores v37', () => {
    const document = createRoundTripDocument()
    document.presentation = {
      cinematicTone: { exposure: 1.5, bands: 4 },
      orderedFog: { ...fog },
    }
    const manifest = serializeProjectManifest(document)
    expect(manifest.formatVersion).toBe(FOG_FORMAT_VERSION)
    expect(manifest.presentation?.orderedFog).toEqual(fog)
    expect(manifest.presentation?.cinematicTone).toEqual({ exposure: 1.5, bands: 4 })
    const parsed = parseProjectManifest(
      JSON.parse(JSON.stringify(manifest)),
      () => signPixels(),
    )
    expect(serializeProjectManifest(parsed)).toEqual(manifest)

    const fogCleared = patchProjectPresentation(parsed, { orderedFog: null })
    expect(fogCleared.presentation?.orderedFog).toBeUndefined()
    expect(fogCleared.presentation?.cinematicTone).toEqual({ exposure: 1.5, bands: 4 })
    expect(serializeProjectManifest(fogCleared).formatVersion).toBe(37)
  })

  it('rejects injected orderedFog below v39 with the exact path', () => {
    const document = createRoundTripDocument()
    document.presentation = { orderedFog: { ...fog } }
    const base = serializeProjectManifest(document) as unknown as {
      formatVersion: number
      presentation: Record<string, unknown>
    }
    for (const version of [1, 36, 37, 38]) {
      const lowered = JSON.parse(JSON.stringify(base)) as typeof base
      lowered.formatVersion = version
      const issues = validateProjectManifest(lowered)
      expect(
        issues.some(
          (issue) =>
            issue.path === 'presentation.orderedFog' &&
            issue.message.includes('formatVersion 39'),
        ),
      ).toBe(true)
      expect(() =>
        parseProjectManifest(lowered, () => signPixels()),
      ).toThrow(ProjectManifestValidationError)
    }
  })

  it('validates fog fields with exact paths at document and manifest level', () => {
    const cases: Array<[unknown, string]> = [
      [{ density: 5 }, 'presentation.orderedFog.density'],
      [{ clearDistance: 10, farDistance: 9 }, 'presentation.orderedFog.farDistance'],
      [{ skyDistance: 0 }, 'presentation.orderedFog.skyDistance'],
      [{ levels: 2.5 }, 'presentation.orderedFog.levels'],
      [{ cellPx: 17 }, 'presentation.orderedFog.cellPx'],
      [{ worldCellSize: 0 }, 'presentation.orderedFog.worldCellSize'],
      [{ anchor: 'rest' }, 'presentation.orderedFog.anchor'],
      [{ tint: [0, 256, 0] }, 'presentation.orderedFog.tint[1]'],
      [{ alphaPolicy: 'bogus' }, 'presentation.orderedFog.alphaPolicy'],
      [{ backgroundPolicy: 'bogus' }, 'presentation.orderedFog.backgroundPolicy'],
      [{ enabled: 'yes' }, 'presentation.orderedFog.enabled'],
      [42, 'presentation.orderedFog'],
    ]
    for (const [badFog, path] of cases) {
      const document = createRoundTripDocument()
      document.presentation = {
        orderedFog: badFog,
      } as unknown as NonNullable<ProjectDocument['presentation']>
      expect(
        validateProjectDocument(document).map((issue) => issue.path),
      ).toContain(path)

      const manifest = serializeProjectManifest(
        (() => {
          const ok = createRoundTripDocument()
          ok.presentation = { orderedFog: { ...fog } }
          return ok
        })(),
      ) as unknown as { presentation: Record<string, unknown> }
      manifest.presentation.orderedFog = badFog
      expect(
        validateProjectManifest(manifest).map((issue) => issue.path),
      ).toContain(path)
    }
  })

  it('accepts fog boundary values at v39', () => {
    const document = createRoundTripDocument()
    document.presentation = {
      orderedFog: {
        density: 0,
        heightDensity: 4,
        clearDistance: 0,
        farDistance: 0,
        skyDistance: 1e6,
        levels: 32,
        orderedStrength: 0,
        cellPx: 16,
        worldCellSize: 10,
        tint: [0, 255, 128],
        scattering: 4,
        referenceHeight: 1e6,
        heightScale: 1000,
        driftX: 100,
        driftY: -100,
      },
    }
    const manifest = serializeProjectManifest(document)
    expect(manifest.formatVersion).toBe(FOG_FORMAT_VERSION)
    const parsed = parseProjectManifest(
      JSON.parse(JSON.stringify(manifest)),
      () => signPixels(),
    )
    expect(parsed.presentation?.orderedFog).toEqual({
      density: 0,
      heightDensity: 4,
      clearDistance: 0,
      farDistance: 0,
      skyDistance: 1e6,
      levels: 32,
      orderedStrength: 0,
      cellPx: 16,
      worldCellSize: 10,
      tint: [0, 255, 128],
      scattering: 4,
      referenceHeight: 1e6,
      heightScale: 1000,
      driftX: 100,
      driftY: -100,
    })
  })
})

describe('local fog volumes presentation (R07 wiring, formatVersion 40)', () => {
  const LOCAL_FOG_FORMAT_VERSION = 40
  const localFog = {
    enabled: true,
    volumes: [
      {
        id: 'bank-1',
        kind: 'sphere' as const,
        density: 0.12,
        softness: 0.4,
        tint: [200, 210, 230] as [number, number, number],
        scattering: 1.2,
        noiseScale: 2.5,
        noiseAmount: 0.5,
        driftX: 0.1,
        driftY: -0.2,
        driftZ: 0,
        center: { x: 1, y: 2, z: 3 },
        radius: 4,
        lightId: null,
      },
      {
        id: 'shaft-1',
        kind: 'cone' as const,
        density: 0.08,
        range: 12,
        lightId: 'beam',
      },
    ],
    maxSamplesPerRay: 6,
    tier: 'marched' as const,
    levels: 6,
    orderedStrength: 0.8,
  }

  const cloneLocalFog = () =>
    JSON.parse(JSON.stringify(localFog)) as typeof localFog

  it('round-trips a local-fog-only document at v40; clearing restores the former minimum', () => {
    // M05/M06 wiring pin update: shot metadata holds 43, animation
    // layers hold the max (>=43, constant-relative); local-fog-only
    // documents still emit exactly 40 (asserted below).
    expect(PROJECT_FORMAT_VERSION).toBeGreaterThanOrEqual(43)
    const document = createRoundTripDocument()
    document.presentation = { localFogVolumes: cloneLocalFog() }
    const manifest = serializeProjectManifest(document)
    expect(manifest.formatVersion).toBe(LOCAL_FOG_FORMAT_VERSION)
    expect(manifest.presentation).toEqual({ localFogVolumes: localFog })

    const parsed = parseProjectManifest(
      JSON.parse(JSON.stringify(manifest)),
      () => signPixels(),
    )
    expect(parsed.presentation).toEqual({ localFogVolumes: localFog })
    expect(parsed.presentation?.localFogVolumes).not.toBe(
      document.presentation?.localFogVolumes,
    )
    expect(manifest.presentation?.localFogVolumes).not.toBe(
      document.presentation?.localFogVolumes,
    )
    parsed.presentation!.localFogVolumes!.volumes![0]!.density = 9
    ;(parsed.presentation!.localFogVolumes!.volumes![0]!.tint as [
      number,
      number,
      number,
    ])[0] = 3
    parsed.presentation!.localFogVolumes!.volumes![0]!.center!.x = 99
    expect(
      document.presentation?.localFogVolumes?.volumes![0]?.density,
    ).toBe(0.12)
    expect(manifest.presentation?.localFogVolumes?.volumes![0]?.density).toBe(
      0.12,
    )
    expect(
      document.presentation?.localFogVolumes?.volumes![0]?.tint?.[0],
    ).toBe(200)
    expect(
      document.presentation?.localFogVolumes?.volumes![0]?.center?.x,
    ).toBe(1)

    const reparsed = parseProjectManifest(
      JSON.parse(JSON.stringify(manifest)),
      () => signPixels(),
    )
    expect(serializeProjectManifest(reparsed)).toEqual(manifest)

    const cleared = patchProjectPresentation(reparsed, {
      localFogVolumes: null,
    })
    expect(cleared.presentation).toBeUndefined()
    expect(serializeProjectManifest(cleared).formatVersion).toBe(
      serializeProjectManifest(createRoundTripDocument()).formatVersion,
    )
    expect(serializeProjectManifest(cleared).formatVersion).toBeLessThan(
      LOCAL_FOG_FORMAT_VERSION,
    )
  })

  it('round-trips vfx + project local-fog lanes at v40 (3.21 persisted boundary)', () => {
    const document = createRoundTripDocument()
    document.presentation = { localFogVolumes: cloneLocalFog() }
    document.clips = [
      {
        id: 'clip-fog',
        name: 'Fog',
        endFrame: 24,
        loop: false,
        tracks: [],
        propertyTracks: [
          {
            targetKind: 'vfx',
            targetId: 'bank-1',
            property: 'localFogDensity',
            keys: [
              { frame: 0, value: 0.1 },
              { frame: 24, value: 0.3 },
            ],
          },
          {
            targetKind: 'project',
            targetId: 'project',
            property: 'localFogTier',
            keys: [{ frame: 0, value: 'analytic' }],
          },
        ],
      },
    ]
    const manifest = serializeProjectManifest(document)
    expect(manifest.formatVersion).toBe(LOCAL_FOG_FORMAT_VERSION)
    const parsed = parseProjectManifest(
      JSON.parse(JSON.stringify(manifest)),
      () => signPixels(),
    )
    expect(parsed.clips[0].propertyTracks).toEqual(
      document.clips[0].propertyTracks,
    )
    expect(serializeProjectManifest(parsed)).toEqual(manifest)
  })

  it('legacy documents stay below v40 with no localFogVolumes bytes', () => {
    const legacy = serializeProjectManifest(createRoundTripDocument())
    expect(legacy.formatVersion).toBeLessThan(LOCAL_FOG_FORMAT_VERSION)
    expect(JSON.stringify(legacy)).not.toContain('localFogVolumes')
    const parsed = parseProjectManifest(
      JSON.parse(JSON.stringify(legacy)),
      () => signPixels(),
    )
    expect(parsed.presentation?.localFogVolumes).toBeUndefined()
    expect(serializeProjectManifest(parsed)).toEqual(legacy)
  })

  it('ladder: 40 (local fog) > 39 (ordered fog) > 38 (lanes) > 37 (tone) > 36 (lights), downgrade-exact on clear', () => {
    // 40 + fog + lights → clear local fog → 39.
    const withFog = createRoundTripDocument()
    withFog.presentation = {
      orderedFog: { density: 0.06 },
      localFogVolumes: cloneLocalFog(),
    }
    withFog.lights = [
      {
        id: 'lamp-point',
        kind: 'point',
        parentNodeId: null,
        position: { x: 0, y: 2, z: 0 },
        rotation: { x: 0, y: 0, z: 0, w: 1 },
        enabled: true,
        intensity: 2,
        color: [255, 220, 160],
        range: 8,
      },
    ]
    const manifest40 = serializeProjectManifest(withFog)
    expect(manifest40.formatVersion).toBe(40)
    expect(manifest40.presentation?.localFogVolumes).toEqual(localFog)
    const parsed40 = parseProjectManifest(
      JSON.parse(JSON.stringify(manifest40)),
      () => signPixels(),
    )
    expect(serializeProjectManifest(parsed40)).toEqual(manifest40)
    const downgraded39 = patchProjectPresentation(parsed40, {
      localFogVolumes: null,
    })
    expect(downgraded39.presentation?.localFogVolumes).toBeUndefined()
    expect(downgraded39.presentation?.orderedFog).toEqual({ density: 0.06 })
    expect(serializeProjectManifest(downgraded39).formatVersion).toBe(39)
    // Clearing ordered fog too → typed lights hold 36 exactly.
    const downgraded36 = patchProjectPresentation(downgraded39, {
      orderedFog: null,
    })
    expect(serializeProjectManifest(downgraded36).formatVersion).toBe(36)

    // 40 + tone → clear local fog → 37.
    const withTone = createRoundTripDocument()
    withTone.presentation = {
      cinematicTone: { exposure: 1.5, bands: 4 },
      localFogVolumes: cloneLocalFog(),
    }
    expect(serializeProjectManifest(withTone).formatVersion).toBe(40)
    const parsedTone = parseProjectManifest(
      JSON.parse(JSON.stringify(serializeProjectManifest(withTone))),
      () => signPixels(),
    )
    const downgraded37 = patchProjectPresentation(parsedTone, {
      localFogVolumes: null,
    })
    expect(downgraded37.presentation?.cinematicTone).toEqual({
      exposure: 1.5,
      bands: 4,
    })
    expect(serializeProjectManifest(downgraded37).formatVersion).toBe(37)

    // 40 + clip lanes (fps) → clear local fog → 38.
    const withLanes = createRoundTripDocument()
    withLanes.presentation = { localFogVolumes: cloneLocalFog() }
    withLanes.clips = [
      {
        id: 'clip-1',
        name: 'Clip',
        endFrame: 24,
        loop: false,
        tracks: [],
        fps: 48,
      },
    ]
    expect(serializeProjectManifest(withLanes).formatVersion).toBe(40)
    const parsedLanes = parseProjectManifest(
      JSON.parse(JSON.stringify(serializeProjectManifest(withLanes))),
      () => signPixels(),
    )
    const downgraded38 = patchProjectPresentation(parsedLanes, {
      localFogVolumes: null,
    })
    expect(serializeProjectManifest(downgraded38).formatVersion).toBe(38)
  })

  it('rejects injected localFogVolumes below v40 with the exact path', () => {
    const document = createRoundTripDocument()
    document.presentation = { localFogVolumes: cloneLocalFog() }
    const base = serializeProjectManifest(document) as unknown as {
      formatVersion: number
      presentation: Record<string, unknown>
    }
    for (const version of [1, 36, 37, 38, 39]) {
      const lowered = JSON.parse(JSON.stringify(base)) as typeof base
      lowered.formatVersion = version
      const issues = validateProjectManifest(lowered)
      expect(
        issues.some(
          (issue) =>
            issue.path === 'presentation.localFogVolumes' &&
            issue.message.includes('formatVersion 40'),
        ),
      ).toBe(true)
      expect(() =>
        parseProjectManifest(lowered, () => signPixels()),
      ).toThrow(ProjectManifestValidationError)
    }
  })

  it('validates local fog fields with exact paths at document and manifest level', () => {
    const goodVolume = {
      id: 'bank-1',
      kind: 'sphere',
      center: { x: 0, y: 0, z: 0 },
      radius: 2,
    }
    const cases: Array<[unknown, string]> = [
      [{ volumes: [goodVolume], maxSamplesPerRay: 9 }, 'presentation.localFogVolumes.maxSamplesPerRay'],
      [{ volumes: [goodVolume], tier: 'fast' }, 'presentation.localFogVolumes.tier'],
      [{ volumes: [goodVolume], levels: 33 }, 'presentation.localFogVolumes.levels'],
      [{ volumes: [{ ...goodVolume, density: 5 }] }, 'presentation.localFogVolumes.volumes[0].density'],
      [{ volumes: [{ ...goodVolume, softness: -1 }] }, 'presentation.localFogVolumes.volumes[0].softness'],
      [{ volumes: [{ ...goodVolume, tint: [0, 256, 0] }] }, 'presentation.localFogVolumes.volumes[0].tint[1]'],
      [{ volumes: [{ ...goodVolume, center: { x: Number.NaN, y: 0, z: 0 } }] }, 'presentation.localFogVolumes.volumes[0].center.x'],
      [{ volumes: [{ ...goodVolume, radius: 0 }] }, 'presentation.localFogVolumes.volumes[0].radius'],
      [{ volumes: [{ ...goodVolume, lightId: '' }] }, 'presentation.localFogVolumes.volumes[0].lightId'],
      [
        { volumes: [{ id: 'c', kind: 'cone', apex: { x: 0, y: 0, z: 0 }, direction: { x: 0, y: -1, z: 0 } }] },
        'presentation.localFogVolumes.volumes[0].range',
      ],
      [
        { volumes: [{ id: 'b', kind: 'box', center: { x: 0, y: 0, z: 0 }, halfExtents: { x: 1, y: 0, z: 1 } }] },
        'presentation.localFogVolumes.volumes[0].halfExtents.y',
      ],
      [{}, 'presentation.localFogVolumes.volumes'],
      [42, 'presentation.localFogVolumes'],
    ]
    for (const [badConfig, path] of cases) {
      const document = createRoundTripDocument()
      document.presentation = {
        localFogVolumes: badConfig,
      } as unknown as NonNullable<ProjectDocument['presentation']>
      expect(
        validateProjectDocument(document).map((issue) => issue.path),
      ).toContain(path)

      const manifest = serializeProjectManifest(
        (() => {
          const ok = createRoundTripDocument()
          ok.presentation = { localFogVolumes: cloneLocalFog() }
          return ok
        })(),
      ) as unknown as { presentation: Record<string, unknown> }
      manifest.presentation.localFogVolumes = badConfig
      expect(
        validateProjectManifest(manifest).map((issue) => issue.path),
      ).toContain(path)
    }
  })

  it('accepts local fog boundary values at v40', () => {
    const document = createRoundTripDocument()
    document.presentation = {
      localFogVolumes: {
        maxSamplesPerRay: 8,
        tier: 'analytic',
        levels: 32,
        orderedStrength: 1,
        volumes: [
          {
            id: 'b',
            kind: 'sphere',
            center: { x: -1e6, y: 0, z: 1e6 },
            radius: 1e6,
            density: 0,
            softness: 1,
            scattering: 4,
            noiseScale: 100,
            noiseAmount: 1,
            driftX: -100,
            driftY: 100,
            driftZ: 0,
            tint: [0, 255, 128],
            lightId: null,
          },
          {
            id: 's',
            kind: 'cone',
            lightId: 'beam',
            range: 1e6,
            density: 4,
            softness: 0,
          },
        ],
      },
    }
    const manifest = serializeProjectManifest(document)
    expect(manifest.formatVersion).toBe(LOCAL_FOG_FORMAT_VERSION)
    const parsed = parseProjectManifest(
      JSON.parse(JSON.stringify(manifest)),
      () => signPixels(),
    )
    expect(parsed.presentation?.localFogVolumes).toEqual({
      maxSamplesPerRay: 8,
      tier: 'analytic',
      levels: 32,
      orderedStrength: 1,
      volumes: [
        {
          id: 'b',
          kind: 'sphere',
          center: { x: -1e6, y: 0, z: 1e6 },
          radius: 1e6,
          density: 0,
          softness: 1,
          scattering: 4,
          noiseScale: 100,
          noiseAmount: 1,
          driftX: -100,
          driftY: 100,
          driftZ: 0,
          tint: [0, 255, 128],
          lightId: null,
        },
        {
          id: 's',
          kind: 'cone',
          lightId: 'beam',
          range: 1e6,
          density: 4,
          softness: 0,
        },
      ],
    })
  })
})

describe('seeded particles presentation (R10 wiring, formatVersion 41)', () => {
  const PARTICLES_FORMAT_VERSION = 41
  const seededParticles = {
    enabled: true,
    maxLiveParticles: 256,
    levels: 4,
    orderedStrength: 0.9,
    emitters: [
      {
        id: 'dust-1',
        preset: 'dust' as const,
        parentId: null,
        position: { x: 1, y: 2, z: 3 },
        spawnRate: 10,
        lifetimeSeconds: 2,
        tint: [200, 190, 170] as [number, number, number],
        seed: 7,
      },
      { id: 'jet-1', preset: 'exhaust' as const },
    ],
  }
  const cloneSeeded = () =>
    JSON.parse(JSON.stringify(seededParticles)) as typeof seededParticles
  const localFogOnly = () => ({
    volumes: [
      { id: 'bank-1', kind: 'sphere' as const, center: { x: 0, y: 0, z: 0 }, radius: 2 },
    ],
  })

  it('round-trips a particle-only document at v41 (constant-relative)', () => {
    // M05/M06 wiring pin update: shot metadata holds 43 and the max is
    // constant-relative (>=43); particle-only documents still emit
    // exactly 41 (asserted below).
    expect(PROJECT_FORMAT_VERSION).toBeGreaterThanOrEqual(43)
    const document = createRoundTripDocument()
    document.presentation = { seededParticles: cloneSeeded() }
    const manifest = serializeProjectManifest(document)
    expect(manifest.formatVersion).toBe(PARTICLES_FORMAT_VERSION)
    expect(manifest.presentation).toEqual({ seededParticles })
    const parsed = parseProjectManifest(JSON.parse(JSON.stringify(manifest)), () => signPixels())
    expect(parsed.presentation).toEqual({ seededParticles })
    expect(parsed.presentation?.seededParticles).not.toBe(document.presentation?.seededParticles)
    parsed.presentation!.seededParticles!.emitters![0]!.position!.x = 99
    expect(document.presentation?.seededParticles?.emitters?.[0]?.position?.x).toBe(1)
    expect(serializeProjectManifest(parseProjectManifest(JSON.parse(JSON.stringify(manifest)), () => signPixels()))).toEqual(manifest)
    const cleared = patchProjectPresentation(parsed, { seededParticles: null })
    expect(cleared.presentation).toBeUndefined()
    expect(serializeProjectManifest(cleared).formatVersion).toBeLessThan(PARTICLES_FORMAT_VERSION)
    expect(JSON.stringify(serializeProjectManifest(cleared))).not.toContain('seededParticles')
  })

  it('legacy documents stay below v41 with no seededParticles bytes', () => {
    const legacy = serializeProjectManifest(createRoundTripDocument())
    expect(legacy.formatVersion).toBeLessThan(PARTICLES_FORMAT_VERSION)
    expect(JSON.stringify(legacy)).not.toContain('seededParticles')
    const parsed = parseProjectManifest(JSON.parse(JSON.stringify(legacy)), () => signPixels())
    expect(parsed.presentation?.seededParticles).toBeUndefined()
    expect(serializeProjectManifest(parsed)).toEqual(legacy)
  })

  it('ladder: 41 (particles) > 40 (local fog) > 39 (fog) > 38 (lanes) > 37 (tone) > 36 (lights)', () => {
    const lamp = {
      id: 'lamp-point', kind: 'point' as const, parentNodeId: null,
      position: { x: 0, y: 2, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 },
      enabled: true, intensity: 2, color: [255, 220, 160] as [number, number, number], range: 8,
    }
    // 41 + local fog + fog + lights → clear particles → 40 → 39 → 36.
    const doc = createRoundTripDocument()
    doc.presentation = { orderedFog: { density: 0.06 }, localFogVolumes: localFogOnly(), seededParticles: cloneSeeded() }
    doc.lights = [lamp]
    const m41 = serializeProjectManifest(doc)
    expect(m41.formatVersion).toBe(41)
    const p41 = parseProjectManifest(JSON.parse(JSON.stringify(m41)), () => signPixels())
    expect(serializeProjectManifest(p41)).toEqual(m41)
    expect(serializeProjectManifest(patchProjectPresentation(p41, { seededParticles: null })).formatVersion).toBe(40)
    const d40 = patchProjectPresentation(p41, { seededParticles: null })
    expect(serializeProjectManifest(patchProjectPresentation(d40, { localFogVolumes: null })).formatVersion).toBe(39)
    const d39 = patchProjectPresentation(d40, { localFogVolumes: null })
    expect(serializeProjectManifest(patchProjectPresentation(d39, { orderedFog: null })).formatVersion).toBe(36)
    // 41 + tone → clear particles → 37; 41 + fps → clear → 38.
    const withTone = createRoundTripDocument()
    withTone.presentation = { cinematicTone: { exposure: 1.5, bands: 4 }, seededParticles: cloneSeeded() }
    expect(serializeProjectManifest(withTone).formatVersion).toBe(41)
    const pTone = parseProjectManifest(JSON.parse(JSON.stringify(serializeProjectManifest(withTone))), () => signPixels())
    expect(serializeProjectManifest(patchProjectPresentation(pTone, { seededParticles: null })).formatVersion).toBe(37)
    const withLanes = createRoundTripDocument()
    withLanes.presentation = { seededParticles: cloneSeeded() }
    withLanes.clips = [{ id: 'clip-1', name: 'Clip', endFrame: 24, loop: false, tracks: [], fps: 48 }]
    expect(serializeProjectManifest(withLanes).formatVersion).toBe(41)
    const pLanes = parseProjectManifest(JSON.parse(JSON.stringify(serializeProjectManifest(withLanes))), () => signPixels())
    expect(serializeProjectManifest(patchProjectPresentation(pLanes, { seededParticles: null })).formatVersion).toBe(38)
  })

  it('rejects injected seededParticles below v41 with the exact path', () => {
    const document = createRoundTripDocument()
    document.presentation = { seededParticles: cloneSeeded() }
    const base = serializeProjectManifest(document) as unknown as { formatVersion: number; presentation: Record<string, unknown> }
    for (const version of [1, 36, 37, 38, 39, 40]) {
      const lowered = JSON.parse(JSON.stringify(base)) as typeof base
      lowered.formatVersion = version
      const issues = validateProjectManifest(lowered)
      expect(issues.some((issue) => issue.path === 'presentation.seededParticles' && issue.message.includes('seeded particles require formatVersion 41'))).toBe(true)
      expect(() => parseProjectManifest(lowered, () => signPixels())).toThrow(ProjectManifestValidationError)
    }
  })

  it('validates seeded-particle fields with exact paths at manifest level', () => {
    const good = { id: 'dust-1', preset: 'dust' }
    const cases: Array<[unknown, string]> = [
      [{ emitters: [good], maxLiveParticles: 1025 }, 'presentation.seededParticles.maxLiveParticles'],
      [{ emitters: [good], levels: 1 }, 'presentation.seededParticles.levels'],
      [{}, 'presentation.seededParticles.emitters'],
      [{ emitters: [{ ...good, spawnRate: 300 }] }, 'presentation.seededParticles.emitters[0].spawnRate'],
      [{ emitters: [{ ...good, seed: -1 }] }, 'presentation.seededParticles.emitters[0].seed'],
      [{ emitters: [{ ...good, tint: [0, 0, 999] }] }, 'presentation.seededParticles.emitters[0].tint[2]'],
      [{ emitters: [{ ...good, parentId: '' }] }, 'presentation.seededParticles.emitters[0].parentId'],
      [{ emitters: [{ ...good, halfExtents: { x: -1, y: 1, z: 1 } }] }, 'presentation.seededParticles.emitters[0].halfExtents.x'],
    ]
    for (const [badConfig, path] of cases) {
      const manifest = serializeProjectManifest(createRoundTripDocument()) as unknown as { formatVersion: number; presentation?: Record<string, unknown> }
      manifest.formatVersion = 41
      manifest.presentation = { seededParticles: badConfig }
      const issues = validateProjectManifest(manifest)
      expect(issues.some((issue) => issue.path === path), path).toBe(true)
    }
  })

  it('rejects seeded lanes at the persisted boundary (no lane authoring path, 3.24 §4)', () => {
    // Decision (3.24, mirroring 3.14): seeded lanes stay
    // boundary-rejected. No product surface can author them (DSL
    // property selector rejects `vfx`; live project dispatch accepts
    // only the fog subset — pinned in liveEditorApi.test.ts), so the
    // manifest registry deliberately does NOT compose the merged
    // seeded registry and no format bump is taken (current
    // PROJECT_FORMAT_VERSION is 42, claimed by 3.25 contactAO). A
    // future lane-authoring bead must thread the registry into both
    // boundary compositions and take its gate at that time.
    const document = createRoundTripDocument()
    document.presentation = { seededParticles: cloneSeeded() }
    document.clips = [
      { id: 'clip-seeded', name: 'Seeded', endFrame: 24, loop: false, tracks: [] },
    ]
    const manifest = serializeProjectManifest(document) as unknown as {
      formatVersion: number
      clips: Array<Record<string, unknown>>
    }
    expect(manifest.formatVersion).toBe(PARTICLES_FORMAT_VERSION)
    // The writer refuses to serialize a lane-carrying document at all
    // (document boundary, pinned in document.test.ts); inject the lanes
    // into the manifest JSON to pin the manifest boundary itself.
    manifest.clips[0]!.propertyTracks = [
      {
        targetKind: 'vfx',
        targetId: 'dust-1',
        property: 'seededParticleSpawnRate',
        keys: [{ frame: 0, value: 3 }],
      },
      {
        targetKind: 'project',
        targetId: 'project',
        property: 'seededParticlesEnabled',
        keys: [{ frame: 0, value: false }],
      },
    ]
    const issues = validateProjectManifest(manifest)
    expect(
      issues.some((issue) => issue.path.includes('.propertyTracks')),
    ).toBe(true)
    expect(
      issues.some((issue) => issue.message.includes('unregistered property')),
    ).toBe(true)
    expect(() =>
      parseProjectManifest(JSON.parse(JSON.stringify(manifest)), () => signPixels()),
    ).toThrow(ProjectManifestValidationError)
  })
})

describe('contact AO presentation (R09 wiring, formatVersion 42)', () => {
  const CONTACT_AO_FORMAT_VERSION = 42
  const contactAO = {
    enabled: true,
    screenEnabled: true,
    contactEnabled: true,
    bakeEnabled: false,
    radiusMeters: 0.5,
    contactRadiusMeters: 0.2,
    aoStrength: 1,
    ambientStrength: 0.8,
    creviceStrength: 1,
    contactStrength: 0.9,
    horizonBias: 0.05,
    contactSoftness: 0.35,
    edgeToleranceMeters: 0.05,
    edgeSlopeAllowance: 3,
    directionCount: 8,
    stepsPerDirection: 4,
    resolutionScale: 0.5,
  }
  const cloneContactAO = () => JSON.parse(JSON.stringify(contactAO)) as typeof contactAO

  it('round-trips a contactAO-only document at v42; clearing restores the former minimum', () => {
    // Constant-relative: v43 (shot metadata, M05) now holds the max, but
    // contactAO-only documents still emit exactly 42 (asserted below).
    expect(PROJECT_FORMAT_VERSION).toBeGreaterThanOrEqual(CONTACT_AO_FORMAT_VERSION)
    const document = createRoundTripDocument()
    document.presentation = { contactAO: cloneContactAO() }
    const manifest = serializeProjectManifest(document)
    expect(manifest.formatVersion).toBe(CONTACT_AO_FORMAT_VERSION)
    expect(manifest.presentation).toEqual({ contactAO })
    const parsed = parseProjectManifest(JSON.parse(JSON.stringify(manifest)), () => signPixels())
    expect(parsed.presentation).toEqual({ contactAO })
    expect(parsed.presentation?.contactAO).not.toBe(document.presentation?.contactAO)
    const cleared = patchProjectPresentation(parsed, { contactAO: null })
    expect(cleared.presentation).toBeUndefined()
    expect(serializeProjectManifest(cleared).formatVersion).toBeLessThan(CONTACT_AO_FORMAT_VERSION)
    expect(JSON.stringify(serializeProjectManifest(cleared))).not.toContain('contactAO')
  })

  it('legacy documents stay below v42 with no contactAO bytes', () => {
    const legacy = serializeProjectManifest(createRoundTripDocument())
    expect(legacy.formatVersion).toBeLessThan(CONTACT_AO_FORMAT_VERSION)
    expect(JSON.stringify(legacy)).not.toContain('contactAO')
  })

  it('ladder: 42 (contactAO) > 41 (particles) > 40 (local fog) > 39 (fog) > 38 (lanes) > 37 (tone) > 36 (lights)', () => {
    const seeded = { emitters: [{ id: 'dust-1', preset: 'dust' as const }] }
    const localFog = { volumes: [{ id: 'bank-1', kind: 'sphere' as const, center: { x: 0, y: 0, z: 0 }, radius: 2 }] }
    const lamp = {
      id: 'lamp-point', kind: 'point' as const, parentNodeId: null,
      position: { x: 0, y: 2, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 },
      enabled: true, intensity: 2, color: [255, 220, 160] as [number, number, number], range: 8,
    }
    const doc = createRoundTripDocument()
    doc.presentation = {
      orderedFog: { density: 0.06 },
      localFogVolumes: localFog,
      seededParticles: seeded,
      contactAO: cloneContactAO(),
    }
    doc.lights = [lamp]
    const m42 = serializeProjectManifest(doc)
    expect(m42.formatVersion).toBe(42)
    const p42 = parseProjectManifest(JSON.parse(JSON.stringify(m42)), () => signPixels())
    expect(serializeProjectManifest(p42)).toEqual(m42)
    const d41 = patchProjectPresentation(p42, { contactAO: null })
    expect(serializeProjectManifest(d41).formatVersion).toBe(41)
    const d40 = patchProjectPresentation(d41, { seededParticles: null })
    expect(serializeProjectManifest(d40).formatVersion).toBe(40)
    const d39 = patchProjectPresentation(d40, { localFogVolumes: null })
    expect(serializeProjectManifest(d39).formatVersion).toBe(39)
    const d36 = patchProjectPresentation(d39, { orderedFog: null })
    expect(serializeProjectManifest(d36).formatVersion).toBe(36)
    // 42 + tone -> clear contactAO -> 37; 42 + fps -> clear -> 38.
    const withTone = createRoundTripDocument()
    withTone.presentation = { cinematicTone: { exposure: 1.5, bands: 4 }, contactAO: cloneContactAO() }
    expect(serializeProjectManifest(withTone).formatVersion).toBe(42)
    const pTone = parseProjectManifest(JSON.parse(JSON.stringify(serializeProjectManifest(withTone))), () => signPixels())
    expect(serializeProjectManifest(patchProjectPresentation(pTone, { contactAO: null })).formatVersion).toBe(37)
    const withLanes = createRoundTripDocument()
    withLanes.presentation = { contactAO: cloneContactAO() }
    withLanes.clips = [{ id: 'clip-1', name: 'Clip', endFrame: 24, loop: false, tracks: [], fps: 48 }]
    expect(serializeProjectManifest(withLanes).formatVersion).toBe(42)
    const pLanes = parseProjectManifest(JSON.parse(JSON.stringify(serializeProjectManifest(withLanes))), () => signPixels())
    expect(serializeProjectManifest(patchProjectPresentation(pLanes, { contactAO: null })).formatVersion).toBe(38)
  })

  it('rejects injected contactAO below v42 with the exact path for v1/36/37/38/39/40/41', () => {
    const document = createRoundTripDocument()
    document.presentation = { contactAO: cloneContactAO() }
    const base = serializeProjectManifest(document) as unknown as { formatVersion: number; presentation: Record<string, unknown> }
    for (const version of [1, 36, 37, 38, 39, 40, 41]) {
      const lowered = JSON.parse(JSON.stringify(base)) as typeof base
      lowered.formatVersion = version
      const issues = validateProjectManifest(lowered)
      expect(issues.some((issue) => issue.path === 'presentation.contactAO' && issue.message.includes('contact AO requires formatVersion 42'))).toBe(true)
      expect(() => parseProjectManifest(lowered, () => signPixels())).toThrow(ProjectManifestValidationError)
    }
  })

  it('validates contact AO fields with exact paths at manifest level', () => {
    const cases: Array<[unknown, string]> = [
      [{ enabled: 'yes' }, 'presentation.contactAO.enabled'],
      [{ radiusMeters: 0 }, 'presentation.contactAO.radiusMeters'],
      [{ radiusMeters: 6 }, 'presentation.contactAO.radiusMeters'],
      [{ aoStrength: 1.5 }, 'presentation.contactAO.aoStrength'],
      [{ horizonBias: 1 }, 'presentation.contactAO.horizonBias'],
      [{ contactSoftness: 0 }, 'presentation.contactAO.contactSoftness'],
      [{ directionCount: 17 }, 'presentation.contactAO.directionCount'],
      [{ stepsPerDirection: 2.5 }, 'presentation.contactAO.stepsPerDirection'],
      [{ resolutionScale: 0.05 }, 'presentation.contactAO.resolutionScale'],
      [{ bogusField: 1 }, 'presentation.contactAO.bogusField'],
      ['nope', 'presentation.contactAO'],
    ]
    for (const [badConfig, path] of cases) {
      const manifest = serializeProjectManifest(createRoundTripDocument()) as unknown as { formatVersion: number; presentation?: Record<string, unknown> }
      manifest.formatVersion = 42
      manifest.presentation = { contactAO: badConfig }
      const issues = validateProjectManifest(manifest)
      expect(issues.some((issue) => issue.path === path), path).toBe(true)
    }
  })
})

describe('shot metadata on camera cuts (M05 wiring, formatVersion 43)', () => {
  const SHOT_METADATA_FORMAT_VERSION = 43
  const shotCameras = [
    {
      id: 'camera-wide',
      name: 'Wide',
      position: { x: 0, y: 1, z: 10 },
      target: { x: 0, y: 0, z: 0 },
      projection: 'perspective' as const,
      fovDegrees: 50,
    },
    {
      id: 'camera-hero',
      name: 'Hero',
      position: { x: 0, y: 1, z: 5 },
      target: { x: 0, y: 0, z: 0 },
      projection: 'perspective' as const,
      fovDegrees: 50,
    },
  ]

  function shotDocument(metadata: boolean): ProjectDocument {
    const document = createRoundTripDocument()
    document.cameras = shotCameras.map((camera) => structuredClone(camera))
    document.clips = [
      {
        id: 'clip-shots',
        name: 'Shots',
        endFrame: 72,
        loop: false,
        tracks: [],
        cameraCuts: metadata
          ? [
              { frame: 0, cameraId: 'camera-wide', id: 'shot-open', name: 'Open', groupId: 'act-1' },
              { frame: 72, cameraId: 'camera-hero', id: 'shot-tail' },
            ]
          : [
              { frame: 0, cameraId: 'camera-wide' },
              { frame: 72, cameraId: 'camera-hero' },
            ],
      },
    ]
    return document
  }

  it('round-trips a shot-metadata document at v43; bare legacy cuts stay at the v30-era minimum', () => {
    expect(PROJECT_FORMAT_VERSION).toBeGreaterThanOrEqual(SHOT_METADATA_FORMAT_VERSION)
    const withMetadata = serializeProjectManifest(shotDocument(true))
    expect(withMetadata.formatVersion).toBe(SHOT_METADATA_FORMAT_VERSION)
    expect(withMetadata.clips?.[0]?.cameraCuts).toEqual([
      { frame: 0, cameraId: 'camera-wide', id: 'shot-open', name: 'Open', groupId: 'act-1' },
      { frame: 72, cameraId: 'camera-hero', id: 'shot-tail' },
    ])
    const parsed = parseProjectManifest(
      JSON.parse(JSON.stringify(withMetadata)),
      () => signPixels(),
    )
    expect(parsed.clips[0].cameraCuts).toEqual([
      { frame: 0, cameraId: 'camera-wide', id: 'shot-open', name: 'Open', groupId: 'act-1' },
      { frame: 72, cameraId: 'camera-hero', id: 'shot-tail' },
    ])

    const legacy = serializeProjectManifest(shotDocument(false))
    expect(legacy.formatVersion).toBeLessThan(SHOT_METADATA_FORMAT_VERSION)
    expect(JSON.stringify(legacy)).not.toContain('shot-open')
    expect(legacy.clips?.[0]?.cameraCuts).toEqual([
      { frame: 0, cameraId: 'camera-wide' },
      { frame: 72, cameraId: 'camera-hero' },
    ])
  })

  it('rejects shot metadata below v43 at exact paths (downgrade rejection)', () => {
    const base = serializeProjectManifest(shotDocument(true)) as unknown as {
      formatVersion: number
      clips: Array<Record<string, unknown>>
    }
    for (const version of [42, 41, 38, 30]) {
      const lowered = JSON.parse(JSON.stringify(base)) as typeof base
      lowered.formatVersion = version
      const issues = validateProjectManifest(lowered)
      for (const path of [
        'clips[0].cameraCuts[0].id',
        'clips[0].cameraCuts[0].name',
        'clips[0].cameraCuts[0].groupId',
        'clips[0].cameraCuts[1].id',
      ]) {
        expect(
          issues.some(
            (issue) =>
              issue.path === path &&
              issue.message.includes('shot metadata requires formatVersion 43'),
          ),
          `${path} at v${version}`,
        ).toBe(true)
      }
      expect(() =>
        parseProjectManifest(lowered, () => signPixels()),
      ).toThrow(ProjectManifestValidationError)
    }
  })

  it('ladder: 43 (shot metadata) sits above 42 (contactAO)', () => {
    const document = shotDocument(true)
    document.presentation = {
      contactAO: {
        enabled: true,
        screenEnabled: true,
        contactEnabled: true,
        bakeEnabled: false,
        radiusMeters: 0.5,
        contactRadiusMeters: 0.2,
        aoStrength: 1,
        ambientStrength: 0.8,
        creviceStrength: 1,
        contactStrength: 0.9,
        horizonBias: 0.05,
        contactSoftness: 0.35,
        edgeToleranceMeters: 0.05,
        edgeSlopeAllowance: 3,
        directionCount: 8,
        stepsPerDirection: 4,
        resolutionScale: 0.5,
      },
    }
    expect(serializeProjectManifest(document).formatVersion).toBe(
      SHOT_METADATA_FORMAT_VERSION,
    )
  })
})

describe('per-material cinematic tone overrides (3.15, formatVersion 46)', () => {
  const cinematic = {
    emissiveBypass: false,
    localLightIsolation: true,
    bands: 6,
    strength: 0.35,
  }

  const withMaterial = (): ProjectDocument => {
    const document = createRoundTripDocument()
    document.materials = [
      { id: 'mat-wall', name: 'Wall', color: [180, 170, 150, 255] },
    ]
    for (const face of document.parts[0].mesh.faces) {
      face.materialId = 'mat-wall'
    }
    return document
  }

  it('round-trips a material-cinematic document at v46 with deep isolation', () => {
    const document = withMaterial()
    document.materials![0] = patchMaterialRecordCinematic(
      document.materials![0]!,
      cinematic,
    )
    const manifest = serializeProjectManifest(document)
    expect(manifest.formatVersion).toBe(46)
    expect(manifest.materials?.[0]?.cinematic).toEqual(cinematic)
    expect(manifest.materials?.[0]?.cinematic).not.toBe(
      document.materials![0]!.cinematic,
    )

    const parsed = parseProjectManifest(
      JSON.parse(JSON.stringify(manifest)),
      () => signPixels(),
    )
    expect(parsed.materials?.[0]?.cinematic).toEqual(cinematic)
    expect(parsed.materials?.[0]?.cinematic).not.toBe(
      document.materials![0]!.cinematic,
    )
    expect(serializeProjectManifest(parsed)).toEqual(manifest)
    parsed.materials![0]!.cinematic!.bands = 9
    expect(document.materials![0]!.cinematic!.bands).toBe(6)
    expect(manifest.materials![0]!.cinematic!.bands).toBe(6)

    // Clearing the override downgrades to the exact former minimum version.
    const cleared = patchMaterialRecordCinematic(parsed.materials![0]!, null)
    expect('cinematic' in cleared).toBe(false)
    expect(
      serializeProjectManifest({ ...parsed, materials: [cleared] }).formatVersion,
    ).toBe(serializeProjectManifest(withMaterial()).formatVersion)
  })

  it('keeps legacy materials byte-identical and below v46', () => {
    const legacy = serializeProjectManifest(withMaterial())
    expect(legacy.formatVersion).toBeLessThan(46)
    expect(JSON.stringify(legacy)).not.toContain('cinematic')
    const parsed = parseProjectManifest(
      JSON.parse(JSON.stringify(legacy)),
      () => signPixels(),
    )
    expect(parsed.materials?.[0]?.cinematic).toBeUndefined()
    expect(serializeProjectManifest(parsed)).toEqual(legacy)
  })

  it('composes with the v45 composition bundle and does not change other gates', () => {
    const document = withMaterial()
    document.materials![0] = patchMaterialRecordCinematic(
      document.materials![0]!,
      cinematic,
    )
    document.presentation = { cinematicTone: { exposure: 2 } }
    const manifest = serializeProjectManifest(document)
    expect(manifest.formatVersion).toBe(46)
    expect(manifest.presentation?.cinematicTone).toEqual({ exposure: 2 })
    expect(manifest.materials?.[0]?.cinematic).toEqual(cinematic)

    const parsed = parseProjectManifest(
      JSON.parse(JSON.stringify(manifest)),
      () => signPixels(),
    )
    expect(parsed.presentation?.cinematicTone).toEqual({ exposure: 2 })
    expect(parsed.materials?.[0]?.cinematic).toEqual(cinematic)
  })

  it('rejects injected material cinematic overrides below v46 with the exact path', () => {
    const document = withMaterial()
    document.materials![0] = patchMaterialRecordCinematic(
      document.materials![0]!,
      cinematic,
    )
    const base = JSON.parse(
      JSON.stringify(serializeProjectManifest(document)),
    ) as { formatVersion: number; materials: unknown[] }
    for (const version of [1, 6, 15, 37, 45]) {
      const lowered = JSON.parse(JSON.stringify(base)) as typeof base
      lowered.formatVersion = version
      const issues = validateProjectManifest(lowered)
      expect(
        issues.some(
          (issue) =>
            issue.path === 'materials[0].cinematic' &&
            issue.message.includes('formatVersion 46'),
        ),
      ).toBe(true)
      expect(() =>
        parseProjectManifest(lowered, () => signPixels()),
      ).toThrow(ProjectManifestValidationError)
    }
  })

  it('validates override fields with exact paths at document and manifest level', () => {
    const cases: Array<[unknown, string]> = [
      [{ emissiveBypass: 'yes' }, 'materials[0].cinematic.emissiveBypass'],
      [{ localLightIsolation: 1 }, 'materials[0].cinematic.localLightIsolation'],
      [{ bands: 1 }, 'materials[0].cinematic.bands'],
      [{ bands: 33 }, 'materials[0].cinematic.bands'],
      [{ bands: 2.5 }, 'materials[0].cinematic.bands'],
      [{ strength: -0.1 }, 'materials[0].cinematic.strength'],
      [{ strength: 1.1 }, 'materials[0].cinematic.strength'],
      [42, 'materials[0].cinematic'],
    ]
    for (const [badCinematic, path] of cases) {
      const document = withMaterial()
      document.materials![0] = {
        ...document.materials![0]!,
        cinematic: badCinematic,
      } as unknown as NonNullable<ProjectDocument['materials']>[number]
      expect(validateProjectDocument(document).map((issue) => issue.path)).toContain(path)

      const manifest = serializeProjectManifest(withMaterial()) as unknown as {
        materials: Array<Record<string, unknown>>
      }
      manifest.materials[0]!.cinematic = badCinematic
      expect(validateProjectManifest(manifest).map((issue) => issue.path)).toContain(path)
    }
  })

  it('accepts override boundaries and wires them into shader material options', () => {
    const document = withMaterial()
    document.materials![0] = patchMaterialRecordCinematic(
      document.materials![0]!,
      { bands: 2, strength: 0 },
    )
    expect(validateProjectDocument(document)).toEqual([])
    const manifest = serializeProjectManifest(document)
    expect(manifest.formatVersion).toBe(46)
    expect(parseProjectManifest(JSON.parse(JSON.stringify(manifest)), () => signPixels())
      .materials?.[0]?.cinematic).toEqual({ bands: 2, strength: 0 })

    // Viewport material option consumption: committed override fields
    // reach the per-material shader uniforms, and a cinematic-only edit
    // changes partRenderKey so sync rebuilds the material.
    const part = document.parts[0]!
    const built = createPartObject(part, { document })
    const shader = built.materials.find((m) => 'uniforms' in m) as
      | { uniforms: Record<string, { value: unknown }> }
      | undefined
    expect(shader).toBeDefined()
    expect(shader!.uniforms.uCinematicMatBands.value).toBe(2)
    expect(shader!.uniforms.uCinematicMatStrength.value).toBe(0)
    expect(shader!.uniforms.uCinematicEmissiveBypass.value).toBe(1)
    expect(shader!.uniforms.uCinematicLocalIsolation.value).toBe(0)

    const full = withMaterial()
    full.materials![0] = patchMaterialRecordCinematic(
      full.materials![0]!,
      cinematic,
    )
    expect(partRenderKey(part, full.materials)).not.toBe(
      partRenderKey(part, withMaterial().materials),
    )
    const fullBuilt = createPartObject(part, { document: full })
    const fullShader = fullBuilt.materials.find((m) => 'uniforms' in m) as
      | { uniforms: Record<string, { value: unknown }> }
      | undefined
    expect(fullShader!.uniforms.uCinematicEmissiveBypass.value).toBe(0)
    expect(fullShader!.uniforms.uCinematicLocalIsolation.value).toBe(1)
    expect(fullShader!.uniforms.uCinematicMatBands.value).toBe(6)
    expect(fullShader!.uniforms.uCinematicMatStrength.value).toBe(0.35)
  })

  it('keeps parts with non-default overrides out of shared instance batches', () => {
    const solidPart = (id: string, materialId: string) =>
      createPart({
        id,
        name: id,
        mesh: {
          vertices: [
            { id: `${id}-v0`, position: { x: 0, y: 0, z: 0 } },
            { id: `${id}-v1`, position: { x: 1, y: 0, z: 0 } },
            { id: `${id}-v2`, position: { x: 0, y: 1, z: 0 } },
          ],
          faces: [
            {
              id: `${id}-f0`,
              vertexIds: [`${id}-v0`, `${id}-v1`, `${id}-v2`],
              baseColor: [200, 200, 200, 255],
              textureId: null,
              slot: null,
              uvs: null,
              materialId,
            },
          ],
        },
      })
    const base = createProject({
      parts: [solidPart('p-a', 'm-a'), solidPart('p-b', 'm-b')],
      materials: [
        { id: 'm-a', name: 'A', color: [200, 200, 200, 255] },
        { id: 'm-b', name: 'B', color: [200, 200, 200, 255] },
      ],
    })
    const scene = new DocumentScene()
    scene.sync(base)
    expect(scene.instanceBatchViews()).toHaveLength(1)
    expect(scene.instanceBatchViews()[0]!.instanceCount).toBe(2)

    const overridden: ProjectDocument = {
      ...base,
      materials: [
        patchMaterialRecordCinematic(base.materials![0]!, cinematic),
        base.materials![1]!,
      ],
    }
    scene.sync(overridden)
    expect(scene.instanceBatchViews()).toHaveLength(0)
  })
})
