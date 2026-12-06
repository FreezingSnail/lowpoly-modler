import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createProject } from '../editor/document'
import {
  encodeProjectArchive,
  ProjectArchiveError,
} from '../storage/projectArchive'
import {
  exportProjectGlbFileDesktop,
  openProjectFileDesktop,
  saveProjectFileDesktop,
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
})
