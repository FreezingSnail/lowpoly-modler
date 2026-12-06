import { describe, expect, it, vi } from 'vitest'
import {
  ProjectDocumentValidationError,
  createGroup,
  createPart,
  createProject,
  validateProjectDocument,
  type ProjectDocument,
  type ValidationIssue,
} from '../editor/document'
import {
  PROJECT_FORMAT,
  ProjectManifestValidationError,
  parseProjectManifest,
  serializeProjectManifest,
  validateProjectManifest,
  type ProjectManifest,
} from './projectManifest'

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
    unknownVersion.formatVersion = 3 as unknown as ProjectManifest['formatVersion']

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
