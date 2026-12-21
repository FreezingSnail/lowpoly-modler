import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPart, createProject, type ProjectDocument } from '../editor/document'
import {
  encodeProjectArchive,
  ProjectArchiveError,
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
  clearActiveProjectFileDesktop,
  exportProjectGlbFileDesktop,
  hasActiveProjectFileDesktop,
  openProjectFileDesktop,
  pickNormalMapPngDesktop,
  pickProjectFileBytesDesktop,
  restoreActiveProjectFileDesktop,
  saveActiveProjectFileDesktop,
  saveApngFileDesktop,
  saveGifFileDesktop,
  saveWebmFileDesktop,
  saveWebpFileDesktop,
  saveGlbFileDesktop,
  saveProjectFileDesktop,
  saveCurrentProjectDesktop,
  activateProjectFileDesktop,
  saveSpriteSheetPngDesktop,
} from './projectIo'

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

const invokeMock = vi.hoisted(() => vi.fn())
const exportMock = vi.hoisted(() => vi.fn())

vi.mock('@tauri-apps/api/core', () => ({
  invoke: invokeMock,
}))

vi.mock('../export/exportGlb', () => ({
  exportProjectGlb: exportMock,
}))

const project = createProject({
  id: 'project-crate',
  name: 'Crate project',
})

const DISPLAY_NAME_HEADER = 'x-lowpoly-display-name'
const DESTINATION_TOKEN_HEADER = 'x-lowpoly-destination-token'

function displayHeaders(encodedName: string): {
  headers: Record<string, string>
} {
  return { headers: { [DISPLAY_NAME_HEADER]: encodedName } }
}

function tokenHeaders(token: string): { headers: Record<string, string> } {
  return { headers: { [DESTINATION_TOKEN_HEADER]: token } }
}

