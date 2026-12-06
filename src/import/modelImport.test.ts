import { describe, expect, it } from 'vitest'
import {
  createPart,
  createProject,
  type ProjectDocument,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import type { GltfImportFile } from './gltfImport'
import {
  appendImportedModel,
  canApplyImportedModel,
  importedSelection,
  importModelFiles,
  mergeCompanionSelection,
  missingResourcesFromErrors,
  type ImportedModel,
} from './modelImport'

function base64(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) {
    binary += String.fromCharCode(byte)
  }
  return btoa(binary)
}

function triangleBytes(): Uint8Array {
  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0])
  const indices = new Uint16Array([0, 1, 2])
  const positionBytes = new Uint8Array(
    positions.buffer,
    positions.byteOffset,
    positions.byteLength,
  )
  const indexBytes = new Uint8Array(
    indices.buffer,
    indices.byteOffset,
    indices.byteLength,
  )
  const bytes = new Uint8Array(
    positionBytes.byteLength + indexBytes.byteLength,
  )
  bytes.set(positionBytes)
  bytes.set(indexBytes, positionBytes.byteLength)
  return bytes
}

function triangleJson(bufferUri: string): Record<string, unknown> {
  return {
    asset: { version: '2.0', generator: 'lowpoly-modler test' },
    scene: 0,
    scenes: [{ name: 'Scene', nodes: [0] }],
    nodes: [{ name: 'Triangle', mesh: 0 }],
    meshes: [
      {
        name: 'Triangle mesh',
        primitives: [
          {
            attributes: { POSITION: 0 },
            indices: 1,
            material: 0,
          },
        ],
      },
    ],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: 3,
        type: 'VEC3',
        min: [0, 0, 0],
        max: [1, 1, 0],
      },
      { bufferView: 1, componentType: 5123, count: 3, type: 'SCALAR' },
    ],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 36 },
      { buffer: 0, byteOffset: 36, byteLength: 6 },
    ],
    buffers: [{ byteLength: 42, uri: bufferUri }],
    materials: [
      {
        name: 'Body',
        pbrMetallicRoughness: { baseColorFactor: [0.5, 0.25, 0.125, 1] },
      },
    ],
  }
}

function gltfFile(name: string, json: Record<string, unknown>): GltfImportFile {
  const bytes = new TextEncoder().encode(JSON.stringify(json))
  return {
    name,
    size: bytes.byteLength,
    type: 'model/gltf+json',
    arrayBuffer: async () => {
      const buffer = new ArrayBuffer(bytes.byteLength)
      new Uint8Array(buffer).set(bytes)
      return buffer
    },
  }
}

function selfContainedFile(name: string): GltfImportFile {
  const uri = `data:application/octet-stream;base64,${base64(triangleBytes())}`
  return gltfFile(name, triangleJson(uri))
}

