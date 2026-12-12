import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { encode as encodePng } from 'fast-png'
import {
  createIdentityTransform,
  createPart,
  createProject,
  type MappedFace,
  type ProjectDocument,
} from '../editor/document'
import { createPrimitivePart } from '../editor/primitives'
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import { allocateUv } from '../paint/allocateUv'
import { decodeProjectArchive, encodeProjectArchive } from '../storage/projectArchive'
import { exportProjectGlb } from '../export/exportGlb'
import { validateEditBatch, type EditBatchResult } from './editDsl'
import { createLiveEditorApi } from './liveEditorApi'

const BG = [32, 64, 128, 255] as const

function setup(document: ProjectDocument, lockedPartIds: string[] = []) {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({
    session,
    getPartViewState: () => createPartViewState({ lockedPartIds }),
  })
  return { session, api }
}

function findFace(document: ProjectDocument, faceId: string) {
  for (const part of document.parts) {
    const face = part.mesh.faces.find((candidate) => candidate.id === faceId)
    if (face !== undefined) return face
  }
  throw new Error(`missing face ${faceId}`)
}

/**
 * Panel box (unit box, faces ±0.5) with the top face already mapped into
 * the shared atlas via allocateUv; the front face stays solid (sheet target).
 */
function panelDocument(): ProjectDocument {
  const panel = createPrimitivePart({
    id: 'part-panel',
    name: 'Panel',
    kind: 'box',
    transform: createIdentityTransform(),
  })
  const solid = createProject({
    id: 'project-panel',
    name: 'Panel',
    parts: [panel],
  })
  return allocateUv(solid, 'part-panel', [
    'part-panel-face-top',
  ]).document
}

function sheetCommand(overrides: Record<string, unknown> = {}) {
  return {
    type: 'create-paint-sheet',
    textureId: 'sheet-cabinet',
    name: 'Cabinet Sheet',
    partId: 'part-panel',
    faceId: 'part-panel-face-front',
    width: 1024,
    height: 512,
    background: [...BG],
    ...overrides,
  }
}

const batchOf = (commands: unknown[], baseRevision = 0) => ({
  dslVersion: 1,
  baseRevision,
  commands,
})

function expectIssue(
  result: EditBatchResult,
  code: string,
  path: string,
  field: string,
  messagePart?: string,
): void {
  expect(result.ok).toBe(false)
  if (result.ok) return
  expect(result.issues).toEqual([
    expect.objectContaining({ code, path, field }),
  ])
  if (messagePart !== undefined) {
    expect(result.issues[0].message).toContain(messagePart)
  }
}

function pixelAt(pixels: Uint8Array, width: number, x: number, y: number): number[] {
  const offset = (y * width + x) * 4
  return [pixels[offset], pixels[offset + 1], pixels[offset + 2], pixels[offset + 3]]
}

describe('create-paint-sheet DSL validation', () => {
  it('accepts the demo shape', () => {
    expect(validateEditBatch(batchOf([sheetCommand()]))).toEqual([])
  })

  it('rejects oversize dimensions and the pixel cap in the validator', () => {
    expect(
      validateEditBatch(batchOf([sheetCommand({ width: 4097 })])),
    ).toEqual([
      expect.objectContaining({
        code: 'invalid-sheet-size',
        path: 'commands[0].width',
        field: 'width',
      }),
    ])
    expect(
      validateEditBatch(
        batchOf([sheetCommand({ width: 4096, height: 4096 })]),
      ),
    ).toEqual([
      expect.objectContaining({
        code: 'invalid-sheet-size',
        path: 'commands[0].height',
        field: 'height',
      }),
    ])
    expect(
      validateEditBatch(batchOf([sheetCommand({ width: 0 })])),
    ).toEqual([
      expect.objectContaining({
        code: 'invalid-sheet-size',
        path: 'commands[0].width',
        field: 'width',
      }),
    ])
    expect(
      validateEditBatch(batchOf([sheetCommand({ height: 2.5 })])),
    ).toEqual([
      expect.objectContaining({
        code: 'invalid-sheet-size',
        path: 'commands[0].height',
        field: 'height',
      }),
    ])
  })

  it('rejects blank names and malformed background', () => {
    expect(
      validateEditBatch(batchOf([sheetCommand({ name: '   ' })])),
    ).toEqual([
      expect.objectContaining({
        code: 'invalid-name',
        path: 'commands[0].name',
        field: 'name',
      }),
    ])
    expect(
      validateEditBatch(
        batchOf([sheetCommand({ background: [1, 2, 3] })]),
      ),
    ).toEqual([
      expect.objectContaining({
        code: 'invalid-color',
        path: 'commands[0].background',
        field: 'background',
      }),
    ])
  })
})

