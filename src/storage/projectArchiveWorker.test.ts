import { encode as encodePng } from 'fast-png'
import { strToU8, zipSync } from 'fflate'
import { describe, expect, it } from 'vitest'
import v1PaintedFixtureDataUrl from '../../evidence/kgd.3/fixture/storefront.lowpoly?inline'
import type { ProjectDocument } from '../editor/document'
import { createSampleDocument } from '../editor/document.fixtures'
import { captureSharedRig } from '../editor/sharedRig'
import {
  PROJECT_MANIFEST_ENTRY,
  ProjectArchiveError,
  decodeProjectArchive,
  encodeProjectArchive,
} from './projectArchive'
import {
  decodeProjectArchiveAsync,
  ProjectArchiveDecodeCancelledError,
  ProjectArchiveWorkerError,
  runDecodeProjectArchive,
  type ProjectArchiveWorkerLike,
} from './projectArchiveWorker'
import {
  decodeProjectArchiveMessage,
  type DecodeProjectArchiveRequest,
  type DecodeProjectArchiveResponse,
} from './projectArchive.worker'
import {
  serializeProjectManifest,
  type ProjectManifest,
} from './projectManifest'

function decodeDataUrl(dataUrl: string): Uint8Array {
  const comma = dataUrl.indexOf(',')
  if (comma < 0) throw new Error('expected a base64 data URL')
  const binary = atob(dataUrl.slice(comma + 1))
  return Uint8Array.from(binary, (character) => character.charCodeAt(0))
}

function sampleWithClip(scale = false): ProjectDocument {
  const document = createSampleDocument()
  document.clips = [
    {
      id: 'clip-swing',
      name: 'Swing',
      endFrame: 24,
      loop: false,
      tracks: [
        {
          nodeId: 'group-building',
          keys: [
            {
              frame: 0,
              position: { x: 0, y: 0, z: 0 },
              rotation: { x: 0, y: 0, z: 0, w: 1 },
              ...(scale ? { scale: { x: 1, y: 1, z: 1 } } : {}),
            },
            {
              frame: 24,
              position: { x: 0, y: 0, z: 0 },
              rotation: { x: 0, y: 0, z: 0, w: 1 },
              ...(scale ? { scale: { x: 2, y: 0.5, z: 1 } } : {}),
            },
          ],
        },
      ],
    },
  ]
  return document
}

function versionedDocuments(): Array<{ label: string; document: ProjectDocument }> {
  const plain = createSampleDocument()

  const smooth = createSampleDocument()
  smooth.parts[0].mesh.faces[0].smoothShading = true
  smooth.parts[0].mesh.faces[0].twoSided = true

  const rigged = captureSharedRig(
    createSampleDocument(),
    'group-building',
    'sample',
  )

  const profile = createSampleDocument()
  profile.presentation = { grain: { cellPx: 2, strength: 0.65, bands: 4 } }

  const linked = createSampleDocument()
  linked.instanceLinks = [
    {
      sourceGroupId: 'group-building',
      copyRootId: 'group-copy',
      signature: 'f'.repeat(64),
      nodeIds: { 'group-building': 'group-copy' },
      faceIds: { 'face-wall-front': 'face-wall-front' },
    },
  ]

  return [
    { label: 'v1 plain', document: plain },
    { label: 'v2 clips', document: sampleWithClip(false) },
    { label: 'v3 keyed scale', document: sampleWithClip(true) },
    { label: 'v4 face settings', document: smooth },
    { label: 'v5 shared rig', document: rigged },
    { label: 'v23 grain profile', document: profile },
    { label: 'v25 instance link', document: linked },
  ]
}

function createMutableArchive(
  document: ProjectDocument,
  mutate: (
    entries: Record<string, Uint8Array>,
    manifest: ProjectManifest,
  ) => void,
): Uint8Array {
  const manifest = serializeProjectManifest(document)
  const entries: Record<string, Uint8Array> = {
    [PROJECT_MANIFEST_ENTRY]: strToU8(JSON.stringify(manifest)),
  }
  for (const texture of document.textures) {
    entries[`textures/${texture.id}.png`] = encodePng({
      width: texture.width,
      height: texture.height,
      data: texture.pixels,
      channels: 4,
      depth: 8,
    })
  }
  mutate(entries, manifest)
  return zipSync(entries)
}

