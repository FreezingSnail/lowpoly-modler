import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { encode as encodePng } from 'fast-png'
import {
  createGroup,
  createIdentityTransform,
  createProject,
  type MappedFace,
  type PartRecord,
  type ProjectDocument,
  type Rgba,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import { createBoxMesh, createPrimitivePart } from '../editor/primitives'
import { captureSharedRig } from '../editor/sharedRig'
import { exportProjectGlb } from '../export/exportGlb'
import {
  InspectionError,
  validateInspectionQuery,
  type ColorConsolidationProposalResult,
  type ExportBudgetInspectionResult,
} from './editDsl'
import { createLiveEditorApi, type LiveEditorApi } from './liveEditorApi'

/**
 * E4 (lowpoly-modler-xrj.4): `export-budget` inspection query reports the
 * committed model-only GLB cost (meshes/primitives/triangles/materials/
 * textures/textureBytes) counted without encoding. Every count is pinned
 * against the decoded model-only GLB. Primitives are a cost proxy, not
 * measured draw calls.
 */

// --- api harness (pattern from geometryBudgets.test.ts) ---

function apiFor(
  document: ProjectDocument,
  hiddenPartIds: string[] = [],
): { api: LiveEditorApi; session: EditorSession } {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({
    session,
    getPartViewState: () => createPartViewState({ hiddenPartIds }),
  })
  return { api, session }
}

function budget(api: LiveEditorApi, query: unknown = { kind: 'export-budget' }): ExportBudgetInspectionResult {
  return api.inspectDetails(query) as ExportBudgetInspectionResult
}

function expectInspectionError(fn: () => unknown, code: string): void {
  let caught: unknown
  try {
    fn()
  } catch (error) {
    caught = error
  }
  expect(caught).toBeInstanceOf(InspectionError)
  expect((caught as InspectionError).code).toBe(code)
}

// --- GLB canvas stubs (pattern from geometryBudgets.test.ts) ---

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
  toBlob(cb: (b: Blob | null) => void, _t?: string, _q?: number): void {
    const bytes = this.context.encode()
    const copy = new Uint8Array(bytes.length)
    copy.set(bytes)
    cb(new Blob([copy], { type: 'image/png' }))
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
  vi.stubGlobal('self', globalThis)
})
afterAll(() => {
  vi.unstubAllGlobals()
})

// --- Decoded model-only GLB counts ---

interface DecodedCounts {
  meshes: number
  primitives: number
  triangles: number
  materials: number
  textures: number
  textureBytes: number
}

async function decodedModelOnlyCounts(document: ProjectDocument): Promise<DecodedCounts> {
  const bytes = new Uint8Array(await exportProjectGlb(document, { mode: 'model-only' }))
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  expect(view.getUint32(0, true)).toBe(0x46546c67)
  const jsonLen = view.getUint32(12, true)
  const json = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + jsonLen)).replace(/\0+$/u, ''))
  // BIN chunk starts after JSON chunk (8-byte header each).
  const binStart = 20 + jsonLen
  const binLen = view.getUint32(binStart, true)
  const bin = bytes.subarray(binStart + 8, binStart + 8 + binLen)

  let primitives = 0
  let triangles = 0
  for (const mesh of json.meshes ?? []) {
    for (const prim of mesh.primitives ?? []) {
      primitives += 1
      triangles +=
        (prim.indices === undefined
          ? json.accessors[prim.attributes.POSITION].count
          : json.accessors[prim.indices].count) / 3
    }
  }
  // textureBytes from decoded PNG headers (IHDR width/height at +16/+20).
  let textureBytes = 0
  for (const texture of json.textures ?? []) {
    const image = json.images[texture.source]
    const bufferView = json.bufferViews[image.bufferView]
    const start = bufferView.byteOffset ?? 0
    const dv = new DataView(bin.buffer, bin.byteOffset + start, 24)
    const w = dv.getUint32(16, false)
    const h = dv.getUint32(20, false)
    textureBytes += w * h * 4
  }
  return {
    meshes: (json.meshes ?? []).length,
    primitives,
    triangles,
    materials: (json.materials ?? []).length,
    textures: (json.textures ?? []).length,
    textureBytes,
  }
}

