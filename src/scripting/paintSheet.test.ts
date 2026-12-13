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
import { facePaintBounds } from '../paint/fillFace'
import { decodeProjectArchive, encodeProjectArchive } from '../storage/projectArchive'
import { exportProjectGlb } from '../export/exportGlb'
import { validateEditBatch, type EditBatchResult } from './editDsl'
import { createLiveEditorApi } from './liveEditorApi'
import {
  applyPatternPreset,
  applySheetRequest,
  buildPatternPresetCommand,
  previewPatternPreset,
} from '../ui/sheetPanelModel'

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

describe('draw-face-shapes batch drawing (P01)', () => {
  const FACE_ID = 'part-panel-face-top'

  function paneShapes() {
    return Array.from({ length: 8 }, (_, i) => {
      const column = i % 2
      const row = Math.floor(i / 2)
      return {
        kind: 'filled-rectangle',
        start: { x: 0.05 + column * 0.45, y: 0.03 + row * 0.24 },
        end: { x: 0.45 + column * 0.45, y: 0.21 + row * 0.24 },
        color: [20 + i * 20, 30 + i * 10, 200 - i * 20, 255],
        space: 'face',
      }
    })
  }

  function atlasOf(document: ProjectDocument) {
    const face = findFace(document, FACE_ID) as MappedFace
    return document.textures.find((texture) => texture.id === face.textureId)!
  }

  it('eight panes in one command match eight ordinary draws exactly', () => {
    const shapes = paneShapes()

    const singles = setup(panelDocument())
    const singleResult = singles.api.execute(batchOf(shapes.map((shape) => ({
      type: 'draw-face-shape',
      faceId: FACE_ID,
      ...shape,
    }))))
    expect(singleResult.ok).toBe(true)

    const batched = setup(panelDocument())
    const before = atlasOf(batched.session.document)
    const pixelsBefore = Uint8Array.from(before.pixels)
    const batchResult = batched.api.execute(batchOf([{
      type: 'draw-face-shapes',
      faceId: FACE_ID,
      shapes,
    }]))
    expect(batchResult).toMatchObject({ ok: true, revision: 1 })

    const batchedAtlas = atlasOf(batched.session.document)
    expect(Array.from(batchedAtlas.pixels))
      .toEqual(Array.from(atlasOf(singles.session.document).pixels))
    // Unrelated texels preserved: outside the face paint bounds every
    // texel (including neighboring slots) is byte-identical.
    const face = findFace(batched.session.document, FACE_ID) as MappedFace
    const bounds = facePaintBounds(before, face)!
    const width = before.width
    for (let y = 0; y < before.height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const inside = x >= bounds.x && x < bounds.x + bounds.width
          && y >= bounds.y && y < bounds.y + bounds.height
        if (inside) continue
        expect(pixelAt(batchedAtlas.pixels, width, x, y))
          .toEqual(pixelAt(pixelsBefore, width, x, y))
      }
    }
    // One undo step for the whole batch command.
    expect(batched.session.undo()).toBe(true)
    expect(Array.from(atlasOf(batched.session.document).pixels))
      .toEqual(Array.from(pixelsBefore))
  })

  it('an invalid final rectangle restores all pixels including neighboring slots', () => {
    const { session, api } = setup(panelDocument())
    const before = atlasOf(session.document)
    const pixelsBefore = Uint8Array.from(before.pixels)
    const start = session.document

    const result = api.execute(batchOf([{
      type: 'draw-face-shapes',
      faceId: FACE_ID,
      shapes: [
        ...paneShapes(),
        {
          kind: 'filled-rectangle',
          start: { x: 0, y: 0 },
          end: { x: 999999, y: 10 },
          color: [1, 2, 3, 255],
        },
      ],
    }]))
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.issues).toContainEqual(expect.objectContaining({
        code: 'invalid-pixel-coordinate',
        path: 'commands[0].shapes[8].end.x',
        commandIndex: 0,
      }))
    }
    expect(session.document).toBe(start)
    expect(Array.from(atlasOf(session.document).pixels))
      .toEqual(Array.from(pixelsBefore))
  })

  it('preflights shape count and raster cost before writing', () => {
    const { session, api } = setup(panelDocument())
    const start = session.document

    const tooMany = api.execute(batchOf([{
      type: 'draw-face-shapes',
      faceId: FACE_ID,
      shapes: Array.from({ length: 257 }, () => paneShapes()[0]),
    }]))
    expect(tooMany.ok).toBe(false)
    if (!tooMany.ok) {
      expect(tooMany.issues).toContainEqual(expect.objectContaining({
        code: 'invalid-draw-shapes',
        path: 'commands[0].shapes',
        commandIndex: 0,
        field: 'shapes',
      }))
    }

    const badKind = validateEditBatch(batchOf([{
      type: 'draw-face-shapes',
      faceId: FACE_ID,
      shapes: [paneShapes()[0], { ...paneShapes()[1], kind: 'sparkle' }],
    }]))
    expect(badKind).toContainEqual(expect.objectContaining({
      code: 'invalid-shape',
      path: 'commands[0].shapes[1].kind',
      commandIndex: 0,
    }))
    expect(session.document).toBe(start)
  })

  it('rejects raster cost over the per-command budget before allocation', () => {
    const part = createPart({
      id: 'part-big',
      name: 'Big',
      mesh: {
        vertices: [
          { id: 'vertex-big-0', position: { x: -1, y: 0, z: 0 } },
          { id: 'vertex-big-1', position: { x: 1, y: 0, z: 0 } },
          { id: 'vertex-big-2', position: { x: 1, y: 2, z: 0 } },
          { id: 'vertex-big-3', position: { x: -1, y: 2, z: 0 } },
        ],
        faces: [{
          id: 'face-big-front',
          vertexIds: ['vertex-big-0', 'vertex-big-1', 'vertex-big-2', 'vertex-big-3'],
          baseColor: [10, 10, 10, 255],
          textureId: 'texture-big',
          slot: 0,
          uvs: [
            { u: 0, v: 0 }, { u: 1, v: 0 }, { u: 1, v: 1 }, { u: 0, v: 1 },
          ],
        }],
      },
    })
    const doc = createProject({
      id: 'project-big',
      name: 'Big',
      parts: [part],
      textures: [{
        id: 'texture-big',
        ownerPartId: 'part-big',
        width: 1024,
        height: 64,
        pixels: new Uint8Array(1024 * 64 * 4).fill(7),
      }],
    })
    const { session, api } = setup(doc)
    const start = session.document
    // 17 full-face fills: 17 * 1024 * 64 = 1,114,112 candidate visits,
    // over the 1,048,576 budget.
    const result = api.execute(batchOf([{
      type: 'draw-face-shapes',
      faceId: 'face-big-front',
      shapes: Array.from({ length: 17 }, () => ({
        kind: 'filled-rectangle',
        start: { x: 0, y: 0 },
        end: { x: 1023, y: 63 },
        color: [1, 2, 3, 255],
      })),
    }]))
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.issues).toContainEqual(expect.objectContaining({
        code: 'paint-cost-exceeded',
        path: 'commands[0].shapes',
        commandIndex: 0,
        field: 'shapes',
      }))
    }
    expect(session.document).toBe(start)
  })
})

