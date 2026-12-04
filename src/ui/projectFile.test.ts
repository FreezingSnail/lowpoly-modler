import { describe, expect, it } from 'vitest'
import {
  createPart,
  createProject,
  type ProjectDocument,
} from '../editor/document'
import { ProjectArchiveError } from '../storage/projectArchive'
import {
  encodeProjectFile,
  openProjectFile,
  projectFileName,
} from './projectFile'

function createFixture(): ProjectDocument {
  const pixels = new Uint8Array([
    255, 0, 0, 255,
    0, 255, 0, 64,
    0, 0, 255, 128,
    12, 34, 56, 255,
  ])
  const part = createPart({
    id: 'part-crate',
    name: 'Crate',
    mesh: {
      vertices: [
        { id: 'v0', position: { x: 0, y: 0, z: 0 } },
        { id: 'v1', position: { x: 1, y: 0, z: 0 } },
        { id: 'v2', position: { x: 0, y: 1, z: 0 } },
      ],
      faces: [
        {
          id: 'face-front',
          vertexIds: ['v0', 'v1', 'v2'],
          baseColor: [200, 180, 150, 255],
          textureId: 'texture-crate',
          slot: 0,
          uvs: [
            { u: 0, v: 0 },
            { u: 1, v: 0 },
            { u: 0, v: 1 },
          ],
        },
      ],
    },
  })

  return createProject({
    id: 'project-crate',
    name: 'Crate project',
    parts: [part],
    textures: [
      {
        id: 'texture-crate',
        ownerPartId: part.id,
        width: 2,
        height: 2,
        pixels,
      },
    ],
  })
}

describe('projectFileName', () => {
  it('keeps a readable name and adds the archive extension', () => {
    expect(projectFileName('Storefront')).toBe('Storefront.lowpoly')
  })

  it('removes path and reserved characters', () => {
    expect(projectFileName('  ../my:project?"<>|  ')).toBe(
      '-my-project-.lowpoly',
    )
  })

  it('falls back when the name is empty', () => {
    expect(projectFileName('   ')).toBe('project.lowpoly')
    expect(projectFileName('...')).toBe('project.lowpoly')
  })
})

describe('encodeProjectFile', () => {
  it('returns the archive bytes under the project filename', () => {
    const encoded = encodeProjectFile(createFixture())

    expect(encoded.filename).toBe('Crate project.lowpoly')
    expect(encoded.bytes).toBeInstanceOf(Uint8Array)
    expect(encoded.bytes.length).toBeGreaterThan(0)
  })
})

describe('openProjectFile', () => {
  it('fully decodes a picked archive', async () => {
    const source = createFixture()
    const encoded = encodeProjectFile(source)
    const payload = encoded.bytes.slice()
    const opened = await openProjectFile(
      new File([payload.buffer], encoded.filename),
    )

    expect(opened.filename).toBe('Crate project.lowpoly')
    expect(opened.document.id).toBe(source.id)
    expect(opened.document.parts[0].id).toBe('part-crate')
    expect([...opened.document.textures[0].pixels]).toEqual([
      ...source.textures[0].pixels,
    ])
  })

  it('rejects an invalid archive before the caller can replace the session', async () => {
    await expect(
      openProjectFile(new File([new Uint8Array([1, 2, 3])], 'broken.lowpoly')),
    ).rejects.toMatchObject({
      name: 'ProjectArchiveError',
      code: 'invalid-archive',
    })
  })

  it('surfaces codec validation errors', async () => {
    const error = await openProjectFile(
      new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], 'empty.lowpoly'),
    ).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(ProjectArchiveError)
    expect((error as ProjectArchiveError).message.length).toBeGreaterThan(0)
  })
})
