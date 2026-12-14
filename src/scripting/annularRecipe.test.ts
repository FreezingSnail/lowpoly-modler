import { encode as encodePng } from 'fast-png'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  createProject,
  validateProjectDocument,
  type PartRecord,
  type ProjectDocument,
} from '../editor/document'
import { createPartViewState } from '../editor/editability'
import { createAnnularSectorPart, normalizeAnnularSectorSpec } from '../editor/procedural/annularSector'
import {
  annularMeshSignature,
  createAnnularRecipeRecord,
  planAnnularRecipeBake,
  planAnnularRecipeUpdate,
} from '../editor/procedural/annularRecipe'
import { EditorSession } from '../editor/session'
import { exportProjectGlb } from '../export/exportGlb'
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

const RING_PARAMS = {
  innerRadius: 2,
  outerRadius: 4,
  height: 1,
  spanDegrees: 360,
  segments: 16,
} as const

function ringPart(id = 'ring'): PartRecord {
  const built = createAnnularSectorPart({
    id,
    name: 'Ring',
    position: { x: 3, y: 1, z: -2 },
    rotation: { x: 0, y: 0.38268343, z: 0, w: 0.92387953 },
    scale: { x: 1.5, y: 1, z: 2 },
    ...RING_PARAMS,
  })
  if (!built.ok) throw new Error(JSON.stringify(built.issues))
  return built.part
}