describe('paint-pattern window-grid (P02)', () => {
  const FACE_A = 'part-a-face-front'
  const FACE_B = 'part-b-face-front'
  const PANE = [200, 40, 40, 255]

  function tiltedDocument(mappedFaceIds: string[]): ProjectDocument {
    const facet = (id: string, yawDegrees: number) => {
      const half = (yawDegrees * Math.PI) / 360
      return createPrimitivePart({
        id,
        name: id,
        kind: 'box',
        transform: {
          position: { x: 0, y: 0, z: 0 },
          rotation: { x: 0, y: Math.sin(half), z: 0, w: Math.cos(half) },
          scale: { x: 2, y: 1, z: 0.5 },
          pivot: { x: 0, y: 0, z: 0 },
        },
      })
    }
    let doc = createProject({
      id: 'project-facets',
      name: 'Facets',
      parts: [facet('part-a', 30), facet('part-b', -25)],
    })
    for (const faceId of mappedFaceIds) {
      const partId = faceId === FACE_A ? 'part-a' : 'part-b'
      doc = allocateUv(doc, partId, [faceId]).document
    }
    return doc
  }

  function atlasOf(document: ProjectDocument) {
    const face = findFace(document, FACE_A) as MappedFace
    return document.textures.find((texture) => texture.id === face.textureId)!
  }

  function paneCenter(
    document: ProjectDocument,
    faceId: string,
    column: number,
    row: number,
    columns: number,
    rows: number,
  ): number[] {
    const face = findFace(document, faceId) as MappedFace
    const texture = document.textures.find((t) => t.id === face.textureId)!
    const bounds = facePaintBounds(texture, face)!
    const x = bounds.x + Math.floor(((column + 0.5) / columns) * bounds.width)
    const y = bounds.y + Math.floor(((row + 0.5) / rows) * bounds.height)
    return pixelAt(texture.pixels, texture.width, x, y)
  }

  const patternCommand = (overrides: Record<string, unknown> = {}) => ({
    type: 'paint-pattern',
    selector: { faceIds: [FACE_A, FACE_B] },
    pattern: 'window-grid',
    color: [...PANE],
    columns: 2,
    rows: 2,
    ...overrides,
  })

  it('paints alternating windows on two tilted facets and preserves the rest', () => {
    const doc = tiltedDocument([FACE_A, FACE_B])
    const { session, api } = setup(doc)
    const before = atlasOf(session.document)
    const pixelsBefore = Uint8Array.from(before.pixels)

    const result = api.execute(batchOf([patternCommand()]))
    expect(result).toMatchObject({ ok: true, revision: 1 })
    expect(result.ok && result.affected.faceIds).toEqual(
      expect.arrayContaining([FACE_A, FACE_B]),
    )

    for (const faceId of [FACE_A, FACE_B]) {
      // Painted parity cells (0,0) and (1,1) carry the pane colour...
      expect(paneCenter(session.document, faceId, 0, 0, 2, 2)).toEqual([...PANE])
      expect(paneCenter(session.document, faceId, 1, 1, 2, 2)).toEqual([...PANE])
      // ...alternating cells keep their original texels.
      const face = findFace(doc, faceId) as MappedFace
      const texture = doc.textures.find((t) => t.id === face.textureId)!
      const bounds = facePaintBounds(texture, face)!
      for (const [column, row] of [[1, 0], [0, 1]] as const) {
        const x = bounds.x + Math.floor(((column + 0.5) / 2) * bounds.width)
        const y = bounds.y + Math.floor(((row + 0.5) / 2) * bounds.height)
        expect(paneCenter(session.document, faceId, column, row, 2, 2))
          .toEqual(pixelAt(pixelsBefore, before.width, x, y))
      }
    }
    // One undo step restores the atlas.
    expect(session.undo()).toBe(true)
    expect(Array.from(atlasOf(session.document).pixels))
      .toEqual(Array.from(pixelsBefore))
  })

  it('explicit faceRef target paints one facet only', () => {
    const doc = tiltedDocument([FACE_A, FACE_B])
    const { session, api } = setup(doc)
    const result = api.execute(batchOf([{
      type: 'paint-pattern',
      faceRef: { partId: 'part-a', name: 'front' },
      pattern: 'window-grid',
      color: [...PANE],
      columns: 2,
      rows: 2,
    }]))
    expect(result.ok).toBe(true)
    expect(paneCenter(session.document, FACE_A, 0, 0, 2, 2)).toEqual([...PANE])
    const faceB = findFace(doc, FACE_B) as MappedFace
    const textureB = doc.textures.find((t) => t.id === faceB.textureId)!
    const boundsB = facePaintBounds(textureB, faceB)!
    const original = pixelAt(textureB.pixels, textureB.width, boundsB.x, boundsB.y)
    expect(paneCenter(session.document, FACE_B, 0, 0, 2, 2)).not.toEqual([...PANE])
    expect(paneCenter(session.document, FACE_B, 0, 0, 2, 2)).toEqual(original)
  })

  it('a locked or unmapped member aborts all writes', () => {
    // Locked member.
    const locked = setup(tiltedDocument([FACE_A, FACE_B]), ['part-b'])
    const lockedStart = locked.session.document
    const lockedPixels = Uint8Array.from(atlasOf(lockedStart).pixels)
    const lockedResult = locked.api.execute(batchOf([patternCommand()]))
    expect(lockedResult.ok).toBe(false)
    if (!lockedResult.ok) {
      expect(lockedResult.issues).toContainEqual(expect.objectContaining({
        code: 'part-locked',
        path: 'commands[0].selector',
      }))
    }
    expect(locked.session.document).toBe(lockedStart)
    expect(Array.from(atlasOf(locked.session.document).pixels))
      .toEqual(Array.from(lockedPixels))

    // Unmapped member (only FACE_A allocated).
    const unmapped = setup(tiltedDocument([FACE_A]))
    const unmappedStart = unmapped.session.document
    const unmappedPixels = Uint8Array.from(atlasOf(unmappedStart).pixels)
    const unmappedResult = unmapped.api.execute(batchOf([patternCommand()]))
    expect(unmappedResult.ok).toBe(false)
    if (!unmappedResult.ok) {
      expect(unmappedResult.issues).toContainEqual(expect.objectContaining({
        code: 'unmapped-face',
        path: 'commands[0].selector',
      }))
    }
    expect(unmapped.session.document).toBe(unmappedStart)
    expect(Array.from(atlasOf(unmapped.session.document).pixels))
      .toEqual(Array.from(unmappedPixels))
  })

  it('validates target exclusivity, pattern name and grid bounds', () => {
    const cases: Array<{ raw: unknown; code: string; path: string }> = [
      {
        raw: batchOf([patternCommand({ faceId: FACE_A })]),
        code: 'invalid-face-reference',
        path: 'commands[0].selector',
      },
      {
        raw: batchOf([{ type: 'paint-pattern', pattern: 'window-grid', color: [...PANE] }]),
        code: 'missing-field',
        path: 'commands[0].faceId',
      },
      {
        raw: batchOf([patternCommand({ pattern: 'checker-blitz' })]),
        code: 'invalid-paint-pattern',
        path: 'commands[0].pattern',
      },
      {
        raw: batchOf([patternCommand({ columns: 0 })]),
        code: 'invalid-count',
        path: 'commands[0].columns',
      },
      {
        raw: batchOf([patternCommand({ phase: 2 })]),
        code: 'invalid-paint-pattern',
        path: 'commands[0].phase',
      },
    ]
    for (const { raw, code, path } of cases) {
      expect(validateEditBatch(raw)).toContainEqual(
        expect.objectContaining({ code, path, commandIndex: 0 }),
      )
    }
  })

  it('rejects combined raster cost over budget before writing', () => {
    const bigFace = (partId: string, faceId: string, textureId: string) =>
      createPart({
        id: partId,
        name: partId,
        mesh: {
          vertices: [
            { id: `${partId}-v0`, position: { x: -1, y: 0, z: 0 } },
            { id: `${partId}-v1`, position: { x: 1, y: 0, z: 0 } },
            { id: `${partId}-v2`, position: { x: 1, y: 2, z: 0 } },
            { id: `${partId}-v3`, position: { x: -1, y: 2, z: 0 } },
          ],
          faces: [{
            id: faceId,
            vertexIds: [`${partId}-v0`, `${partId}-v1`, `${partId}-v2`, `${partId}-v3`],
            baseColor: [10, 10, 10, 255],
            textureId,
            slot: 0,
            uvs: [{ u: 0, v: 0 }, { u: 1, v: 0 }, { u: 1, v: 1 }, { u: 0, v: 1 }],
          }],
        },
      })
    const doc = createProject({
      id: 'project-big-pattern',
      name: 'BigPattern',
      parts: [
        bigFace('part-big-a', 'face-big-a', 'texture-big-a'),
        bigFace('part-big-b', 'face-big-b', 'texture-big-b'),
      ],
      textures: [
        {
          id: 'texture-big-a', ownerPartId: 'part-big-a',
          width: 2048, height: 1024,
          pixels: new Uint8Array(2048 * 1024 * 4).fill(7),
        },
        {
          id: 'texture-big-b', ownerPartId: 'part-big-b',
          width: 2048, height: 2048,
          pixels: new Uint8Array(2048 * 2048 * 4).fill(7),
        },
      ],
    })
    const { session, api } = setup(doc)
    const start = session.document
    // One 1x1 pane per face covers the centred half of each face:
    // 524,288 visits on the 2048x1024 face and 1,048,576 on the
    // 2048x2048 face — the pair exceeds the budget.
    const result = api.execute(batchOf([{
      type: 'paint-pattern',
      selector: { faceIds: ['face-big-a', 'face-big-b'] },
      pattern: 'window-grid',
      color: [1, 2, 3, 255],
      columns: 1,
      rows: 1,
    }]))
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.issues).toContainEqual(expect.objectContaining({
        code: 'paint-cost-exceeded',
        path: 'commands[0].pattern',
        commandIndex: 0,
        field: 'pattern',
      }))
    }
    expect(session.document).toBe(start)
  })
})

