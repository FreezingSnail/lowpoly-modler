import { beforeAll, describe, expect, it, vi } from 'vitest'
import Module from 'manifold-3d/manifold'
import type { ManifoldToplevel } from 'manifold-3d/manifold'
import { encode as encodePng } from 'fast-png'
import {
  createGroup,
  createPart,
  createProject,
  validateProjectDocument,
  type ProjectDocument,
} from './document'
import { createPartViewState } from './editability'
import { translateVerticesEdit } from './editCorners'
import { createBoxMesh } from './primitives'
import { EditorSession } from './session'
import {
  describeWeldPartsSelection,
  runWeldPartsAction,
  startWeldPartsAction,
  type WeldPartsActionInput,
} from './weldPartsAction'
import { unionWeldOperands } from './weldKernel'
import type { WeldOperand } from './weldOperands'
import type { RunWeldUnionOptions, WeldUnionHandle } from './weldKernel'
import {
  runWeldPostUnion,
  runWeldPostUnionJob,
  type WeldPostUnionRequest,
  type WeldPostUnionWorkerLike,
} from './weldPostUnion'
import {
  CAMPER_SADDLE_COLOR,
  CAMPER_SADDLE_ID,
  CAMPER_SEAT_BACK_ID,
  CAMPER_SEAT_COLOR,
  CAMPER_TEXTURE_ID,
  createCamperWeldDocument,
} from './weldOperands.fixtures'
import { fillFaceInSession } from '../paint/fillFace'
import { exportProjectGlb } from '../export/exportGlb'
import {
  decodeProjectArchive,
  encodeProjectArchive,
} from '../storage/projectArchive'

let api: ManifoldToplevel

beforeAll(async () => {
  api = await Module()
})

const BOTH = [CAMPER_SADDLE_ID, CAMPER_SEAT_BACK_ID] as const

/** Synchronous-headless union runner: same kernel core the worker wraps. */
function syncRunUnion(): NonNullable<WeldPartsActionInput['runUnion']> {
  return (operands, options) => ({
    promise: Promise.resolve(
      unionWeldOperands(api, operands, options.tolerance ?? 1e-9),
    ),
    cancel: () => {},
  })
}

function weldInput(
  session: EditorSession,
  overrides: Partial<WeldPartsActionInput> = {},
): WeldPartsActionInput {
  return {
    session,
    partIds: [...BOTH],
    destinationId: CAMPER_SADDLE_ID,
    viewState: createPartViewState(),
    runUnion: syncRunUnion(),
    ...overrides,
  }
}

/** Union runner whose completion the test controls (cancel/stale paths). */
function delayedUnion() {
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  let cancelled = false
  const runUnion: NonNullable<WeldPartsActionInput['runUnion']> = (
    operands,
    options,
  ) => ({
    promise: gate.then(() =>
      unionWeldOperands(api, operands, options.tolerance ?? 1e-9),
    ),
    cancel: () => {
      cancelled = true
    },
  })
  return { runUnion, release: () => release(), wasCancelled: () => cancelled }
}

function directlyKeyedClip(
  nodeId: string,
): ProjectDocument['clips'][number] {
  return {
    id: 'clip-test',
    name: 'Test clip',
    endFrame: 24,
    loop: false,
    tracks: [
      {
        nodeId,
        keys: [
          {
            frame: 0,
            position: { x: 0, y: 0, z: 0 },
            rotation: { x: 0, y: 0, z: 0, w: 1 },
          },
        ],
      },
    ],
  }
}

