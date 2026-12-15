import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createProject } from '../editor/document'
import {
  encodeProjectArchive,
  ProjectArchiveError,
} from '../storage/projectArchive'
import type { ProjectArchiveWorkerLike } from '../storage/projectArchiveWorker'
import {
  decodeProjectArchiveMessage,
  type DecodeProjectArchiveRequest,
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
})

class DesktopFakeWorker implements ProjectArchiveWorkerLike {
  static instances: DesktopFakeWorker[] = []
  terminated = 0
  requests: DecodeProjectArchiveRequest[] = []
  transfers: Array<readonly Transferable[]> = []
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

  postMessage(message: unknown, transfer: readonly Transferable[] = []): void {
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
