import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createPart,
  createProject,
  type ProjectDocument,
} from '../editor/document'
import {
  ProjectArchiveError,
  encodeProjectArchive,
} from '../storage/projectArchive'
import {
  ProjectArchiveWorkerError,
  type ProjectArchiveWorkerLike,
} from '../storage/projectArchiveWorker'
import {
  decodeProjectArchiveMessage,
  encodeProjectArchiveMessage,
  type DecodeProjectArchiveRequest,
  type EncodeProjectArchiveRequest,
  type EncodeProjectArchiveResponse,
} from '../storage/projectArchive.worker'
import {
  encodeProjectFile,
  openProjectFile,
  openProjectFileBytes,
  projectFileName,
  saveProjectFileAsync,
} from './projectFile'

const instrumentedCalls = vi.hoisted(() => ({
  archive: 0,
  png: 0,
  zip: 0,
}))

vi.mock('../storage/projectArchive', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../storage/projectArchive')>()
  return {
    ...actual,
    encodeProjectArchive: (
      ...args: Parameters<typeof actual.encodeProjectArchive>
    ) => {
      instrumentedCalls.archive += 1
      return actual.encodeProjectArchive(...args)
    },
  }
})

vi.mock('fast-png', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fast-png')>()
  return {
    ...actual,
    encode: (...args: Parameters<typeof actual.encode>) => {
      instrumentedCalls.png += 1
      return actual.encode(...args)
    },
  }
})

vi.mock('fflate', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fflate')>()
  return {
    ...actual,
    zipSync: (...args: Parameters<typeof actual.zipSync>) => {
      instrumentedCalls.zip += 1
      return actual.zipSync(...args)
    },
  }
})

class BrowserFakeWorker implements ProjectArchiveWorkerLike {
  static instances: BrowserFakeWorker[] = []
  static mode: 'reply' | 'error' | 'silent' | 'precompute' = 'reply'
  static encodeBytes: Uint8Array | null = null
  terminated = 0
  requests: DecodeProjectArchiveRequest[] = []
  transfers: Array<readonly Transferable[]> = []
  encodeRequests: EncodeProjectArchiveRequest[] = []
  encodeTransfers: Array<readonly Transferable[]> = []
  private listeners = new Map<string, Set<(event: never) => void>>()

  constructor(
    readonly url: URL | string,
    readonly options?: { type?: string },
  ) {
    BrowserFakeWorker.instances.push(this)
  }

  addEventListener(type: 'message' | 'error', listener: (event: never) => void): void {
    const set = this.listeners.get(type) ?? new Set()
    set.add(listener)
    this.listeners.set(type, set)
  }

