import { beforeAll, describe, expect, it, vi } from 'vitest'
import Module from 'manifold-3d/manifold'
import type { ManifoldToplevel } from 'manifold-3d/manifold'
import { encode as encodePng } from 'fast-png'
import * as THREE from 'three'
import {
  createGroup,
  createPart,
  createProject,
  type ProjectDocument,
  type Rgba,
} from '../editor/document'
import { createPartViewState, type PartViewState } from '../editor/editability'
import { createBoxMesh } from '../editor/primitives'
import { EditorSession } from '../editor/session'
import { unionWeldOperands, type WeldUnionHandle } from '../editor/weldKernel'
import type { WeldPartsCandidateInput } from '../editor/weldPartsAction'
import { runWeldPartsAction } from '../editor/weldPartsAction'
import {
  runWeldPostUnion,
  type WeldPostUnionWorkerLike,
} from '../editor/weldPostUnion'
import {
  CAMPER_SADDLE_COLOR,
  CAMPER_SADDLE_ID,
  CAMPER_SEAT_BACK_ID,
  CAMPER_SEAT_COLOR,
  CAMPER_TEXTURE_ID,
  createCamperWeldDocument,
} from '../editor/weldOperands.fixtures'
import { createLiveEditorApi, type LiveEditorApi } from './liveEditorApi'
import type { EditBatchResult } from './editDsl'
import {
  PREVIEW_FIXED_CAMERA,
  PreviewCaptureRenderer,
  previewRenderRequest,
  stubPreviewCanvas,
} from './previewRenderTestSupport'
import type { SceneRenderOptions } from './sceneRender'

let apiModule: ManifoldToplevel

beforeAll(async () => {
  apiModule = await Module()
})

const BOTH = [CAMPER_SADDLE_ID, CAMPER_SEAT_BACK_ID] as const

type RunUnion = NonNullable<WeldPartsCandidateInput['runUnion']>

/** Synchronous-headless union runner: same kernel core the worker wraps. */
function syncRunUnion(): RunUnion {
  return (operands, options) => ({
    promise: Promise.resolve(
      unionWeldOperands(apiModule, operands, options.tolerance ?? 1e-9),
    ),
    cancel: () => {},
  })
}

/** Union runner whose completion and cancellation the test controls. */
function delayedUnion() {
  let releaseGate!: () => void
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve
  })
  let cancelled = false
  let rejectWith: Error | null = null
  const runUnion: RunUnion = (operands, options) => ({
    promise: gate.then(() => {
      if (rejectWith !== null) {
        throw rejectWith
      }
      return unionWeldOperands(apiModule, operands, options.tolerance ?? 1e-9)
    }),
    cancel: () => {
      cancelled = true
    },
  })
  return {
    runUnion,
    release: () => releaseGate(),
    wasCancelled: () => cancelled,
    failWith: (error: Error) => {
      rejectWith = error
    },
  }
}

interface ApiOverrides {
  runUnion?: RunUnion
  runPostUnion?: WeldPartsCandidateInput['runPostUnion']
  postUnionWorkerFactory?: WeldPartsCandidateInput['postUnionWorkerFactory']
  timeoutMs?: number
  getViewState?: () => PartViewState
  getProjectGeneration?: () => number
  now?: () => number
  getSelection?: () => { partIds: string[]; groupIds: string[]; faceIds: string[] }
  getSaveBaseline?: () => { savedRevision?: number; dirty: boolean } | null
  saveActiveProject?: () => Promise<{ outcome: 'saved' }>
  renderOptions?: SceneRenderOptions
}

function makeApi(
  session: EditorSession,
  overrides: ApiOverrides = {},
): LiveEditorApi {
  return createLiveEditorApi({
    session,
    getPartViewState:
      overrides.getViewState ?? (() => createPartViewState()),
    getProjectGeneration: overrides.getProjectGeneration,
    getSelection: overrides.getSelection,
    getSaveBaseline: overrides.getSaveBaseline,
    saveActiveProject: overrides.saveActiveProject,
    renderOptions: overrides.renderOptions,
    now: overrides.now,
    weld: {
      runUnion: overrides.runUnion ?? syncRunUnion(),
      runPostUnion: overrides.runPostUnion,
      postUnionWorkerFactory: overrides.postUnionWorkerFactory,
      timeoutMs: overrides.timeoutMs,
    },
  })
}

function weldBatch(baseRevision: number, label?: string) {
  return {
    dslVersion: 1 as const,
    baseRevision,
    ...(label === undefined ? {} : { label }),
    commands: [
      {
        type: 'weld-parts' as const,
        partIds: [...BOTH],
        destinationId: CAMPER_SADDLE_ID,
      },
    ],
  }
}

function expectFailure(
  result: EditBatchResult,
  code: string,
  path: string,
  field: string,
): void {
  expect(result.ok).toBe(false)
  if (result.ok) return
  expect(result.code).toBe('invalid-batch')
  expect(result.issues).toHaveLength(1)
  expect(result.issues[0]).toMatchObject({ code, path, field })
}

/* Canvas stubs so GLB texture encoding runs headlessly (mirrors the Weld
 * action suite). */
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

