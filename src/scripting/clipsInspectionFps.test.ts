import { describe, expect, it } from 'vitest'

import { createProject } from '../editor/document'
import { EditorSession } from '../editor/session'
import { createLiveEditorApi } from './liveEditorApi'
import type { ClipsInspectionResult } from './editDsl'

function clipsApi(clips: Array<{ id: string; fps?: 24 | 30 | 48 | 60 }>) {
  const session = new EditorSession(createProject({
    clips: clips.map((clip) => ({
      id: clip.id,
      name: clip.id,
      endFrame: 24,
      loop: false,
      tracks: [],
      ...(clip.fps === undefined ? {} : { fps: clip.fps }),
    })),
  }))
  return createLiveEditorApi({ session })
}

function inspect(api: ReturnType<typeof clipsApi>): ClipsInspectionResult {
  return api.inspectDetails({ kind: 'clips' }) as ClipsInspectionResult
}

describe('clips inspection per-clip authored fps (1.12 §4)', () => {
  it('reports 30/48/60 authored rates per clip and a uniform page rate', () => {
    for (const fps of [30, 48, 60] as const) {
      const api = clipsApi([{ id: `clip-${fps}`, fps }])
      const result = inspect(api)
      expect(result.fps).toBe(fps)
      expect(result.items).toEqual([
        expect.objectContaining({ clipId: `clip-${fps}`, fps }),
      ])
    }
    const uniform = inspect(clipsApi([
      { id: 'a', fps: 48 },
      { id: 'b', fps: 48 },
    ]))
    expect(uniform.fps).toBe(48)
    expect(uniform.items.map((row) => row.fps)).toEqual([48, 48])
  })

  it('returns null page rate when clips on the page disagree', () => {
    const result = inspect(clipsApi([
      { id: 'legacy' },
      { id: 'clip-30', fps: 30 },
      { id: 'clip-60', fps: 60 },
    ]))
    expect(result.fps).toBeNull()
    expect(result.items.map((row) => row.fps)).toEqual([undefined, 30, 60])
    expect('fps' in result.items[0]!).toBe(false)
  })

  it('keeps the legacy 24 fps default for clips that omit fps', () => {
    const result = inspect(clipsApi([{ id: 'legacy-a' }, { id: 'legacy-b' }]))
    expect(result.fps).toBe(24)
    expect(result.items.every((row) => !('fps' in row))).toBe(true)
  })
})