function fnv1a(bytes: Uint8Array): number {
  let hash = 0x811c9dc5
  for (const byte of bytes) {
    hash ^= byte
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash >>> 0
}

function mockInvokeCommands(
  handlers: Record<string, (...args: unknown[]) => unknown>,
): void {
  invokeMock.mockImplementation((command: string, ...args: unknown[]) => {
    const handler = handlers[command]
    if (handler === undefined) {
      return Promise.reject(`unexpected command: ${command}`)
    }
    return Promise.resolve(handler(...args))
  })
}

beforeEach(() => {
  invokeMock.mockReset()
  exportMock.mockReset()
  exportMock.mockResolvedValue(new ArrayBuffer(8))
})

afterEach(() => {
  vi.unstubAllGlobals()
  DesktopFakeWorker.instances = []
  DesktopFakeWorker.mode = 'reply'
  DesktopFakeWorker.encodeBytes = null
})

class DesktopFakeWorker implements ProjectArchiveWorkerLike {
  static instances: DesktopFakeWorker[] = []
  static mode: 'reply' | 'precompute' | 'error' | 'silent' = 'reply'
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
    DesktopFakeWorker.instances.push(this)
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
      if (DesktopFakeWorker.mode === 'silent') return
      if (DesktopFakeWorker.mode === 'error') {
        queueMicrotask(() =>
          this.emit('error', { message: 'synthetic worker failure' }),
        )
        return
      }
      queueMicrotask(() => {
        let response: EncodeProjectArchiveResponse
        let responseTransfer: ArrayBuffer[]
        if (
          DesktopFakeWorker.mode === 'precompute' &&
          DesktopFakeWorker.encodeBytes !== null
        ) {
          const bytes = DesktopFakeWorker.encodeBytes.slice()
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
    queueMicrotask(() => {
      const { response, transfer: responseTransfer } =
        decodeProjectArchiveMessage(request)
      const data = structuredClone(response, {
        transfer: responseTransfer as unknown as Transferable[],
      })
      for (const listener of this.listeners.get('message') ?? []) {
        ;(listener as (value: unknown) => void)({ data })
      }
    })
  }
}

function texturedProject(): ProjectDocument {
  const pixels = new Uint8Array([
    255, 0, 0, 255,
    0, 255, 0, 128,
    0, 0, 255, 255,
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

describe('openProjectFileDesktop', () => {
  it('keeps the open document untouched when the dialog is cancelled', async () => {
    invokeMock.mockResolvedValue(null)

    await expect(openProjectFileDesktop()).resolves.toBeNull()
    expect(invokeMock).toHaveBeenCalledWith('open_project_file', { stage: true })
  })

  it('decodes the selected bytes before returning a document', async () => {
    const bytes = Array.from(encodeProjectArchive(project))
    invokeMock.mockResolvedValue({
      filename: 'Crate project.lowpoly',
      bytes,
    })

    const opened = await openProjectFileDesktop()

    expect(opened?.filename).toBe('Crate project.lowpoly')
    expect(opened?.document.name).toBe('Crate project')
  })

  it('rejects invalid bytes so the caller can preserve the active project', async () => {
    invokeMock.mockResolvedValue({
      filename: 'broken.lowpoly',
      bytes: [1, 2, 3],
    })

    await expect(openProjectFileDesktop()).rejects.toBeInstanceOf(
      ProjectArchiveError,
    )
  })

  it('surfaces a native read failure', async () => {
    invokeMock.mockRejectedValue('Could not read the selected project: denied')

    await expect(openProjectFileDesktop()).rejects.toThrow(
      'Could not read the selected project: denied',
    )
  })

  it('decodes picked bytes in the archive worker, transferring once without a File copy', async () => {
    vi.stubGlobal('Worker', DesktopFakeWorker)
    const bytes = Array.from(encodeProjectArchive(project))
    invokeMock.mockResolvedValue({
      filename: 'Crate project.lowpoly',
      bytes,
    })

    const opened = await openProjectFileDesktop()

    expect(opened?.document.name).toBe('Crate project')
    expect(DesktopFakeWorker.instances).toHaveLength(1)
    const worker = DesktopFakeWorker.instances[0]!
    expect(String(worker.url)).toContain('projectArchive.worker')
    expect(worker.requests).toHaveLength(1)
    expect(worker.requests[0]!.bytes.length).toBe(bytes.length)
    expect(worker.transfers[0]).toEqual([worker.requests[0]!.bytes.buffer])
    expect(worker.terminated).toBe(1)
  })
})

describe('desktop UI Save', () => {
  it('prompts once then uses the authorized token without a second dialog', async () => {
    let token: string | null = null
    mockInvokeCommands({
      active_project_file_token: () => token,
      save_project_file: () => {
        token = '19'
        return 'chosen.lowpoly'
      },
      save_active_project_file: () => 'chosen.lowpoly',
    })
    expect((await saveCurrentProjectDesktop(project))?.filename).toBe('chosen.lowpoly')
    expect((await saveCurrentProjectDesktop(project))?.filename).toBe('chosen.lowpoly')
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === 'save_project_file')).toHaveLength(1)
    expect(invokeMock).toHaveBeenCalledWith(
      'save_active_project_file', expect.any(Uint8Array), tokenHeaders('19'),
    )
  })

  it('keeps a picked file pending until the editor commits the open', async () => {
    mockInvokeCommands({
      open_project_file: () => ({
        filename: 'other.lowpoly', pendingToken: '8', bytes: Array.from(encodeProjectArchive(project)),
      }),
      activate_project_file: () => undefined,
    })
    const picked = await openProjectFileDesktop()
    expect(invokeMock).toHaveBeenCalledTimes(1)
    await activateProjectFileDesktop(picked!.pendingToken!)
    expect(invokeMock).toHaveBeenCalledWith('activate_project_file', { token: '8' })
  })

  it('does not open a dialog when a stale write was suppressed', async () => {
    mockInvokeCommands({
      active_project_file_token: () => '2',
      save_active_project_file: () => null,
    })
    expect(await saveCurrentProjectDesktop(project)).toBeNull()
    expect(invokeMock.mock.calls.some(([cmd]) => cmd === 'save_project_file')).toBe(false)
  })
})

describe('saveProjectFileDesktop', () => {
  it('leaves status handling to the caller when the dialog is cancelled', async () => {
    invokeMock.mockResolvedValue(null)

    await expect(saveProjectFileDesktop(project)).resolves.toBeNull()
    expect(invokeMock).toHaveBeenCalledWith(
      'save_project_file',
      expect.any(Uint8Array),
      displayHeaders('Crate%20project.lowpoly'),
    )
  })

  it('returns the filename actually written by the native command', async () => {
    invokeMock.mockResolvedValue('Crate project copy.lowpoly')

    const saved = await saveProjectFileDesktop(project)

    expect(saved?.filename).toBe('Crate project copy.lowpoly')
    expect(saved?.bytes.byteLength).toBeGreaterThan(0)
  })

  it('reports a native write failure', async () => {
    invokeMock.mockRejectedValue('Could not write the selected file: denied')

    await expect(saveProjectFileDesktop(project)).rejects.toThrow(
      'Could not write the selected file: denied',
    )
  })

  it('encodes in the archive worker with owned inputs and zero main-thread encodes', async () => {
    vi.stubGlobal('Worker', DesktopFakeWorker)
    const textured = texturedProject()
    const originalPixels = textured.textures[0]!.pixels
    const pixelsSnapshot = originalPixels.slice()
    const expected = encodeProjectArchive(textured)
    instrumentedCalls.archive = 0
    instrumentedCalls.png = 0
    instrumentedCalls.zip = 0
    DesktopFakeWorker.mode = 'precompute'
    DesktopFakeWorker.encodeBytes = expected
    invokeMock.mockResolvedValue('Crate project copy.lowpoly')

    const pending = saveProjectFileDesktop(textured)
    textured.name = 'Renamed during save'
    const saved = await pending

    expect(saved?.filename).toBe('Crate project copy.lowpoly')
    expect(saved?.bytes).toEqual(expected)
    expect(instrumentedCalls).toEqual({ archive: 0, png: 0, zip: 0 })
    expect(DesktopFakeWorker.instances).toHaveLength(1)
    const worker = DesktopFakeWorker.instances[0]!
    expect(String(worker.url)).toContain('projectArchive.worker')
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
    const [command, payload, options] = invokeMock.mock.calls[0]!
    expect(command).toBe('save_project_file')
    expect(payload).toBeInstanceOf(Uint8Array)
    expect(payload).toBe(saved?.bytes)
    expect(payload).not.toBeInstanceOf(Array)
    expect(Array.from(payload as Uint8Array)).toEqual(Array.from(expected))
    expect(options).toEqual(displayHeaders('Crate%20project.lowpoly'))
  })

  it('returns null when the native dialog is cancelled after worker encoding', async () => {
    vi.stubGlobal('Worker', DesktopFakeWorker)
    const textured = texturedProject()
    const expected = encodeProjectArchive(textured)
    DesktopFakeWorker.mode = 'precompute'
    DesktopFakeWorker.encodeBytes = expected
    invokeMock.mockResolvedValue(null)

    const saved = await saveProjectFileDesktop(textured)

    expect(saved).toBeNull()
    expect(invokeMock).toHaveBeenCalledWith(
      'save_project_file',
      expect.any(Uint8Array),
      displayHeaders('Crate%20project.lowpoly'),
    )
    const payload = invokeMock.mock.calls[0]![1] as Uint8Array
    expect(payload).toBeInstanceOf(Uint8Array)
    expect(Array.from(payload)).toEqual(Array.from(expected))
    expect(DesktopFakeWorker.instances[0]!.terminated).toBe(1)
  })

  it('suppresses the native command when the dispatch guard reports replacement', async () => {
    vi.stubGlobal('Worker', DesktopFakeWorker)
    const textured = texturedProject()
    DesktopFakeWorker.mode = 'precompute'
    DesktopFakeWorker.encodeBytes = encodeProjectArchive(textured)
    invokeMock.mockResolvedValue('should-not-write.lowpoly')

    const saved = await saveProjectFileDesktop(textured, {
      canDispatch: () => false,
    })

    expect(saved).toBeNull()
    expect(invokeMock).not.toHaveBeenCalled()
    expect(DesktopFakeWorker.instances[0]!.terminated).toBe(1)
  })

  it('propagates a worker timeout before opening the native dialog', async () => {
    vi.stubGlobal('Worker', DesktopFakeWorker)
    DesktopFakeWorker.mode = 'silent'
    const error = await saveProjectFileDesktop(texturedProject(), {
      timeoutMs: 5,
    }).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(ProjectArchiveWorkerError)
    expect((error as ProjectArchiveWorkerError).kind).toBe('timeout')
    expect(invokeMock).not.toHaveBeenCalled()
    expect(DesktopFakeWorker.instances[0]!.terminated).toBe(1)
  })
})

describe('active project destination', () => {
  it('writes to the active destination without a dialog command', async () => {
    mockInvokeCommands({
      active_project_file_token: () => '7',
      save_active_project_file: () => 'Crate project.lowpoly',
    })

    const saved = await saveActiveProjectFileDesktop(project)

    expect(saved?.filename).toBe('Crate project.lowpoly')
    expect(saved?.bytes.byteLength).toBeGreaterThan(0)
    expect(invokeMock).toHaveBeenCalledWith('active_project_file_token')
    const saveCall = invokeMock.mock.calls.find(
      (call) => call[0] === 'save_active_project_file',
    )
    expect(saveCall).toBeDefined()
    expect(saveCall![1]).toBeInstanceOf(Uint8Array)
    expect(saveCall![2]).toEqual(tokenHeaders('7'))
    expect(invokeMock.mock.calls.some((call) => call[0] === 'save_project_file')).toBe(false)
  })

  it('reports no destination as null', async () => {
    mockInvokeCommands({
      active_project_file_token: () => null,
      save_active_project_file: () => 'should-not-write.lowpoly',
    })

    await expect(saveActiveProjectFileDesktop(project)).resolves.toBeNull()
    expect(
      invokeMock.mock.calls.some((call) => call[0] === 'save_active_project_file'),
    ).toBe(false)
  })

  it('writes active-destination bytes from the archive worker with zero main-thread encodes', async () => {
    vi.stubGlobal('Worker', DesktopFakeWorker)
    const textured = texturedProject()
    const originalPixels = textured.textures[0]!.pixels
    const pixelsSnapshot = originalPixels.slice()
    const expected = encodeProjectArchive(textured)
    instrumentedCalls.archive = 0
    instrumentedCalls.png = 0
    instrumentedCalls.zip = 0
    DesktopFakeWorker.mode = 'precompute'
    DesktopFakeWorker.encodeBytes = expected
    mockInvokeCommands({
      active_project_file_token: () => '7',
      save_active_project_file: () => 'Crate project.lowpoly',
    })

    const saved = await saveActiveProjectFileDesktop(textured)

    expect(saved?.filename).toBe('Crate project.lowpoly')
    expect(saved?.bytes).toEqual(expected)
    expect(instrumentedCalls).toEqual({ archive: 0, png: 0, zip: 0 })
    expect(DesktopFakeWorker.instances[0]!.terminated).toBe(1)
    expect(originalPixels.byteLength).toBe(pixelsSnapshot.length)
    expect(originalPixels).toEqual(pixelsSnapshot)
    const saveCall = invokeMock.mock.calls.find(
      (call) => call[0] === 'save_active_project_file',
    )!
    expect(saveCall[1]).toBeInstanceOf(Uint8Array)
    expect(saveCall[1]).toBe(saved?.bytes)
    expect(Array.from(saveCall[1] as Uint8Array)).toEqual(Array.from(expected))
    expect(saveCall[2]).toEqual(tokenHeaders('7'))
    expect(invokeMock.mock.calls.some((call) => call[0] === 'save_project_file')).toBe(false)
  })

  it('skips the active-destination write when dispatch is stale after encoding', async () => {
    vi.stubGlobal('Worker', DesktopFakeWorker)
    const textured = texturedProject()
    DesktopFakeWorker.mode = 'precompute'
    DesktopFakeWorker.encodeBytes = encodeProjectArchive(textured)
    invokeMock.mockResolvedValue('should-not-write.lowpoly')

    const saved = await saveActiveProjectFileDesktop(textured, {
      canDispatch: () => false,
    })

    expect(saved).toBeNull()
    expect(invokeMock).not.toHaveBeenCalled()
    expect(DesktopFakeWorker.instances[0]!.terminated).toBe(1)
  })

  it('propagates a worker failure before the active-destination write command', async () => {
    vi.stubGlobal('Worker', DesktopFakeWorker)
    DesktopFakeWorker.mode = 'error'
    const error = await saveActiveProjectFileDesktop(texturedProject()).catch(
      (caught: unknown) => caught,
    )

    expect(error).toBeInstanceOf(ProjectArchiveWorkerError)
    expect((error as ProjectArchiveWorkerError).kind).toBe('worker-error')
    expect(invokeMock).not.toHaveBeenCalled()
    expect(DesktopFakeWorker.instances[0]!.terminated).toBe(1)
  })

  it('checks and clears the destination by command name only', async () => {
    invokeMock.mockResolvedValue(true)
    await expect(hasActiveProjectFileDesktop()).resolves.toBe(true)
    expect(invokeMock).toHaveBeenCalledWith('has_active_project_file')

    invokeMock.mockResolvedValue(undefined)
    await expect(clearActiveProjectFileDesktop()).resolves.toBeUndefined()
    expect(invokeMock).toHaveBeenCalledWith('clear_active_project_file')
  })

  it('picks raw project bytes without decoding, and cancel is null', async () => {
    invokeMock.mockResolvedValue({ filename: 'chair.lowpoly', bytes: [80, 75, 3, 4] })
    await expect(pickProjectFileBytesDesktop()).resolves.toEqual({
      bytes: Uint8Array.from([80, 75, 3, 4]),
    })
    expect(invokeMock).toHaveBeenCalledWith('open_project_file', { stage: true })

    invokeMock.mockResolvedValue(null)
    await expect(pickProjectFileBytesDesktop()).resolves.toBeNull()
  })

  it('picks raw normal PNG bytes with display name, and cancel is null', async () => {
    invokeMock.mockResolvedValue({ filename: 'ridge.png', bytes: [137, 80, 78, 71] })
    await expect(pickNormalMapPngDesktop()).resolves.toEqual({
      filename: 'ridge.png',
      bytes: Uint8Array.from([137, 80, 78, 71]),
    })
    expect(invokeMock).toHaveBeenCalledWith('open_png_file')

    invokeMock.mockResolvedValue(null)
    await expect(pickNormalMapPngDesktop()).resolves.toBeNull()
  })

  it('restores the previous destination by command name only', async () => {
    invokeMock.mockResolvedValue(undefined)
    await expect(restoreActiveProjectFileDesktop()).resolves.toBeUndefined()
    expect(invokeMock).toHaveBeenCalledWith('restore_active_project_file')
  })

  it('propagates a native active-write failure', async () => {
    mockInvokeCommands({
      active_project_file_token: () => '7',
      save_active_project_file: () => {
        throw 'Could not write the selected file: denied'
      },
    })

    await expect(saveActiveProjectFileDesktop(project)).rejects.toThrow(
      'Could not write the selected file: denied',
    )
  })
})

describe('exportProjectGlbFileDesktop', () => {
  it('does not report success when the export dialog is cancelled', async () => {
    invokeMock.mockResolvedValue(null)

    await expect(exportProjectGlbFileDesktop(project)).resolves.toBeNull()
    expect(invokeMock).toHaveBeenCalledWith(
      'save_glb_file',
      expect.any(ArrayBuffer),
      displayHeaders('Crate%20project.glb'),
    )
  })

  it('returns the filename written by the native command', async () => {
    invokeMock.mockResolvedValue('Crate project.glb')

    const exported = await exportProjectGlbFileDesktop(project)

    expect(exported?.filename).toBe('Crate project.glb')
    expect(exported?.bytes.byteLength).toBe(8)
  })

  it('reports a native export write failure', async () => {
    invokeMock.mockRejectedValue('Could not write the selected file: denied')

    await expect(exportProjectGlbFileDesktop(project)).rejects.toThrow(
      'Could not write the selected file: denied',
    )
  })

  it('forwards the default bundled options to the shared exporter', async () => {
    invokeMock.mockResolvedValue('Crate project.glb')

    await exportProjectGlbFileDesktop(project)

    expect(exportMock).toHaveBeenCalledWith(project, {})
  })

  it('forwards model-only options and suggests the -model filename', async () => {
    invokeMock.mockResolvedValue('Crate project-model.glb')

    const exported = await exportProjectGlbFileDesktop(project, {
      mode: 'model-only',
    })

    expect(exportMock).toHaveBeenCalledWith(project, { mode: 'model-only' })
    expect(invokeMock).toHaveBeenCalledWith(
      'save_glb_file',
      expect.any(ArrayBuffer),
      displayHeaders('Crate%20project-model.glb'),
    )
    expect(exported?.filename).toBe('Crate project-model.glb')
    expect(exported?.bytes.byteLength).toBe(8)
  })

  it('forwards a library selection and suggests the -animations filename', async () => {
    invokeMock.mockResolvedValue('Crate project-animations.glb')

    const exported = await exportProjectGlbFileDesktop(project, {
      mode: 'animation-library',
      clipIds: ['clip-drive'],
    })

    expect(exportMock).toHaveBeenCalledWith(project, {
      mode: 'animation-library',
      clipIds: ['clip-drive'],
    })
    expect(invokeMock).toHaveBeenCalledWith(
      'save_glb_file',
      expect.any(ArrayBuffer),
      displayHeaders('Crate%20project-animations.glb'),
    )
    expect(exported?.filename).toBe('Crate project-animations.glb')
  })

  it('keeps a cancelled library save as null without reporting success', async () => {
    invokeMock.mockResolvedValue(null)

    await expect(
      exportProjectGlbFileDesktop(project, {
        mode: 'animation-library',
        clipIds: ['clip-drive'],
      }),
    ).resolves.toBeNull()
    expect(invokeMock).toHaveBeenCalledWith(
      'save_glb_file',
      expect.any(ArrayBuffer),
      displayHeaders('Crate%20project-animations.glb'),
    )
  })

  it('propagates an exporter rejection before opening the save dialog', async () => {
    exportMock.mockRejectedValueOnce(
      new Error(
        'Shared rig "car" no longer matches the live hierarchy: Control "front_left_wheel" rest position changed',
      ),
    )

    await expect(
      exportProjectGlbFileDesktop(project, { mode: 'model-only' }),
    ).rejects.toThrow(/front_left_wheel/)
    expect(invokeMock).not.toHaveBeenCalled()
  })
})

describe('saveSpriteSheetPngDesktop', () => {
  const png = new Uint8Array([137, 80, 78, 71, 1, 2, 3])

  it('suggests a project-derived PNG name and returns the written file', async () => {
    invokeMock.mockResolvedValue('Crate project-sprites.png')

    const saved = await saveSpriteSheetPngDesktop(project.name, png)

    expect(invokeMock).toHaveBeenCalledWith(
      'save_sprites_file',
      png,
      displayHeaders('Crate%20project-sprites.png'),
    )
    expect(saved?.filename).toBe('Crate project-sprites.png')
    expect(saved?.bytes).toBe(png)
  })

  it('keeps the caller able to recover when the dialog is cancelled', async () => {
    invokeMock.mockResolvedValue(null)

    await expect(
      saveSpriteSheetPngDesktop(project.name, png),
    ).resolves.toBeNull()
    expect(invokeMock).toHaveBeenCalledWith(
      'save_sprites_file',
      png,
      displayHeaders('Crate%20project-sprites.png'),
    )
  })

  it('propagates a native write failure intact', async () => {
    invokeMock.mockRejectedValue(
      'Could not write the selected file: permission denied',
    )

    await expect(
      saveSpriteSheetPngDesktop(project.name, png),
    ).rejects.toThrow('Could not write the selected file: permission denied')
  })

  it('wraps a non-text native failure with a recoverable message', async () => {
    invokeMock.mockRejectedValue({ unexpected: true })

    await expect(
      saveSpriteSheetPngDesktop(project.name, png),
    ).rejects.toThrow('Could not export sprite sheet')
  })
})

describe('saveGifFileDesktop', () => {
  const gif = new Uint8Array([71, 73, 70, 56, 57, 97, 1, 2, 3])

  it('suggests the planner filename and returns the written file', async () => {
    invokeMock.mockResolvedValue('Crate project-Walk.gif')

    const saved = await saveGifFileDesktop('Crate project-Walk.gif', gif)

    expect(invokeMock).toHaveBeenCalledWith(
      'save_gif_file',
      gif,
      displayHeaders('Crate%20project-Walk.gif'),
    )
    expect(saved?.filename).toBe('Crate project-Walk.gif')
    expect(saved?.bytes).toBe(gif)
  })

  it('keeps the export available for retry when the dialog is cancelled', async () => {
    invokeMock.mockResolvedValue(null)

    await expect(
      saveGifFileDesktop('Crate project-Walk.gif', gif),
    ).resolves.toBeNull()
    expect(invokeMock).toHaveBeenCalledWith(
      'save_gif_file',
      gif,
      displayHeaders('Crate%20project-Walk.gif'),
    )
  })

  it('propagates a native write failure intact without false success', async () => {
    invokeMock.mockRejectedValue('Could not write the selected file: denied')

    await expect(
      saveGifFileDesktop('Crate project-Walk.gif', gif),
    ).rejects.toThrow('Could not write the selected file: denied')
  })

  it('wraps a non-text native failure with a recoverable message', async () => {
    invokeMock.mockRejectedValue({ unexpected: true })

    await expect(
      saveGifFileDesktop('Crate project-Walk.gif', gif),
    ).rejects.toThrow('Could not save GIF')
  })

  it('propagates existing-destination rejection without reporting success', async () => {
    invokeMock.mockRejectedValue(
      'Could not write the selected file: the destination already exists',
    )

    await expect(
      saveGifFileDesktop('Crate project-Walk.gif', gif),
    ).rejects.toThrow(
      'Could not write the selected file: the destination already exists',
    )
    expect(invokeMock).toHaveBeenCalledWith(
      'save_gif_file',
      gif,
      displayHeaders('Crate%20project-Walk.gif'),
    )
  })
})

describe('saveApngFileDesktop', () => {
  const apng = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3,
  ])

  it('suggests the planner .apng filename and returns the written file', async () => {
    invokeMock.mockResolvedValue('Crate project-Walk.apng')

    const saved = await saveApngFileDesktop('Crate project-Walk.apng', apng)

    expect(invokeMock).toHaveBeenCalledWith(
      'save_apng_file',
      apng,
      displayHeaders('Crate%20project-Walk.apng'),
    )
    expect(saved?.filename).toBe('Crate project-Walk.apng')
    expect(saved?.bytes).toBe(apng)
  })

  it('keeps the export available for retry when the dialog is cancelled', async () => {
    invokeMock.mockResolvedValue(null)

    await expect(
      saveApngFileDesktop('Crate project-Walk.apng', apng),
    ).resolves.toBeNull()
    expect(invokeMock).toHaveBeenCalledWith(
      'save_apng_file',
      apng,
      displayHeaders('Crate%20project-Walk.apng'),
    )
  })

  it('rejects an existing destination without overwriting or false success', async () => {
    invokeMock.mockRejectedValue(
      'Could not write the selected file: the destination already exists',
    )

    await expect(
      saveApngFileDesktop('Crate project-Walk.apng', apng),
    ).rejects.toThrow(
      'Could not write the selected file: the destination already exists',
    )
    expect(invokeMock).toHaveBeenCalledWith(
      'save_apng_file',
      apng,
      displayHeaders('Crate%20project-Walk.apng'),
    )
  })

  it('propagates native failures intact and wraps non-text failures', async () => {
    invokeMock.mockRejectedValue('Could not write the selected file: denied')
    await expect(
      saveApngFileDesktop('Crate project-Walk.apng', apng),
    ).rejects.toThrow('Could not write the selected file: denied')

    invokeMock.mockRejectedValue({ unexpected: true })
    await expect(
      saveApngFileDesktop('Crate project-Walk.apng', apng),
    ).rejects.toThrow('Could not save APNG')
  })

  it('rejects invalid suggested names before native dispatch', async () => {
    await expect(
      saveApngFileDesktop('../evil.apng', apng),
    ).rejects.toThrow('Could not use the suggested file name:')
    expect(invokeMock).not.toHaveBeenCalled()
  })
})

describe('saveWebpFileDesktop', () => {
  const webp = new Uint8Array([
    0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
    1, 2, 3,
  ])

  it('suggests the planner .webp filename and returns the written file', async () => {
    invokeMock.mockResolvedValue('Crate project-Walk.webp')

    const saved = await saveWebpFileDesktop('Crate project-Walk.webp', webp)

    expect(invokeMock).toHaveBeenCalledWith(
      'save_webp_file',
      webp,
      displayHeaders('Crate%20project-Walk.webp'),
    )
    expect(saved?.filename).toBe('Crate project-Walk.webp')
    expect(saved?.bytes).toBe(webp)
  })

  it('keeps the export available for retry when the dialog is cancelled', async () => {
    invokeMock.mockResolvedValue(null)

    await expect(
      saveWebpFileDesktop('Crate project-Walk.webp', webp),
    ).resolves.toBeNull()
    expect(invokeMock).toHaveBeenCalledWith(
      'save_webp_file',
      webp,
      displayHeaders('Crate%20project-Walk.webp'),
    )
  })

  it('rejects an existing destination without overwriting or false success', async () => {
    invokeMock.mockRejectedValue(
      'Could not write the selected file: the destination already exists',
    )

    await expect(
      saveWebpFileDesktop('Crate project-Walk.webp', webp),
    ).rejects.toThrow(
      'Could not write the selected file: the destination already exists',
    )
    expect(invokeMock).toHaveBeenCalledWith(
      'save_webp_file',
      webp,
      displayHeaders('Crate%20project-Walk.webp'),
    )
  })

  it('propagates native failures intact and wraps non-text failures', async () => {
    invokeMock.mockRejectedValue('Could not write the selected file: denied')
    await expect(
      saveWebpFileDesktop('Crate project-Walk.webp', webp),
    ).rejects.toThrow('Could not write the selected file: denied')

    invokeMock.mockRejectedValue({ unexpected: true })
    await expect(
      saveWebpFileDesktop('Crate project-Walk.webp', webp),
    ).rejects.toThrow('Could not save WebP')
  })

  it('rejects invalid suggested names before native dispatch', async () => {
    await expect(
      saveWebpFileDesktop('../evil.webp', webp),
    ).rejects.toThrow('Could not use the suggested file name:')
    expect(invokeMock).not.toHaveBeenCalled()
  })
})

describe('saveWebmFileDesktop', () => {
  const webm = new Uint8Array([
    0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3,
  ])

  it('suggests the planner .webm filename and returns the written file', async () => {
    invokeMock.mockResolvedValue('Crate project-Walk.webm')

    const saved = await saveWebmFileDesktop('Crate project-Walk.webm', webm)

    expect(invokeMock).toHaveBeenCalledWith(
      'save_webm_file',
      webm,
      displayHeaders('Crate%20project-Walk.webm'),
    )
    expect(saved?.filename).toBe('Crate project-Walk.webm')
    expect(saved?.bytes).toBe(webm)
  })

  it('keeps the export available for retry when the dialog is cancelled', async () => {
    invokeMock.mockResolvedValue(null)

    await expect(
      saveWebmFileDesktop('Crate project-Walk.webm', webm),
    ).resolves.toBeNull()
    expect(invokeMock).toHaveBeenCalledWith(
      'save_webm_file',
      webm,
      displayHeaders('Crate%20project-Walk.webm'),
    )
  })

  it('rejects an existing destination without overwriting or false success', async () => {
    invokeMock.mockRejectedValue(
      'Could not write the selected file: the destination already exists',
    )

    await expect(
      saveWebmFileDesktop('Crate project-Walk.webm', webm),
    ).rejects.toThrow(
      'Could not write the selected file: the destination already exists',
    )
    expect(invokeMock).toHaveBeenCalledWith(
      'save_webm_file',
      webm,
      displayHeaders('Crate%20project-Walk.webm'),
    )
  })

  it('propagates native failures intact and wraps non-text failures', async () => {
    invokeMock.mockRejectedValue('Could not write the selected file: denied')
    await expect(
      saveWebmFileDesktop('Crate project-Walk.webm', webm),
    ).rejects.toThrow('Could not write the selected file: denied')

    invokeMock.mockRejectedValue({ unexpected: true })
    await expect(
      saveWebmFileDesktop('Crate project-Walk.webm', webm),
    ).rejects.toThrow('Could not save WebM video')
  })

  it('rejects invalid suggested names before native dispatch', async () => {
    await expect(
      saveWebmFileDesktop('../evil.webm', webm),
    ).rejects.toThrow('Could not use the suggested file name:')
    expect(invokeMock).not.toHaveBeenCalled()
  })
})

describe('saveGlbFileDesktop', () => {
  const bytes = new Uint8Array([1, 2, 3, 4])

  it('writes already-encoded GLB bytes through the native save command', async () => {
    invokeMock.mockResolvedValue('Colony.glb')

    const saved = await saveGlbFileDesktop('Colony.glb', bytes)

    expect(invokeMock).toHaveBeenCalledWith(
      'save_glb_file',
      bytes,
      displayHeaders('Colony.glb'),
    )
    expect(saved).toEqual({ filename: 'Colony.glb', bytes })
  })

  it('returns null for a canceled picker and propagates write failures', async () => {
    invokeMock.mockResolvedValueOnce(null)
    await expect(saveGlbFileDesktop('Colony.glb', bytes)).resolves.toBeNull()

    invokeMock.mockRejectedValueOnce(
      'Could not write the selected file: denied',
    )
    await expect(saveGlbFileDesktop('Colony.glb', bytes)).rejects.toThrow(
      'Could not write the selected file: denied',
    )
  })
})

describe('binary write metadata and payloads', () => {
  it('percent-encodes Unicode and reserved display-name characters in headers', async () => {
    mockInvokeCommands({
      save_gif_file: () => '探検 % + #.gif',
      save_project_file: () => '探検 project.lowpoly',
    })

    const gif = new Uint8Array([1, 2, 3])
    await expect(
      saveGifFileDesktop('探検 % + #.gif', gif),
    ).resolves.toEqual({ filename: '探検 % + #.gif', bytes: gif })
    expect(invokeMock).toHaveBeenCalledWith(
      'save_gif_file',
      gif,
      displayHeaders('%E6%8E%A2%E6%A4%9C%20%25%20%2B%20%23.gif'),
    )

    const unicodeProject = createProject({
      id: 'project-unicode',
      name: '探検 project',
    })
    const saved = await saveProjectFileDesktop(unicodeProject)
    expect(saved?.filename).toBe('探検 project.lowpoly')
    const saveCall = invokeMock.mock.calls.find(
      (call) => call[0] === 'save_project_file',
    )!
    expect(saveCall[2]).toEqual(
      displayHeaders('%E6%8E%A2%E6%A4%9C%20project.lowpoly'),
    )
  })

  it('rejects invalid display-name metadata before any native dispatch', async () => {
    const bytes = new Uint8Array([1])
    const invalidNames = [
      '',
      '   ',
      '.',
      '..',
      '../evil.gif',
      'dir/evil.gif',
      'dir\\evil.gif',
      'bad\u0000name.gif',
      'bad\nname.gif',
      'bad:name.gif',
      'bad*name.gif',
      `${'a'.repeat(1025)}.gif`,
      `bad\ud800.gif`,
    ]
    for (const name of invalidNames) {
      await expect(saveGifFileDesktop(name, bytes)).rejects.toThrow(
        'Could not use the suggested file name:',
      )
      await expect(saveGlbFileDesktop(name, bytes)).rejects.toThrow(
        'Could not use the suggested file name:',
      )
    }
    expect(invokeMock).not.toHaveBeenCalled()
  })

  it('sends empty and large payloads as one identity raw buffer without expansion', async () => {
    invokeMock.mockResolvedValue('payload.gif')
    const empty = new Uint8Array(0)
    await expect(saveGifFileDesktop('empty.gif', empty)).resolves.toEqual({
      filename: 'payload.gif',
      bytes: empty,
    })
    expect(invokeMock).toHaveBeenCalledWith(
      'save_gif_file',
      empty,
      displayHeaders('empty.gif'),
    )

    const large = new Uint8Array(1024 * 1024)
    for (let index = 0; index < large.length; index += 1) {
      large[index] = (index * 31 + 7) % 251
    }
    const expectedDigest = fnv1a(large)
    invokeMock.mockReset()
    invokeMock.mockResolvedValue('large.glb')
    const saved = await saveGlbFileDesktop('large.glb', large)
    expect(saved?.bytes).toBe(large)
    expect(fnv1a(saved!.bytes)).toBe(expectedDigest)
    const payload = invokeMock.mock.calls[0]![1]
    expect(payload).toBe(large)
    expect(payload).toBeInstanceOf(Uint8Array)
    expect((payload as Uint8Array).byteLength).toBe(1024 * 1024)
    expect(fnv1a(payload as Uint8Array)).toBe(expectedDigest)
    expect(invokeMock.mock.calls[0]![2]).toEqual(displayHeaders('large.glb'))
  })

  it('sends the archive worker bytes unchanged as one raw buffer', async () => {
    vi.stubGlobal('Worker', DesktopFakeWorker)
    const textured = texturedProject()
    const expected = encodeProjectArchive(textured)
    DesktopFakeWorker.mode = 'precompute'
    DesktopFakeWorker.encodeBytes = expected
    invokeMock.mockResolvedValue('Crate project.lowpoly')

    const saved = await saveProjectFileDesktop(textured)

    const payload = invokeMock.mock.calls[0]![1]
    expect(payload).toBe(saved?.bytes)
    expect(payload).toBeInstanceOf(Uint8Array)
    expect(fnv1a(payload as Uint8Array)).toBe(fnv1a(expected))
    expect(ArrayBuffer.isView(payload)).toBe(true)
  })

  it('sends exported GLB ArrayBuffer directly without wrapping or copying', async () => {
    const exported = new ArrayBuffer(32)
    new Uint8Array(exported).set(
      Array.from({ length: 32 }, (_, index) => index),
    )
    exportMock.mockResolvedValueOnce(exported)
    invokeMock.mockResolvedValue('Crate project.glb')

    const saved = await exportProjectGlbFileDesktop(project)

    const payload = invokeMock.mock.calls[0]![1]
    expect(payload).toBe(exported)
    expect(payload).toBeInstanceOf(ArrayBuffer)
    expect(saved?.bytes).toBe(exported)
    expect(invokeMock.mock.calls[0]![2]).toEqual(
      displayHeaders('Crate%20project.glb'),
    )
  })

  it('rejects invalid destination tokens before dispatching the active write', async () => {
    for (const token of ['0', '01', 'abc', '123456789012345678901', 7, true]) {
      mockInvokeCommands({
        active_project_file_token: () => token,
        save_active_project_file: () => 'should-not-write.lowpoly',
      })
      await expect(saveActiveProjectFileDesktop(project)).rejects.toThrow(
        'invalid destination token metadata',
      )
      expect(
        invokeMock.mock.calls.some(
          (call) => call[0] === 'save_active_project_file',
        ),
      ).toBe(false)
    }
  })

  it('suppresses a stalled active save whose destination is replaced', async () => {
    // Rust returns null when the token no longer matches the replaced
    // destination; the old bytes must not be reported saved or written.
    mockInvokeCommands({
      active_project_file_token: () => '9',
      save_active_project_file: (..._args: unknown[]) => null,
    })

    await expect(saveActiveProjectFileDesktop(project)).resolves.toBeNull()
    const saveCall = invokeMock.mock.calls.find(
      (call) => call[0] === 'save_active_project_file',
    )!
    expect(saveCall[1]).toBeInstanceOf(Uint8Array)
    expect(saveCall[2]).toEqual(tokenHeaders('9'))
  })

  it('rechecks dispatch after the token read and skips the stalled write', async () => {
    let resolveToken: (token: string | null) => void = () => {}
    const tokenPromise = new Promise<string | null>((resolve) => {
      resolveToken = resolve
    })
    let current = true
    invokeMock.mockImplementation((command: string) => {
      if (command === 'active_project_file_token') return tokenPromise
      if (command === 'save_active_project_file') {
        return Promise.resolve('should-not-write.lowpoly')
      }
      return Promise.reject(`unexpected command: ${command}`)
    })

    const pending = saveActiveProjectFileDesktop(project, {
      canDispatch: () => current,
    })
    // Wait for encoding + dispatch guard + token request to start.
    await vi.waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('active_project_file_token'),
    )
    current = false
    resolveToken('11')

    await expect(pending).resolves.toBeNull()
    expect(
      invokeMock.mock.calls.some(
        (call) => call[0] === 'save_active_project_file',
      ),
    ).toBe(false)
  })

  it('propagates token read failures and preserves failure state', async () => {
    mockInvokeCommands({
      active_project_file_token: () => {
        throw 'Could not check the active project file: denied'
      },
      save_active_project_file: () => 'should-not-write.lowpoly',
    })

    await expect(saveActiveProjectFileDesktop(project)).rejects.toThrow(
      'Could not check the active project file: denied',
    )
    expect(
      invokeMock.mock.calls.some(
        (call) => call[0] === 'save_active_project_file',
      ),
    ).toBe(false)
  })
})