function invalidArchives(): Array<{ label: string; bytes: Uint8Array }> {
  const document = createSampleDocument()
  const valid = encodeProjectArchive(document)
  return [
    { label: 'damaged zip', bytes: valid.subarray(0, valid.length - 24) },
    {
      label: 'missing manifest',
      bytes: createMutableArchive(document, (entries) => {
        delete entries[PROJECT_MANIFEST_ENTRY]
      }),
    },
    {
      label: 'unreadable manifest',
      bytes: createMutableArchive(document, (entries) => {
        entries[PROJECT_MANIFEST_ENTRY] = strToU8('{"format":')
      }),
    },
    {
      label: 'unsupported version',
      bytes: createMutableArchive(document, (entries, manifest) => {
        manifest.formatVersion = 99 as ProjectManifest['formatVersion']
        entries[PROJECT_MANIFEST_ENTRY] = strToU8(JSON.stringify(manifest))
      }),
    },
    {
      label: 'missing texture',
      bytes: createMutableArchive(document, (entries) => {
        delete entries['textures/texture-sign.png']
      }),
    },
    {
      label: 'unexpected entry',
      bytes: createMutableArchive(document, (entries) => {
        entries['textures/extra.png'] = encodePng({
          width: 2,
          height: 2,
          data: Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16),
          channels: 4,
          depth: 8,
        })
      }),
    },
    {
      label: 'unreadable texture',
      bytes: createMutableArchive(document, (entries) => {
        entries['textures/texture-sign.png'] = strToU8('not a png')
      }),
    },
    {
      label: 'dimension mismatch',
      bytes: createMutableArchive(document, (entries) => {
        entries['textures/texture-sign.png'] = encodePng({
          width: 2,
          height: 2,
          data: Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16),
          channels: 4,
          depth: 8,
        })
        // The archive declares 2x2, so make the test archive declare 4x4.
        const manifest = JSON.parse(
          new TextDecoder().decode(entries[PROJECT_MANIFEST_ENTRY]),
        ) as ProjectManifest
        manifest.textures[0].width = 4
        manifest.textures[0].height = 4
        entries[PROJECT_MANIFEST_ENTRY] = strToU8(JSON.stringify(manifest))
      }),
    },
  ]
}

class FakeArchiveWorker implements ProjectArchiveWorkerLike {
  mode: 'reply' | 'deferred' | 'error' | 'malformed' | 'throw-post' | 'silent' =
    'reply'
  terminated = 0
  requests: DecodeProjectArchiveRequest[] = []
  transfers: Array<readonly Transferable[]> = []
  responseTransferCounts: number[] = []
  private listeners = new Map<string, Set<(event: never) => void>>()
  private pending: DecodeProjectArchiveRequest | null = null

  addEventListener(
    type: 'message' | 'error',
    listener: (event: never) => void,
  ): void {
    const set = this.listeners.get(type) ?? new Set()
    set.add(listener)
    this.listeners.set(type, set)
  }

  removeEventListener(
    type: 'message' | 'error',
    listener: (event: never) => void,
  ): void {
    this.listeners.get(type)?.delete(listener)
  }

  terminate(): void {
    this.terminated += 1
  }

  private emit(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) {
      ;(listener as (value: unknown) => void)(event)
    }
  }

  postMessage(
    message: unknown,
    transfer: readonly Transferable[] = [],
  ): void {
    if (this.mode === 'throw-post') {
      throw new Error('synthetic post failure')
    }
    const request = message as DecodeProjectArchiveRequest
    this.requests.push(request)
    this.transfers.push([...transfer])
    if (this.mode === 'silent') return
    if (this.mode === 'error') {
      queueMicrotask(() =>
        this.emit('error', { message: 'synthetic worker failure' }),
      )
      return
    }
    if (this.mode === 'malformed') {
      queueMicrotask(() => this.emit('message', { data: { bogus: true } }))
      return
    }
    if (this.mode === 'deferred') {
      this.pending = request
      return
    }
    queueMicrotask(() => this.reply(request))
  }

  release(): boolean {
    const request = this.pending
    this.pending = null
    if (request === null) return false
    queueMicrotask(() => this.reply(request))
    return true
  }

  private reply(request: DecodeProjectArchiveRequest): void {
    const { response, transfer } = decodeProjectArchiveMessage(request)
    this.responseTransferCounts.push(transfer.length)
    // Mirror the worker's structured-clone transfer of pixel buffers.
    const data = structuredClone(response, {
      transfer: transfer as unknown as Transferable[],
    }) as DecodeProjectArchiveResponse
    this.emit('message', { data })
  }
}

