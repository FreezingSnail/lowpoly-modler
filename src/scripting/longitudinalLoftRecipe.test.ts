import { encode as encodePng } from 'fast-png'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  createProject,
  validateProjectDocument,
  type PartRecord,
  type ProjectDocument,
} from '../editor/document'
import { createPartViewState } from '../editor/editability'
import {
  createLongitudinalLoftRecipeRecord,
  createParametricLoftPart,
  normalizeParametricLoftSpec,
  planLongitudinalLoftRecipeUpdate,
  type ParametricStationInput,
} from '../editor/procedural/parametricLoft'
import { EditorSession } from '../editor/session'
import {
  decodeProjectArchive,
  encodeProjectArchive,
} from '../storage/projectArchive'
import {
  parseProjectManifest,
  serializeProjectManifest,
  validateProjectManifest,
} from '../storage/projectManifest'
import { validateEditBatch } from './editDsl'
import { createLiveEditorApi } from './liveEditorApi'

const LOFT_STATIONS: ParametricStationInput[] = [
  { at: -10, shape: 'superellipse', width: 12, height: 6, exponent: 0.75 },
  { at: 0, shape: 'superellipse', width: 18, height: 8, exponent: 0.75 },
  { at: 10, shape: 'superellipse', width: 8, height: 4, exponent: 0.75 },
]

const LOFT_INPUT = {
  profileMode: 'parametric' as const,
  axis: 'z' as const,
  segments: 12,
  interpolation: 'catmull-rom' as const,
  subdivisions: 2,
  smoothShading: true,
  stations: LOFT_STATIONS,
}

function batch(baseRevision: number, commands: unknown[]) {
  return { dslVersion: 1, baseRevision, commands }
}

function setup(document: ProjectDocument) {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({
    session,
    getPartViewState: () => createPartViewState({}),
  })
  return { session, api }
}

function findPart(document: ProjectDocument, id: string): PartRecord {
  const part = document.parts.find((candidate) => candidate.id === id)
  if (part === undefined) throw new Error(`missing part ${id}`)
  return part
}

function docWithRecipe(): ProjectDocument {
  const spec = normalizeParametricLoftSpec({
    stations: LOFT_STATIONS,
    segments: 12,
    axis: 'z',
    interpolation: 'catmull-rom',
    subdivisions: 2,
    smoothShading: true,
  })
  const built = createParametricLoftPart({
    id: 'hull',
    name: 'Hull',
    position: { x: 2, y: 1, z: 0 },
    rotation: { x: 0, y: 0, z: 0, w: 1 },
    scale: { x: 1, y: 1, z: 1 },
    stations: LOFT_STATIONS,
    segments: 12,
    axis: 'z',
    interpolation: 'catmull-rom',
    subdivisions: 2,
    smoothShading: true,
  })
  if (!built.ok) throw new Error(JSON.stringify(built.issues))
  return createProject({
    id: 'project-loft-recipe',
    name: 'Loft Recipe',
    parts: [built.part],
    recipes: [createLongitudinalLoftRecipeRecord(built.part, spec)],
  })
}

function createLoft(
  api: ReturnType<typeof createLiveEditorApi>,
  baseRevision: number,
) {
  return api.execute(
    batch(baseRevision, [
      {
        type: 'loft-profile',
        partId: 'hull',
        position: { x: 2, y: 1, z: 0 },
        rotation: { x: 0, y: 0.38268343, z: 0, w: 0.92387953 },
        scale: { x: 1.25, y: 1, z: 1.5 },
        name: 'Hull Loft',
        recipe: true,
        ...LOFT_INPUT,
      },
    ]),
  )
}

class TestImageData {
  readonly data: Uint8ClampedArray
  readonly width: number
  readonly height: number
  constructor(
    data: Uint8ClampedArray | Uint8Array | number[],
    width: number,
    height: number,
  ) {
    this.data = data instanceof Uint8ClampedArray ? data : new Uint8ClampedArray(data)
    this.width = width
    this.height = height
  }
}

