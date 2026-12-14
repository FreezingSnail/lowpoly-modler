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
  type DecodeProjectArchiveRequest,
} from '../storage/projectArchive.worker'
import {
  encodeProjectFile,
  openProjectFile,
  openProjectFileBytes,
  projectFileName,
} from './projectFile'

class BrowserFakeWorker implements ProjectArchiveWorkerLike {
  static instances: BrowserFakeWorker[] = []
  static mode: 'reply' | 'error' | 'silent' = 'reply'
  terminated = 0
  requests: DecodeProjectArchiveRequest[] = []
  transfers: Array<readonly Transferable[]> = []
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

afterEach(() => {
  vi.unstubAllGlobals()
  BrowserFakeWorker.instances = []
  BrowserFakeWorker.mode = 'reply'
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
