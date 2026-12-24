import { describe, expect, it } from 'vitest'
import {
  createGroup,
  createPart,
  createProject,
  type ProjectDocument,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import {
  InspectionError,
  MAX_INSPECTION_PAGE_ROWS,
  type ShotRegionsInspectionResult,
} from './editDsl'
import { createLiveEditorApi, type LiveEditorApi } from './liveEditorApi'

function shotsDocument(): ProjectDocument {
  const root = createGroup({ id: 'group-root', name: 'Root' })
  const part = createPart({ id: 'part-door', name: 'Door', parentGroupId: root.id })
  const markers = Array.from({ length: 70 }, (_, index) => ({
    id: `marker-${index}`,
    name: `Beat ${index}`,
    frame: index * 3,
  }))
  return createProject({
    groups: [root],
    parts: [part],
    cameras: [
      { id: 'camera-wide', name: 'Wide', position: { x: 0, y: 1, z: 10 }, target: { x: 0, y: 0, z: 0 }, projection: 'perspective', fovDegrees: 50 },
      { id: 'camera-hero', name: 'Hero', position: { x: 0, y: 1, z: 5 }, target: { x: 0, y: 0, z: 0 }, projection: 'perspective', fovDegrees: 50 },
    ],
    clips: [
      {
        id: 'clip-shots',
        name: 'Shots',
        endFrame: 240,
        loop: false,
        tracks: [{ nodeId: 'part-door', keys: [{ frame: 0, position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } }] }],
        cameraCuts: [
          { frame: 0, cameraId: 'camera-wide', id: 'shot-open', name: 'Open', groupId: 'act-1' },
          { frame: 80, cameraId: 'camera-hero', id: 'shot-push' },
          { frame: 240, cameraId: 'camera-wide', id: 'shot-tail', name: 'Tail' },
        ],
        markers,
      },
      {
        id: 'clip-implicit',
        name: 'Implicit',
        endFrame: 48,
        loop: true,
        tracks: [],
      },
    ],
  })
}

function setup(document: ProjectDocument = shotsDocument()): {
  session: EditorSession
  api: LiveEditorApi
} {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({
    session,
    getPartViewState: () => createPartViewState({}),
  })
  return { session, api }
}

function shotRegions(
  api: LiveEditorApi,
  query: { clipId: string; cursor?: { revision: number; offset: number } },
): ShotRegionsInspectionResult {
  return api.inspectDetails({ kind: 'shot-regions', ...query }) as ShotRegionsInspectionResult
}

describe('shot-regions inspection (M05)', () => {
  it('pages shots then markers with both id sets and explicit totals', () => {
    const { api } = setup()
    const page1 = shotRegions(api, { clipId: 'clip-shots' })
    expect(page1.kind).toBe('shot-regions')
    expect(page1.clipId).toBe('clip-shots')
    expect(page1.endFrame).toBe(240)
    expect(page1.fps).toBe(24)
    expect(page1.totalShotCount).toBe(3)
    expect(page1.totalMarkerCount).toBe(70)
    expect(page1.items).toHaveLength(MAX_INSPECTION_PAGE_ROWS)
    expect(page1.nextCursor).toEqual({ revision: page1.revision, offset: MAX_INSPECTION_PAGE_ROWS })

    expect(page1.items[0]).toEqual({
      type: 'shot',
      shotId: 'shot-open',
      derivedId: 'shot-open',
      index: 0,
      name: 'Open',
      groupId: 'act-1',
      cameraId: 'camera-wide',
      startFrame: 0,
      endFrameExclusive: 80,
      implicit: false,
      empty: false,
    })
    expect(page1.items[1]).toMatchObject({
      type: 'shot',
      shotId: 'shot-push',
      cameraId: 'camera-hero',
      startFrame: 80,
      endFrameExclusive: 240,
    })
    // Repeated camera use in the tail shot is a distinct persisted id.
    expect(page1.items[2]).toMatchObject({
      type: 'shot',
      shotId: 'shot-tail',
      cameraId: 'camera-wide',
      startFrame: 240,
      endFrameExclusive: 240,
      empty: true,
    })
    expect(page1.items[3]).toEqual({
      type: 'marker',
      id: 'marker-0',
      name: 'Beat 0',
      frame: 0,
    })

    const page2 = shotRegions(api, { clipId: 'clip-shots', cursor: page1.nextCursor! })
    expect(page2.nextCursor).toBeNull()
    const all = [...page1.items, ...page2.items]
    const markerIds = all.flatMap((item) => (item.type === 'marker' ? [item.id] : []))
    expect(markerIds).toHaveLength(70)
    expect(new Set(markerIds).size).toBe(70)
    expect(all[all.length - 1]).toEqual({
      type: 'marker',
      id: 'marker-69',
      name: 'Beat 69',
      frame: 207,
    })
  })

  it('exposes the one implicit shot for a clip with no cuts', () => {
    const { api } = setup()
    const result = shotRegions(api, { clipId: 'clip-implicit' })
    expect(result.totalShotCount).toBe(1)
    expect(result.totalMarkerCount).toBe(0)
    expect(result.nextCursor).toBeNull()
    expect(result.items).toEqual([
      {
        type: 'shot',
        shotId: null,
        derivedId: 'shot-0',
        index: 0,
        name: null,
        groupId: null,
        cameraId: null,
        startFrame: 0,
        endFrameExclusive: 48,
        implicit: true,
        empty: false,
      },
    ])
  })

  it('rejects unknown clips, malformed queries and stale cursors', () => {
    const { session, api } = setup()
    const codeOf = (run: () => unknown): string => {
      try {
        run()
      } catch (error) {
        if (error instanceof InspectionError) return error.code
        throw error
      }
      throw new Error('expected the inspection to reject')
    }
    expect(codeOf(() => shotRegions(api, { clipId: 'clip-missing' }))).toBe('unknown-clip')
    expect(codeOf(() => api.inspectDetails({ kind: 'shot-regions' }))).toBe('invalid-arguments')
    expect(codeOf(() =>
      api.inspectDetails({ kind: 'shot-regions', clipId: 'clip-shots', bogus: true }),
    )).toBe('invalid-arguments')

    const page1 = shotRegions(api, { clipId: 'clip-shots' })
    session.apply((document) => ({
      ...document,
      clips: document.clips.map((clip) =>
        clip.id === 'clip-implicit' ? { ...clip, name: 'Renamed' } : clip,
      ),
    }))
    expect(codeOf(() =>
      shotRegions(api, { clipId: 'clip-shots', cursor: page1.nextCursor! }),
    )).toBe('stale-revision')
  })
})