describe('project archive worker parity', () => {
  it('matches the synchronous codec on every supported archive version', async () => {
    for (const { label, document } of versionedDocuments()) {
      const archive = encodeProjectArchive(document)
      const expected = decodeProjectArchive(archive)
      const worker = new FakeArchiveWorker()
      const decoded = await decodeProjectArchiveAsync(new Uint8Array(archive), {
        workerFactory: () => worker,
      })
      expect(decoded, label).toEqual(expected)
      expect(worker.requests, label).toHaveLength(1)
      expect(worker.terminated, label).toBe(1)
      // Decoded texture pixel buffers are transferred back, not copied.
      expect(worker.transfers[0], label).toHaveLength(1)
      expect(worker.transfers[0]![0], label).toBe(
        worker.requests[0]!.bytes.buffer,
      )
      expect(worker.responseTransferCounts[0], label).toBe(
        expected.textures.length,
      )
    }

    const v1Bytes = decodeDataUrl(v1PaintedFixtureDataUrl)
    const expectedV1 = decodeProjectArchive(v1Bytes)
    const worker = new FakeArchiveWorker()
    const decodedV1 = await decodeProjectArchiveAsync(
      new Uint8Array(v1Bytes),
      { workerFactory: () => worker, transferInput: false },
    )
    expect(decodedV1).toEqual(expectedV1)
    expect(worker.requests[0]!.bytes.buffer).toBeInstanceOf(ArrayBuffer)
  })

  it('rejects invalid files with the exact synchronous error code and message', async () => {
    for (const { label, bytes } of invalidArchives()) {
      let syncError: unknown
      try {
        decodeProjectArchive(bytes)
      } catch (error) {
        syncError = error
      }
      expect(syncError, label).toBeInstanceOf(ProjectArchiveError)
      const worker = new FakeArchiveWorker()
      const asyncError = await decodeProjectArchiveAsync(bytes, {
        workerFactory: () => worker,
      }).catch((error: unknown) => error)
      expect(asyncError, label).toBeInstanceOf(ProjectArchiveError)
      expect((asyncError as ProjectArchiveError).code, label).toBe(
        (syncError as ProjectArchiveError).code,
      )
      expect((asyncError as ProjectArchiveError).message, label).toBe(
        (syncError as ProjectArchiveError).message,
      )
      expect((asyncError as ProjectArchiveError).issues, label).toEqual(
        (syncError as ProjectArchiveError).issues,
      )
      expect(worker.responseTransferCounts[0], label).toBe(0)
    }

    // Empty/non-ZIP input is rejected before a worker is spawned.
    let spawned = 0
    const emptyError = await decodeProjectArchiveAsync(new Uint8Array(), {
      workerFactory: () => {
        spawned += 1
        return new FakeArchiveWorker()
      },
    }).catch((error: unknown) => error)
    expect(emptyError).toBeInstanceOf(ProjectArchiveError)
    expect((emptyError as ProjectArchiveError).code).toBe('invalid-archive')
    expect(spawned).toBe(0)
  })

  it('worker core reports malformed requests without spawning transferables', () => {
    for (const request of [
      null,
      { type: 'other', requestId: 7, bytes: new Uint8Array([1]) },
      { type: 'decode-project-archive', requestId: 7, bytes: 'nope' },
    ]) {
      const { response, transfer } = decodeProjectArchiveMessage(
        request as unknown as DecodeProjectArchiveRequest,
      )
      expect(response.ok).toBe(false)
      if (!response.ok) {
        expect(response.error.message).toBe(
          'Malformed project archive decode request',
        )
      }
      expect(transfer).toEqual([])
    }
  })
})