describe('industrial-panels seeded patches (P03)', () => {
  const FACE_A = 'part-a-face-front'
  const FACE_B = 'part-b-face-front'
  const PALETTE = [
    [200, 30, 30, 255],
    [30, 200, 30, 255],
    [30, 30, 200, 255],
  ]

  function tiltedDocument(): ProjectDocument {
    const facet = (id: string, yawDegrees: number) => {
      const half = (yawDegrees * Math.PI) / 360
      return createPrimitivePart({
        id,
        name: id,
        kind: 'box',
        transform: {
          position: { x: 0, y: 0, z: 0 },
          rotation: { x: 0, y: Math.sin(half), z: 0, w: Math.cos(half) },
          scale: { x: 2, y: 1, z: 0.5 },
          pivot: { x: 0, y: 0, z: 0 },
        },
      })
    }
    const solid = createProject({
      id: 'project-panels',
      name: 'Panels',
      parts: [facet('part-a', 30), facet('part-b', -25)],
    })
    return allocateUv(solid, 'part-b', [FACE_B])
      .document
  }

  function twoFacetDocument(): ProjectDocument {
    const one = tiltedDocument()
    return allocateUv(one, 'part-a', [FACE_A]).document
  }

  function panelsCommand(overrides: Record<string, unknown> = {}) {
    return {
      type: 'industrial-panels',
      selector: { faceIds: [FACE_A, FACE_B] },
      seed: 42,
      density: 0.5,
      palette: PALETTE.map((color) => [...color]),
      pitch: 8,
      ...overrides,
    }
  }

  function atlasPixels(document: ProjectDocument): number[] {
    const face = findFace(document, FACE_A) as MappedFace
    const texture = document.textures.find((t) => t.id === face.textureId)!
    return Array.from(texture.pixels)
  }

  it('equal seed and input yield equal slot bytes across runs', () => {
    const first = setup(twoFacetDocument())
    const second = setup(twoFacetDocument())
    expect(first.api.execute(batchOf([panelsCommand()])).ok).toBe(true)
    expect(second.api.execute(batchOf([panelsCommand()])).ok).toBe(true)
    expect(atlasPixels(second.session.document))
      .toEqual(atlasPixels(first.session.document))
  })

  it('different seeds alter placement and preserve surrounding pixels', () => {
    const start = twoFacetDocument()
    const face = findFace(start, FACE_A) as MappedFace
    const texture = start.textures.find((t) => t.id === face.textureId)!
    const bounds = facePaintBounds(texture, face)!
    const pixelsBefore = Array.from(texture.pixels)

    const seeded = setup(twoFacetDocument())
    expect(seeded.api.execute(batchOf([panelsCommand()])).ok).toBe(true)
    const other = setup(twoFacetDocument())
    expect(other.api.execute(batchOf([panelsCommand({ seed: 43 })])).ok).toBe(true)

    const seededPixels = atlasPixels(seeded.session.document)
    const otherPixels = atlasPixels(other.session.document)
    expect(otherPixels).not.toEqual(seededPixels)

    // Surroundings preserved: outside both faces' paint bounds (the
    // other facet shares this atlas), every texel is unchanged, and
    // unpainted (non-panel) cells inside the bounds keep originals.
    const faceB = findFace(start, FACE_B) as MappedFace
    const boundsB = facePaintBounds(texture, faceB)!
    const insideEither = (x: number, y: number) =>
      (x >= bounds.x && x < bounds.x + bounds.width && y >= bounds.y && y < bounds.y + bounds.height)
      || (x >= boundsB.x && x < boundsB.x + boundsB.width && y >= boundsB.y && y < boundsB.y + boundsB.height)
    let preserved = 0
    let painted = 0
    for (let y = 0; y < texture.height; y += 1) {
      for (let x = 0; x < texture.width; x += 1) {
        const offset = (y * texture.width + x) * 4
        const before = pixelsBefore.slice(offset, offset + 4)
        const after = seededPixels.slice(offset, offset + 4)
        if (!insideEither(x, y)) {
          expect(after).toEqual(before)
        } else if (after.join(',') === before.join(',')) {
          preserved += 1
        } else {
          painted += 1
        }
      }
    }
    expect(painted).toBeGreaterThan(0)
    expect(preserved).toBeGreaterThan(0)
  })

  it('density 0 paints nothing and density 1 panels every cell', () => {
    const empty = setup(twoFacetDocument())
    const before = atlasPixels(empty.session.document)
    expect(empty.api.execute(batchOf([panelsCommand({ density: 0 })])).ok).toBe(true)
    expect(atlasPixels(empty.session.document)).toEqual(before)

    const full = setup(twoFacetDocument())
    expect(full.api.execute(batchOf([panelsCommand({ density: 1 })])).ok).toBe(true)
    const face = findFace(full.session.document, FACE_A) as MappedFace
    const texture = full.session.document.textures.find((t) => t.id === face.textureId)!
    const bounds = facePaintBounds(texture, face)!
    const columns = Math.ceil(bounds.width / 8)
    for (let row = 0; row < Math.ceil(bounds.height / 8); row += 1) {
      for (let column = 0; column < columns; column += 1) {
        const x = Math.min(bounds.x + column * 8 + 2, bounds.x + bounds.width - 1)
        const y = Math.min(bounds.y + row * 8 + 2, bounds.y + bounds.height - 1)
        const pixel = pixelAt(texture.pixels, texture.width, x, y)
        const inPalette = PALETTE.some((color) => color.join(',') === pixel.join(','))
        expect(inPalette).toBe(true)
      }
    }
  })

  it('locked members and validation failures abort before any write', () => {
    const locked = setup(twoFacetDocument(), ['part-b'])
    const start = locked.session.document
    const before = atlasPixels(start)
    const result = locked.api.execute(batchOf([panelsCommand()]))
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.issues).toContainEqual(expect.objectContaining({
        code: 'part-locked',
        path: 'commands[0].selector',
      }))
    }
    expect(locked.session.document).toBe(start)
    expect(atlasPixels(locked.session.document)).toEqual(before)

    const cases: Array<{ raw: unknown; code: string; path: string }> = [
      {
        raw: batchOf([panelsCommand({ density: 1.5 })]),
        code: 'invalid-density',
        path: 'commands[0].density',
      },
      {
        raw: batchOf([panelsCommand({ seed: -1 })]),
        code: 'invalid-seed',
        path: 'commands[0].seed',
      },
      {
        raw: batchOf([panelsCommand({ palette: [[1, 2, 3, 255]] })]),
        code: 'invalid-palette',
        path: 'commands[0].palette',
      },
      {
        raw: batchOf([panelsCommand({ pitch: 0 })]),
        code: 'invalid-count',
        path: 'commands[0].pitch',
      },
    ]
    for (const { raw, code, path } of cases) {
      expect(validateEditBatch(raw)).toContainEqual(
        expect.objectContaining({ code, path, commandIndex: 0 }),
      )
    }
    expect(locked.session.document).toBe(start)
  })

  it('rejects candidate visits over budget before writing', () => {
    const part = createPart({
      id: 'part-big',
      name: 'Big',
      mesh: {
        vertices: [
          { id: 'vertex-big-0', position: { x: -1, y: 0, z: 0 } },
          { id: 'vertex-big-1', position: { x: 1, y: 0, z: 0 } },
          { id: 'vertex-big-2', position: { x: 1, y: 2, z: 0 } },
          { id: 'vertex-big-3', position: { x: -1, y: 2, z: 0 } },
        ],
        faces: [{
          id: 'face-big-front',
          vertexIds: ['vertex-big-0', 'vertex-big-1', 'vertex-big-2', 'vertex-big-3'],
          baseColor: [10, 10, 10, 255],
          textureId: 'texture-big',
          slot: 0,
          uvs: [{ u: 0, v: 0 }, { u: 1, v: 0 }, { u: 1, v: 1 }, { u: 0, v: 1 }],
        }],
      },
    })
    const doc = createProject({
      id: 'project-big-panels',
      name: 'BigPanels',
      parts: [part],
      textures: [{
        id: 'texture-big',
        ownerPartId: 'part-big',
        width: 2048,
        height: 1024,
        pixels: new Uint8Array(2048 * 1024 * 4).fill(7),
      }],
    })
    const { session, api } = setup(doc)
    const start = session.document
    const result = api.execute(batchOf([{
      type: 'industrial-panels',
      faceId: 'face-big-front',
      seed: 1,
      density: 1,
      palette: PALETTE.map((color) => [...color]),
      pitch: 1,
    }]))
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.issues).toContainEqual(expect.objectContaining({
        code: 'paint-cost-exceeded',
        path: 'commands[0].seed',
        commandIndex: 0,
        field: 'seed',
      }))
    }
    expect(session.document).toBe(start)
  })
})