describe('describeWeldPartsSelection', () => {
  it('accepts the camper sibling pair with the saddle as destination', () => {
    expect(
      describeWeldPartsSelection({
        document: createCamperWeldDocument(),
        partIds: [...BOTH],
        destinationId: CAMPER_SADDLE_ID,
        viewState: createPartViewState(),
      }),
    ).toBeNull()
  })

  it('reports count, duplicate, destination and missing selections', () => {
    const document = createCamperWeldDocument()
    const viewState = createPartViewState()
    const describe = (partIds: string[], destinationId: string | null) =>
      describeWeldPartsSelection({ document, partIds, destinationId, viewState })

    expect(describe([CAMPER_SADDLE_ID], CAMPER_SADDLE_ID)).toMatch(/two or more/)
    expect(describe([CAMPER_SADDLE_ID, CAMPER_SADDLE_ID], CAMPER_SADDLE_ID)).toMatch(
      /duplicate/,
    )
    expect(describe([...BOTH], null)).toMatch(/destination/)
    expect(describe([...BOTH], 'part-outside')).toMatch(/destination/)
    expect(describe([CAMPER_SADDLE_ID, 'part-missing'], CAMPER_SADDLE_ID)).toMatch(
      /Selection changed/,
    )
  })

  it('rejects mixed parents, hidden, locked and directly animated parts', () => {
    const base = createCamperWeldDocument()
    const group = createGroup({ id: 'group-camper', name: 'Camper group' })
    const mixed: ProjectDocument = {
      ...base,
      groups: [group],
      parts: base.parts.map((part) =>
        part.id === CAMPER_SEAT_BACK_ID
          ? { ...part, parentGroupId: group.id }
          : part,
      ),
    }
    expect(
      describeWeldPartsSelection({
        document: mixed,
        partIds: [...BOTH],
        destinationId: CAMPER_SADDLE_ID,
        viewState: createPartViewState(),
      }),
    ).toMatch(/sibling/)

    expect(
      describeWeldPartsSelection({
        document: base,
        partIds: [...BOTH],
        destinationId: CAMPER_SADDLE_ID,
        viewState: createPartViewState({ lockedPartIds: [CAMPER_SEAT_BACK_ID] }),
      }),
    ).toMatch(/Locked/)

    expect(
      describeWeldPartsSelection({
        document: base,
        partIds: [...BOTH],
        destinationId: CAMPER_SADDLE_ID,
        viewState: createPartViewState({ hiddenPartIds: [CAMPER_SADDLE_ID] }),
      }),
    ).toMatch(/Hidden/)

    const keyed = { ...base, clips: [directlyKeyedClip(CAMPER_SEAT_BACK_ID)] }
    expect(
      describeWeldPartsSelection({
        document: keyed,
        partIds: [...BOTH],
        destinationId: CAMPER_SADDLE_ID,
        viewState: createPartViewState(),
      }),
    ).toMatch(/animation keys/)

    // Animation on an ancestor group does not block: only direct keys do.
    const ancestorKeyed = {
      ...mixed,
      parts: base.parts,
      clips: [directlyKeyedClip('group-camper')],
    }
    expect(
      describeWeldPartsSelection({
        document: ancestorKeyed,
        partIds: [...BOTH],
        destinationId: CAMPER_SADDLE_ID,
        viewState: createPartViewState(),
      }),
    ).toBeNull()
  })
})

