import { describe, expect, it, vi } from 'vitest'
import { createProject } from '../editor/document'
import { EditorSession } from '../editor/session'
import {
  PlaybackFrameRecorder,
  createViewportFrameReceipt,
  type ViewportFrameReceipt,
  type ViewportStatsObservation,
} from '../viewport/viewportFrameReceipt'
import {
  InspectionError,
  validateInspectionQuery,
  type ViewportStatsInspectionResult,
} from './editDsl'
import {
  createLiveEditorApi,
  type LiveEditorApi,
  type LiveEditorApiOptions,
} from './liveEditorApi'

function receipt(
  revision: number,
  generation: number,
  frame = 1,
): ViewportFrameReceipt {
  return createViewportFrameReceipt({
    frame,
    timestamp: 1766000000000 + frame,
    revision,
    generation,
    viewport: {
      cssWidth: 640,
      cssHeight: 480,
      pixelRatio: 1,
      bufferWidth: 640,
      bufferHeight: 480,
    },
    camera: {
      view: 'perspective',
      pose: {
        position: { x: 0, y: 1, z: 2 },
        target: { x: 0, y: 0, z: 0 },
        aspect: 640 / 480,
        fovDegrees: 45,
        projection: 'perspective',
      },
    },
    animation: null,
    pass: { passes: 1 },
    counters: { calls: 5, triangles: 40, lines: 2, points: 0 },
  })
}

function observation(
  receiptValue: ViewportFrameReceipt | null,
  overrides: Partial<ViewportStatsObservation> = {},
): ViewportStatsObservation {
  return {
    rendererAvailable: true,
    receipt: receiptValue,
    contextLost: false,
    contextRestoredCount: 0,
    ...overrides,
  }
}

function setup(
  options: Partial<LiveEditorApiOptions> = {},
): {
  api: LiveEditorApi
  session: EditorSession
  selection: ReturnType<typeof vi.fn>
} {
  const session = new EditorSession(
    createProject({
      id: 'project-viewport-stats',
      name: 'Viewport stats',
      parts: [],
    }),
  )
  const selection = vi.fn(() => ({ partIds: [], groupIds: [], faceIds: [] }))
  const api = createLiveEditorApi({
    session,
    getSelection: selection,
    ...options,
  })
  return { api, session, selection }
}

function stats(
  api: LiveEditorApi,
  query: unknown = { kind: 'viewport-stats' },
): ViewportStatsInspectionResult {
  return api.inspectDetails(query) as ViewportStatsInspectionResult
}

function expectInspectionError(fn: () => unknown, code: string): void {
  let caught: unknown
  try {
    fn()
  } catch (error) {
    caught = error
  }
  expect(caught).toBeInstanceOf(InspectionError)
  expect((caught as InspectionError).code).toBe(code)
}