async function expectBudgetEqualsDecoded(
  api: LiveEditorApi,
  document: ProjectDocument,
): Promise<ExportBudgetInspectionResult> {
  const result = budget(api)
  const decoded = await decodedModelOnlyCounts(document)
  expect(result).toMatchObject({ kind: 'export-budget', mode: 'model-only' })
  expect({
    meshes: result.meshes,
    primitives: result.primitives,
    triangles: result.triangles,
    materials: result.materials,
    textures: result.textures,
    textureBytes: result.textureBytes,
  }).toEqual(decoded)
  return result
}

const COLOR_A: Rgba = [200, 30, 30, 255]
const TEXTURE_PIXELS = new Uint8Array([
  255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 9, 9, 9, 255,
])

function mappedFrontPart(id: string, name: string, textureId: string): PartRecord {
  const mesh = createBoxMesh({ idPrefix: id })
  const faces = mesh.faces.map((face) => {
    if (!face.id.endsWith('-face-front')) return face
    const mapped: MappedFace = {
      id: face.id,
      vertexIds: [...face.vertexIds],
      baseColor: face.baseColor,
      textureId,
      slot: 0,
      uvs: [
        { u: 0, v: 0 },
        { u: 1, v: 0 },
        { u: 1, v: 1 },
        { u: 0, v: 1 },
      ],
    }
    return mapped
  })
  const base = createPrimitivePart({ id, name, kind: 'box', baseColor: COLOR_A })
  return { ...base, mesh: { vertices: mesh.vertices, faces } }
}