describe('vent and grille slat patterns (P04)', () => {
  const FACE_ID = 'part-panel-face-top'
  const SLAT = [30, 200, 160, 255]

  function atlasOf(document: ProjectDocument) {
    const face = findFace(document, FACE_ID) as MappedFace
    return document.textures.find((texture) => texture.id === face.textureId)!
  }

  function texelAt(document: ProjectDocument, x: number, y: number): number[] {
    const atlas = atlasOf(document)
    return pixelAt(atlas.pixels, atlas.width, x, y)
  }

  function boundsOf(document: ProjectDocument) {
    const atlas = atlasOf(document)
    const face = findFace(document, FACE_ID) as MappedFace
    return facePaintBounds(atlas, face)!
  }

  const ventCommand = (overrides: Record<string, unknown> = {}) => ({
    type: 'paint-pattern',
    faceId: FACE_ID,
    pattern: 'vent',
    color: [...SLAT],
    pitch: 8,
    ...overrides,
  })

  it('paints alternating horizontal slats at pitch 8 and pitch 32', () => {
    const doc = panelDocument()
    const bounds = boundsOf(doc)
    const midX = bounds.x + Math.floor(bounds.width / 2)

    const at8 = setup(panelDocument())
    expect(at8.api.execute(batchOf([ventCommand()])).ok).toBe(true)
    expect(texelAt(at8.session.document, midX, bounds.y + 1)).toEqual([...SLAT])
    expect(texelAt(at8.session.document, midX, bounds.y + 6))
      .toEqual(texelAt(doc, midX, bounds.y + 6))
    expect(texelAt(at8.session.document, midX, bounds.y + 9)).toEqual([...SLAT])

    const at32 = setup(panelDocument())
    expect(at32.api.execute(batchOf([ventCommand({ pitch: 32 })])).ok).toBe(true)
    expect(texelAt(at32.session.document, midX, bounds.y + 2)).toEqual([...SLAT])
    expect(texelAt(at32.session.document, midX, bounds.y + 20))
      .toEqual(texelAt(doc, midX, bounds.y + 20))
  })

  it('crossed grille adds perpendicular bars; border frames the vent', () => {
    const doc = panelDocument()
    const bounds = boundsOf(doc)
    const midX = bounds.x + Math.floor(bounds.width / 2)

    const grille = setup(panelDocument())
    expect(grille.api.execute(batchOf([ventCommand({ pattern: 'grille' })])).ok).toBe(true)
    expect(texelAt(grille.session.document, midX, bounds.y + 1)).toEqual([...SLAT])
    expect(texelAt(grille.session.document, bounds.x + 1, bounds.y + 6)).toEqual([...SLAT])

    const ventOnly = setup(panelDocument())
    expect(ventOnly.api.execute(batchOf([ventCommand()])).ok).toBe(true)
    expect(texelAt(ventOnly.session.document, bounds.x + 1, bounds.y + 6))
      .toEqual(texelAt(doc, bounds.x + 1, bounds.y + 6))

    const bordered = setup(panelDocument())
    expect(bordered.api.execute(batchOf([ventCommand({ border: true })])).ok).toBe(true)
    expect(texelAt(bordered.session.document, bounds.x, bounds.y + 6)).toEqual([...SLAT])
  })

  it('vertical axis transposes the slats', () => {
    const doc = panelDocument()
    const bounds = boundsOf(doc)
    const midY = bounds.y + Math.floor(bounds.height / 2)
    const vent = setup(panelDocument())
    expect(vent.api.execute(batchOf([ventCommand({ axis: 'vertical' })])).ok).toBe(true)
    expect(texelAt(vent.session.document, bounds.x + 1, midY)).toEqual([...SLAT])
    expect(texelAt(vent.session.document, bounds.x + 6, midY))
      .toEqual(texelAt(doc, bounds.x + 6, midY))
  })

  it('out-of-range slat inputs leave the atlas intact', () => {
    const { session, api } = setup(panelDocument())
    void api
    const start = session.document
    const before = Array.from(atlasOf(start).pixels)

    const cases: Array<{ raw: unknown; code: string; path: string }> = [
      {
        raw: batchOf([ventCommand({ pitch: 0 })]),
        code: 'invalid-count',
        path: 'commands[0].pitch',
      },
      {
        raw: batchOf([ventCommand({ pitch: 1025 })]),
        code: 'invalid-count',
        path: 'commands[0].pitch',
      },
      {
        raw: batchOf([ventCommand({ axis: 'diagonal' })]),
        code: 'invalid-paint-pattern',
        path: 'commands[0].axis',
      },
      {
        raw: batchOf([ventCommand({ columns: 2 })]),
        code: 'invalid-paint-pattern',
        path: 'commands[0].columns',
      },
      {
        raw: batchOf([{
          type: 'paint-pattern',
          faceId: FACE_ID,
          pattern: 'window-grid',
          color: [...SLAT],
          pitch: 8,
        }]),
        code: 'invalid-paint-pattern',
        path: 'commands[0].pitch',
      },
    ]
    for (const { raw, code, path } of cases) {
      expect(validateEditBatch(raw)).toContainEqual(
        expect.objectContaining({ code, path, commandIndex: 0 }),
      )
    }

    const locked = setup(panelDocument(), ['part-panel'])
    const lockedStart = locked.session.document
    const result = locked.api.execute(batchOf([ventCommand({ border: true })]))
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.issues).toContainEqual(expect.objectContaining({
        code: 'part-locked',
        path: 'commands[0].faceId',
      }))
    }
    expect(locked.session.document).toBe(lockedStart)
    expect(session.document).toBe(start)
    expect(Array.from(atlasOf(session.document).pixels)).toEqual(before)
  })
})