class TestCanvasContext {
  private image: TestImageData | null = null
  translate(): void {}
  scale(): void {}
  putImageData(image: TestImageData): void {
    this.image = image
  }
  encode(): Uint8Array {
    if (!this.image) throw new Error('no image')
    return encodePng({
      width: this.image.width,
      height: this.image.height,
      data: this.image.data,
      channels: 4,
      depth: 8,
    })
  }
}

class TestCanvas {
  width = 1
  height = 1
  private readonly context = new TestCanvasContext()
  getContext(): TestCanvasContext {
    return this.context
  }
  toBlob(callback: (blob: Blob | null) => void, _type?: string, _quality?: number): void {
    const bytes = this.context.encode()
    const copy = new Uint8Array(bytes.length)
    copy.set(bytes)
    callback(new Blob([copy], { type: 'image/png' }))
  }
}

class TestFileReader {
  result: ArrayBuffer | null = null
  onloadend: (() => void) | null = null
  readAsArrayBuffer(blob: Blob): void {
    void blob.arrayBuffer().then((buffer) => {
      this.result = buffer
      this.onloadend?.()
    })
  }
}

beforeAll(() => {
  vi.stubGlobal('document', {
    createElement: (tag: string) => {
      if (tag !== 'canvas') throw new Error(`unexpected ${tag}`)
      return new TestCanvas()
    },
  })
  vi.stubGlobal('ImageData', TestImageData)
  vi.stubGlobal('FileReader', TestFileReader)
})
afterAll(() => {
  vi.unstubAllGlobals()
})

