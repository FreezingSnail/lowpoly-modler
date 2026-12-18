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
  saveGifFileDesktop,
  saveGlbFileDesktop,
  saveProjectFileDesktop,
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
    expect(invokeMock).toHaveBeenCalledWith('open_project_file')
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

describe('saveProjectFileDesktop', () => {
  it('leaves status handling to the caller when the dialog is cancelled', async () => {
    invokeMock.mockResolvedValue(null)

    await expect(saveProjectFileDesktop(project)).resolves.toBeNull()
    expect(invokeMock).toHaveBeenCalledWith(
      'save_project_file',
      expect.objectContaining({ suggestedName: 'Crate project.lowpoly' }),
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
    expect(invokeMock).toHaveBeenCalledWith('save_project_file', {
      suggestedName: 'Crate project.lowpoly',
      bytes: Array.from(expected),
    })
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
      expect.objectContaining({
        suggestedName: 'Crate project.lowpoly',
        bytes: Array.from(expected),
      }),
    )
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
    invokeMock.mockResolvedValue('Crate project.lowpoly')

    const saved = await saveActiveProjectFileDesktop(project)

    expect(saved?.filename).toBe('Crate project.lowpoly')
    expect(saved?.bytes.byteLength).toBeGreaterThan(0)
    expect(invokeMock).toHaveBeenCalledWith(
      'save_active_project_file',
      expect.objectContaining({
        bytes: expect.any(Array),
      }),
    )
    expect(invokeMock.mock.calls.some((call) => call[0] === 'save_project_file')).toBe(false)
  })

  it('reports no destination as null', async () => {
    invokeMock.mockResolvedValue(null)

    await expect(saveActiveProjectFileDesktop(project)).resolves.toBeNull()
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
    invokeMock.mockResolvedValue('Crate project.lowpoly')

    const saved = await saveActiveProjectFileDesktop(textured)

    expect(saved?.filename).toBe('Crate project.lowpoly')
    expect(saved?.bytes).toEqual(expected)
    expect(instrumentedCalls).toEqual({ archive: 0, png: 0, zip: 0 })
    expect(DesktopFakeWorker.instances[0]!.terminated).toBe(1)
    expect(originalPixels.byteLength).toBe(pixelsSnapshot.length)
    expect(originalPixels).toEqual(pixelsSnapshot)
    expect(invokeMock).toHaveBeenCalledWith('save_active_project_file', {
      bytes: Array.from(expected),
    })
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
    expect(invokeMock).toHaveBeenCalledWith('open_project_file')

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
    invokeMock.mockRejectedValue('Could not write the selected file: denied')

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
      expect.objectContaining({ suggestedName: 'Crate project.glb' }),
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
      expect.objectContaining({ suggestedName: 'Crate project-model.glb' }),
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
      expect.objectContaining({
        suggestedName: 'Crate project-animations.glb',
      }),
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
      expect.objectContaining({
        suggestedName: 'Crate project-animations.glb',
      }),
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

    expect(invokeMock).toHaveBeenCalledWith('save_sprites_file', {
      suggestedName: 'Crate project-sprites.png',
      bytes: Array.from(png),
    })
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
      expect.objectContaining({
        suggestedName: 'Crate project-sprites.png',
      }),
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

    expect(invokeMock).toHaveBeenCalledWith('save_gif_file', {
      suggestedName: 'Crate project-Walk.gif',
      bytes: Array.from(gif),
    })
    expect(saved?.filename).toBe('Crate project-Walk.gif')
    expect(saved?.bytes).toBe(gif)
  })

  it('keeps the export available for retry when the dialog is cancelled', async () => {
    invokeMock.mockResolvedValue(null)

    await expect(
      saveGifFileDesktop('Crate project-Walk.gif', gif),
    ).resolves.toBeNull()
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
})

describe('saveGlbFileDesktop', () => {
  const bytes = new Uint8Array([1, 2, 3, 4])

  it('writes already-encoded GLB bytes through the native save command', async () => {
    invokeMock.mockResolvedValue('Colony.glb')

    const saved = await saveGlbFileDesktop('Colony.glb', bytes)

    expect(invokeMock).toHaveBeenCalledWith('save_glb_file', {
      suggestedName: 'Colony.glb',
      bytes: [1, 2, 3, 4],
    })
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