describe('export-budget inspection query (E4)', () => {
  it('demo: six-face box reports one primitive and decoded-equal counts', async () => {
    const part = createPrimitivePart({ id: 'part-box', name: 'Box', kind: 'box', baseColor: COLOR_A })
    const document = createProject({ id: 'p-box', name: 'Box', parts: [part] })
    const { api } = apiFor(document)
    const result = await expectBudgetEqualsDecoded(api, document)
    expect(result).toEqual({
      kind: 'export-budget',
      revision: 0,
      mode: 'model-only',
      meshes: 1,
      primitives: 1,
      triangles: 12,
      materials: 1,
      textures: 0,
      textureBytes: 0,
      // 7t3.6: structural GLB counts ride the same budget (plain box:
      // POSITION/NORMAL/TEXCOORD_0 + one index accessor, no images).
      images: 0,
      normalTextures: 0,
      normalImages: 0,
      normalTextureBytes: 0,
      tangentAccessors: 0,
      tangentBufferViews: 0,
      accessors: 4,
      bufferViews: 4,
      bufferBytes: 1224,
    })
    expect(Object.keys(result).sort()).toEqual(
      ['accessors', 'bufferBytes', 'bufferViews', 'images', 'kind', 'materialCount' in result ? 'x' : 'materials', 'meshes', 'mode', 'normalImages', 'normalTextureBytes', 'normalTextures', 'primitives', 'revision', 'tangentAccessors', 'tangentBufferViews', 'textureBytes', 'textures', 'triangles'].sort(),
    )
  })

  it('counts a repeated texture once (textures and bytes), materials per binding', async () => {
    const document = createProject({
      id: 'p-repeated-tex',
      name: 'Repeated texture',
      parts: [
        mappedFrontPart('part-tex-a', 'Tex A', 'texture-shared'),
        mappedFrontPart('part-tex-b', 'Tex B', 'texture-shared'),
      ],
      textures: [
        { id: 'texture-shared', ownerPartId: 'part-tex-a', width: 2, height: 2, pixels: TEXTURE_PIXELS },
      ],
    })
    const { api } = apiFor(document)
    const result = await expectBudgetEqualsDecoded(api, document)
    expect(result.textures).toBe(1)
    expect(result.textureBytes).toBe(2 * 2 * 4)
    // Per part: 1 textured + 1 solid bucket; both shared across parts.
    expect(result.primitives).toBe(4)
    expect(result.materials).toBe(2)
    expect(result.meshes).toBe(2)
  })

  it('excludes unreferenced document textures', async () => {
    const document = createProject({
      id: 'p-unreferenced',
      name: 'Unreferenced',
      parts: [createPrimitivePart({ id: 'part-solid', name: 'Solid', kind: 'box', baseColor: COLOR_A })],
      textures: [
        { id: 'texture-unused', ownerPartId: 'part-solid', width: 4, height: 4, pixels: new Uint8Array(64) },
      ],
    })
    const { api } = apiFor(document)
    const result = await expectBudgetEqualsDecoded(api, document)
    expect(result.textures).toBe(0)
    expect(result.textureBytes).toBe(0)
  })

  it('reports zeros for an empty document', async () => {
    const document = createProject({ id: 'p-empty-budget', name: 'Empty' })
    const { api } = apiFor(document)
    const result = await expectBudgetEqualsDecoded(api, document)
    expect(result).toMatchObject({
      meshes: 0, primitives: 0, triangles: 0, materials: 0, textures: 0, textureBytes: 0,
    })
  })

  it('matches decoded model-only GLB for a Shared Rig document', async () => {
    const group = createGroup({
      id: 'group-rig-budget',
      name: 'Rig root',
      transform: createIdentityTransform(),
    })
    const inRig: PartRecord = {
      ...createPrimitivePart({ id: 'part-rig', name: 'Rig part', kind: 'box', baseColor: COLOR_A }),
      parentGroupId: group.id,
    }
    const regular = createPrimitivePart({ id: 'part-regular', name: 'Regular', kind: 'box', baseColor: COLOR_A })
    const base = createProject({
      id: 'p-rig-budget',
      name: 'Rig budget',
      groups: [group],
      parts: [inRig, regular],
    })
    const document = captureSharedRig(base, group.id, 'car')
    const { api } = apiFor(document)
    const result = await expectBudgetEqualsDecoded(api, document)
    // Rig model-only emits one mesh per part (carrier contents), shared material.
    expect(result.meshes).toBe(2)
    expect(result.primitives).toBe(2)
    expect(result.materials).toBe(1)
    expect(result.triangles).toBe(24)
  })

  it('ignores animation clips (model-only) and matches decoded GLB', async () => {
    const part = createPrimitivePart({ id: 'part-anim', name: 'Anim box', kind: 'box', baseColor: COLOR_A })
    const document = createProject({
      id: 'p-anim-budget',
      name: 'Anim budget',
      parts: [part],
      clips: [{
        id: 'clip-budget',
        name: 'Budget clip',
        endFrame: 24,
        loop: false,
        tracks: [{
          nodeId: 'part-anim',
          keys: [
            { frame: 0, position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } },
            { frame: 24, position: { x: 1, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } },
          ],
        }],
      }],
    })
    const { api } = apiFor(document)
    const result = await expectBudgetEqualsDecoded(api, document)
    expect(result.primitives).toBe(1)
    expect(result.triangles).toBe(12)
  })

  it('counts distinct named-material bindings with equal colours separately', async () => {
    const withBinding = (id: string, name: string, materialId: string): PartRecord => {
      const base = createPrimitivePart({ id, name, kind: 'box', baseColor: COLOR_A })
      return {
        ...base,
        mesh: {
          vertices: base.mesh.vertices,
          faces: base.mesh.faces.map((face) => ({ ...face, materialId })),
        },
      }
    }
    const document = createProject({
      id: 'p-named-budget',
      name: 'Named budget',
      parts: [withBinding('part-na', 'Named A', 'mat-a'), withBinding('part-nb', 'Named B', 'mat-b')],
      materials: [
        { id: 'mat-a', name: 'A', color: COLOR_A },
        { id: 'mat-b', name: 'B', color: COLOR_A },
      ],
    })
    const { api } = apiFor(document)
    const result = await expectBudgetEqualsDecoded(api, document)
    expect(result.materials).toBe(2)
    expect(result.primitives).toBe(2)
  })

  it('includes host-hidden parts exactly like model-only export', async () => {
    const document = createProject({
      id: 'p-hidden-budget',
      name: 'Hidden budget',
      parts: [
        createPrimitivePart({ id: 'part-visible', name: 'Visible', kind: 'box', baseColor: COLOR_A }),
        createPrimitivePart({ id: 'part-ghost', name: 'Ghost', kind: 'box', baseColor: COLOR_A }),
      ],
    })
    const { api } = apiFor(document, ['part-ghost'])
    const result = await expectBudgetEqualsDecoded(api, document)
    // Model-only export is document-based: hidden-by-view-state parts export.
    expect(result.meshes).toBe(2)
    expect(result.triangles).toBe(24)
  })

  it('skips vertex-less parts like the exporter (no mesh emitted)', async () => {
    const identity = createIdentityTransform()
    const empty: PartRecord = {
      id: 'part-empty-budget',
      name: 'Empty budget part',
      parentGroupId: null,
      position: identity.position,
      rotation: identity.rotation,
      scale: identity.scale,
      pivot: identity.pivot,
      mesh: { vertices: [], faces: [] },
    }
    const document = createProject({
      id: 'p-vertexless',
      name: 'Vertex-less',
      parts: [
        empty,
        createPrimitivePart({ id: 'part-real', name: 'Real', kind: 'box', baseColor: COLOR_A }),
      ],
    })
    const { api } = apiFor(document)
    const result = await expectBudgetEqualsDecoded(api, document)
    expect(result.meshes).toBe(1)
    expect(result.primitives).toBe(1)
  })

  it('never encodes images: canvas poisoned during the query still counts', () => {
    // A real GLB export needs canvas PNG encoding (document validation
    // rejects bad pixel lengths, so the poison seam is the canvas itself):
    // counting must not touch it.
    const document = createProject({
      id: 'p-poisoned',
      name: 'Poisoned',
      parts: [mappedFrontPart('part-poison', 'Poison', 'texture-poison')],
      textures: [
        { id: 'texture-poison', ownerPartId: 'part-poison', width: 2, height: 2, pixels: TEXTURE_PIXELS },
      ],
    })
    const { api } = apiFor(document)
    const originalDocument = (globalThis as { document?: unknown }).document
    vi.stubGlobal('document', {
      createElement: () => {
        throw new Error('canvas must not be touched by export-budget')
      },
    })
    try {
      const result = budget(api)
      expect(result.textures).toBe(1)
      expect(result.textureBytes).toBe(16)
      expect(result.primitives).toBe(2)
    } finally {
      vi.stubGlobal('document', originalDocument)
    }
  })

  it('rejects malformed export-budget queries (exact {kind} only)', () => {
    expect(validateInspectionQuery({ kind: 'export-budget' })).toEqual([])
    const invalid: unknown[] = [
      { kind: 'export-budget', bogus: 1 },
      { kind: 'export-budget', cursor: { revision: 0, offset: 1 } },
      { kind: 'export-budget', groupId: 'g1' },
      { kind: 'export-budget', mode: 'model-only' },
    ]
    const { api } = apiFor(createProject({ id: 'p-malformed-budget', name: 'Malformed' }))
    for (const q of invalid) {
      expect(validateInspectionQuery(q).length, JSON.stringify(q)).toBeGreaterThan(0)
      expectInspectionError(() => api.inspectDetails(q), 'invalid-arguments')
    }
  })

  it('is read-only, stays small, and leaves legacy geometry unchanged', () => {
    const parts = Array.from({ length: 20 }, (_, i) =>
      createPrimitivePart({
        id: `part-small-${i}`,
        name: `Small ${i}`,
        kind: 'box',
        baseColor: [i * 10 % 256, 90, 60, 255] as Rgba,
      }),
    )
    const document = createProject({ id: 'p-readonly-budget', name: 'Readonly budget', parts })
    const { api, session } = apiFor(document)
    const beforeDoc = session.document

    const result = budget(api)
    expect(session.revision).toBe(0)
    expect(session.document).toBe(beforeDoc)
    expect(session.canUndo).toBe(false)
    expect(new TextEncoder().encode(JSON.stringify(result)).length).toBeLessThan(2000)
    expect(JSON.stringify(result)).not.toContain('vertexIds')
    expect(JSON.stringify(result)).not.toContain('part-small-0-face')

    // Legacy geometry query still works on the same document.
    const geometry = api.inspectDetails({ kind: 'geometry' }) as unknown as {
      totals: { triangleCount: number; partCount: number }
    }
    expect(geometry.totals).toMatchObject({ partCount: 20, triangleCount: 240 })
  })

  it('color-consolidation-proposal reports before/after model-only primitive counts matching decoded GLB', async () => {
    const NEAR: Rgba = [202, 30, 30, 255]
    const base = createPrimitivePart({
      id: 'part-cave',
      name: 'Cave',
      kind: 'box',
      baseColor: COLOR_A,
    })
    const faces = base.mesh.faces.map((face, index) => {
      if (index === 0 || index === 1) return { ...face, baseColor: [...NEAR] as Rgba }
      if (index === 2) {
        return {
          ...face,
          baseColor: [...NEAR] as Rgba,
          emissive: [0.5, 0, 0] as [number, number, number],
        }
      }
      return face
    })
    const document = createProject({
      id: 'p-consolidation-budget',
      name: 'Consolidation budget',
      parts: [{ ...base, mesh: { ...base.mesh, faces } }],
    })
    const { api, session } = apiFor(document)

    const beforeBudget = await expectBudgetEqualsDecoded(api, document)
    expect(beforeBudget.primitives).toBe(3)
    const protectedFaceBefore = faces[2]

    const proposal = api.inspectDetails({
      kind: 'color-consolidation-proposal',
      maxChannelDelta: 2,
    }) as ColorConsolidationProposalResult
    expect(proposal.status).toBe('ready')
    expect(proposal.changedFaceCount).toBe(2)
    expect(proposal.exclusions.reasons.emissive).toBe(1)
    expect(proposal.batch?.commands).toEqual([
      {
        type: 'recolor-faces',
        selector: { faceIds: [faces[0].id, faces[1].id] },
        color: COLOR_A,
      },
    ])
    const budgetSubset = (value: ExportBudgetInspectionResult) => ({
      meshes: value.meshes,
      primitives: value.primitives,
      triangles: value.triangles,
      materials: value.materials,
      textures: value.textures,
      textureBytes: value.textureBytes,
    })
    expect(proposal.prospective?.modelCost.before).toEqual(budgetSubset(beforeBudget))
    expect(proposal.prospective?.modelCost.before.primitives).toBe(3)
    expect(proposal.prospective?.modelCost.after.primitives).toBe(2)

    const applied = api.execute({ ...proposal.batch!, label: 'consolidate cave solids' })
    expect(applied.ok).toBe(true)
    const afterBudget = await expectBudgetEqualsDecoded(api, session.document)
    expect(afterBudget.primitives).toBe(2)
    expect(proposal.prospective?.modelCost.after).toEqual(budgetSubset(afterBudget))
    // The protected emissive face is unchanged and keeps its own primitive.
    expect(session.document.parts[0].mesh.faces[2]).toEqual(protectedFaceBefore)
    expect(session.document.parts[0].mesh.faces[0].baseColor).toEqual(COLOR_A)
    expect(session.document.parts[0].mesh.faces[1].baseColor).toEqual(COLOR_A)
  })
})