describe('longitudinal loft recipe DSL', () => {
  it('creates, reopens with editable parameters, changes bow width, verifies paint and keys, then detaches', async () => {
    const { session, api } = setup(createProject())
    const created = createLoft(api, 0)
    expect(created.ok).toBe(true)
    if (!created.ok) return
    const hull = findPart(session.document, 'hull')
    expect(session.document.recipes).toHaveLength(1)
    expect(session.document.recipes?.[0]).toMatchObject({
      kind: 'longitudinal-loft',
      version: 1,
      partId: 'hull',
    })
    const faceId = hull.mesh.faces[5].id
    expect(
      api.execute(batch(created.revision, [{ type: 'make-face-paintable', faceId }]))
        .ok,
    ).toBe(true)
    const clip = api.execute(
      batch(created.revision + 1, [
        { type: 'create-clip', clipId: 'clip-hull', name: 'Hull Surge' },
        {
          type: 'set-key',
          clipId: 'clip-hull',
          nodeId: 'hull',
          frame: 0,
          position: { x: 2, y: 1, z: 0 },
          rotation: { x: 0, y: 0, z: 0, w: 1 },
        },
        {
          type: 'set-key',
          clipId: 'clip-hull',
          nodeId: 'hull',
          frame: 24,
          position: { x: 4, y: 2, z: 0 },
          rotation: { x: 0, y: 0, z: 0, w: 1 },
        },
      ]),
    )
    expect(clip.ok).toBe(true)
    if (!clip.ok) return

    const reopened = decodeProjectArchive(encodeProjectArchive(session.document))
    expect(reopened.recipes).toHaveLength(1)
    expect(reopened.recipes?.[0]).toEqual(session.document.recipes?.[0])
    const reopenedPart = findPart(reopened, 'hull')
    expect(reopenedPart.mesh.faces[5].textureId).not.toBeNull()
    const beforeMesh = reopenedPart.mesh
    const beforeTransform = {
      position: reopenedPart.position,
      rotation: reopenedPart.rotation,
      scale: reopenedPart.scale,
      pivot: reopenedPart.pivot,
      name: reopenedPart.name,
    }
    const beforePainted = reopenedPart.mesh.faces.map((face) => ({
      id: face.id,
      textureId: face.textureId,
      slot: face.slot,
      uvs: face.uvs,
    }))
    const beforeRecipe = reopened.recipes?.[0]
    if (beforeRecipe?.kind !== 'longitudinal-loft') return

    const stations = beforeRecipe.params.stations.map((station) =>
      station.at === 0 ? { ...station, width: 26 } : station,
    )
    const second = setup(reopened)
    const update = second.api.execute(
      batch(0, [
        {
          type: 'update-longitudinal-loft',
          partId: 'hull',
          stations,
        },
      ]),
    )
    expect(update.ok).toBe(true)
    if (!update.ok) return
    const updated = findPart(second.session.document, 'hull')
    expect(updated.id).toBe('hull')
    expect(updated.name).toBe(beforeTransform.name)
    expect(updated.position).toEqual(beforeTransform.position)
    expect(updated.rotation).toEqual(beforeTransform.rotation)
    expect(updated.scale).toEqual(beforeTransform.scale)
    expect(updated.pivot).toEqual(beforeTransform.pivot)
    expect(updated.mesh.vertices.map((v) => v.id)).toEqual(
      beforeMesh.vertices.map((v) => v.id),
    )
    expect(updated.mesh.faces.map((f) => f.id)).toEqual(
      beforeMesh.faces.map((f) => f.id),
    )
    expect(
      updated.mesh.faces.map((face) => ({
        id: face.id,
        textureId: face.textureId,
        slot: face.slot,
        uvs: face.uvs,
      })),
    ).toEqual(beforePainted)
    expect(second.session.document.clips).toEqual(reopened.clips)
    const updatedRecipe = second.session.document.recipes?.[0]
    expect(updatedRecipe).toMatchObject({
      kind: 'longitudinal-loft',
      partId: 'hull',
    })
    if (updatedRecipe?.kind !== 'longitudinal-loft') return
    expect(updatedRecipe.params.stations[1].width).toBe(26)
    expect(updatedRecipe.signature).not.toBe(beforeRecipe.signature)
    const widthBefore =
      Math.max(...beforeMesh.vertices.map((v) => v.position.x)) -
      Math.min(...beforeMesh.vertices.map((v) => v.position.x))
    const widthAfter =
      Math.max(...updated.mesh.vertices.map((v) => v.position.x)) -
      Math.min(...updated.mesh.vertices.map((v) => v.position.x))
    expect(widthAfter).toBeGreaterThan(widthBefore)
    const inspected = second.api.inspect().parts.find((node) => node.id === 'hull')
    expect(inspected?.recipe).toMatchObject({
      kind: 'longitudinal-loft',
      version: 1,
      partId: 'hull',
      stale: false,
    })

    expect(second.session.undo()).toBe(true)
    expect(findPart(second.session.document, 'hull').mesh).toEqual(beforeMesh)
    expect(second.session.document.recipes?.[0]?.signature).toBe(
      beforeRecipe.signature,
    )
    expect(second.session.document.clips).toEqual(reopened.clips)
    expect(second.session.redo()).toBe(true)
    expect(findPart(second.session.document, 'hull').mesh).toEqual(updated.mesh)
    expect(second.session.document.recipes?.[0]?.signature).toBe(
      updatedRecipe.signature,
    )

    // Detach keeps the resolved editable mesh, paint and animation bindings.
    const detach = second.api.execute(
      batch(second.session.revision, [
        { type: 'bake-recipe', partId: 'hull' },
      ]),
    )
    expect(detach.ok).toBe(true)
    if (!detach.ok) return
    expect(second.session.document.recipes).toEqual([])
    expect(findPart(second.session.document, 'hull').mesh).toEqual(updated.mesh)
    expect(second.session.document.clips).toEqual(reopened.clips)
    expect(
      second.api.inspect().parts.find((node) => node.id === 'hull')?.recipe,
    ).toBeUndefined()
    expect(second.session.undo()).toBe(true)
    expect(second.session.document.recipes).toHaveLength(1)
    expect(findPart(second.session.document, 'hull').mesh).toEqual(updated.mesh)
    expect(second.session.redo()).toBe(true)
    expect(second.session.document.recipes).toEqual([])
    expect(findPart(second.session.document, 'hull').mesh).toEqual(updated.mesh)
  })

  it('rejects manual edits with recipe-stale and leaves document and revision untouched', () => {
    const { session, api } = setup(createProject())
    const created = createLoft(api, 0)
    expect(created.ok).toBe(true)
    if (!created.ok) return
    const hull = findPart(session.document, 'hull')
    const moved = api.execute(
      batch(created.revision, [
        {
          type: 'move-vertices',
          partId: 'hull',
          vertexIds: [hull.mesh.vertices[0].id],
          delta: { x: 0, y: 0.5, z: 0 },
        },
      ]),
    )
    expect(moved.ok).toBe(true)
    if (!moved.ok) return
    const before = session.document
    const failed = api.execute(
      batch(moved.revision, [
        {
          type: 'update-longitudinal-loft',
          partId: 'hull',
          smoothShading: false,
        },
      ]),
    )
    expect(failed.ok).toBe(false)
    if (failed.ok) return
    expect(failed.issues[0]).toMatchObject({
      code: 'recipe-stale',
      field: 'partId',
    })
    expect(failed.issues[0].message).toMatch(/bake-recipe/u)
    expect(session.document).toBe(before)
    expect(session.revision).toBe(moved.revision)
  })

  it('rejects unsupported topology changes, invalid station order and malformed recipe flags', () => {
    const { session, api } = setup(createProject())
    const created = createLoft(api, 0)
    expect(created.ok).toBe(true)
    if (!created.ok) return
    const before = session.document
    const topology = api.execute(
      batch(created.revision, [
        {
          type: 'update-longitudinal-loft',
          partId: 'hull',
          segments: 16,
        },
      ]),
    )
    expect(topology.ok).toBe(false)
    if (topology.ok) return
    expect(topology.issues[0]).toMatchObject({
      code: 'invalid-recipe-update',
      field: 'segments',
    })
    expect(topology.issues[0].message).toMatch(/bake-recipe/u)
    expect(session.document).toBe(before)
    expect(session.revision).toBe(created.revision)

    const descriptor = LOFT_INPUT
    const unordered = validateEditBatch(
      batch(created.revision, [
        {
          type: 'update-longitudinal-loft',
          partId: 'hull',
          stations: [
            { at: 10, width: 18, height: 8 },
            { at: 0, width: 12, height: 6 },
            { at: 20, width: 8, height: 4 },
          ],
        },
      ]),
    )
    expect(unordered).toEqual([
      expect.objectContaining({
        code: 'invalid-recipe-update',
        field: 'stations[1].at',
      }),
    ])
    expect(
      validateEditBatch(
        batch(created.revision, [
          { type: 'update-longitudinal-loft', partId: 'hull' },
        ]),
      ),
    ).toEqual([expect.objectContaining({ code: 'invalid-recipe-update' })])
    expect(
      validateEditBatch(
        batch(created.revision, [
          {
            type: 'loft-profile',
            position: { x: 0, y: 0, z: 0 },
            ...descriptor,
            recipe: 'yes',
          },
        ]),
      ),
    ).toEqual([expect.objectContaining({ code: 'invalid-recipe', field: 'recipe' })])
    expect(
      validateEditBatch(
        batch(created.revision, [
          {
            type: 'loft-profile',
            position: { x: 0, y: 0, z: 0 },
            stations: [
              {
                z: 0,
                points: [
                  { x: -1, y: -1 },
                  { x: 1, y: -1 },
                  { x: 1, y: 1 },
                  { x: -1, y: 1 },
                ],
              },
              {
                z: 2,
                points: [
                  { x: -0.5, y: -0.5 },
                  { x: 0.5, y: -0.5 },
                  { x: 0.5, y: 0.5 },
                  { x: -0.5, y: 0.5 },
                ],
              },
            ],
            recipe: true,
          },
        ]),
      ),
    ).toEqual([
      expect.objectContaining({ code: 'unknown-field', field: 'recipe' }),
    ])
  })
})