function docWithRecipe(): ProjectDocument {
  const part = ringPart()
  const spec = normalizeAnnularSectorSpec(RING_PARAMS)
  return createProject({
    id: 'project-recipe',
    name: 'Recipe',
    parts: [part],
    recipes: [createAnnularRecipeRecord(part, spec)],
  })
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

function createParametricRing(
  api: ReturnType<typeof createLiveEditorApi>,
  baseRevision: number,
) {
  return api.execute(
    batch(baseRevision, [
      {
        type: 'create-shape',
        shape: 'annular-sector',
        partId: 'ring',
        position: { x: 3, y: 1, z: -2 },
        rotation: { x: 0, y: 0.38268343, z: 0, w: 0.92387953 },
        scale: { x: 1.5, y: 1, z: 2 },
        name: 'Habitat Ring',
        recipe: true,
        ...RING_PARAMS,
      },
    ]),
  )
}

class TestImageData {
  readonly data: Uint8ClampedArray
  readonly width: number
  readonly height: number
  constructor(data: Uint8ClampedArray | Uint8Array | number[], width: number, height: number) {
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

describe('annular recipe plan', () => {
  it('regenerates a changed ring with the same id, transform and compatible paint', () => {
    const document = docWithRecipe()
    const original = findPart(document, 'ring')
    const mapped = {
      ...original.mesh.faces[4],
      textureId: 'texture-ring',
      slot: 0,
      uvs: [
        { u: 0.1, v: 0.2 },
        { u: 0.3, v: 0.4 },
        { u: 0.5, v: 0.6 },
        { u: 0.7, v: 0.8 },
      ],
    }
    const painted: ProjectDocument = {
      ...document,
      parts: [
        {
          ...original,
          mesh: {
            vertices: original.mesh.vertices,
            faces: original.mesh.faces.map((face) =>
              face.id === mapped.id ? mapped : face,
            ),
          },
        },
      ],
    }
    // Paint alone does not stale the geometry signature.
    expect(annularMeshSignature(findPart(painted, 'ring').mesh)).toBe(
      annularMeshSignature(original.mesh),
    )
    const result = planAnnularRecipeUpdate(
      painted,
      'ring',
      { innerRadius: 2.5, outerRadius: 5, height: 1.75 },
      [],
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const next = findPart(result.document, 'ring')
    expect(next.id).toBe('ring')
    expect(next.position).toEqual(original.position)
    expect(next.rotation).toEqual(original.rotation)
    expect(next.scale).toEqual(original.scale)
    expect(next.pivot).toEqual(original.pivot)
    const nextMapped = next.mesh.faces.find((face) => face.vertexIds.join('|') === mapped.vertexIds.join('|'))
    expect(nextMapped?.textureId).toBe('texture-ring')
    expect(nextMapped?.uvs).toEqual(mapped.uvs)
    const maxRadius = Math.max(
      ...next.mesh.vertices.map((vertex) => Math.hypot(vertex.position.x, vertex.position.z)),
    )
    expect(maxRadius).toBeCloseTo(5, 6)
    const recipe = result.document.recipes?.[0]
    expect(recipe?.kind).toBe('annular-sector')
    if (recipe?.kind !== 'annular-sector') throw new Error('expected annular recipe')
    expect(recipe.partId).toBe('ring')
    expect(recipe.params).toMatchObject({ innerRadius: 2.5, outerRadius: 5, height: 1.75 })
    expect(recipe.signature).toBe(annularMeshSignature(next.mesh))
  })

  it('rejects stale signatures before rewriting anything', () => {
    const document = docWithRecipe()
    const part = findPart(document, 'ring')
    const edited: ProjectDocument = {
      ...document,
      parts: [
        {
          ...part,
          mesh: {
            ...part.mesh,
            vertices: part.mesh.vertices.map((vertex, index) =>
              index === 0
                ? { ...vertex, position: { ...vertex.position, y: vertex.position.y + 0.5 } }
                : vertex,
            ),
          },
        },
      ],
    }
    const result = planAnnularRecipeUpdate(edited, 'ring', { height: 2 }, [])
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe('recipe-stale')
    expect(edited.recipes?.[0].signature).toBe(document.recipes?.[0].signature)
  })

  it('reports mapped-face topology conflicts', () => {
    const document = docWithRecipe()
    const part = findPart(document, 'ring')
    const face = part.mesh.faces[63]
    const painted: ProjectDocument = {
      ...document,
      parts: [
        {
          ...part,
          mesh: {
            ...part.mesh,
            faces: part.mesh.faces.map((candidate) =>
              candidate.id === face.id
                ? {
                    ...candidate,
                    textureId: 'texture-ring',
                    slot: 0,
                    uvs: candidate.vertexIds.map(() => ({ u: 0.5, v: 0.5 })),
                  }
                : candidate,
            ),
          },
        },
      ],
    }
    const result = planAnnularRecipeUpdate(painted, 'ring', { segments: 8 }, [])
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe('recipe-conflict')
  })

  it('bakes by dropping only the recipe record', () => {
    const document = docWithRecipe()
    const result = planAnnularRecipeBake(document, 'ring')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.document.recipes).toEqual([])
    expect(result.document.parts).toEqual(document.parts)
  })
})

describe('annular recipe DSL', () => {
  it('creates, saves, reopens, updates dimensions and keeps identity/paint/clip', async () => {
    const { session, api } = setup(createProject())
    const created = createParametricRing(api, 0)
    expect(created.ok).toBe(true)
    if (!created.ok) return
    const ring = findPart(session.document, 'ring')
    expect(session.document.recipes).toHaveLength(1)
    const faceId = ring.mesh.faces[4].id
    expect(
      api.execute(batch(created.revision, [{ type: 'make-face-paintable', faceId }])).ok,
    ).toBe(true)
    const clip = api.execute(
      batch(created.revision + 1, [
        { type: 'create-clip', clipId: 'clip-ring', name: 'Orbit' },
        {
          type: 'set-key',
          clipId: 'clip-ring',
          nodeId: 'ring',
          frame: 0,
          position: { x: 3, y: 1, z: -2 },
          rotation: { x: 0, y: 0, z: 0, w: 1 },
        },
      ]),
    )
    expect(clip.ok).toBe(true)
    if (!clip.ok) return

    const reopened = decodeProjectArchive(encodeProjectArchive(session.document))
    expect(reopened.recipes).toHaveLength(1)
    const reopenedPart = findPart(reopened, 'ring')
    expect(reopenedPart.mesh.faces[4].textureId).not.toBeNull()
    const beforeFaces = reopenedPart.mesh.faces.map((face) => ({
      id: face.id,
      textureId: face.textureId,
      slot: face.slot,
      uvs: face.uvs,
    }))
    const beforeTransform = {
      position: reopenedPart.position,
      rotation: reopenedPart.rotation,
      scale: reopenedPart.scale,
      pivot: reopenedPart.pivot,
    }

    const second = setup(reopened)
    const update = second.api.execute(
      batch(0, [
        {
          type: 'update-annular-recipe',
          partId: 'ring',
          innerRadius: 2.5,
          outerRadius: 5.5,
          height: 2,
        },
      ]),
    )
    expect(update.ok).toBe(true)
    if (!update.ok) return
    const updated = findPart(second.session.document, 'ring')
    expect(updated.id).toBe('ring')
    expect(updated.position).toEqual(beforeTransform.position)
    expect(updated.rotation).toEqual(beforeTransform.rotation)
    expect(updated.scale).toEqual(beforeTransform.scale)
    expect(updated.pivot).toEqual(beforeTransform.pivot)
    expect(updated.mesh.faces.map((face) => ({
      id: face.id,
      textureId: face.textureId,
      slot: face.slot,
      uvs: face.uvs,
    }))).toEqual(beforeFaces)
    expect(second.session.document.clips).toEqual(reopened.clips)
    expect(updated.mesh.vertices.some((vertex) => Math.hypot(vertex.position.x, vertex.position.z) > 5)).toBe(true)
    expect(second.session.document.recipes?.[0].params).toMatchObject({
      innerRadius: 2.5,
      outerRadius: 5.5,
      height: 2,
    })
    const inspected = second.api.inspect().parts.find((node) => node.id === 'ring')
    expect(inspected?.recipe).toMatchObject({
      kind: 'annular-sector',
      version: 1,
      partId: 'ring',
      stale: false,
    })

    expect(second.session.undo()).toBe(true)
    expect(findPart(second.session.document, 'ring').mesh).toEqual(reopenedPart.mesh)
    expect(second.session.document.recipes?.[0].signature).toBe(reopened.recipes?.[0].signature)
  })

  it('failed updates leave the whole document and revision untouched', () => {
    const { session, api } = setup(createProject())
    const created = createParametricRing(api, 0)
    expect(created.ok).toBe(true)
    if (!created.ok) return
    const ring = findPart(session.document, 'ring')
    const moved = api.execute(
      batch(created.revision, [
        {
          type: 'move-vertices',
          partId: 'ring',
          vertexIds: [ring.mesh.vertices[0].id],
          delta: { x: 0, y: 0.25, z: 0 },
        },
      ]),
    )
    expect(moved.ok).toBe(true)
    if (!moved.ok) return
    const beforeDocument = session.document
    const failed = api.execute(
      batch(moved.revision, [
        { type: 'update-annular-recipe', partId: 'ring', height: 3 },
      ]),
    )
    expect(failed.ok).toBe(false)
    if (failed.ok) return
    expect(failed.issues[0]).toMatchObject({ code: 'recipe-stale', field: 'partId' })
    expect(session.document).toBe(beforeDocument)
    expect(session.revision).toBe(moved.revision)
  })

  it('bakes recipe ownership while retaining geometry/appearance and undo', () => {
    const { session, api } = setup(createProject())
    const created = createParametricRing(api, 0)
    expect(created.ok).toBe(true)
    if (!created.ok) return
    const faceId = findPart(session.document, 'ring').mesh.faces[2].id
    expect(api.execute(batch(created.revision, [{ type: 'make-face-paintable', faceId }])).ok).toBe(true)
    const before = findPart(session.document, 'ring').mesh
    const bake = api.execute(
      batch(created.revision + 1, [{ type: 'bake-recipe', partId: 'ring' }]),
    )
    expect(bake.ok).toBe(true)
    if (!bake.ok) return
    expect(session.document.recipes).toEqual([])
    expect(findPart(session.document, 'ring').mesh).toEqual(before)
    expect(session.undo()).toBe(true)
    expect(session.document.recipes).toHaveLength(1)
    expect(findPart(session.document, 'ring').mesh).toEqual(before)
  })

  it('validates recipe flags and update/bake shapes', () => {
    expect(
      validateEditBatch(
        batch(0, [
          {
            type: 'create-shape',
            shape: 'annular-sector',
            position: { x: 0, y: 0, z: 0 },
            ...RING_PARAMS,
            recipe: 'yes',
          },
        ]),
      ),
    ).toEqual([expect.objectContaining({ code: 'invalid-recipe', field: 'recipe' })])
    expect(
      validateEditBatch(
        batch(0, [
          {
            type: 'create-shape',
            shape: 'capsule',
            position: { x: 0, y: 0, z: 0 },
            height: 4,
            bottomRadius: 1,
            topRadius: 1,
            segments: 8,
            steps: 3,
            recipe: true,
          },
        ]),
      ),
    ).toEqual([expect.objectContaining({ code: 'unknown-field', field: 'recipe' })])
    expect(
      validateEditBatch(batch(0, [{ type: 'update-annular-recipe', partId: 'ring' }])),
    ).toEqual([expect.objectContaining({ code: 'invalid-recipe-update' })])
    expect(
      validateEditBatch(
        batch(0, [
          { type: 'update-annular-recipe', partId: 'ring', outerRadius: -1 },
        ]),
      ),
    ).toEqual([expect.objectContaining({ code: 'invalid-recipe-update', field: 'outerRadius' })])
  })
})

describe('annular recipe resolved output', () => {
  it('exports the regenerated ordinary mesh', async () => {
    const { session, api } = setup(createProject())
    const created = createParametricRing(api, 0)
    expect(created.ok).toBe(true)
    if (!created.ok) return
    const update = api.execute(
      batch(created.revision, [
        {
          type: 'update-annular-recipe',
          partId: 'ring',
          innerRadius: 2.5,
          outerRadius: 5.5,
          height: 2,
        },
      ]),
    )
    expect(update.ok).toBe(true)
    const bytes = new Uint8Array(await exportProjectGlb(session.document))
    const glb = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    expect(glb.getUint32(0, true)).toBe(0x46546c67)
    const jsonLength = glb.getUint32(12, true)
    const json = JSON.parse(
      new TextDecoder()
        .decode(bytes.subarray(20, 20 + jsonLength))
        .replace(/\0+$/u, ''),
    ) as {
      nodes?: Array<{ name?: string; mesh?: number }>
      meshes?: Array<{ primitives: Array<{ attributes: { POSITION: number } }> }>
      accessors?: Array<{ max?: number[]; min?: number[] }>
    }
    const node = json.nodes?.find((candidate) => candidate.name === 'Habitat Ring')
    expect(node).toBeDefined()
    const primitive = json.meshes?.[node!.mesh!].primitives[0]
    const accessor = json.accessors?.[primitive!.attributes.POSITION]
    expect(
      Math.max(...(accessor?.max ?? [0]), Math.abs(accessor?.min?.[0] ?? 0)),
    ).toBeGreaterThan(5)
  })
})

describe('annular recipe persistence', () => {
  it('writes formatVersion 24 only when recipes are present', () => {
    const legacy = createProject({
      parts: [ringPart('legacy')],
      recipes: [],
    })
    const legacyManifest = serializeProjectManifest(legacy)
    expect(legacyManifest.formatVersion).toBeLessThan(24)
    expect('recipes' in legacyManifest).toBe(false)

    const manifest = serializeProjectManifest(docWithRecipe())
    expect(manifest.formatVersion).toBe(24)
    expect(manifest.recipes).toHaveLength(1)
  })

  it('round-trips recipes and leaves stale signatures loadable', () => {
    const document = docWithRecipe()
    const decoded = decodeProjectArchive(encodeProjectArchive(document))
    expect(decoded.recipes).toEqual(document.recipes)

    const part = findPart(document, 'ring')
    const stale: ProjectDocument = {
      ...document,
      parts: [
        {
          ...part,
          mesh: {
            ...part.mesh,
            vertices: part.mesh.vertices.map((vertex, index) =>
              index === 0
                ? { ...vertex, position: { ...vertex.position, x: vertex.position.x + 1 } }
                : vertex,
            ),
          },
        },
      ],
    }
    expect(validateProjectDocument(stale)).toEqual([])
    const staleDecoded = decodeProjectArchive(encodeProjectArchive(stale))
    expect(staleDecoded.recipes?.[0].signature).toBe(document.recipes?.[0].signature)
    const update = planAnnularRecipeUpdate(staleDecoded, 'ring', { height: 2 }, [])
    expect(update.ok).toBe(false)
    if (!update.ok) expect(update.code).toBe('recipe-stale')
  })

  it('rejects malformed recipes and recipes below formatVersion 24', () => {
    const manifest = serializeProjectManifest(docWithRecipe())
    const malformed = structuredClone(manifest) as unknown as {
      recipes: Array<{ params: { innerRadius: unknown } }>
    }
    malformed.recipes[0].params.innerRadius = 'wide'
    expect(validateProjectManifest(malformed).length).toBeGreaterThan(0)
    expect(() => parseProjectManifest(malformed, () => new Uint8Array())).toThrow(
      /Invalid project manifest/u,
    )

    const downgraded = structuredClone(manifest) as unknown as {
      formatVersion: number
    }
    downgraded.formatVersion = 23
    expect(validateProjectManifest(downgraded)).toContainEqual(
      expect.objectContaining({ path: 'recipes' }),
    )
  })
})