function parseGlbJson(buffer: ArrayBuffer): Record<string, any> {
  const view = new DataView(buffer)
  expect(view.getUint32(0, true)).toBe(0x46546c67)
  expect(view.getUint32(4, true)).toBe(2)
  let offset = 12
  while (offset + 8 <= buffer.byteLength) {
    const length = view.getUint32(offset, true)
    const type = view.getUint32(offset + 4, true)
    if (type === 0x4e4f534a) {
      return JSON.parse(
        new TextDecoder().decode(
          new Uint8Array(buffer, offset + 8, length),
        ).replace(/\0+$/u, ''),
      ) as Record<string, any>
    }
    offset += 8 + length
  }
  throw new Error('GLB is missing its JSON chunk')
}

describe('weld-parts through the live editor API', () => {
  it('rejects Weld on the synchronous execute path without touching the document', () => {
    const start = createCamperWeldDocument()
    const session = new EditorSession(start)
    let unionCalls = 0
    const counting: RunUnion = (operands, options) => {
      unionCalls += 1
      return syncRunUnion()(operands, options)
    }
    const api = makeApi(session, { runUnion: counting })

    const result = api.execute(weldBatch(0))

    expectFailure(result, 'weld-async-required', 'commands[0].type', 'type')
    expect(unionCalls).toBe(0)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('welds the painted camper seat 12 to 10 faces preserving destination and survivor paint in one undo', async () => {
    const start = createCamperWeldDocument()
    const saddleBefore = start.parts.find((p) => p.id === CAMPER_SADDLE_ID)!
    const seatTextureBefore = start.textures.find(
      (t) => t.id === CAMPER_TEXTURE_ID,
    )!
    const session = new EditorSession(start)
    const api = makeApi(session)

    const result = await api.executeAsync(weldBatch(0, 'Weld camper seat'))

    expect(result).toMatchObject({ ok: true, revision: 1, label: 'Weld camper seat' })
    if (!result.ok) return
    expect(result.affected.partIds).toEqual([...BOTH])
    expect(result.affected.faceIds).toHaveLength(10)
    expect(result.affected.vertexIds?.length).toBeGreaterThan(0)
    expect(result.affected.textureIds).toContain(CAMPER_TEXTURE_ID)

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
    // Rebuilt exterior is flat and single-sided.
    for (const face of destination.mesh.faces) {
      expect('smoothShading' in face).toBe(false)
      expect('twoSided' in face).toBe(false)
      expect(face.vertexIds.length).toBeGreaterThanOrEqual(3)
    }
    // Survivor paint: seat texture bytes preserved, ownership moved to the
    // destination; both source solid colours survive on solid faces.
    const seatTexture = welded.textures.find((t) => t.id === CAMPER_TEXTURE_ID)!
    expect(seatTexture.ownerPartId).toBe(CAMPER_SADDLE_ID)
    expect([...seatTexture.pixels]).toEqual([...seatTextureBefore.pixels])
    const mapped = destination.mesh.faces.filter((f) => f.textureId !== null)
    expect(mapped).toHaveLength(3)
    expect(
      mapped.filter((f) => f.textureId === CAMPER_TEXTURE_ID),
    ).toHaveLength(1)
    const colors = new Set(
      destination.mesh.faces.map((f) => f.baseColor.join(',')),
    )
    expect(colors.has([...CAMPER_SADDLE_COLOR].join(','))).toBe(true)
    expect(colors.has([...CAMPER_SEAT_COLOR].join(','))).toBe(true)

    expect(session.canUndo).toBe(true)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('exports the welded camper seat as one GLB mesh through the live API', async () => {
    vi.stubGlobal('document', {
      createElement: (tag: string) => {
        if (tag !== 'canvas') throw new Error(`unexpected element "${tag}"`)
        return new TestCanvas()
      },
    })
    vi.stubGlobal('ImageData', TestImageData)
    vi.stubGlobal('FileReader', TestFileReader)
    try {
      const session = new EditorSession(createCamperWeldDocument())
      const api = makeApi(session)
      const welded = await api.executeAsync(weldBatch(0))
      expect(welded.ok).toBe(true)

      const exported = await api.exportScene({ baseRevision: session.revision })
      expect(exported.ok).toBe(true)
      if (!exported.ok || !('glb' in exported)) return
      expect(exported.mediaType).toBe('model/gltf-binary')
      const bytes = Buffer.from(exported.glb, 'base64')
      expect(bytes.byteLength).toBe(exported.byteLength)
      const json = parseGlbJson(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer)
      expect(json.asset.version).toBe('2.0')
      expect(json.meshes).toHaveLength(1)
      expect(json.nodes.map((node: Record<string, any>) => node.name)).toContain(
        'Saddle',
      )
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('plans a mixed batch in order on the candidate and commits once', async () => {
    const start = createCamperWeldDocument()
    const session = new EditorSession(start)
    const api = makeApi(session)
    const saddleBefore = start.parts.find((p) => p.id === CAMPER_SADDLE_ID)!

    const result = await api.executeAsync({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'transform-parts',
          partIds: [...BOTH],
          translation: { x: 0.1, y: 0, z: 0 },
        },
        {
          type: 'weld-parts',
          partIds: [...BOTH],
          destinationId: CAMPER_SADDLE_ID,
        },
        // Later command references the welded destination id on the candidate.
        {
          type: 'set-part',
          partId: CAMPER_SADDLE_ID,
          name: 'Welded seat',
        },
      ],
    })

    expect(result).toMatchObject({ ok: true, revision: 1 })
    expect(session.document.parts).toHaveLength(1)
    const destination = session.document.parts[0]
    expect(destination.name).toBe('Welded seat')
    expect(destination.mesh.faces).toHaveLength(10)
    expect(destination.position.x).toBeCloseTo(saddleBefore.position.x + 0.1)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('rejects a stale revision before any worker work', async () => {
    const start = createCamperWeldDocument()
    const session = new EditorSession(start)
    let unionCalls = 0
    const counting: RunUnion = (operands, options) => {
      unionCalls += 1
      return syncRunUnion()(operands, options)
    }
    const api = makeApi(session, { runUnion: counting })

    const result = await api.executeAsync(weldBatch(99))

    expect(result).toEqual({
      ok: false,
      code: 'stale-revision',
      revision: 0,
      issues: [],
    })
    expect(unionCalls).toBe(0)
    expect(session.document).toBe(start)
  })
})

describe('weld-parts granular planning rejections', () => {
  function baseApi(document: ProjectDocument, overrides: ApiOverrides = {}) {
    const session = new EditorSession(document)
    let unionCalls = 0
    const counting: RunUnion = (operands, options) => {
      unionCalls += 1
      return (overrides.runUnion ?? syncRunUnion())(operands, options)
    }
    const api = makeApi(session, { ...overrides, runUnion: counting })
    return { session, api, unionCalls: () => unionCalls }
  }

  it('rejects an unknown member, a destination outside partIds, and non-siblings atomically', async () => {
    const unknown = baseApi(createCamperWeldDocument())
    expectFailure(
      await unknown.api.executeAsync({
        dslVersion: 1,
        baseRevision: 0,
        commands: [
          {
            type: 'weld-parts',
            partIds: [CAMPER_SADDLE_ID, 'part-gone'],
            destinationId: CAMPER_SADDLE_ID,
          },
        ],
      }),
      'unknown-part',
      'commands[0].partIds[1]',
      'partIds',
    )
    expect(unknown.unionCalls()).toBe(0)

    const badDestination = baseApi(createCamperWeldDocument())
    expectFailure(
      await badDestination.api.executeAsync({
        dslVersion: 1,
        baseRevision: 0,
        commands: [
          {
            type: 'weld-parts',
            partIds: [...BOTH],
            destinationId: 'part-outside',
          },
        ],
      }),
      'invalid-destination',
      'commands[0].destinationId',
      'destinationId',
    )
    expect(badDestination.unionCalls()).toBe(0)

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
    const nonSiblings = baseApi(mixed)
    expectFailure(
      await nonSiblings.api.executeAsync(weldBatch(0)),
      'not-siblings',
      'commands[0].partIds[1]',
      'partIds',
    )
    expect(nonSiblings.unionCalls()).toBe(0)
    expect(nonSiblings.session.document).toBe(mixed)
  })

  it('rejects locked, hidden and directly keyed members before the worker runs', async () => {
    const lockedDoc = createCamperWeldDocument()
    const locked = baseApi(lockedDoc, {
      getViewState: () =>
        createPartViewState({ lockedPartIds: [CAMPER_SEAT_BACK_ID] }),
    })
    expectFailure(
      await locked.api.executeAsync(weldBatch(0)),
      'part-locked',
      'commands[0].partIds[1]',
      'partIds',
    )
    expect(locked.unionCalls()).toBe(0)
    expect(locked.session.document).toBe(lockedDoc)

    const hidden = baseApi(createCamperWeldDocument(), {
      getViewState: () =>
        createPartViewState({ hiddenPartIds: [CAMPER_SADDLE_ID] }),
    })
    expectFailure(
      await hidden.api.executeAsync(weldBatch(0)),
      'part-hidden',
      'commands[0].partIds[0]',
      'partIds',
    )
    expect(hidden.unionCalls()).toBe(0)

    const keyedDoc: ProjectDocument = {
      ...createCamperWeldDocument(),
      clips: [
        {
          id: 'clip-weld',
          name: 'Weld clip',
          endFrame: 24,
          loop: false,
          tracks: [
            {
              nodeId: CAMPER_SEAT_BACK_ID,
              keys: [
                {
                  frame: 0,
                  position: { x: 0, y: 0, z: 0 },
                  rotation: { x: 0, y: 0, z: 0, w: 1 },
                },
              ],
            },
          ],
        },
      ],
    }
    const keyed = baseApi(keyedDoc)
    expectFailure(
      await keyed.api.executeAsync(weldBatch(0)),
      'keyed-target',
      'commands[0].partIds[1]',
      'partIds',
    )
    expect(keyed.unionCalls()).toBe(0)
    expect(keyed.session.document).toBe(keyedDoc)
  })

  it('rejects disjoint solids as ineligible-weld and publishes nothing', async () => {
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
    const { session, api } = baseApi(far)

    const result = await api.executeAsync({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'weld-parts',
          partIds: ['part-a', 'part-b'],
          destinationId: 'part-a',
        },
      ],
    })

    expectFailure(result, 'ineligible-weld', 'commands[0].partIds', 'partIds')
    expect(session.document).toBe(far)
    expect(session.canUndo).toBe(false)
  })
})

describe('weld-parts cancellation, timeout and late failure', () => {
  it('cancels through the execution signal and discards the late union success', async () => {
    const start = createCamperWeldDocument()
    const session = new EditorSession(start)
    const delayed = delayedUnion()
    const api = makeApi(session, { runUnion: delayed.runUnion })
    const controller = new AbortController()

    const pending = api.executeAsync(weldBatch(0), { signal: controller.signal })
    controller.abort()
    delayed.release()
    const result = await pending

    expectFailure(result, 'weld-cancelled', 'commands[0]', 'type')
    expect(delayed.wasCancelled()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('times out a hung worker at the weld timeout and publishes nothing', async () => {
    const start = createCamperWeldDocument()
    const session = new EditorSession(start)
    let cancelled = false
    const hung: RunUnion = (_operands, options) => {
      let resolvePromise!: (value: WeldUnionHandle['promise'] extends Promise<infer T> ? T : never) => void
      const promise = new Promise<Parameters<typeof resolvePromise>[0]>(
        (resolve) => {
          resolvePromise = resolve
          const onAbort = () => {
            cancelled = true
            resolve({
              ok: false as const,
              kind: 'cancelled' as const,
              message: 'Weld union was cancelled',
            })
          }
          if (options.signal?.aborted) {
            onAbort()
          } else {
            options.signal?.addEventListener('abort', onAbort, { once: true })
          }
        },
      )
      return {
        promise,
        cancel: () => {
          cancelled = true
        },
      }
    }
    const api = makeApi(session, { runUnion: hung, timeoutMs: 20 })

    const result = await api.executeAsync(weldBatch(0))

    expectFailure(result, 'weld-timeout', 'commands[0]', 'type')
    expect(cancelled).toBe(true)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('rejects an already-expired deadline before the worker runs', async () => {
    const start = createCamperWeldDocument()
    const session = new EditorSession(start)
    let unionCalls = 0
    const counting: RunUnion = (operands, options) => {
      unionCalls += 1
      return syncRunUnion()(operands, options)
    }
    const api = makeApi(session, { runUnion: counting })

    const result = await api.executeAsync(weldBatch(0), {
      deadlineAt: Date.now() - 1,
    })

    expectFailure(result, 'weld-timeout', 'commands[0]', 'type')
    expect(unionCalls).toBe(0)
    expect(session.document).toBe(start)
  })

  it('reports a late worker rejection as weld-failed and publishes nothing', async () => {
    const start = createCamperWeldDocument()
    const session = new EditorSession(start)
    const delayed = delayedUnion()
    delayed.failWith(new Error('synthetic late worker failure'))
    const api = makeApi(session, { runUnion: delayed.runUnion })

    const pending = api.executeAsync(weldBatch(0))
    delayed.release()
    const result = await pending

    expectFailure(result, 'weld-failed', 'commands[0]', 'type')
    if (!result.ok) {
      expect(result.issues[0].message).toContain('synthetic late worker failure')
    }
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('forced worker WASM-init failure returns weld-failed and preserves dirty document, revision, generation, history, selection, and save baseline (su8)', async () => {
    const start = createCamperWeldDocument()
    const session = new EditorSession(start)
    // A committed pre-weld edit makes the session dirty with live history:
    // the preservation assertions below are only meaningful against it.
    session.apply((doc) => ({ ...doc, name: 'Dirty before weld' }))
    const dirtyDocument = session.document
    const dirtyRevision = session.revision
    const dirtyGeneration = session.generation
    expect(session.canUndo).toBe(true)

    // Simulates the worker's Module({locateFile}) WASM load aborting
    // (NetworkError in the incident): the runner rejects before any union.
    const wasmFailure: RunUnion = () => ({
      promise: Promise.reject(
        new Error('Weld worker failed: Aborted(NetworkError: A network error occurred.)'),
      ),
      cancel: () => {},
    })
    const selection = { partIds: [...BOTH], groupIds: [], faceIds: [] }
    const saveBaseline = { savedRevision: 0, dirty: true }
    let projectGeneration = 7
    const saveActiveProject = vi.fn(async () => ({ outcome: 'saved' as const }))
    const api = makeApi(session, {
      runUnion: wasmFailure,
      getSelection: () => selection,
      getSaveBaseline: () => saveBaseline,
      getProjectGeneration: () => projectGeneration,
      saveActiveProject,
    })

    const result = await api.executeAsync(weldBatch(dirtyRevision))

    expectFailure(result, 'weld-failed', 'commands[0]', 'type')
    if (!result.ok) {
      expect(result.issues[0].message).toContain('NetworkError')
      expect(result.revision).toBe(dirtyRevision)
    }
    // Dirty document, revision, generation and history untouched.
    expect(session.document).toBe(dirtyDocument)
    expect(session.revision).toBe(dirtyRevision)
    expect(session.generation).toBe(dirtyGeneration)
    expect(projectGeneration).toBe(7)
    expect(session.canUndo).toBe(true)
    // Selection and save destination/baseline untouched; no save attempted.
    expect(api.inspect().selection).toEqual(selection)
    expect(saveBaseline).toEqual({ savedRevision: 0, dirty: true })
    expect(saveActiveProject).not.toHaveBeenCalled()
    // History is genuinely intact: undo returns to the pre-edit document.
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
  })

  it('reports a resolved worker-error union as weld-failed and publishes nothing', async () => {
    const start = createCamperWeldDocument()
    const session = new EditorSession(start)
    const failing: RunUnion = () => ({
      promise: Promise.resolve({
        ok: false as const,
        kind: 'worker-error' as const,
        message: 'Weld worker failed: synthetic',
      }),
      cancel: () => {},
    })
    const api = makeApi(session, { runUnion: failing })

    const result = await api.executeAsync(weldBatch(0))

    expectFailure(result, 'weld-failed', 'commands[0]', 'type')
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('reports a kernel-error union as weld-failed and publishes nothing', async () => {
    const start = createCamperWeldDocument()
    const session = new EditorSession(start)
    const failing: RunUnion = () => ({
      promise: Promise.resolve({
        ok: false as const,
        kind: 'kernel-error' as const,
        message: 'Solid union kernel failed: synthetic',
      }),
      cancel: () => {},
    })
    const api = makeApi(session, { runUnion: failing })

    const result = await api.executeAsync(weldBatch(0))

    expectFailure(result, 'weld-failed', 'commands[0]', 'type')
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })
})

describe('weld-parts pre-commit binding rechecks', () => {
  it('discards the candidate when a part is locked during the await', async () => {
    const start = createCamperWeldDocument()
    const session = new EditorSession(start)
    const delayed = delayedUnion()
    let viewState = createPartViewState()
    const api = makeApi(session, {
      runUnion: delayed.runUnion,
      getViewState: () => viewState,
    })

    const pending = api.executeAsync(weldBatch(0))
    viewState = createPartViewState({ lockedPartIds: [CAMPER_SEAT_BACK_ID] })
    delayed.release()
    const result = await pending

    expectFailure(result, 'part-locked', 'commands[0].partIds[1]', 'partIds')
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('discards the candidate when a part is hidden during the await', async () => {
    const start = createCamperWeldDocument()
    const session = new EditorSession(start)
    const delayed = delayedUnion()
    let viewState = createPartViewState()
    const api = makeApi(session, {
      runUnion: delayed.runUnion,
      getViewState: () => viewState,
    })

    const pending = api.executeAsync(weldBatch(0))
    viewState = createPartViewState({ hiddenPartIds: [CAMPER_SADDLE_ID] })
    delayed.release()
    const result = await pending

    expectFailure(result, 'part-hidden', 'commands[0].partIds[0]', 'partIds')
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('discards the candidate when the project generation changes during the await', async () => {
    const start = createCamperWeldDocument()
    const session = new EditorSession(start)
    const delayed = delayedUnion()
    let generation = 1
    const api = makeApi(session, {
      runUnion: delayed.runUnion,
      getProjectGeneration: () => generation,
    })

    const pending = api.executeAsync(weldBatch(0))
    generation = 2
    delayed.release()
    const result = await pending

    expect(result).toEqual({
      ok: false,
      code: 'stale-revision',
      revision: 0,
      issues: [],
    })
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('discards the candidate when the document changes during the await', async () => {
    const start = createCamperWeldDocument()
    const session = new EditorSession(start)
    const delayed = delayedUnion()
    const api = makeApi(session, { runUnion: delayed.runUnion })

    const pending = api.executeAsync(weldBatch(0))
    session.apply((doc) => ({ ...doc, name: 'Edited during weld' }))
    delayed.release()
    const result = await pending

    expect(result).toEqual({
      ok: false,
      code: 'stale-revision',
      revision: 1,
      issues: [],
    })
    expect(session.document.name).toBe('Edited during weld')
    expect(session.document.parts).toHaveLength(2)
  })

  it('discards the candidate when the request binding is revoked during the await', async () => {
    const start = createCamperWeldDocument()
    const session = new EditorSession(start)
    const delayed = delayedUnion()
    const api = makeApi(session, { runUnion: delayed.runUnion })
    let current = true

    const pending = api.executeAsync(weldBatch(0), {
      isCurrent: () => current,
    })
    current = false
    delayed.release()
    const result = await pending

    expect(result).toEqual({
      ok: false,
      code: 'stale-revision',
      revision: 0,
      issues: [],
    })
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('discards the candidate when the deadline expires during the await', async () => {
    const start = createCamperWeldDocument()
    const session = new EditorSession(start)
    const delayed = delayedUnion()
    let now = 1_000
    const api = makeApi(session, {
      runUnion: delayed.runUnion,
      now: () => now,
    })

    const pending = api.executeAsync(weldBatch(0), { deadlineAt: 2_000 })
    now = 3_000
    delayed.release()
    const result = await pending

    expectFailure(result, 'weld-timeout', 'commands[0]', 'type')
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })
})

function crashingPostWorker(): {
  workerFactory: () => WeldPostUnionWorkerLike
  state: { terminated: number; posted: number }
} {
  const state = { terminated: 0, posted: 0 }
  const workerFactory = (): WeldPostUnionWorkerLike => {
    let onError: ((event: { message?: string }) => void) | null = null
    return {
      postMessage() {
        state.posted += 1
        queueMicrotask(() => {
          onError?.({ message: 'synthetic surface worker crash' })
        })
      },
      terminate() {
        state.terminated += 1
      },
      addEventListener(type, listener) {
        if (type === 'error') onError = listener
      },
      removeEventListener() {},
    }
  }
  return { workerFactory, state }
}

describe('weld-parts UI/MCP parity and post-union worker failures', () => {
  it('produces equivalent geometry, UVs, texture bytes and counts for the action and MCP path', async () => {
    const start = createCamperWeldDocument()
    const sourceTexture = start.textures.find(
      (texture) => texture.id === CAMPER_TEXTURE_ID,
    )!
    const sourceBytes = sourceTexture.pixels.slice()
    const sourceBuffer = sourceTexture.pixels.buffer

    const actionSession = new EditorSession(start)
    const actionResult = await runWeldPartsAction({
      session: actionSession,
      partIds: [...BOTH],
      destinationId: CAMPER_SADDLE_ID,
      viewState: createPartViewState(),
      runUnion: syncRunUnion(),
    })
    expect(actionResult.applied).toBe(true)
    expect(actionResult.metrics).toBeDefined()

    const apiSession = new EditorSession(start)
    const api = makeApi(apiSession)
    const preview = (await api.inspectDetailsAsync!({
      kind: 'weld-preview',
      baseRevision: 0,
      command: {
        type: 'weld-parts',
        partIds: [...BOTH],
        destinationId: CAMPER_SADDLE_ID,
      },
    })) as import('./editDsl').WeldPreviewResult
    const result = await api.executeAsync(weldBatch(0))
    expect(result.ok).toBe(true)
    expect(apiSession.document).toEqual(actionSession.document)

    const actionDoc = actionSession.document
    const mcpDoc = apiSession.document
    expect(mcpDoc.parts.map((part) => part.id)).toEqual(
      actionDoc.parts.map((part) => part.id),
    )
    const actionPart = actionDoc.parts[0]
    const mcpPart = mcpDoc.parts[0]
    expect(mcpPart.mesh.vertices).toEqual(actionPart.mesh.vertices)
    expect(mcpPart.mesh.faces).toEqual(actionPart.mesh.faces)
    // Explicit UVs and base colours on the mapped faces match exactly.
    expect(
      mcpPart.mesh.faces.map((face) =>
        face.textureId === null ? null : face.uvs.map((uv) => [uv.u, uv.v]),
      ),
    ).toEqual(
      actionPart.mesh.faces.map((face) =>
        face.textureId === null ? null : face.uvs.map((uv) => [uv.u, uv.v]),
      ),
    )
    const actionTextures = actionDoc.textures.map((texture) => ({
      id: texture.id,
      ownerPartId: texture.ownerPartId,
      width: texture.width,
      height: texture.height,
      bytes: [...texture.pixels],
    }))
    expect(
      mcpDoc.textures.map((texture) => ({
        id: texture.id,
        ownerPartId: texture.ownerPartId,
        width: texture.width,
        height: texture.height,
        bytes: [...texture.pixels],
      })),
    ).toEqual(actionTextures)
    // Source texture bytes stay attached and unchanged through both paths.
    expect(sourceTexture.pixels.buffer).toBe(sourceBuffer)
    expect(sourceTexture.pixels.byteLength).toBe(sourceBytes.byteLength)
    expect([...sourceTexture.pixels]).toEqual([...sourceBytes])

    expect(preview).toMatchObject({
      kind: 'weld-preview',
      ok: true,
      status: 'ready',
    })
    if (preview.ok) {
      expect(preview.impact.geometry.after.faceCount).toBe(
        actionResult.afterFaceCount,
      )
      expect(preview.impact.paint).toEqual({
        solidFaceCount: actionResult.solidCount,
        textureFaceCount: actionResult.textureCount,
        bakedFaceCount: actionResult.bakedCount,
      })
      expect(preview.impact.addedTextureIds).toEqual(
        actionDoc.textures
          .filter((texture) => texture.id !== CAMPER_TEXTURE_ID)
          .map((texture) => texture.id),
      )
    }
  })

  it('maps a post-union worker crash to weld-failed without publishing', async () => {
    const start = createCamperWeldDocument()
    const session = new EditorSession(start)
    const fake = crashingPostWorker()
    const api = makeApi(session, {
      postUnionWorkerFactory: fake.workerFactory,
    })
    const result = await api.executeAsync(weldBatch(0))
    expectFailure(result, 'weld-failed', 'commands[0]', 'type')
    if (!result.ok) {
      expect(result.issues[0].message).toContain('synthetic surface worker crash')
    }
    expect(fake.state.posted).toBe(1)
    expect(fake.state.terminated).toBe(1)
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('reports a post-union worker crash in weld-preview blockers without predictions', async () => {
    const start = createCamperWeldDocument()
    const session = new EditorSession(start)
    const fake = crashingPostWorker()
    const api = makeApi(session, {
      postUnionWorkerFactory: fake.workerFactory,
    })
    const preview = (await api.inspectDetailsAsync!({
      kind: 'weld-preview',
      baseRevision: 0,
      command: {
        type: 'weld-parts',
        partIds: [...BOTH],
        destinationId: CAMPER_SADDLE_ID,
      },
    })) as import('./editDsl').WeldPreviewResult
    expect(preview).toMatchObject({
      kind: 'weld-preview',
      ok: false,
      status: 'blocked',
      code: 'invalid-batch',
      blockers: [expect.objectContaining({ code: 'weld-failed' })],
    })
    expect(preview).not.toHaveProperty('impact')
    expect(fake.state.terminated).toBe(1)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('times out a silent post-union worker as weld-timeout without publishing', async () => {
    const start = createCamperWeldDocument()
    const session = new EditorSession(start)
    let terminated = 0
    const silent: WeldPostUnionWorkerLike = {
      postMessage() {},
      terminate() {
        terminated += 1
      },
      addEventListener() {},
      removeEventListener() {},
    }
    const api = makeApi(session, {
      postUnionWorkerFactory: () => silent,
      timeoutMs: 10,
    })
    const result = await api.executeAsync(weldBatch(0))
    expectFailure(result, 'weld-timeout', 'commands[0]', 'type')
    expect(terminated).toBe(1)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })
})

describe('weld-parts render preview digest and verification (4m0.9)', () => {
  const WELD_COMMAND = {
    type: 'weld-parts' as const,
    partIds: [...BOTH],
    destinationId: CAMPER_SADDLE_ID,
  }

  it('previews a mixed-paint camper weld, commits with previewDigest and matches the fixed view in one undo', async () => {
    stubPreviewCanvas()
    try {
      const start = createCamperWeldDocument()
      const startPixels = [...start.textures[0]!.pixels]
      const session = new EditorSession(start)
      const renders: PreviewCaptureRenderer[] = []
      const api = makeApi(session, {
        renderOptions: {
          rendererFactory: () => {
            const renderer = new PreviewCaptureRenderer()
            renders.push(renderer)
            return renderer as unknown as THREE.WebGLRenderer
          },
        },
      })

      const preview = await api.renderScene(
        previewRenderRequest([WELD_COMMAND], 0),
      )
      expect(preview.ok).toBe(true)
      if (!preview.ok) return
      expect(preview.previewDigest).toMatch(/^[0-9a-f]{64}$/)
      expect(preview.revision).toBe(0)
      expect(renders).toHaveLength(1)
      const previewFrame = renders[0]!.last
      expect(previewFrame.partIds).toEqual([CAMPER_SADDLE_ID])
      expect(previewFrame.mapped.get(CAMPER_SADDLE_ID)).toBe(true)
      expect(session.document).toBe(start)
      expect(session.document.parts).toHaveLength(2)
      expect(session.revision).toBe(0)
      expect(session.canUndo).toBe(false)
      expect([...start.textures[0]!.pixels]).toEqual(startPixels)

      const committed = await api.executeAsync({
        ...weldBatch(0),
        previewDigest: preview.previewDigest,
      })
      expect(committed).toMatchObject({ ok: true, revision: 1 })
      if (!committed.ok) return
      expect(session.document.parts).toHaveLength(1)
      const destination = session.document.parts[0]!
      expect(destination.id).toBe(CAMPER_SADDLE_ID)
      expect(destination.mesh.faces.length).toBeGreaterThan(0)
      const retained = session.document.textures.find(
        (texture) => texture.id === CAMPER_TEXTURE_ID,
      )!
      expect(retained.ownerPartId).toBe(CAMPER_SADDLE_ID)
      expect([...retained.pixels]).toEqual(startPixels)

      const committedRender = await api.renderScene({
        baseRevision: session.revision,
        width: 64,
        height: 64,
        camera: PREVIEW_FIXED_CAMERA,
      })
      expect(committedRender.ok).toBe(true)
      if (!committedRender.ok) return
      expect(committedRender.png).toBe(preview.png)
      expect(renders[1]!.last).toEqual(previewFrame)

      expect(session.undo()).toBe(true)
      expect(session.document).toBe(start)
      expect(session.canUndo).toBe(false)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('rejects worker result drift and malformed mesh, winding and paint before commit', async () => {
    stubPreviewCanvas()
    try {
      let mode: 'clean' | 'drift' | 'winding' | 'paint' = 'clean'
      const runPostUnion: NonNullable<ApiOverrides['runPostUnion']> = (
        request,
        options,
      ) => {
        const handle = runWeldPostUnion(request, options)
        return {
          cancel: () => handle.cancel(),
          promise: handle.promise.then((result) => {
            if (!result.ok || mode === 'clean') return result
            if (mode === 'drift') {
              const targetIndex = result.mesh.faces.findIndex(
                (face) => face.textureId === null,
              )
              const faces = result.mesh.faces.map((face, index) => {
                if (index !== targetIndex || face.textureId !== null) return face
                const color = face.baseColor
                return {
                  ...face,
                  baseColor: [
                    (color[0] + 1) % 256,
                    color[1],
                    color[2],
                    color[3],
                  ] as Rgba,
                }
              })
              return {
                ...result,
                mesh: { ...result.mesh, faces },
              }
            }
            if (mode === 'winding') {
              const faces = result.mesh.faces.map((face, index) =>
                index === 0
                  ? { ...face, vertexIds: [...face.vertexIds].reverse() }
                  : face,
              )
              return {
                ...result,
                mesh: { ...result.mesh, faces },
              }
            }
            return {
              ...result,
              textureAdditions: result.textureAdditions.map((texture, index) =>
                index === 0
                  ? {
                      ...texture,
                      pixels: texture.pixels.slice(
                        0,
                        texture.pixels.length - 1,
                      ),
                    }
                  : texture,
              ),
            }
          }),
        }
      }

      const start = createCamperWeldDocument()
      const session = new EditorSession(start)
      const renders: PreviewCaptureRenderer[] = []
      const api = makeApi(session, {
        runPostUnion,
        renderOptions: {
          rendererFactory: () => {
            const renderer = new PreviewCaptureRenderer()
            renders.push(renderer)
            return renderer as unknown as THREE.WebGLRenderer
          },
        },
      })

      const clean = await api.renderScene(
        previewRenderRequest([WELD_COMMAND], 0),
      )
      expect(clean.ok).toBe(true)
      if (!clean.ok) return
      const cleanDigest = clean.previewDigest!
      expect(renders).toHaveLength(1)

      // Worker output drift changes the result fingerprint/digest.
      mode = 'drift'
      const drifted = await api.renderScene(
        previewRenderRequest([WELD_COMMAND], 0),
      )
      expect(drifted.ok).toBe(true)
      if (!drifted.ok) return
      expect(drifted.previewDigest).toMatch(/^[0-9a-f]{64}$/)
      expect(drifted.previewDigest).not.toBe(cleanDigest)
      expect(renders).toHaveLength(2)

      // Recomputed commit result drift rejects against the clean receipt.
      const driftCommit = await api.executeAsync({
        ...weldBatch(0),
        previewDigest: cleanDigest,
      })
      expect(driftCommit.ok).toBe(false)
      if (!driftCommit.ok) {
        expect(driftCommit.code).toBe('invalid-batch')
        expect(driftCommit.issues).toContainEqual(
          expect.objectContaining({
            code: 'digest-mismatch',
            path: 'previewDigest',
            field: 'previewDigest',
          }),
        )
      }
      expect(session.document).toBe(start)
      expect(session.revision).toBe(0)
      expect(session.canUndo).toBe(false)

      // Reversed face winding fails verification before any render or commit.
      mode = 'winding'
      const windingPreview = await api.renderScene(
        previewRenderRequest([WELD_COMMAND], 0),
      )
      expect(windingPreview).toMatchObject({
        ok: false,
        code: 'invalid-arguments',
      })
      if (!windingPreview.ok) {
        expect(windingPreview.message).toContain('winding')
      }
      expect(renders).toHaveLength(2)
      const windingCommit = await api.executeAsync(weldBatch(0))
      expect(windingCommit.ok).toBe(false)
      if (!windingCommit.ok) {
        expect(windingCommit.code).toBe('invalid-batch')
        expect(windingCommit.issues).toContainEqual(
          expect.objectContaining({
            code: 'weld-failed',
            path: 'commands[0]',
            field: 'type',
            message: expect.stringContaining('winding'),
          }),
        )
      }
      expect(session.document).toBe(start)
      expect(session.canUndo).toBe(false)

      // Truncated baked-sheet pixels fail paint verification cleanly.
      mode = 'paint'
      const paintPreview = await api.renderScene(
        previewRenderRequest([WELD_COMMAND], 0),
      )
      expect(paintPreview).toMatchObject({
        ok: false,
        code: 'invalid-arguments',
      })
      if (!paintPreview.ok) {
        expect(paintPreview.message).toMatch(/pixels|paint/)
      }
      expect(renders).toHaveLength(2)
      const paintCommit = await api.executeAsync(weldBatch(0))
      expect(paintCommit.ok).toBe(false)
      if (!paintCommit.ok) {
        expect(paintCommit.code).toBe('invalid-batch')
        expect(paintCommit.issues).toContainEqual(
          expect.objectContaining({
            code: 'weld-failed',
            path: 'commands[0]',
            field: 'type',
            message: expect.stringMatching(/pixels|paint/),
          }),
        )
      }
      expect(session.document).toBe(start)
      expect(session.revision).toBe(0)
      expect(session.canUndo).toBe(false)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