describe('viewport-stats inspection query', () => {
  it('validates the exact record only', () => {
    expect(validateInspectionQuery({ kind: 'viewport-stats' })).toEqual([])
    expect(validateInspectionQuery({ kind: 'viewport-stats', playbackWindowMs: 2000 })).toEqual([])
    const invalid: unknown[] = [
      { kind: 'viewport-stats', cursor: { revision: 0, offset: 1 } },
      { kind: 'viewport-stats', groupId: 'group-1' },
      { kind: 'viewport-stats', includeDescendants: true },
      { kind: 'viewport-stats', baseRevision: 0 },
      { kind: 'viewport-stats', playbackWindowMs: 249 },
      { kind: 'viewport-stats', playbackWindowMs: 5001 },
      { kind: 'viewport-stats', playbackWindowMs: 250.5 },
      { kind: 'viewport-stats', playbackWindowMs: '2000' },
      { kind: 'viewport-stats', playbackWindowMs: 2000, cursor: null },
    ]
    const { api } = setup()
    for (const query of invalid) {
      expect(validateInspectionQuery(query).length, JSON.stringify(query))
        .toBeGreaterThan(0)
      expectInspectionError(() => api.inspectDetails(query), 'invalid-arguments')
    }
  })

  it('returns observed actual submissions stamped with the host revision/generation, read-only', () => {
    const observed = receipt(0, 7)
    const getViewportStats = vi.fn(() => observation(observed))
    const { api, session, selection } = setup({
      getProjectGeneration: () => 7,
      getViewportStats,
    })
    const document = session.document
    const result = stats(api)

    expect(getViewportStats).toHaveBeenCalledTimes(1)
    expect(selection).not.toHaveBeenCalled()
    expect(result).toMatchObject({
      kind: 'viewport-stats',
      revision: 0,
      generation: 7,
      status: 'observed',
      reason: null,
      stale: null,
    })
    expect(result.receipt).toBe(observed)
    expect(result.scope).toMatchObject({
      layer: 'live-viewport-webgl',
      measurement: 'renderer.info.render after completed renderer.render',
      queryReadOnly: true,
      forcedRedraw: false,
    })
    expect(result.scope.units).toContain('never export-budget primitives')
    expect(result.scope.limitations.join(' ')).toContain('never forces a redraw')

    // Query is read-only: no revision, document, history, dirty or selection move.
    expect(session.document).toBe(document)
    expect(session.committedDocument).toBe(document)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
    expect(session.canRedo).toBe(false)
    expect(new TextEncoder().encode(JSON.stringify(result)).length).toBeLessThan(4096)
  })

  it('F1: internal diagnostics snapshot never enters the public viewport-stats payload', () => {
    const recorder = new PlaybackFrameRecorder({ enabled: false })
    recorder.publish(1, { clipId: 'probe', frame: 0 })
    const observed = observation(receipt(0, 7), {
      playbackDiagnostics: recorder.snapshot(),
    })
    const { api } = setup({
      getProjectGeneration: () => 7,
      getViewportStats: () => observed,
    })
    const result = stats(api) as unknown as Record<string, unknown>
    expect(result).not.toHaveProperty('playbackDiagnostics')
    expect(result).toMatchObject({ status: 'observed' })
    // Disabled recorder: nothing stored, attempts counted for overhead bound.
    expect(observed.playbackDiagnostics?.counters.disabledMarkCount).toBe(1)
    expect(observed.playbackDiagnostics?.entries).toHaveLength(0)
  })

  it('reports stale when the committed revision advances before a new completed frame', () => {
    const observed = receipt(0, 7)
    const { api, session } = setup({
      getProjectGeneration: () => 7,
      getViewportStats: () => observation(observed),
    })
    const applied = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        { type: 'create-group', groupId: 'group-stale-probe', name: 'Stale probe' },
      ],
    })
    expect(applied.ok).toBe(true)
    expect(session.revision).toBe(1)
    const documentAfterEdit = session.document

    const result = stats(api)
    expect(result).toMatchObject({
      kind: 'viewport-stats',
      revision: 1,
      generation: 7,
      status: 'stale',
      reason: 'revision-changed',
      stale: {
        receiptRevision: 0,
        receiptGeneration: 7,
        currentRevision: 1,
        currentGeneration: 7,
        revisionMismatch: true,
        generationMismatch: false,
      },
    })
    expect(result.receipt).toBe(observed)
    expect(result.receipt?.revision).toBe(0)
    expect(session.document).toBe(documentAfterEdit)
    expect(session.revision).toBe(1)
    expect(session.canUndo).toBe(true)
  })

  it('reports generation mismatch as stale and clears it after a fresh matching receipt', () => {
    let generation = 7
    let current: ViewportFrameReceipt = receipt(0, 7)
    const { api } = setup({
      getProjectGeneration: () => generation,
      getViewportStats: () => observation(current),
    })
    expect(stats(api).status).toBe('observed')

    generation = 8
    current = receipt(0, 7)
    expect(stats(api)).toMatchObject({
      status: 'stale',
      reason: 'generation-changed',
      stale: { generationMismatch: true, currentGeneration: 8 },
    })

    current = receipt(0, 8)
    expect(stats(api)).toMatchObject({
      status: 'observed',
      reason: null,
      stale: null,
      receipt: current,
    })
  })

  it('reports transient, context-lost and unavailable without fabricating receipts', () => {
    const { api: transientApi } = setup({
      getViewportStats: () => observation(null),
    })
    expect(stats(transientApi)).toMatchObject({
      status: 'transient',
      reason: 'no-completed-render',
      receipt: null,
      stale: null,
    })

    let lost = true
    let restored = 0
    let current: ViewportFrameReceipt | null = receipt(0, 3)
    const { api: lostApi } = setup({
      getProjectGeneration: () => 3,
      getViewportStats: () =>
        observation(current, { contextLost: lost, contextRestoredCount: restored }),
    })
    expect(stats(lostApi)).toMatchObject({
      status: 'context-lost',
      reason: 'webgl-context-lost',
      context: { lost: true, restoredCount: 0 },
    })
    expect(stats(lostApi).receipt).toBe(current)

    lost = false
    restored = 1
    current = receipt(0, 3, 2)
    expect(stats(lostApi)).toMatchObject({
      status: 'observed',
      context: { lost: false, restoredCount: 1 },
      receipt: current,
    })

    const { api: omitted } = setup()
    expect(stats(omitted)).toMatchObject({
      status: 'unavailable',
      reason: 'host-hook-omitted',
      receipt: null,
    })

    const { api: missingViewport } = setup({ getViewportStats: () => null })
    expect(stats(missingViewport)).toMatchObject({
      status: 'unavailable',
      reason: 'viewport-unavailable',
      receipt: null,
    })

    const { api: noRenderer } = setup({
      getViewportStats: () =>
        observation(null, { rendererAvailable: false }),
    })
    expect(stats(noRenderer)).toMatchObject({
      status: 'unavailable',
      reason: 'renderer-unavailable',
      receipt: null,
    })
  })
})

it('reads opt-in playback through the live API and suppresses paused and outdated observations', () => {
  let playing = true
  let revision = 0
  const { api, session } = setup({
    getViewportStats: () => observation(receipt(revision, session.generation), {
      playbackActive: playing,
      playbackFrames: [0, 10, 30, 60].map((monotonicMs, frame) => ({
        monotonicMs, revision, generation: session.generation, clipId: 'storm',
        frame, calls: 12, triangles: 120, viewportWidth: 640, viewportHeight: 480,
      })),
    }),
  })
  const query = { kind: 'viewport-stats', playbackWindowMs: 500 }
  expect(stats(api)).not.toHaveProperty('playback')
  expect(stats(api, query).playback).toMatchObject({
    completedFrameHz: 50, sampleCount: 4, observedDurationMs: 60,
    medianIntervalMs: 20, p95IntervalMs: 30, meanCalls: 12, meanTriangles: 120,
  })
  playing = false
  expect(stats(api, query).playback).toMatchObject({ reason: 'not-playing', completedFrameHz: null })
  playing = true
  revision++
  expect(stats(api, query).playback).toMatchObject({ reason: 'stale', completedFrameHz: null })
  expect(session.revision).toBe(0)
})