describe('runWeldPartsAction camper weld', () => {
  it('fuses the painted camper pair into one 10-face destination part in one undo step', async () => {
    const start = createCamperWeldDocument()
    const saddleBefore = start.parts.find((p) => p.id === CAMPER_SADDLE_ID)!
    const session = new EditorSession(start)
    const revision = session.revision

    const result = await runWeldPartsAction(weldInput(session))

    expect(result.applied).toBe(true)
    expect(result.kind).toBe('applied')
    expect(result.destinationId).toBe(CAMPER_SADDLE_ID)
    expect(result.consumedPartIds).toEqual([CAMPER_SEAT_BACK_ID])
    expect(result.beforeFaceCount).toBe(12)
    expect(result.afterFaceCount).toBe(10)
    expect(result.bakedCount).toBe(2)
    expect(result.textureCount).toBe(1)
    expect(result.status).toContain('Saddle')
    expect(result.status).toContain('12 → 10 faces')
    expect(result.authoredFaceSettingsReset).toBe(false)
    expect(session.revision).toBe(revision + 1)

    const welded = session.document
    expect(welded.parts).toHaveLength(1)
    const destination = welded.parts[0]
    expect(destination.id).toBe(CAMPER_SADDLE_ID)
    expect(destination.name).toBe(saddleBefore.name)
    expect(destination.parentGroupId).toBe(saddleBefore.parentGroupId)
    expect(destination.position).toEqual(saddleBefore.position)
    expect(destination.rotation).toEqual(saddleBefore.rotation)
    expect(destination.scale).toEqual(saddleBefore.scale)
    expect(destination.pivot).toEqual(saddleBefore.pivot)
    expect(destination.mesh.faces).toHaveLength(10)
    const vertexIds = new Set(destination.mesh.vertices.map((v) => v.id))
    for (const face of destination.mesh.faces) {
      expect(face.vertexIds.length).toBeGreaterThanOrEqual(3)
      for (const vertexId of face.vertexIds) {
        expect(vertexIds.has(vertexId)).toBe(true)
      }
    }

    // Paint: two baked side faces on the new sheet, one direct texture face,
    // seven solid faces. The seat texture keeps its bytes and moves owner.
    const mapped = destination.mesh.faces.filter((f) => f.textureId !== null)
    expect(mapped).toHaveLength(3)
    const sheetId = mapped.find((f) => f.textureId !== CAMPER_TEXTURE_ID)
      ?.textureId
    expect(sheetId).not.toBeNull()
    expect(
      mapped.filter((f) => f.textureId === sheetId),
    ).toHaveLength(2)
    expect(
      mapped.filter((f) => f.textureId === CAMPER_TEXTURE_ID),
    ).toHaveLength(1)
    const sheet = welded.textures.find((t) => t.id === sheetId)!
    expect(sheet.ownerPartId).toBe(CAMPER_SADDLE_ID)
    expect(sheet.kind).toBe('imported')
    const seatTexture = welded.textures.find((t) => t.id === CAMPER_TEXTURE_ID)!
    expect(seatTexture.ownerPartId).toBe(CAMPER_SADDLE_ID)
    expect([...seatTexture.pixels]).toEqual(
      [...start.textures.find((t) => t.id === CAMPER_TEXTURE_ID)!.pixels],
    )
    expect(welded.clips).toBe(start.clips)
  })

  it('resets authored face settings explicitly on the rebuilt exterior', async () => {
    const start = createCamperWeldDocument()
    start.parts[0].mesh.faces[0].smoothShading = true
    start.parts[1].mesh.faces[0].twoSided = true
    const session = new EditorSession(start)

    const result = await runWeldPartsAction(weldInput(session))

    expect(result.applied).toBe(true)
    expect(result.authoredFaceSettingsReset).toBe(true)
    expect(result.status).toContain('reset to flat')
    const destination = session.document.parts[0]
    for (const face of destination.mesh.faces) {
      expect('smoothShading' in face).toBe(false)
      expect('twoSided' in face).toBe(false)
    }
  })

  it('keeps destination identity when the seat back is the destination', async () => {
    const start = createCamperWeldDocument()
    const session = new EditorSession(start)

    const result = await runWeldPartsAction(
      weldInput(session, { destinationId: CAMPER_SEAT_BACK_ID }),
    )

    expect(result.applied).toBe(true)
    expect(result.afterFaceCount).toBe(10)
    expect(session.document.parts).toHaveLength(1)
    expect(session.document.parts[0].id).toBe(CAMPER_SEAT_BACK_ID)
    expect(session.document.parts[0].name).toBe('Seat back')
    const seatTexture = session.document.textures.find(
      (t) => t.id === CAMPER_TEXTURE_ID,
    )!
    expect(seatTexture.ownerPartId).toBe(CAMPER_SEAT_BACK_ID)
  })

  it('undoes and redoes the whole weld snapshot (geometry, hierarchy, paint)', async () => {
    const start = createCamperWeldDocument()
    const session = new EditorSession(start)
    expect((await runWeldPartsAction(weldInput(session))).applied).toBe(true)
    const welded = session.document

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.document.parts).toHaveLength(2)
    expect(session.document.textures).toHaveLength(1)
    expect(session.document.textures[0].ownerPartId).toBe(CAMPER_SEAT_BACK_ID)
    expect(session.undo()).toBe(false)

    expect(session.redo()).toBe(true)
    expect(session.document).toBe(welded)
    expect(session.document.parts[0].mesh.faces).toHaveLength(10)
    expect(session.canRedo).toBe(false)
  })

  it('leaves the welded part editable in Shape and Paint', async () => {
    const start = createCamperWeldDocument()
    const session = new EditorSession(start)
    expect((await runWeldPartsAction(weldInput(session))).applied).toBe(true)

    const welded = session.document.parts[0]
    const vertexId = welded.mesh.vertices[0].id
    const beforeX = welded.mesh.vertices[0].position.x
    expect(
      session.apply(
        translateVerticesEdit(welded.id, [vertexId], { x: 0.1, y: 0, z: 0 }),
      ),
    ).toBe(true)
    expect(
      session.document.parts[0].mesh.vertices.find((v) => v.id === vertexId)!
        .position.x,
    ).toBeCloseTo(beforeX + 0.1)

    // Paint a direct-mapped face and a baked-sheet face.
    const now = session.document.parts[0]
    const direct = now.mesh.faces.find((f) => f.textureId === CAMPER_TEXTURE_ID)!
    const bakedFace = now.mesh.faces.find(
      (f) => f.textureId !== null && f.textureId !== CAMPER_TEXTURE_ID,
    )!
    const directPixelsBefore = session.document.textures.find(
      (t) => t.id === CAMPER_TEXTURE_ID,
    )!.pixels
    expect(
      fillFaceInSession(session, direct.id, [10, 20, 30, 255], {
        viewState: createPartViewState(),
      }),
    ).toBe(true)
    expect(
      session.document.textures.find((t) => t.id === CAMPER_TEXTURE_ID)!.pixels,
    ).not.toBe(directPixelsBefore)
    expect(
      fillFaceInSession(session, bakedFace.id, [40, 50, 60, 255], {
        viewState: createPartViewState(),
      }),
    ).toBe(true)

    // Shape edit, paint edits and the weld itself are separate undo steps.
    expect(session.undo()).toBe(true)
    expect(session.undo()).toBe(true)
    expect(session.undo()).toBe(true)
    expect(session.document.parts[0].mesh.faces).toHaveLength(10)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
  })
})