describe('hazard bands and dotted lights (P05)', () => {
  const FACE_ID = 'part-panel-face-top'
  const PAINT = [240, 180, 0, 255]

  function atlasOf(document: ProjectDocument) {
    const face = findFace(document, FACE_ID) as MappedFace
    return document.textures.find((texture) => texture.id === face.textureId)!
  }

  function texelAt(document: ProjectDocument, x: number, y: number): number[] {
    const atlas = atlasOf(document)
    return pixelAt(atlas.pixels, atlas.width, x, y)
  }

  function boundsOf(document: ProjectDocument) {
    const atlas = atlasOf(document)
    const face = findFace(document, FACE_ID) as MappedFace
    return facePaintBounds(atlas, face)!
  }

  const hazardCommand = (overrides: Record<string, unknown> = {}) => ({
    type: 'paint-pattern',
    faceId: FACE_ID,
    pattern: 'hazard-bands',
    color: [...PAINT],
    pitch: 8,
    width: 4,
    ...overrides,
  })

  it('paints diagonal hazard bands with pitch, width and phase', () => {
    const doc = panelDocument()
    const bounds = boundsOf(doc)
    const { session, api } = setup(panelDocument())
    expect(api.execute(batchOf([hazardCommand()])).ok).toBe(true)
    const painted = (dx: number, dy: number) =>
      texelAt(session.document, bounds.x + dx, bounds.y + dy)
    // d = dx+dy; painted iff d % 8 < 4.
    expect(painted(0, 0)).toEqual([...PAINT])
    expect(painted(1, 0)).toEqual([...PAINT])
    expect(painted(4, 0)).toEqual(texelAt(doc, bounds.x + 4, bounds.y))
    expect(painted(3, 1)).toEqual(texelAt(doc, bounds.x + 3, bounds.y + 1))
    expect(painted(4, 4)).toEqual([...PAINT])
    expect(painted(0, 4)).toEqual(texelAt(doc, bounds.x, bounds.y + 4))

    const shifted = setup(panelDocument())
    expect(shifted.api.execute(batchOf([hazardCommand({ phase: 2 })])).ok).toBe(true)
    // Phase 2: (2,0) has d+phase = 4, falling in the gap now.
    expect(texelAt(shifted.session.document, bounds.x + 2, bounds.y))
      .toEqual(texelAt(doc, bounds.x + 2, bounds.y))
    expect(texelAt(shifted.session.document, bounds.x, bounds.y)).toEqual([...PAINT])
  })

  it('paints separated light dots in an aligned grid', () => {
    const doc = panelDocument()
    const bounds = boundsOf(doc)
    const { session, api } = setup(panelDocument())
    expect(api.execute(batchOf([{
      type: 'paint-pattern',
      faceId: FACE_ID,
      pattern: 'dotted-lights',
      color: [...PAINT],
      pitch: 8,
      width: 4,
    }])).ok).toBe(true)
    const at = (dx: number, dy: number) => texelAt(session.document, bounds.x + dx, bounds.y + dy)
    // Dot bounding boxes are centred in each 8x8 cell (offset 2..5).
    expect(at(3, 3)).toEqual([...PAINT])
    expect(at(11, 3)).toEqual([...PAINT])
    expect(at(3, 11)).toEqual([...PAINT])
    // Cell corners and inter-dot gaps keep original texels (ellipse
    // inscribed in the 4x4 box leaves its corners unpainted).
    expect(at(0, 0)).toEqual(texelAt(doc, bounds.x, bounds.y))
    expect(at(2, 2)).toEqual(texelAt(doc, bounds.x + 2, bounds.y + 2))
    expect(at(7, 3)).toEqual(texelAt(doc, bounds.x + 7, bounds.y + 3))
  })

  it('tiny faces clip hazard bands without wraparound', () => {
    const part = createPart({
      id: 'part-tiny',
      name: 'Tiny',
      mesh: {
        vertices: [
          { id: 'vertex-tiny-0', position: { x: -1, y: 0, z: 0 } },
          { id: 'vertex-tiny-1', position: { x: 1, y: 0, z: 0 } },
          { id: 'vertex-tiny-2', position: { x: 1, y: 2, z: 0 } },
          { id: 'vertex-tiny-3', position: { x: -1, y: 2, z: 0 } },
        ],
        faces: [{
          id: 'face-tiny-front',
          vertexIds: ['vertex-tiny-0', 'vertex-tiny-1', 'vertex-tiny-2', 'vertex-tiny-3'],
          baseColor: [10, 10, 10, 255],
          textureId: 'texture-tiny',
          slot: 0,
          uvs: [{ u: 0, v: 0 }, { u: 1, v: 0 }, { u: 1, v: 1 }, { u: 0, v: 1 }],
        }],
      },
    })
    const doc = createProject({
      id: 'project-tiny',
      name: 'Tiny',
      parts: [part],
      textures: [{
        id: 'texture-tiny',
        ownerPartId: 'part-tiny',
        width: 4,
        height: 4,
        pixels: new Uint8Array(4 * 4 * 4).fill(7),
      }],
    })
    const { session, api } = setup(doc)
    expect(api.execute(batchOf([{
      type: 'paint-pattern',
      faceId: 'face-tiny-front',
      pattern: 'hazard-bands',
      color: [250, 250, 250, 255],
      pitch: 8,
      width: 4,
    }])).ok).toBe(true)
    const pixels = session.document.textures[0].pixels
    const at = (x: number, y: number) => pixelAt(pixels, 4, x, y)
    expect(at(0, 0)).toEqual([250, 250, 250, 255])
    expect(at(3, 0)).toEqual([250, 250, 250, 255])
    expect(at(0, 3)).toEqual([250, 250, 250, 255])
    // d = 6 is in the gap; a wraparound bug would paint the far corner.
    expect(at(3, 3)).toEqual([7, 7, 7, 7])
  })

  it('rejects cross-family fields and out-of-range width/pitch/phase atomically', () => {
    const { session, api } = setup(panelDocument())
    const start = session.document
    const before = Array.from(atlasOf(start).pixels)
    const cases: Array<{ raw: unknown; code: string; path: string }> = [
      {
        raw: batchOf([hazardCommand({ columns: 2 })]),
        code: 'invalid-paint-pattern',
        path: 'commands[0].columns',
      },
      {
        raw: batchOf([hazardCommand({ axis: 'horizontal' })]),
        code: 'invalid-paint-pattern',
        path: 'commands[0].axis',
      },
      {
        raw: batchOf([{
          type: 'paint-pattern',
          faceId: FACE_ID,
          pattern: 'vent',
          color: [...PAINT],
          width: 4,
        }]),
        code: 'invalid-paint-pattern',
        path: 'commands[0].width',
      },
      {
        raw: batchOf([hazardCommand({ width: 9 })]),
        code: 'invalid-paint-pattern',
        path: 'commands[0].width',
      },
      {
        raw: batchOf([hazardCommand({ pitch: 0 })]),
        code: 'invalid-count',
        path: 'commands[0].pitch',
      },
      {
        raw: batchOf([hazardCommand({ phase: -1 })]),
        code: 'invalid-paint-pattern',
        path: 'commands[0].phase',
      },
    ]
    for (const { raw, code, path } of cases) {
      const issues = validateEditBatch(raw)
      expect(issues).toContainEqual(
        expect.objectContaining({ code, path, commandIndex: 0 }),
      )
      expect(api.execute(raw).ok).toBe(false)
    }
    expect(session.document).toBe(start)
    expect(Array.from(atlasOf(session.document).pixels)).toEqual(before)
  })
})