describe('project archive worker client lifecycle', () => {
  it('transfers a full input buffer once and skips offset views', async () => {
    const archive = encodeProjectArchive(createSampleDocument())
    const fullWorker = new FakeArchiveWorker()
    await decodeProjectArchiveAsync(archive, { workerFactory: () => fullWorker })
    expect(fullWorker.transfers[0]).toHaveLength(1)
    expect(fullWorker.transfers[0]![0]).toBe(archive.buffer)

    const keepBytes = new FakeArchiveWorker()
    await decodeProjectArchiveAsync(archive, {
      workerFactory: () => keepBytes,
      transferInput: false,
    })
    expect(keepBytes.transfers[0]).toEqual([])

    const padded = new Uint8Array(archive.length + 4)
    padded.set(archive, 2)
    const view = padded.subarray(2, 2 + archive.length)
    const viewWorker = new FakeArchiveWorker()
    const decoded = await decodeProjectArchiveAsync(view, {
      workerFactory: () => viewWorker,
    })
    expect(decoded.name).toBe(createSampleDocument().name)
    expect(viewWorker.transfers[0]).toEqual([])
  })

  it('cancels in flight work, terminates once, and honours AbortSignal', async () => {
    const archive = encodeProjectArchive(createSampleDocument())
    const silent = new FakeArchiveWorker()
    silent.mode = 'silent'
    const handle = runDecodeProjectArchive(archive, {
      workerFactory: () => silent,
    })
    handle.cancel()
    const cancelled = await handle.promise.catch((error: unknown) => error)
    expect(cancelled).toBeInstanceOf(ProjectArchiveDecodeCancelledError)
    expect((cancelled as Error).name).toBe('AbortError')
    expect(silent.terminated).toBe(1)
    handle.cancel()
    expect(silent.terminated).toBe(1)

    let spawned = 0
    const preAborted = new AbortController()
    preAborted.abort()
    const beforeStart = await decodeProjectArchiveAsync(archive, {
      workerFactory: () => {
        spawned += 1
        return new FakeArchiveWorker()
      },
      signal: preAborted.signal,
    }).catch((error: unknown) => error)
    expect(beforeStart).toBeInstanceOf(ProjectArchiveDecodeCancelledError)
    expect(spawned).toBe(0)

    const controller = new AbortController()
    const inFlight = new FakeArchiveWorker()
    inFlight.mode = 'silent'
    const pending = decodeProjectArchiveAsync(archive, {
      workerFactory: () => inFlight,
      signal: controller.signal,
    })
    controller.abort()
    const aborted = await pending.catch((error: unknown) => error)
    expect(aborted).toBeInstanceOf(ProjectArchiveDecodeCancelledError)
    expect(inFlight.terminated).toBe(1)
  })

  it('reports worker errors, malformed replies, start and dispatch failures', async () => {
    const archive = encodeProjectArchive(createSampleDocument())

    const errored = new FakeArchiveWorker()
    errored.mode = 'error'
    const workerFailure = await decodeProjectArchiveAsync(archive, {
      workerFactory: () => errored,
    }).catch((error: unknown) => error)
    expect(workerFailure).toBeInstanceOf(ProjectArchiveWorkerError)
    expect((workerFailure as ProjectArchiveWorkerError).kind).toBe(
      'worker-error',
    )
    expect((workerFailure as Error).message).toContain('synthetic worker failure')
    expect(errored.terminated).toBe(1)

    const malformed = new FakeArchiveWorker()
    malformed.mode = 'malformed'
    const malformedFailure = await decodeProjectArchiveAsync(archive, {
      workerFactory: () => malformed,
    }).catch((error: unknown) => error)
    expect(malformedFailure).toBeInstanceOf(ProjectArchiveWorkerError)
    expect((malformedFailure as ProjectArchiveWorkerError).kind).toBe(
      'malformed-response',
    )
    expect(malformed.terminated).toBe(1)

    const startFailure = await decodeProjectArchiveAsync(archive, {
      workerFactory: () => {
        throw new Error('no worker support')
      },
    }).catch((error: unknown) => error)
    expect(startFailure).toBeInstanceOf(ProjectArchiveWorkerError)
    expect((startFailure as ProjectArchiveWorkerError).kind).toBe(
      'start-failed',
    )

    const dispatch = new FakeArchiveWorker()
    dispatch.mode = 'throw-post'
    const dispatchFailure = await decodeProjectArchiveAsync(archive, {
      workerFactory: () => dispatch,
    }).catch((error: unknown) => error)
    expect(dispatchFailure).toBeInstanceOf(ProjectArchiveWorkerError)
    expect((dispatchFailure as ProjectArchiveWorkerError).kind).toBe(
      'dispatch-failed',
    )
    expect(dispatch.terminated).toBe(1)
  })

  it('settles deferred work exactly once when released', async () => {
    const archive = encodeProjectArchive(createSampleDocument())
    const worker = new FakeArchiveWorker()
    worker.mode = 'deferred'
    const pending = decodeProjectArchiveAsync(archive, {
      workerFactory: () => worker,
    })
    expect(worker.requests).toHaveLength(1)
    expect(worker.release()).toBe(true)
    const decoded = await pending
    expect(decoded.name).toBe('Storefront study')
    expect(worker.terminated).toBe(1)
    expect(worker.release()).toBe(false)
  })
})