describe('create-paint-sheet planner', () => {
  it('demo: 1024x512 sheet on the panel front, exact fit UVs, one owner', () => {
    const start = panelDocument()
    const atlasBefore = start.textures[0]
    const topBefore = findFace(start, 'part-panel-face-top')
    const frontBefore = findFace(start, 'part-panel-face-front')
    const { session, api } = setup(start)

    const result = api.execute(batchOf([sheetCommand()]))
    expect(result).toEqual({
      ok: true,
      revision: 1,
      label: null,
      affected: {
        partIds: ['part-panel'],
        faceIds: ['part-panel-face-front'],
        textureIds: ['sheet-cabinet'],
      },
    })

    // Fresh imported-semantics record: one owner, null URI, bg pixels.
    const sheet = session.document.textures.find((t) => t.id === 'sheet-cabinet')!
    expect(sheet).toBeDefined()
    expect(sheet.ownerPartId).toBe('part-panel')
    expect(sheet.width).toBe(1024)
    expect(sheet.height).toBe(512)
    expect(sheet.kind).toBe('imported')
    expect(sheet.source).toEqual({
      name: 'Cabinet Sheet',
      uri: null,
      mimeType: 'image/png',
      width: 1024,
      height: 512,
      wrap: 'clamp',
    })
    expect(sheet.pixels).toHaveLength(1024 * 512 * 4)
    expect(pixelAt(sheet.pixels, 1024, 0, 0)).toEqual([...BG])
    expect(pixelAt(sheet.pixels, 1024, 1023, 511)).toEqual([...BG])
    expect(pixelAt(sheet.pixels, 1024, 512, 256)).toEqual([...BG])

    // Face mapping: front loop [(-.5,-.5),(.5,-.5),(.5,.5),(-.5,.5)] at z=.5.
    // Basis: tangent +X (first edge), normal +Z, bitangent (0,-1,0).
    // Plane AABB 1x1; spans 1023x511; fit 511; padX 256, padY 0; pixel centres.
    const face = findFace(session.document, 'part-panel-face-front') as MappedFace
    expect(face.textureId).toBe('sheet-cabinet')
    expect(face.slot).toBe(0)
    expect(face.baseColor).toEqual(frontBefore.baseColor)
    // Bitangent (0,-1,0): world +Y (top edge) lands at plane minY → v≈0 (top).
    const expectedUvs = [
      { u: 256.5 / 1024, v: 511.5 / 512 },
      { u: 767.5 / 1024, v: 511.5 / 512 },
      { u: 767.5 / 1024, v: 0.5 / 512 },
      { u: 256.5 / 1024, v: 0.5 / 512 },
    ]
    face.uvs.forEach((uv, index) => {
      expect(uv.u, `uv[${index}].u`).toBeCloseTo(expectedUvs[index].u, 12)
      expect(uv.v, `uv[${index}].v`).toBeCloseTo(expectedUvs[index].v, 12)
    })

    // Existing slot pages untouched: atlas record and mapped neighbour equal.
    const atlasAfter = session.document.textures.find((t) => t.id === atlasBefore.id)!
    expect(atlasAfter).toBe(atlasBefore)
    expect(atlasAfter.pixels).toBe(atlasBefore.pixels)
    expect(findFace(session.document, 'part-panel-face-top')).toEqual(topBefore)
    expect(session.document.textures).toHaveLength(2)
  })

  it('rejects occupied texture id, mapped face, locked and unknown targets', () => {
    const start = panelDocument()
    const atlasId = start.textures[0].id
    const { session, api } = setup(start)

    expectIssue(
      api.execute(batchOf([sheetCommand({ textureId: atlasId })])),
      'duplicate-id',
      'commands[0].textureId',
      'textureId',
    )
    expectIssue(
      api.execute(
        batchOf([sheetCommand({ faceId: 'part-panel-face-top' })]),
      ),
      'already-mapped',
      'commands[0].faceId',
      'faceId',
    )
    expectIssue(
      api.execute(batchOf([sheetCommand({ partId: 'part-missing' })])),
      'unknown-part',
      'commands[0].partId',
      'partId',
      'unknown part "part-missing"',
    )
    expectIssue(
      api.execute(batchOf([sheetCommand({ faceId: 'face-missing' })])),
      'unknown-face',
      'commands[0].faceId',
      'faceId',
    )
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)

    const locked = setup(start, ['part-panel'])
    expectIssue(
      locked.api.execute(batchOf([sheetCommand()])),
      'part-locked',
      'commands[0].partId',
      'partId',
    )
    expect(locked.session.document).toBe(start)
  })

  it('rejects a foreign face with a distinct message', () => {
    const start = panelDocument()
    const other = createPrimitivePart({
      id: 'part-other',
      name: 'Other',
      kind: 'box',
      transform: createIdentityTransform(),
    })
    const doc = createProject({
      ...start,
      parts: [...start.parts, other],
    })
    const { session, api } = setup(doc)
    expectIssue(
      api.execute(
        batchOf([sheetCommand({ faceId: 'part-other-face-front' })]),
      ),
      'unknown-face',
      'commands[0].faceId',
      'faceId',
      'is not on part "part-panel"',
    )
    expect(session.document).toBe(doc)
  })

  it('rejects zero projection area (collinear loop) before allocation', () => {
    const flat = createPart({
      id: 'part-flat',
      name: 'Flat',
      mesh: {
        vertices: [
          { id: 'v0', position: { x: 0, y: 0, z: 0 } },
          { id: 'v1', position: { x: 1, y: 0, z: 0 } },
          { id: 'v2', position: { x: 2, y: 0, z: 0 } },
        ],
        faces: [
          {
            id: 'face-flat',
            vertexIds: ['v0', 'v1', 'v2'],
            baseColor: [1, 2, 3, 255],
            textureId: null,
            slot: null,
            uvs: null,
          },
        ],
      },
    })
    const start = createProject({ parts: [flat] })
    const { session, api } = setup(start)
    expectIssue(
      api.execute(
        batchOf([
          sheetCommand({ partId: 'part-flat', faceId: 'face-flat' }),
        ]),
      ),
      'zero-projection-area',
      'commands[0].faceId',
      'faceId',
    )
    expect(session.document).toBe(start)
    expect(session.document.textures).toHaveLength(0)
  })

  it('oversize execute rejects with the document untouched', () => {
    const start = panelDocument()
    const { session, api } = setup(start)
    const result = api.execute(
      batchOf([sheetCommand({ width: 4096, height: 4096 })]),
    )
    expect(result).toMatchObject({ ok: false, code: 'invalid-batch' })
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('subsequent fill-face paints inside the fitted polygon only', () => {
    const start = panelDocument()
    const { session, api } = setup(start)
    expect(api.execute(batchOf([sheetCommand()])).ok).toBe(true)

    const filled = api.execute(
      batchOf(
        [
          {
            type: 'fill-face',
            faceId: 'part-panel-face-front',
            color: [255, 0, 0, 255],
          },
        ],
        1,
      ),
    )
    expect(filled).toMatchObject({
      ok: true,
      revision: 2,
      affected: { faceIds: ['part-panel-face-front'] },
    })
    const sheet = session.document.textures.find((t) => t.id === 'sheet-cabinet')!
    // Centre of the fitted rect (x 256..768, y 0..512) is painted red.
    expect(pixelAt(sheet.pixels, 1024, 512, 256)).toEqual([255, 0, 0, 255])
    // Outside the fitted polygon (left padding) stays background.
    expect(pixelAt(sheet.pixels, 1024, 10, 256)).toEqual([...BG])
    expect(pixelAt(sheet.pixels, 1024, 1000, 256)).toEqual([...BG])
  })

  it('archive round-trip persists sheet, face UVs and repaintability', () => {
    const start = panelDocument()
    const { session, api } = setup(start)
    expect(api.execute(batchOf([sheetCommand()])).ok).toBe(true)
    const before = findFace(session.document, 'part-panel-face-front')

    const reopened = decodeProjectArchive(encodeProjectArchive(session.document))
    const sheet = reopened.textures.find((t) => t.id === 'sheet-cabinet')!
    expect(sheet).toBeDefined()
    expect(sheet.ownerPartId).toBe('part-panel')
    expect(sheet.width).toBe(1024)
    expect(sheet.height).toBe(512)
    expect(sheet.kind).toBe('imported')
    expect(sheet.source?.name).toBe('Cabinet Sheet')
    expect(sheet.source?.uri).toBeNull()
    expect(Array.from(sheet.pixels.subarray(0, 16))).toEqual(
      Array.from(
        session.document.textures.find((t) => t.id === 'sheet-cabinet')!.pixels.subarray(0, 16),
      ),
    )
    const faceAfter = findFace(reopened, 'part-panel-face-front') as MappedFace
    expect(faceAfter.textureId).toBe('sheet-cabinet')
    expect(faceAfter.slot).toBe(0)
    expect(faceAfter.uvs).toEqual((before as MappedFace).uvs)

    // Reopened document can be painted again through the planner.
    const second = setup(reopened)
    const filled = second.api.execute(
      batchOf(
        [
          {
            type: 'fill-face',
            faceId: 'part-panel-face-front',
            color: [0, 255, 0, 255],
          },
        ],
        reopened.version === session.document.version ? 0 : 0,
      ),
    )
    expect(filled.ok).toBe(true)
  })

  it('undo/redo deep-equal including sheet pixels', () => {
    const start = panelDocument()
    const { session, api } = setup(start)
    expect(api.execute(batchOf([sheetCommand()])).ok).toBe(true)
    const applied = session.document

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.document.textures).toHaveLength(1)

    expect(session.redo()).toBe(true)
    expect(session.document).toEqual(applied)
    const sheet = session.document.textures.find((t) => t.id === 'sheet-cabinet')!
    expect(pixelAt(sheet.pixels, 1024, 0, 0)).toEqual([...BG])
  })

  it('executeAsync parity', async () => {
    const start = panelDocument()
    const { session, api } = setup(start)
    const result = await api.executeAsync(batchOf([sheetCommand()]))
    expect(result).toEqual({
      ok: true,
      revision: 1,
      label: null,
      affected: {
        partIds: ['part-panel'],
        faceIds: ['part-panel-face-front'],
        textureIds: ['sheet-cabinet'],
      },
    })
    expect(session.document.textures).toHaveLength(2)
  })
})