describe('panel seams and seeded edge wear (P06)', () => {
  const FACE_ID = 'part-panel-face-top'
  const PANEL = [80, 90, 100, 255]
  const SEAM = [10, 10, 12, 255]
  const WEAR = [230, 220, 180, 255]

  function atlasOf(document: ProjectDocument) {
    const face = findFace(document, FACE_ID) as MappedFace
    return document.textures.find((texture) => texture.id === face.textureId)!
  }

  function texelAt(document: ProjectDocument, x: number, y: number): number[] {
    const atlas = atlasOf(document)
    return pixelAt(atlas.pixels, atlas.width, x, y)
  }

  function boundsOf(document: ProjectDocument) {
    const atlas = atlasOf(document)
    const face = findFace(document, FACE_ID) as MappedFace
    return facePaintBounds(atlas, face)!
  }

  const panelsCommand = (overrides: Record<string, unknown> = {}) => ({
    type: 'industrial-panels',
    faceId: FACE_ID,
    seed: 42,
    density: 1,
    palette: [[...PANEL], [70, 60, 50, 255]],
    pitch: 8,
    ...overrides,
  })

  it('paints edge-only seams after panels, centers untouched by seams', () => {
    const doc = panelDocument()
    const bounds = boundsOf(doc)
    const { session, api } = setup(panelDocument())
    expect(api.execute(batchOf([panelsCommand({ seamColor: [...SEAM] })])).ok).toBe(true)
    // Cell corner and internal boundary are seam colour...
    expect(texelAt(session.document, bounds.x, bounds.y)).toEqual([...SEAM])
    expect(texelAt(session.document, bounds.x + 8, bounds.y + 4)).toEqual([...SEAM])
    expect(texelAt(session.document, bounds.x + 4, bounds.y + 8)).toEqual([...SEAM])
    // ...while panel centers keep their panel colour.
    expect(texelAt(session.document, bounds.x + 4, bounds.y + 4)).toEqual([...PANEL])
    expect(texelAt(doc, bounds.x + 4, bounds.y + 4)).not.toEqual([...SEAM])
  })

  it('seeded edge wear chips perimeters only and is reproducible', () => {
    const run = () => {
      const { session, api } = setup(panelDocument())
      expect(api.execute(batchOf([panelsCommand({
        wearColor: [...WEAR],
        wearDensity: 0.5,
      })])).ok).toBe(true)
      return session
    }
    const first = run()
    const second = run()
    expect(Array.from(atlasOf(second.document).pixels))
      .toEqual(Array.from(atlasOf(first.document).pixels))

    const doc = panelDocument()
    const bounds = boundsOf(doc)
    // Unworn center intact: cell centers are panel colours, never wear.
    for (const [dx, dy] of [[4, 4], [12, 4], [4, 12], [12, 12]] as const) {
      expect(texelAt(first.document, bounds.x + dx, bounds.y + dy))
        .not.toEqual([...WEAR])
    }
    // Some perimeter texels chipped, some preserved.
    let chipped = 0
    let preserved = 0
    for (let x = bounds.x; x < bounds.x + bounds.width; x += 1) {
      const pixel = texelAt(first.document, x, bounds.y)
      if (pixel.join(',') === WEAR.join(',')) chipped += 1
      else preserved += 1
    }
    expect(chipped).toBeGreaterThan(0)
    expect(preserved).toBeGreaterThan(0)
    void doc
  })

  it('tone variation stays seeded and subtle per panel', () => {
    const run = () => {
      const { session, api } = setup(panelDocument())
      expect(api.execute(batchOf([panelsCommand({ toneVariation: 0.2 })])).ok).toBe(true)
      return session
    }
    const first = run()
    const second = run()
    expect(Array.from(atlasOf(second.document).pixels))
      .toEqual(Array.from(atlasOf(first.document).pixels))
    const bounds = boundsOf(first.document)
    const raw = new Set([PANEL.join(','), '70,60,50,255'])
    let shifted = 0
    for (let row = 0; row < 4; row += 1) {
      for (let column = 0; column < 4; column += 1) {
        const pixel = texelAt(
          first.document, bounds.x + column * 8 + 4, bounds.y + row * 8 + 4,
        )
        if (!raw.has(pixel.join(','))) shifted += 1
      }
    }
    expect(shifted).toBeGreaterThan(0)
  })

  it('surface stays editable after reload; invalid wear inputs leave atlas intact', async () => {
    const { session, api } = setup(panelDocument())
    expect(api.execute(batchOf([panelsCommand({
      seamColor: [...SEAM],
      wearColor: [...WEAR],
      wearDensity: 0.5,
      toneVariation: 0.1,
    })])).ok).toBe(true)
    const beforeReload = Array.from(atlasOf(session.document).pixels)

    const reloaded = decodeProjectArchive(encodeProjectArchive(session.document))
    expect(Array.from(atlasOf(reloaded).pixels)).toEqual(beforeReload)
    const again = setup(reloaded)
    expect(again.api.execute(batchOf([{
      type: 'fill-face',
      faceId: FACE_ID,
      color: [1, 1, 1, 255],
    }])).ok).toBe(true)

    const start = again.session.document
    const cases: Array<{ raw: unknown; code: string; path: string }> = [
      {
        raw: batchOf([panelsCommand({ wearDensity: 1.5, wearColor: [...WEAR] })]),
        code: 'invalid-density',
        path: 'commands[0].wearDensity',
      },
      {
        raw: batchOf([panelsCommand({ toneVariation: -0.1 })]),
        code: 'invalid-tone-variation',
        path: 'commands[0].toneVariation',
      },
      {
        raw: batchOf([panelsCommand({ wearDensity: 0.5 })]),
        code: 'invalid-density',
        path: 'commands[0].wearDensity',
      },
    ]
    for (const { raw, code, path } of cases) {
      expect(validateEditBatch(raw)).toContainEqual(
        expect.objectContaining({ code, path, commandIndex: 0 }),
      )
      expect(again.api.execute({ ...batchOf([]), baseRevision: again.session.revision, commands: (raw as { commands: unknown[] }).commands }).ok).toBe(false)
    }
    expect(again.session.document).toBe(start)
  })
})

