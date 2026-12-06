import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { EditorSession } from '../editor/session'
import {
  decodeProjectArchive,
  encodeProjectArchive,
} from '../storage/projectArchive'
import fixtureDataUrl from './fixtures/self-contained.glb?inline'
import { importModelFiles } from './modelImport'

function fixtureFile(): File {
  const encoded = fixtureDataUrl.slice(fixtureDataUrl.indexOf(',') + 1)
  const binary = atob(encoded)
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0))
  return new File([bytes], 'self-contained.glb', {
    type: 'model/gltf-binary',
  })
}

beforeAll(() => {
  // GLTFLoader's image path reads `self`; Node has no browser globals.
  vi.stubGlobal('self', globalThis)
  vi.stubGlobal(
    'createImageBitmap',
    async () => ({ width: 2, height: 2, close: () => {} }),
  )
})

afterAll(() => {
  vi.unstubAllGlobals()
})

describe('project-owned self-contained GLB fixture', () => {
  it('imports hierarchy, transform and embedded texture as editable data', async () => {
    const result = await importModelFiles([fixtureFile()], {
      idPrefix: 'fixture-import',
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return

    const { model } = result
    expect(model.groups.map((group) => group.name)).toEqual([
      'Self_Contained',
      'Fixture_Root',
    ])
    expect(model.parts.map((part) => part.name)).toEqual(['Fixture_Quad'])
    expect(model.parts[0].parentGroupId).toBe(model.groups[1].id)
    expect(model.groups[1].position).toEqual({ x: 1.5, y: 0, z: 0.25 })

    const bounds = model.parts[0].mesh.vertices.map((vertex) => vertex.position)
    expect(bounds).toEqual(
      expect.arrayContaining([
        { x: -0.5, y: 0, z: 0 },
        { x: 0.5, y: 1, z: 0 },
      ]),
    )

    expect(model.textures).toHaveLength(1)
    expect(model.textures[0]).toMatchObject({
      width: 2,
      height: 2,
      kind: 'imported',
      source: {
        name: 'fixture-paint.png',
        mimeType: 'image/png',
        width: 2,
        height: 2,
        wrap: 'clamp',
      },
    })
    expect([...model.textures[0].pixels.slice(0, 16)]).toEqual([
      255, 0, 0, 255,
      0, 255, 0, 255,
      0, 0, 255, 255,
      255, 255, 255, 255,
    ])

    const mapped = model.parts[0].mesh.faces.filter(
      (face) => face.textureId !== null,
    )
    expect(mapped).toHaveLength(2)
    expect(mapped.every((face) => face.baseColor.join(',') === '255,255,255,255')).toBe(
      true,
    )
    expect(mapped.map((face) => face.uvs)).toEqual([
      [
        { u: 0, v: 0 },
        { u: 1, v: 0 },
        { u: 1, v: 1 },
      ],
      [
        { u: 0, v: 0 },
        { u: 1, v: 1 },
        { u: 0, v: 1 },
      ],
    ])
    expect(
      mapped.every((face) => face.uvs?.length === face.vertexIds.length),
    ).toBe(true)
  })

  it('round-trips through a .lowpoly archive without the GLB source', async () => {
    const imported = await importModelFiles([fixtureFile()], {
      idPrefix: 'fixture-archive',
    })
    expect(imported.ok).toBe(true)
    if (!imported.ok) return

    const session = new EditorSession(
      (await import('../editor/document')).createProject({ name: 'Fixture' }),
    )
    const { appendImportedModel } = await import('./modelImport')
    expect(session.apply((current) => appendImportedModel(current, imported.model))).toBe(
      true,
    )

    const bytes = encodeProjectArchive(session.document)
    const reopened = decodeProjectArchive(bytes)

    expect(reopened.groups).toEqual(session.document.groups)
    expect(reopened.parts).toEqual(session.document.parts)
    expect(reopened.textures).toHaveLength(1)
    expect(reopened.textures[0].kind).toBe('imported')
    expect(reopened.textures[0].pixels).toEqual(
      session.document.textures[0].pixels,
    )
    expect(reopened.parts[0].mesh.faces[0].uvs).toEqual(
      session.document.parts[0].mesh.faces.map((face) => face.uvs)[0],
    )
  })
})