  removeEventListener(type: 'message' | 'error', listener: (event: never) => void): void {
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

  postMessage(message: unknown, transfer: readonly Transferable[] = []): void {
    const type =
      typeof message === 'object' && message !== null
        ? (message as { type?: unknown }).type
        : undefined
    if (type === 'encode-project-archive') {
      const request = message as EncodeProjectArchiveRequest
      this.encodeRequests.push(request)
      this.encodeTransfers.push([...(transfer ?? [])])
      if (BrowserFakeWorker.mode === 'silent') return
      if (BrowserFakeWorker.mode === 'error') {
        queueMicrotask(() => this.emit('error', { message: 'synthetic worker failure' }))
        return
      }
      queueMicrotask(() => {
        let response: EncodeProjectArchiveResponse
        let responseTransfer: ArrayBuffer[]
        if (
          BrowserFakeWorker.mode === 'precompute' &&
          BrowserFakeWorker.encodeBytes !== null
        ) {
          const bytes = BrowserFakeWorker.encodeBytes.slice()
          response = {
            type: 'encode-project-archive-result',
            requestId: request.requestId,
            ok: true,
            bytes,
            encodeMs: 0,
          }
          responseTransfer = [bytes.buffer as ArrayBuffer]
        } else {
          const built = encodeProjectArchiveMessage(request)
          response = built.response
          responseTransfer = built.transfer
        }
        const data = structuredClone(response, {
          transfer: responseTransfer as unknown as Transferable[],
        })
        this.emit('message', { data })
      })
      return
    }
    const request = message as DecodeProjectArchiveRequest
    this.requests.push(request)
    this.transfers.push([...(transfer ?? [])])
    if (BrowserFakeWorker.mode === 'silent') return
    if (BrowserFakeWorker.mode === 'error') {
      queueMicrotask(() => this.emit('error', { message: 'synthetic worker failure' }))
      return
    }
    queueMicrotask(() => {
      const { response, transfer: responseTransfer } =
        decodeProjectArchiveMessage(request)
      const data = structuredClone(response, {
        transfer: responseTransfer as unknown as Transferable[],
      })
      this.emit('message', { data })
    })
  }
}

interface BrowserStubs {
  anchor: {
    href: string
    download: string
    rel: string
    click: () => void
    remove: () => void
  }
  events: string[]
  blobs: Array<{ parts: unknown; options: unknown }>
  revokeObjectURL: ReturnType<typeof vi.fn>
}

function installBrowserStubs(): BrowserStubs {
  const events: string[] = []
  const anchor = {
    href: '',
    download: '',
    rel: '',
    click: () => events.push('click'),
    remove: () => events.push('remove'),
  }
  const blobs: Array<{ parts: unknown; options: unknown }> = []
  class TestBlob {
    parts: unknown
    options: unknown
    constructor(parts: unknown, options: unknown) {
      this.parts = parts
      this.options = options
      blobs.push(this)
    }
  }
  const revokeObjectURL = vi.fn()
  vi.stubGlobal('Blob', TestBlob)
  const NativeURL = globalThis.URL
  class StubURL extends NativeURL {}
  const createObjectURL = vi.fn(() => 'blob:test-project')
  Object.assign(StubURL, { createObjectURL, revokeObjectURL })
  vi.stubGlobal('URL', StubURL)
  vi.stubGlobal('document', {
    createElement: (tag: string) => {
      if (tag !== 'a') throw new Error(`unexpected element "${tag}"`)
      return anchor
    },
    body: { append: vi.fn() },
  })
  return { anchor, events, blobs, revokeObjectURL }
}

afterEach(() => {
  vi.unstubAllGlobals()
  BrowserFakeWorker.instances = []
  BrowserFakeWorker.mode = 'reply'
  BrowserFakeWorker.encodeBytes = null
})

function createFixture(): ProjectDocument {
  const pixels = new Uint8Array([
    255, 0, 0, 255,
    0, 255, 0, 64,
    0, 0, 255, 128,
    12, 34, 56, 255,
  ])
  const part = createPart({
    id: 'part-crate',
    name: 'Crate',
    mesh: {
      vertices: [
        { id: 'v0', position: { x: 0, y: 0, z: 0 } },
        { id: 'v1', position: { x: 1, y: 0, z: 0 } },
        { id: 'v2', position: { x: 0, y: 1, z: 0 } },
      ],
      faces: [
        {
          id: 'face-front',
          vertexIds: ['v0', 'v1', 'v2'],
          baseColor: [200, 180, 150, 255],
          textureId: 'texture-crate',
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
    id: 'project-crate',
    name: 'Crate project',
    parts: [part],
    textures: [
      {
        id: 'texture-crate',
        ownerPartId: part.id,
        width: 2,
        height: 2,
        pixels,
      },
    ],
  })
}

describe('projectFileName', () => {
  it('keeps a readable name and adds the archive extension', () => {
    expect(projectFileName('Storefront')).toBe('Storefront.lowpoly')
  })

  it('removes path and reserved characters', () => {
    expect(projectFileName('  ../my:project?"<>|  ')).toBe(
      '-my-project-.lowpoly',
    )
  })

  it('falls back when the name is empty', () => {
    expect(projectFileName('   ')).toBe('project.lowpoly')
    expect(projectFileName('...')).toBe('project.lowpoly')
  })
})

describe('encodeProjectFile', () => {
  it('returns the archive bytes under the project filename', () => {
    const encoded = encodeProjectFile(createFixture())

    expect(encoded.filename).toBe('Crate project.lowpoly')
    expect(encoded.bytes).toBeInstanceOf(Uint8Array)
    expect(encoded.bytes.length).toBeGreaterThan(0)
  })
})

describe('openProjectFile', () => {
  it('fully decodes a picked archive', async () => {
    const source = createFixture()
    const encoded = encodeProjectFile(source)
    const payload = encoded.bytes.slice()
    const opened = await openProjectFile(
      new File([payload.buffer], encoded.filename),
    )

    expect(opened.filename).toBe('Crate project.lowpoly')
    expect(opened.document.id).toBe(source.id)
    expect(opened.document.parts[0].id).toBe('part-crate')
    expect([...opened.document.textures[0].pixels]).toEqual([
      ...source.textures[0].pixels,
    ])
  })

  it('rejects an invalid archive before the caller can replace the session', async () => {
    await expect(
      openProjectFile(new File([new Uint8Array([1, 2, 3])], 'broken.lowpoly')),
    ).rejects.toMatchObject({
      name: 'ProjectArchiveError',
      code: 'invalid-archive',
    })
  })

  it('surfaces codec validation errors', async () => {
    const error = await openProjectFile(
      new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], 'empty.lowpoly'),
    ).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(ProjectArchiveError)
    expect((error as ProjectArchiveError).message.length).toBeGreaterThan(0)
  })

  it('uses the bundled archive worker and transfers the file bytes once', async () => {
    vi.stubGlobal('Worker', BrowserFakeWorker)
    const source = createFixture()
    const archive = encodeProjectArchive(source)
    const opened = await openProjectFile(
      new File([archive.slice().buffer], 'Crate project.lowpoly'),
    )

    expect(opened.document.id).toBe(source.id)
    expect(BrowserFakeWorker.instances).toHaveLength(1)
    const worker = BrowserFakeWorker.instances[0]!
    expect(String(worker.url)).toContain('projectArchive.worker')
    expect(worker.options).toEqual({ type: 'module' })
    expect(worker.requests).toHaveLength(1)
    expect(worker.transfers[0]).toEqual([worker.requests[0]!.bytes.buffer])
    expect(worker.terminated).toBe(1)
  })

  it('decodes bytes directly with a caller filename for desktop/MCP hosts', async () => {
    vi.stubGlobal('Worker', BrowserFakeWorker)
    const source = createFixture()
    const bytes = encodeProjectArchive(source)
    const opened = await openProjectFileBytes(bytes, 'Direct.lowpoly')
    expect(opened.filename).toBe('Direct.lowpoly')
    expect(opened.document.id).toBe(source.id)
    expect(BrowserFakeWorker.instances[0]!.terminated).toBe(1)
  })

  it('propagates worker errors and cancellation while terminating the worker', async () => {
    vi.stubGlobal('Worker', BrowserFakeWorker)
    const bytes = encodeProjectArchive(createFixture())

    BrowserFakeWorker.mode = 'error'
    const workerError = await openProjectFile(
      new File([bytes.slice().buffer], 'Crate project.lowpoly'),
    ).catch((caught: unknown) => caught)
    expect(workerError).toBeInstanceOf(ProjectArchiveWorkerError)
    expect((workerError as ProjectArchiveWorkerError).kind).toBe('worker-error')
    expect(BrowserFakeWorker.instances[0]!.terminated).toBe(1)

    BrowserFakeWorker.mode = 'silent'
    const controller = new AbortController()
    const pending = openProjectFile(
      new File([bytes.slice().buffer], 'Crate project.lowpoly'),
      { signal: controller.signal },
    )
    // Let the File buffer read settle and the worker start before aborting.
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(BrowserFakeWorker.instances).toHaveLength(2)
    controller.abort()
    const cancelled = await pending.catch((caught: unknown) => caught)
    expect(cancelled).toBeInstanceOf(Error)
    expect((cancelled as Error).name).toBe('AbortError')
    expect(BrowserFakeWorker.instances[1]!.terminated).toBe(1)

    BrowserFakeWorker.mode = 'reply'
    const invalid = await openProjectFile(
      new File([new Uint8Array([1, 2, 3])], 'broken.lowpoly'),
    ).catch((caught: unknown) => caught)
    expect(invalid).toBeInstanceOf(ProjectArchiveError)
    expect((invalid as ProjectArchiveError).code).toBe('invalid-archive')
  })
})

describe('saveProjectFileAsync', () => {
  it('downloads the worker-encoded archive with no main-thread ZIP/PNG encode', async () => {
    const stubs = installBrowserStubs()
    vi.stubGlobal('Worker', BrowserFakeWorker)
    const source = createFixture()
    const originalPixels = source.textures[0]!.pixels
    const pixelsSnapshot = originalPixels.slice()
    const expected = encodeProjectArchive(source)
    instrumentedCalls.archive = 0
    instrumentedCalls.png = 0
    instrumentedCalls.zip = 0
    BrowserFakeWorker.mode = 'precompute'
    BrowserFakeWorker.encodeBytes = expected

    const pending = saveProjectFileAsync(source)
    // Editing the live object after the async save began cannot change the
    // pinned filename or the captured request bytes.
    source.name = 'Renamed after await began'
    const saved = await pending

    expect(saved?.filename).toBe('Crate project.lowpoly')
    expect(saved?.bytes).toEqual(expected)
    expect(instrumentedCalls).toEqual({ archive: 0, png: 0, zip: 0 })
    expect(BrowserFakeWorker.instances).toHaveLength(1)
    const worker = BrowserFakeWorker.instances[0]!
    expect(String(worker.url)).toContain('projectArchive.worker')
    expect(worker.options).toEqual({ type: 'module' })
    expect(worker.terminated).toBe(1)
    expect(worker.encodeRequests).toHaveLength(1)
    expect(worker.encodeRequests[0]!.document.name).toBe('Crate project')
    expect(worker.encodeRequests[0]!.document.textures[0]!.pixels).not.toBe(
      originalPixels,
    )
    expect(worker.encodeTransfers[0]).toHaveLength(1)
    expect(originalPixels.buffer).not.toBe(
      worker.encodeRequests[0]!.document.textures[0]!.pixels.buffer,
    )
    expect(originalPixels.byteLength).toBe(pixelsSnapshot.length)
    expect(originalPixels).toEqual(pixelsSnapshot)

    expect(stubs.blobs).toHaveLength(1)
    expect(stubs.blobs[0]!.options).toEqual({ type: 'application/zip' })
    const part = (stubs.blobs[0]!.parts as ArrayBuffer[])[0]!
    expect(new Uint8Array(part)).toEqual(expected)
    expect(part).not.toBe(saved!.bytes.buffer)
    expect(stubs.anchor.download).toBe('Crate project.lowpoly')
    expect(stubs.anchor.rel).toBe('noopener')
    expect(stubs.events).toEqual(['click', 'remove'])
    expect(stubs.revokeObjectURL).toHaveBeenCalledWith('blob:test-project')
  })

  it('propagates worker failures and timeouts without starting a download', async () => {
    const stubs = installBrowserStubs()
    vi.stubGlobal('Worker', BrowserFakeWorker)
    const source = createFixture()

    BrowserFakeWorker.mode = 'error'
    const failed = await saveProjectFileAsync(source).catch(
      (caught: unknown) => caught,
    )
    expect(failed).toBeInstanceOf(ProjectArchiveWorkerError)
    expect((failed as ProjectArchiveWorkerError).kind).toBe('worker-error')
    expect(BrowserFakeWorker.instances[0]!.terminated).toBe(1)
    expect(stubs.blobs).toHaveLength(0)

    BrowserFakeWorker.mode = 'silent'
    const timedOut = await saveProjectFileAsync(source, {
      timeoutMs: 5,
    }).catch((caught: unknown) => caught)
    expect(timedOut).toBeInstanceOf(ProjectArchiveWorkerError)
    expect((timedOut as ProjectArchiveWorkerError).kind).toBe('timeout')
    expect(BrowserFakeWorker.instances[1]!.terminated).toBe(1)
    expect(stubs.blobs).toHaveLength(0)
  })

  it('suppresses the download when the dispatch guard reports replacement', async () => {
    const stubs = installBrowserStubs()
    vi.stubGlobal('Worker', BrowserFakeWorker)
    const source = createFixture()
    const expected = encodeProjectArchive(source)
    BrowserFakeWorker.mode = 'precompute'
    BrowserFakeWorker.encodeBytes = expected

    const saved = await saveProjectFileAsync(source, {
      canDispatch: () => false,
    })

    expect(saved).toBeNull()
    expect(BrowserFakeWorker.instances[0]!.terminated).toBe(1)
    expect(stubs.blobs).toHaveLength(0)
    expect(stubs.events).toEqual([])
  })
})