/* Canvas stubs so GLB texture encoding runs headlessly (mirrors the Join
 * round-trip suite). */
class TestImageData {
  readonly data: Uint8ClampedArray
  readonly width: number
  readonly height: number
  constructor(data: Uint8ClampedArray | Uint8Array | number[], width: number, height: number) {
    this.data =
      data instanceof Uint8ClampedArray
        ? data
        : new Uint8ClampedArray(data as ArrayLike<number>)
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
    if (this.image === null) throw new Error('test canvas has no image data')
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
  toBlob(callback: (blob: Blob | null) => void, mimeType = 'image/png'): void {
    const bytes = this.context.encode()
    const copy = new Uint8Array(bytes.length)
    copy.set(bytes)
    callback(new Blob([copy], { type: mimeType }))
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

function parseGlb(buffer: ArrayBuffer): Record<string, any> {
  const view = new DataView(buffer)
  expect(view.getUint32(0, true)).toBe(0x46546c67)
  expect(view.getUint32(4, true)).toBe(2)
  let offset = 12
  let json: Record<string, any> | null = null
  while (offset < buffer.byteLength) {
    const length = view.getUint32(offset, true)
    const type = view.getUint32(offset + 4, true)
    const start = offset + 8
    if (type === 0x4e4f534a) {
      json = JSON.parse(
        new TextDecoder().decode(
          new Uint8Array(buffer, start, length),
        ).replace(/\0+$/u, ''),
      ) as Record<string, any>
    }
    offset = start + length
  }
  if (json === null) throw new Error('GLB is missing its JSON chunk')
  return json
}

describe('runWeldPartsAction persistence', () => {
  it('round-trips through save/reopen and exports GLB with one part', async () => {
    vi.stubGlobal('document', {
      createElement: (tag: string) => {
        if (tag !== 'canvas') throw new Error(`unexpected element "${tag}"`)
        return new TestCanvas()
      },
    })
    vi.stubGlobal('ImageData', TestImageData)
    vi.stubGlobal('FileReader', TestFileReader)
    try {
      const start = createCamperWeldDocument()
      const session = new EditorSession(start)
      expect((await runWeldPartsAction(weldInput(session))).applied).toBe(true)
      const welded = session.document

      const reopened = decodeProjectArchive(encodeProjectArchive(welded))
      expect(validateProjectDocument(reopened)).toEqual([])
      expect(reopened.parts).toHaveLength(1)
      expect(reopened.parts[0].id).toBe(CAMPER_SADDLE_ID)
      expect(reopened.parts[0].mesh.faces).toHaveLength(10)
      expect(reopened.textures).toHaveLength(welded.textures.length)
      for (const texture of reopened.textures) {
        const before = welded.textures.find((t) => t.id === texture.id)!
        expect([...texture.pixels]).toEqual([...before.pixels])
        expect(texture.ownerPartId).toBe(CAMPER_SADDLE_ID)
      }

      const json = parseGlb(await exportProjectGlb(reopened))
      expect(json.asset.version).toBe('2.0')
      expect(json.meshes).toHaveLength(1)
      expect(
        json.nodes.map((node: Record<string, any>) => node.name),
      ).toContain('Saddle')
      expect(json.images.length).toBe(reopened.textures.length)
      expect(json.images.length).toBeGreaterThanOrEqual(1)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('runWeldPartsAction blocked and failure paths', () => {
  it('blocks invalid selections without spawning the union or touching history', async () => {
    const start = createCamperWeldDocument()
    const session = new EditorSession(start)
    const revision = session.revision
    let unionCalls = 0
    const counting = (): NonNullable<WeldPartsActionInput['runUnion']> => {
      const run = syncRunUnion()
      return (
        operands: readonly WeldOperand[],
        options: RunWeldUnionOptions,
      ): WeldUnionHandle => {
        unionCalls += 1
        return run(operands, options)
      }
    }

    const single = await runWeldPartsAction(
      weldInput(session, {
        partIds: [CAMPER_SADDLE_ID],
        runUnion: counting(),
      }),
    )
    const locked = await runWeldPartsAction(
      weldInput(session, {
        viewState: createPartViewState({ lockedPartIds: [CAMPER_SEAT_BACK_ID] }),
        runUnion: counting(),
      }),
    )
    const keyedStart = {
      ...createCamperWeldDocument(),
      clips: [directlyKeyedClip(CAMPER_SEAT_BACK_ID)],
    }
    const keyedSession = new EditorSession(keyedStart)
    const keyed = await runWeldPartsAction(
      weldInput(keyedSession, { runUnion: counting() }),
    )

    expect(single.kind).toBe('blocked')
    expect(locked.kind).toBe('blocked')
    expect(locked.status).toMatch(/Locked/)
    expect(keyed.kind).toBe('blocked')
    expect(keyed.status).toMatch(/animation keys/)
    expect(keyedSession.document).toBe(keyedStart)
    expect(unionCalls).toBe(0)
    expect(session.document).toBe(start)
    expect(session.revision).toBe(revision)
    expect(session.canUndo).toBe(false)
  })

  it('refuses to run during an active gesture', async () => {
    const start = createCamperWeldDocument()
    const session = new EditorSession(start)
    session.begin()
    const result = await runWeldPartsAction(weldInput(session))
    expect(result.kind).toBe('blocked')
    expect(result.status).toMatch(/current edit/)
    expect(session.isEditing).toBe(true)
    expect(session.document).toBe(start)
    session.cancel()
  })

  it('fails cleanly for disjoint solids, open shells and bake overflow', async () => {
    // Disjoint pair: kernel rejects before any commit.
    const far = createProject({
      id: 'project-disjoint',
      name: 'Disjoint',
      parts: [
        createPart({
          id: 'part-a',
          name: 'A',
          mesh: createBoxMesh({ idPrefix: 'part-a' }),
        }),
        createPart({
          id: 'part-b',
          name: 'B',
          mesh: createBoxMesh({ idPrefix: 'part-b' }),
        }),
      ],
    })
    far.parts[1] = { ...far.parts[1], position: { x: 5, y: 0, z: 0 } }
    const disjointSession = new EditorSession(far)
    const disjoint = await runWeldPartsAction(
      weldInput(disjointSession, {
        partIds: ['part-a', 'part-b'],
        destinationId: 'part-a',
      }),
    )
    expect(disjoint.applied).toBe(false)
    expect(disjoint.kind).toBe('failed')
    expect(disjointSession.document).toBe(far)
    expect(disjointSession.canUndo).toBe(false)

    // Open shell: operand preparation rejects, union never runs.
    const openBase = createCamperWeldDocument()
    const openSaddle = openBase.parts.find((p) => p.id === CAMPER_SADDLE_ID)!
    const open = {
      ...openBase,
      parts: openBase.parts.map((part) =>
        part.id === CAMPER_SADDLE_ID
          ? { ...part, mesh: { ...part.mesh, faces: part.mesh.faces.slice(1) } }
          : part,
      ),
    }
    void openSaddle
    let unionCalls = 0
    const openSession = new EditorSession(open)
    const openResult = await runWeldPartsAction(
      weldInput(openSession, {
        runUnion: (operands, options) => {
          unionCalls += 1
          return syncRunUnion()(operands, options)
        },
      }),
    )
    expect(openResult.kind).toBe('failed')
    expect(openResult.status).toMatch(/open|shell/i)
    expect(unionCalls).toBe(0)
    expect(openSession.document).toBe(open)

    // Bake overflow: prepared result discarded before commit.
    const camper = createCamperWeldDocument()
    const overflowSession = new EditorSession(camper)
    const overflow = await runWeldPartsAction(
      weldInput(overflowSession, { bakeOptions: { maxPixels: 16 } }),
    )
    expect(overflow.applied).toBe(false)
    expect(overflow.kind).toBe('failed')
    expect(overflowSession.document).toBe(camper)
    expect(overflowSession.canUndo).toBe(false)
  })

  it('reports a worker failure without changing the document', async () => {
    const start = createCamperWeldDocument()
    const session = new EditorSession(start)
    const result = await runWeldPartsAction(
      weldInput(session, {
        runUnion: () => ({
          promise: Promise.resolve({
            ok: false as const,
            kind: 'worker-error' as const,
            message: 'Weld worker failed: synthetic',
          }),
          cancel: () => {},
        }),
      }),
    )
    expect(result.kind).toBe('failed')
    expect(result.status).toContain('synthetic')
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })
})

describe('runWeldPartsAction cancel and stale paths', () => {
  it('cancels an in-flight weld and discards its late success', async () => {
    const start = createCamperWeldDocument()
    const session = new EditorSession(start)
    const delayed = delayedUnion()
    const handle = startWeldPartsAction(
      weldInput(session, { runUnion: delayed.runUnion }),
    )
    handle.cancel()
    delayed.release()
    const result = await handle.promise
    expect(result.kind).toBe('cancelled')
    expect(result.applied).toBe(false)
    expect(delayed.wasCancelled()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
    // Cancelling again is a no-op.
    handle.cancel()
  })

  it('honours an AbortSignal passed by the caller', async () => {
    const start = createCamperWeldDocument()
    const session = new EditorSession(start)
    const delayed = delayedUnion()
    const controller = new AbortController()
    const handle = startWeldPartsAction(
      weldInput(session, { runUnion: delayed.runUnion, signal: controller.signal }),
    )
    controller.abort()
    delayed.release()
    const result = await handle.promise
    expect(result.kind).toBe('cancelled')
    expect(session.document).toBe(start)
  })

  it('discards the result when the document changes mid-weld', async () => {
    const start = createCamperWeldDocument()
    const session = new EditorSession(start)
    const delayed = delayedUnion()
    const handle = startWeldPartsAction(
      weldInput(session, { runUnion: delayed.runUnion }),
    )
    session.apply((doc) => ({ ...doc, name: 'Edited during weld' }))
    const revisionAfterEdit = session.revision
    delayed.release()
    const result = await handle.promise
    expect(result.kind).toBe('stale')
    expect(result.applied).toBe(false)
    expect(session.revision).toBe(revisionAfterEdit)
    expect(session.document.parts).toHaveLength(2)
    expect(session.document.name).toBe('Edited during weld')
  })

  it('discards the result after project replacement during the weld', async () => {
    const start = createCamperWeldDocument()
    const session = new EditorSession(start)
    const delayed = delayedUnion()
    let generation = 1
    const handle = startWeldPartsAction(
      weldInput(session, {
        runUnion: delayed.runUnion,
        projectGeneration: generation,
        getProjectGeneration: () => generation,
      }),
    )
    const replacement = createCamperWeldDocument()
    session.replaceDocument({ ...replacement, name: 'Replacement project' })
    generation = 2
    delayed.release()
    const result = await handle.promise
    expect(result.kind).toBe('stale')
    expect(session.document.name).toBe('Replacement project')
    expect(session.document.parts).toHaveLength(2)
    expect(session.canUndo).toBe(false)
  })

  it('discards the result when the caller reports the operation stale (selection changed)', async () => {
    const start = createCamperWeldDocument()
    const session = new EditorSession(start)
    const delayed = delayedUnion()
    let current = true
    const handle = startWeldPartsAction(
      weldInput(session, {
        runUnion: delayed.runUnion,
        isCurrent: () => current,
      }),
    )
    current = false
    delayed.release()
    const result = await handle.promise
    expect(result.kind).toBe('stale')
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('discards the result when a selected part is locked during the weld', async () => {
    const start = createCamperWeldDocument()
    const session = new EditorSession(start)
    const delayed = delayedUnion()
    let liveViewState = createPartViewState()
    const handle = startWeldPartsAction(
      weldInput(session, {
        runUnion: delayed.runUnion,
        getViewState: () => liveViewState,
      }),
    )
    liveViewState = createPartViewState({ lockedPartIds: [CAMPER_SEAT_BACK_ID] })
    delayed.release()
    const result = await handle.promise
    expect(result.kind).toBe('stale')
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('allocates distinct operation ids per invocation', async () => {
    const session = new EditorSession(createCamperWeldDocument())
    const first = startWeldPartsAction(weldInput(session))
    const second = startWeldPartsAction(weldInput(session))
    expect(second.operationId).toBe(first.operationId + 1)
    first.cancel()
    second.cancel()
    await first.promise
    await second.promise
  })
})

describe('texture ownership through the weld', () => {
  it('reassigns shared textures to the destination and prunes unreferenced affected ones', async () => {
    const start = createCamperWeldDocument()
    // An untouched part also referencing the seat texture keeps it alive
    // under the destination owner; an orphan owned by the seat back (no
    // surviving reference after the weld) is pruned.
    const keeper = createPart({
      id: 'part-keeper',
      name: 'Keeper',
      mesh: createBoxMesh({ idPrefix: 'part-keeper' }),
    })
    keeper.mesh.faces[0] = {
      ...keeper.mesh.faces[0],
      textureId: CAMPER_TEXTURE_ID,
      slot: 0,
      uvs: [
        { u: 0, v: 0 },
        { u: 1, v: 0 },
        { u: 1, v: 1 },
        { u: 0, v: 1 },
      ],
    } as typeof keeper.mesh.faces[0]
    const orphan = {
      id: 'texture-orphan',
      ownerPartId: CAMPER_SEAT_BACK_ID,
      width: 1,
      height: 1,
      pixels: Uint8Array.of(1, 2, 3, 255),
    }
    const doc: ProjectDocument = {
      ...start,
      parts: [...start.parts, keeper],
      textures: [...start.textures, orphan],
    }
    const session = new EditorSession(doc)
    const result = await runWeldPartsAction(weldInput(session))
    expect(result.applied).toBe(true)
    const ids = session.document.textures.map((t) => t.id)
    expect(ids).toContain(CAMPER_TEXTURE_ID)
    expect(ids).not.toContain('texture-orphan')
    expect(
      session.document.textures.find((t) => t.id === CAMPER_TEXTURE_ID)!
        .ownerPartId,
    ).toBe(CAMPER_SADDLE_ID)
    expect(session.document.parts.map((p) => p.id)).toEqual([
      CAMPER_SADDLE_ID,
      'part-keeper',
    ])
  })

  it('preserves the surviving saddle and seat-back solid colours on the exterior', async () => {
    // The baked side faces carry both source colours; solid faces keep the
    // colour of the part they survived from.
    const session = new EditorSession(createCamperWeldDocument())
    expect((await runWeldPartsAction(weldInput(session))).applied).toBe(true)
    const colors = new Set(
      session.document.parts[0].mesh.faces.map((f) => f.baseColor.join(',')),
    )
    expect(colors.has([...CAMPER_SADDLE_COLOR].join(','))).toBe(true)
    expect(colors.has([...CAMPER_SEAT_COLOR].join(','))).toBe(true)
  })
})

describe('runWeldPartsAction post-union worker, metrics and cancellation', () => {
  interface FakePostState {
    terminated: number
    posted: number
    request: WeldPostUnionRequest | null
  }

  function fakePostWorker(options: {
    crash?: boolean
    silent?: boolean
  } = {}): {
    workerFactory: () => WeldPostUnionWorkerLike
    state: FakePostState
    posted: Promise<void>
    deliver: () => void
  } {
    const state: FakePostState = { terminated: 0, posted: 0, request: null }
    let onMessage: ((event: { data?: unknown }) => void) | null = null
    let onError: ((event: { message?: string }) => void) | null = null
    let resolvePosted!: () => void
    const posted = new Promise<void>((resolve) => {
      resolvePosted = resolve
    })
    const worker: WeldPostUnionWorkerLike = {
      postMessage(message) {
        state.posted += 1
        state.request = message as WeldPostUnionRequest
        resolvePosted()
        if (options.crash === true) {
          queueMicrotask(() => onError?.({ message: 'synthetic post-worker crash' }))
        }
      },
      terminate() {
        state.terminated += 1
      },
      addEventListener(type, listener) {
        if (type === 'message') onMessage = listener
        else onError = listener
      },
      removeEventListener() {},
    }
    return {
      workerFactory: () => worker,
      state,
      posted,
      deliver: () => {
        if (state.request === null) throw new Error('worker was never posted')
        const result = runWeldPostUnionJob(state.request)
        onMessage?.({
          data: {
            type: 'weld-post-union-result',
            requestId: state.request.requestId,
            result,
          },
        })
      },
    }
  }

  it('reports deterministic counters and finite phase timings', async () => {
    const first = await runWeldPartsAction(
      weldInput(new EditorSession(createCamperWeldDocument())),
    )
    const second = await runWeldPartsAction(
      weldInput(new EditorSession(createCamperWeldDocument())),
    )
    expect(first.applied).toBe(true)
    expect(second.applied).toBe(true)
    expect(first.metrics).toBeDefined()
    expect(second.metrics).toBeDefined()
    if (first.metrics === undefined || second.metrics === undefined) return
    expect(second.metrics.counters).toEqual(first.metrics.counters)
    expect(first.metrics.counters).toMatchObject({
      operandParts: 2,
      sourceTriangles: 24,
      exteriorFaces: 10,
      solidFaces: first.solidCount,
      textureFaces: first.textureCount,
      bakeFaces: first.bakedCount,
      bakeIslands: first.bakedCount,
      sourceTextureCount: 1,
      sourceTextureBytes: 16,
    })
    expect(first.metrics.counters.unionVertices).toBeGreaterThan(0)
    expect(first.metrics.counters.unionTriangles).toBeGreaterThan(0)
    expect(first.metrics.counters.exteriorFragments).toBeGreaterThan(0)
    expect(first.metrics.counters.rasterizedTexels).toBeGreaterThan(0)
    expect(first.metrics.counters.gutterTexels).toBeGreaterThan(0)
    expect(first.metrics.counters.requestBytes).toBeGreaterThan(0)
    expect(first.metrics.counters.responseBytes).toBe(
      first.metrics.counters.sheetBytes,
    )
    expect(first.metrics.counters.sheetBytes).toBe(
      first.metrics.counters.sheetWidth *
        first.metrics.counters.sheetHeight *
        4,
    )
    for (const key of Object.keys(first.metrics.phases) as Array<
      keyof typeof first.metrics.phases
    >) {
      expect(Number.isFinite(first.metrics.phases[key])).toBe(true)
      expect(first.metrics.phases[key]).toBeGreaterThanOrEqual(0)
    }
    expect(first.metrics.bake).toBeDefined()
    for (const key of Object.keys(first.metrics.bake!.phases) as Array<
      keyof NonNullable<typeof first.metrics.bake>['phases']
    >) {
      expect(Number.isFinite(first.metrics.bake!.phases[key])).toBe(true)
    }
  })

  it('cancels after a completed union without starting the post-union job', async () => {
    const start = createCamperWeldDocument()
    const session = new EditorSession(start)
    const controller = new AbortController()
    let unionCompleted = false
    let postCalls = 0
    const runUnion: NonNullable<WeldPartsActionInput['runUnion']> = (
      operands,
      options,
    ) => ({
      promise: Promise.resolve(
        unionWeldOperands(api, operands, options.tolerance ?? 1e-9),
      ).then((result) => {
        unionCompleted = true
        controller.abort()
        return result
      }),
      cancel: () => {},
    })
    const handle = startWeldPartsAction(
      weldInput(session, {
        runUnion,
        signal: controller.signal,
        runPostUnion: (request, options) => {
          postCalls += 1
          return runWeldPostUnion(request, options)
        },
      }),
    )
    const result = await handle.promise
    expect(unionCompleted).toBe(true)
    expect(postCalls).toBe(0)
    expect(result).toMatchObject({ applied: false, kind: 'cancelled' })
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('fails cleanly and terminates the worker on a post-union runtime crash', async () => {
    const start = createCamperWeldDocument()
    const session = new EditorSession(start)
    const fake = fakePostWorker({ crash: true })
    const result = await runWeldPartsAction(
      weldInput(session, {
        postUnionWorkerFactory: fake.workerFactory,
      }),
    )
    await fake.posted
    expect(result).toMatchObject({ applied: false, kind: 'failed' })
    expect(result.status).toContain('synthetic post-worker crash')
    expect(fake.state.posted).toBe(1)
    expect(fake.state.terminated).toBe(1)
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('cancels an in-flight post-union worker and exposes no partial document', async () => {
    const start = createCamperWeldDocument()
    const session = new EditorSession(start)
    const fake = fakePostWorker({ silent: true })
    const handle = startWeldPartsAction(
      weldInput(session, {
        postUnionWorkerFactory: fake.workerFactory,
      }),
    )
    await fake.posted
    handle.cancel()
    const result = await handle.promise
    expect(result).toMatchObject({ applied: false, kind: 'cancelled' })
    expect(fake.state.terminated).toBe(1)
    // Late completion after cancellation is ignored.
    fake.deliver()
    expect(fake.state.terminated).toBe(1)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('discards a completed post-union candidate after project replacement and terminates the worker', async () => {
    const start = createCamperWeldDocument()
    const session = new EditorSession(start)
    const fake = fakePostWorker({ silent: true })
    let generation = 1
    const handle = startWeldPartsAction(
      weldInput(session, {
        postUnionWorkerFactory: fake.workerFactory,
        projectGeneration: generation,
        getProjectGeneration: () => generation,
      }),
    )
    await fake.posted
    const replacement = createCamperWeldDocument()
    session.replaceDocument({ ...replacement, name: 'Replacement project' })
    generation = 2
    fake.deliver()
    const result = await handle.promise
    expect(result).toMatchObject({ applied: false, kind: 'stale' })
    expect(fake.state.terminated).toBe(1)
    expect(session.document.name).toBe('Replacement project')
    expect(session.document.parts).toHaveLength(2)
    expect(session.canUndo).toBe(false)
  })
})