describe('allocate-face-region variable resolution (P07)', () => {
  const regionCommand = (overrides: Record<string, unknown> = {}) => ({
    type: 'allocate-face-region',
    textureId: 'sheet-strip',
    name: 'Strip Sheet',
    partId: 'part-panel',
    faceId: 'part-panel-face-front',
    width: 128,
    height: 16,
    background: [...BG],
    ...overrides,
  })

  it('validates like create-paint-sheet (sizes, cap, fields)', () => {
    expect(validateEditBatch(batchOf([regionCommand()]))).toEqual([])
    expect(
      validateEditBatch(batchOf([regionCommand({ width: 4097 })])),
    ).toEqual([
      expect.objectContaining({ code: 'invalid-sheet-size', path: 'commands[0].width', field: 'width' }),
    ])
    expect(
      validateEditBatch(batchOf([regionCommand({ width: 4096, height: 4096 })])),
    ).toEqual([
      expect.objectContaining({ code: 'invalid-sheet-size', path: 'commands[0].height', field: 'height' }),
    ])
    expect(
      validateEditBatch(batchOf([regionCommand({ fit: 'fill' })])),
    ).toEqual([
      expect.objectContaining({ code: 'unknown-field', path: 'commands[0].fit', field: 'fit' }),
    ])
  })

  it('demo: 128x16 strip fills the whole region (no aspect padding) and paints inside only', async () => {
    const start = panelDocument()
    const atlasBefore = start.textures[0]
    const { session, api } = setup(start)
    expect(api.execute(batchOf([regionCommand()])).ok).toBe(true)

    const sheet = session.document.textures.find((t) => t.id === 'sheet-strip')!
    expect(sheet.width).toBe(128)
    expect(sheet.height).toBe(16)
    expect(sheet.kind).toBe('imported')
    expect(sheet.ownerPartId).toBe('part-panel')
    expect(pixelAt(sheet.pixels, 128, 0, 0)).toEqual([...BG])
    expect(pixelAt(sheet.pixels, 128, 127, 15)).toEqual([...BG])

    // Front loop [(-.5,-.5),(.5,-.5),(.5,.5),(-.5,.5)] at z=.5, bitangent
    // (0,-1,0): full-bleed spans 127x15 pixel centres, no aspect padding
    // (create-paint-sheet on the same face would centre into 16x16).
    const face = findFace(session.document, 'part-panel-face-front') as MappedFace
    expect(face.textureId).toBe('sheet-strip')
    expect(face.slot).toBe(0)
    const expectedUvs = [
      { u: 0.5 / 128, v: 15.5 / 16 },
      { u: 127.5 / 128, v: 15.5 / 16 },
      { u: 127.5 / 128, v: 0.5 / 16 },
      { u: 0.5 / 128, v: 0.5 / 16 },
    ]
    face.uvs.forEach((uv, index) => {
      expect(uv.u, `uv[${index}].u`).toBeCloseTo(expectedUvs[index].u, 12)
      expect(uv.v, `uv[${index}].v`).toBeCloseTo(expectedUvs[index].v, 12)
    })

    // Fixed-slot atlas untouched (same record + pixels).
    const atlasAfter = session.document.textures.find((t) => t.id === atlasBefore.id)!
    expect(atlasAfter).toBe(atlasBefore)
    expect(atlasAfter.pixels).toBe(atlasBefore.pixels)

    // Paint inside the strip region only.
    expect(api.execute(batchOf([{
      type: 'draw-face-shape',
      faceId: 'part-panel-face-front',
      kind: 'filled-rectangle',
      start: { x: 120, y: 0 },
      end: { x: 127, y: 15 },
      color: [255, 0, 0, 255],
    }], 1)).ok).toBe(true)
    const after = session.document.textures.find((t) => t.id === 'sheet-strip')!
    expect(pixelAt(after.pixels, 128, 124, 8)).toEqual([255, 0, 0, 255])
    expect(pixelAt(after.pixels, 128, 0, 0)).toEqual([...BG])
    expect(pixelAt(after.pixels, 128, 119, 8)).toEqual([...BG])
    expect(atlasAfter.pixels).toBe(atlasBefore.pixels)

    // Archive round-trip preserves dims, UVs and pixels.
    const reopened = decodeProjectArchive(encodeProjectArchive(session.document))
    const reopenedSheet = reopened.textures.find((t) => t.id === 'sheet-strip')!
    expect(reopenedSheet.width).toBe(128)
    expect(reopenedSheet.height).toBe(16)
    expect(reopenedSheet.pixels).toEqual(after.pixels)
    expect(findFace(reopened, 'part-panel-face-front')).toEqual(
      findFace(session.document, 'part-panel-face-front'),
    )

    // GLB export embeds the 128x16 strip image.
    const bytes = new Uint8Array(await exportProjectGlb(session.document))
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const jsonLen = view.getUint32(12, true)
    const json = JSON.parse(
      new TextDecoder().decode(bytes.subarray(20, 20 + jsonLen)).replace(/\0+$/u, ''),
    )
    const image = (json.images ?? []).find((entry: { name?: string }) => entry.name === 'Strip Sheet')!
    expect(image).toBeDefined()
    const bufferView = json.bufferViews[image.bufferView]
    const binStart = 20 + jsonLen + 8
    const pngBytes = bytes.subarray(binStart + bufferView.byteOffset, binStart + bufferView.byteOffset + bufferView.byteLength)
    const pngWidth = new DataView(pngBytes.buffer, pngBytes.byteOffset).getUint32(16, false)
    const pngHeight = new DataView(pngBytes.buffer, pngBytes.byteOffset).getUint32(20, false)
    expect(pngWidth).toBe(128)
    expect(pngHeight).toBe(16)
  })

  it('rejects oversized at planning, locked part, already-mapped face, duplicate texture', () => {
    const locked = setup(panelDocument(), ['part-panel'])
    const lockedResult = locked.api.execute(batchOf([regionCommand()]))
    expectIssue(lockedResult, 'part-locked', 'commands[0].partId', 'partId')

    const start = panelDocument()
    const { session, api } = setup(start)
    expectIssue(
      api.execute(batchOf([regionCommand({ faceId: 'part-panel-face-top' })])),
      'already-mapped', 'commands[0].faceId', 'faceId',
    )
    expectIssue(
      api.execute(batchOf([regionCommand({ textureId: start.textures[0].id })])),
      'duplicate-id', 'commands[0].textureId', 'textureId',
    )
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
  })
})