function paintedProject(): ProjectDocument {
  const part = createPart({
    id: 'part-painted',
    name: 'Painted panel',
    mesh: {
      vertices: [
        { id: 'v0', position: { x: 0, y: 0, z: 0 } },
        { id: 'v1', position: { x: 1, y: 0, z: 0 } },
        { id: 'v2', position: { x: 0, y: 1, z: 0 } },
      ],
      faces: [
        {
          id: 'face-painted',
          vertexIds: ['v0', 'v1', 'v2'],
          baseColor: [255, 255, 255, 255],
          textureId: 'texture-painted',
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
    id: 'project-painted',
    name: 'Painted project',
    parts: [part],
    textures: [
      {
        id: 'texture-painted',
        ownerPartId: part.id,
        width: 2,
        height: 2,
        pixels: new Uint8Array(16).fill(255),
      },
    ],
  })
}

async function importFixture(prefix: string): Promise<ImportedModel> {
  const result = await importModelFiles(
    [selfContainedFile(`${prefix}.gltf`)],
    { idPrefix: prefix },
  )
  expect(result.ok).toBe(true)
  if (!result.ok) {
    throw new Error(result.errors.map((error) => error.message).join(' '))
  }
  return result.model
}

describe('importModelFiles', () => {
  it('converts a local glTF into fresh editable parts and a root group', async () => {
    const model = await importFixture('import-one')

    expect(model.rootGroupId).toBe('import-one-root')
    expect(model.groups[0].id).toBe(model.rootGroupId)
    expect(model.parts).toHaveLength(1)
    expect(model.parts[0].id.startsWith('import-one-')).toBe(true)
    expect(model.parts[0].mesh.faces).toHaveLength(1)
    expect(model.sceneStats.faceCount).toBe(1)
    expect(model.materialStats.solidFaceCount).toBe(1)
  })

  it('names missing companion files without mutating a project', async () => {
    const json = triangleJson('chair.bin')
    const result = await importModelFiles(
      [gltfFile('chair.gltf', json)],
      { idPrefix: 'missing' },
    )

    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.missingResources).toEqual(['chair.bin'])
    expect(result.errors.some((error) => error.code === 'missing-resource')).toBe(
      true,
    )
  })

  it('keeps a second import independent with its own ids', async () => {
    const first = await importFixture('first')
    const second = await importFixture('second')

    expect(first.rootGroupId).not.toBe(second.rootGroupId)
    expect(first.parts[0].id).not.toBe(second.parts[0].id)
    expect(
      first.parts[0].mesh.faces[0].id,
    ).not.toBe(second.parts[0].mesh.faces[0].id)
  })
})

describe('appendImportedModel', () => {
  it('imports into an empty project as one undoable edit', async () => {
    const model = await importFixture('empty')
    const start = createProject({ name: 'Empty project' })
    const session = new EditorSession(start)

    const applied = session.apply((current) =>
      appendImportedModel(current, model),
    )

    expect(applied).toBe(true)
    expect(session.document.groups).toHaveLength(model.groups.length)
    expect(session.document.parts).toHaveLength(1)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
  })

  it('preserves existing paint and removes only the last import on undo', async () => {
    const start = paintedProject()
    const first = await importFixture('first-painted')
    const second = await importFixture('second-painted')
    const session = new EditorSession(start)

    session.apply((current) => appendImportedModel(current, first))
    session.apply((current) => appendImportedModel(current, second))

    expect(session.document.parts).toHaveLength(3)
    expect(session.document.textures).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'texture-painted' }),
      ]),
    )

    expect(session.undo()).toBe(true)
    expect(session.document.parts.map((part) => part.id)).toEqual([
      'part-painted',
      first.parts[0].id,
    ])
    expect(session.document.parts.some((part) => part.id === second.parts[0].id)).toBe(
      false,
    )

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.document.textures[0]).toBe(start.textures[0])
  })
})

describe('missingResourcesFromErrors', () => {
  it('deduplicates companion names in source order', () => {
    expect(
      missingResourcesFromErrors([
        { code: 'missing-resource', message: 'a', resource: 'body.bin' },
        { code: 'missing-resource', message: 'b', resource: 'paint.png' },
        { code: 'missing-resource', message: 'c', resource: 'body.bin' },
        { code: 'invalid-resource', message: 'd', resource: 'ignored.png' },
      ]),
    ).toEqual(['body.bin', 'paint.png'])
  })
})

describe('mergeCompanionSelection', () => {
  const main = selfContainedFile('chair.gltf')
  const bin = gltfFile('chair.bin', {})
  const otherBin = gltfFile('chair.bin', { version: 2 })
  const image = gltfFile('paint.png', {})

  it('adds missing companions beside the retained main file', () => {
    expect(
      mergeCompanionSelection([main, bin], [otherBin, image]).map(
        (file) => file.name,
      ),
    ).toEqual(['chair.gltf', 'chair.bin', 'paint.png'])
  })

  it('replaces the retained selection when a new main model is chosen', () => {
    const next = selfContainedFile('sofa.gltf')
    expect(
      mergeCompanionSelection([main, bin], [next, image]).map(
        (file) => file.name,
      ),
    ).toEqual(['sofa.gltf', 'paint.png'])
  })
})

describe('importedSelection', () => {
  it('selects the first part with editable geometry', async () => {
    const model = await importFixture('selection')
    expect(importedSelection(model)).toEqual({
      partId: model.parts[0].id,
      groupId: null,
    })
  })
})

describe('canApplyImportedModel', () => {
  const document = createProject()

  it('accepts an idle, current request on the same document snapshot', () => {
    expect(
      canApplyImportedModel({
        requestId: 4,
        latestRequestId: 4,
        startRevision: 2,
        currentRevision: 2,
        startDocument: document,
        currentDocument: document,
        isEditing: false,
      }),
    ).toBe(true)
  })

  it('rejects superseded, replaced, or editing sessions', () => {
    const base = {
      requestId: 4,
      latestRequestId: 4,
      startRevision: 2,
      currentRevision: 2,
      startDocument: document,
      currentDocument: document,
      isEditing: false,
    }

    expect(
      canApplyImportedModel({ ...base, latestRequestId: 5 }),
    ).toBe(false)
    expect(canApplyImportedModel({ ...base, currentRevision: 3 })).toBe(false)
    expect(
      canApplyImportedModel({
        ...base,
        currentDocument: createProject(),
      }),
    ).toBe(false)
    expect(canApplyImportedModel({ ...base, isEditing: true })).toBe(false)
  })
})