// --- GLB decode + canvas stubs (pattern from loftProfile.test.ts) -------------
class TestImageData {
  readonly data: Uint8ClampedArray
  readonly width: number
  readonly height: number
  constructor(data: Uint8ClampedArray | Uint8Array | number[], width: number, height: number) {
    this.data = data instanceof Uint8ClampedArray ? data : new Uint8ClampedArray(data)
    this.width = width; this.height = height
  }
}
class TestCanvasContext {
  private image: TestImageData | null = null
  translate(): void {}
  scale(): void {}
  putImageData(image: TestImageData): void { this.image = image }
  encode(): Uint8Array {
    if (!this.image) throw new Error('no image')
    return encodePng({ width: this.image.width, height: this.image.height, data: this.image.data, channels: 4, depth: 8 })
  }
}
class TestCanvas {
  width = 1; height = 1
  private readonly context = new TestCanvasContext()
  getContext(): TestCanvasContext { return this.context }
  toBlob(cb: (b: Blob | null) => void, _t?: string, _q?: number): void {
    const bytes = this.context.encode()
    const copy = new Uint8Array(bytes.length); copy.set(bytes)
    cb(new Blob([copy], { type: 'image/png' }))
  }
}
class TestFileReader {
  result: ArrayBuffer | null = null
  onloadend: (() => void) | null = null
  readAsArrayBuffer(blob: Blob): void {
    void blob.arrayBuffer().then((buffer) => { this.result = buffer; this.onloadend?.() })
  }
}
beforeAll(() => {
  vi.stubGlobal('document', { createElement: (tag: string) => {
    if (tag !== 'canvas') throw new Error(`unexpected ${tag}`)
    return new TestCanvas()
  } })
  vi.stubGlobal('ImageData', TestImageData)
  vi.stubGlobal('FileReader', TestFileReader)
  vi.stubGlobal('self', globalThis)
  vi.stubGlobal('createImageBitmap', async () => ({ width: 1, height: 1, close: () => {} }))
})
afterAll(() => { vi.unstubAllGlobals() })

describe('create-paint-sheet GLB export', () => {
  it('named image and nearest sampler in the exported GLB', async () => {
    const start = panelDocument()
    const { session, api } = setup(start)
    expect(api.execute(batchOf([sheetCommand()])).ok).toBe(true)

    const bytes = new Uint8Array(await exportProjectGlb(session.document))
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    expect(view.getUint32(0, true)).toBe(0x46546c67)
    const jsonLen = view.getUint32(12, true)
    const json = JSON.parse(
      new TextDecoder().decode(bytes.subarray(20, 20 + jsonLen)).replace(/\0+$/u, ''),
    )
    const names = (json.images ?? []).map((image: { name?: string }) => image.name)
    expect(names).toContain('Cabinet Sheet')
    const samplers = json.samplers ?? []
    expect(samplers.length).toBeGreaterThan(0)
    for (const sampler of samplers) {
      expect(sampler.magFilter).toBe(9728) // NEAREST
      expect(sampler.minFilter).toBe(9728) // NEAREST
    }
  })
})