describe('UI strip allocation painted through MCP (P08)', () => {
  it('allocate a long strip through the UI, paint its ends through MCP, dims match; locked sheet untouched', async () => {
    // UI path: the panel owns rectangular (fill) allocation through
    // the shared sheetOps core — allocate a 256x8 strip for the front face.
    const uiDoc = applySheetRequest(panelDocument(), {
      kind: 'create',
      fill: true,
      textureId: 'sheet-strip',
      name: 'Strip Sheet',
      partId: 'part-panel',
      faceId: 'part-panel-face-front',
      width: 256,
      height: 8,
      background: [...BG],
    })
    const session = new EditorSession(uiDoc)
    const api = createLiveEditorApi({ session })

    // MCP face-paint inspection reports the typed dimensions.
    const inspected = api.inspectDetails({
      kind: 'face-paint', faceId: 'part-panel-face-front',
    })
    expect(inspected).toMatchObject({
      kind: 'face-paint',
      texture: { textureId: 'sheet-strip', width: 256, height: 8 },
      paintBounds: { x: 0, y: 0, width: 256, height: 8 },
    })

    // Paint both ends of the strip through MCP draw commands.
    expect(api.execute(batchOf([{
      type: 'draw-face-shape',
      faceId: 'part-panel-face-front',
      kind: 'filled-rectangle',
      start: { x: 0, y: 0 },
      end: { x: 7, y: 7 },
      color: [255, 0, 0, 255],
    }])).ok).toBe(true)
    expect(api.execute({
      dslVersion: 1,
      baseRevision: 1,
      commands: [{
        type: 'draw-face-shape',
        faceId: 'part-panel-face-front',
        kind: 'filled-rectangle',
        start: { x: 248, y: 0 },
        end: { x: 255, y: 7 },
        color: [0, 0, 255, 255],
      }],
    }).ok).toBe(true)
    const sheet = session.document.textures.find((t) => t.id === 'sheet-strip')!
    expect(pixelAt(sheet.pixels, 256, 0, 0)).toEqual([255, 0, 0, 255])
    expect(pixelAt(sheet.pixels, 256, 255, 7)).toEqual([0, 0, 255, 255])
    expect(pixelAt(sheet.pixels, 256, 128, 3)).toEqual([...BG])

    // Lock the sheet layout, then try to allocate over the mapped face:
    // rejected, and the locked sheet's pixels stay byte-identical.
    expect(api.execute({
      dslVersion: 1,
      baseRevision: 2,
      commands: [{
        type: 'set-sheet-layout',
        textureId: 'sheet-strip',
        regions: [{ name: 'strip', x: 0, y: 0, width: 256, height: 8 }],
        locked: true,
      }],
    }).ok).toBe(true)
    const lockedPixels = Uint8Array.from(
      session.document.textures.find((t) => t.id === 'sheet-strip')!.pixels,
    )
    const rejected = api.execute({
      dslVersion: 1,
      baseRevision: 3,
      commands: [{
        type: 'allocate-face-region',
        textureId: 'sheet-strip-2',
        name: 'Other Strip',
        partId: 'part-panel',
        faceId: 'part-panel-face-front',
        width: 64,
        height: 64,
        background: [...BG],
      }],
    })
    expect(rejected.ok).toBe(false)
    expect(Array.from(
      session.document.textures.find((t) => t.id === 'sheet-strip')!.pixels,
    )).toEqual(Array.from(lockedPixels))
    expect(session.document.textures.some((t) => t.id === 'sheet-strip-2')).toBe(false)
  })
})

describe('pattern preset preview-apply-repaint-undo (P09)', () => {
  it('preview, apply, repaint one pixel; undo restores texture, adjacent face untouched', () => {
    const start = allocateUv(panelDocument(), 'part-panel', [
      'part-panel-face-front',
    ]).document
    const atlas = start.textures[0]
    const front = findFace(start, 'part-panel-face-front') as MappedFace
    const frontBounds = facePaintBounds(atlas, front)!
    const pixelsBefore = Uint8Array.from(atlas.pixels)
    const outsideFrontUnchanged = (pixels: Uint8Array) => {
      for (let y = 0; y < atlas.height; y += 1) {
        for (let x = 0; x < atlas.width; x += 1) {
          const inside = x >= frontBounds.x && x < frontBounds.x + frontBounds.width
            && y >= frontBounds.y && y < frontBounds.y + frontBounds.height
          if (inside) continue
          const offset = (y * atlas.width + x) * 4
          expect(Array.from(pixels.slice(offset, offset + 4)))
            .toEqual(Array.from(pixelsBefore.slice(offset, offset + 4)))
        }
      }
    }

    const viewState = createPartViewState({})
    const command = buildPatternPresetCommand(
      'window-grid',
      'part-panel-face-front',
      { colorA: [200, 30, 30, 255] },
    )

    // Preview a pane: computed on a throwaway session, committed doc untouched.
    const preview = previewPatternPreset(start, viewState, command)
    expect(preview.ok).toBe(true)
    expect(Array.from(atlas.pixels)).toEqual(Array.from(pixelsBefore))
    if (!preview.ok) return
    const previewPixels = Array.from(
      preview.document.textures.find((t) => t.id === atlas.id)!.pixels,
    )
    expect(previewPixels).not.toEqual(Array.from(pixelsBefore))

    // Apply as one undoable commit through the panel's model helper.
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session, getPartViewState: () => viewState })
    expect(session.apply(() => applyPatternPreset(start, viewState, command))).toBe(true)
    expect(session.revision).toBe(1)
    const appliedPixels = Array.from(session.document.textures[0].pixels)
    expect(appliedPixels).toEqual(previewPixels)
    outsideFrontUnchanged(session.document.textures[0].pixels)

    // Repaint one pixel inside a pane through MCP.
    const paneX = frontBounds.x + Math.floor(frontBounds.width / 4)
    const paneY = frontBounds.y + Math.floor(frontBounds.height / 4)
    expect(api.execute(batchOf([{
      type: 'draw-face-shape',
      faceId: 'part-panel-face-front',
      kind: 'filled-rectangle',
      start: { x: paneX, y: paneY },
      end: { x: paneX, y: paneY },
      color: [1, 2, 3, 255],
    }], 1)).ok).toBe(true)
    expect(pixelAt(session.document.textures[0].pixels, atlas.width, paneX, paneY))
      .toEqual([1, 2, 3, 255])
    outsideFrontUnchanged(session.document.textures[0].pixels)

    // Undo the repaint, then undo the preset apply: previous texture restored.
    expect(session.undo()).toBe(true)
    expect(Array.from(session.document.textures[0].pixels)).toEqual(appliedPixels)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(Array.from(atlas.pixels)).toEqual(Array.from(pixelsBefore))
    expect(session.canUndo).toBe(false)
  })
})