describe('longitudinal loft recipe persistence', () => {
  it('writes formatVersion 24 only when recipes are present', () => {
    const legacy = createProject({
      parts: [docWithRecipe().parts[0]],
      recipes: [],
    })
    const legacyManifest = serializeProjectManifest(legacy)
    expect(legacyManifest.formatVersion).toBeLessThan(24)
    expect('recipes' in legacyManifest).toBe(false)

    const manifest = serializeProjectManifest(docWithRecipe())
    expect(manifest.formatVersion).toBe(24)
    expect(manifest.recipes).toHaveLength(1)
    expect(manifest.recipes?.[0]).toMatchObject({
      kind: 'longitudinal-loft',
      version: 1,
      partId: 'hull',
    })
  })

  it('keeps old archives readable and round-trips loft recipes with stale signatures loadable', () => {
    const legacyDocument = createProject({ parts: [] })
    const legacyManifest = serializeProjectManifest(legacyDocument)
    expect(legacyManifest.formatVersion).toBeLessThan(24)
    const legacyReopened = decodeProjectArchive(encodeProjectArchive(legacyDocument))
    expect(legacyReopened.recipes).toBeUndefined()
    expect(legacyReopened.parts).toEqual([])

    const document = docWithRecipe()
    const decoded = decodeProjectArchive(encodeProjectArchive(document))
    expect(decoded.recipes).toEqual(document.recipes)

    const part = findPart(document, 'hull')
    const stale: ProjectDocument = {
      ...document,
      parts: [
        {
          ...part,
          mesh: {
            ...part.mesh,
            vertices: part.mesh.vertices.map((vertex, index) =>
              index === 0
                ? {
                    ...vertex,
                    position: { ...vertex.position, x: vertex.position.x + 0.25 },
                  }
                : vertex,
            ),
          },
        },
      ],
    }
    expect(validateProjectDocument(stale)).toEqual([])
    const staleDecoded = decodeProjectArchive(encodeProjectArchive(stale))
    expect(staleDecoded.recipes?.[0]?.signature).toBe(
      document.recipes?.[0]?.signature,
    )
    const update = planLongitudinalLoftRecipeUpdate(
      staleDecoded,
      'hull',
      { smoothShading: false },
      [],
    )
    expect(update.ok).toBe(false)
    if (!update.ok) {
      expect(update.code).toBe('recipe-stale')
      expect(update.message).toMatch(/bake-recipe/u)
    }
  })

  it('rejects malformed loft recipes, duplicate ownership and recipes below formatVersion 24', () => {
    const manifest = serializeProjectManifest(docWithRecipe())
    const malformed = structuredClone(manifest) as unknown as {
      recipes: Array<{
        params: { stations: Array<{ at: number; width: unknown }> }
        ownership: { vertexIds: string[] }
      }>
    }
    malformed.recipes[0].params.stations[1].at = malformed.recipes[0].params.stations[0].at
    const stationIssues = validateProjectManifest(malformed)
    expect(stationIssues).toContainEqual(
      expect.objectContaining({
        path: expect.stringContaining('params.stations[1].at'),
      }),
    )

    const badWidth = structuredClone(manifest) as unknown as {
      recipes: Array<{ params: { stations: Array<{ width: unknown }> } }>
    }
    badWidth.recipes[0].params.stations[0].width = 'wide'
    expect(validateProjectManifest(badWidth).length).toBeGreaterThan(0)

    const duplicateOwned = structuredClone(manifest) as unknown as {
      recipes: Array<{ ownership: { vertexIds: string[] } }>
    }
    duplicateOwned.recipes[0].ownership.vertexIds[1] =
      duplicateOwned.recipes[0].ownership.vertexIds[0]
    expect(validateProjectManifest(duplicateOwned)).toContainEqual(
      expect.objectContaining({
        path: expect.stringContaining('ownership.vertexIds[1]'),
        message: expect.stringContaining('duplicate owned id'),
      }),
    )

    const duplicateRecipe = structuredClone(manifest) as unknown as {
      recipes: Array<Record<string, unknown>>
    }
    duplicateRecipe.recipes.push(structuredClone(duplicateRecipe.recipes[0]))
    expect(validateProjectManifest(duplicateRecipe)).toContainEqual(
      expect.objectContaining({
        path: 'recipes[1].partId',
        message: expect.stringContaining('duplicate recipe for part'),
      }),
    )
    expect(
      () => parseProjectManifest(malformed, () => new Uint8Array()),
    ).toThrow(/Invalid project manifest/u)

    const downgraded = structuredClone(manifest) as unknown as {
      formatVersion: number
    }
    downgraded.formatVersion = 23
    expect(validateProjectManifest(downgraded)).toContainEqual(
      expect.objectContaining({ path: 'recipes' }),
    )
  })
})
