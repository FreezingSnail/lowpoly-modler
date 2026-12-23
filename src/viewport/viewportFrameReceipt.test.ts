import { describe, expect, it } from 'vitest'
import {
  classifyViewportStats,
  createViewportFrameReceipt,
  playbackContinuityKey,
  summarizePlaybackWindow,
  type ViewportFrameReceipt,
  type ViewportFrameReceiptInput,
  type ViewportStatsObservation,
} from './viewportFrameReceipt'

it('separates playback samples across display changes without splitting steady ticks', () => {
  const inputs = {
    clipId: 'walk', revision: 3, generation: 1, epoch: 2,
    width: 840, height: 558, bufferWidth: 1680, bufferHeight: 1116,
    meshMode: 'solid' as const, xray: false, rig: false,
  }
  const key = playbackContinuityKey(inputs)
  expect(playbackContinuityKey({ ...inputs })).toBe(key)
  for (const change of [
    { meshMode: 'wireframe' }, { meshMode: 'solid-wireframe' }, { xray: true },
    { rig: true }, { clipId: 'idle' }, { revision: 4 }, { generation: 2 },
    { epoch: 3 }, { width: 900 }, { height: 600 }, { bufferWidth: 900 }, { bufferHeight: 600 },
  ] as const) {
    expect(playbackContinuityKey({ ...inputs, ...change })).not.toBe(key)
  }
})

function receiptInput(
  overrides: Partial<ViewportFrameReceiptInput> = {},
): ViewportFrameReceiptInput {
  return {
    frame: 4,
    timestamp: 1766000000000,
    revision: 7,
    generation: 2,
    viewport: {
      cssWidth: 800,
      cssHeight: 600,
      pixelRatio: 2,
      bufferWidth: 1600,
      bufferHeight: 1200,
    },
    camera: {
      view: 'perspective',
      pose: {
        position: { x: 1, y: 2, z: 3 },
        target: { x: 0, y: 0, z: 0 },
        aspect: 800 / 600,
        fovDegrees: 45,
        projection: 'perspective',
      },
    },
    animation: { clipId: 'clip-a', frame: 12.5 },
    pass: { passes: 1 },
    counters: { calls: 9, triangles: 120, lines: 14, points: 3 },
    ...overrides,
  }
}

function receipt(
  overrides: Partial<ViewportFrameReceiptInput> = {},
): ViewportFrameReceipt {
  return createViewportFrameReceipt(receiptInput(overrides))
}

function observation(
  overrides: Partial<ViewportStatsObservation> = {},
): ViewportStatsObservation {
  return {
    rendererAvailable: true,
    receipt: receipt(),
    contextLost: false,
    contextRestoredCount: 0,
    ...overrides,
  }
}

describe('viewport frame receipt', () => {
  it('summarizes bounded monotonic playback intervals, including stalls and wrap', () => {
    const frames = [0, 16, 32, 132, 148].map((monotonicMs, index) => ({
      monotonicMs, revision: 1, generation: 2, clipId: 'loop', frame: [22, 23, 0, 1, 2][index],
      calls: 10 + index, triangles: 100 + index, viewportWidth: 800, viewportHeight: 600,
    }))
    expect(summarizePlaybackWindow(frames, 250)).toMatchObject({
      status: 'observed', reason: null, sampleCount: 5, observedDurationMs: 148,
      truncated: true, medianIntervalMs: 16, p95IntervalMs: 100,
      maxIntervalMs: 100, meanCalls: 12, meanTriangles: 102,
    })
    expect(summarizePlaybackWindow(frames.slice(0, 2), 250).reason).toBe('insufficient-samples')
    expect(summarizePlaybackWindow(frames, 250, false).reason).toBe('not-playing')
    expect(summarizePlaybackWindow(frames, 250, true, true).reason).toBe('stale')
  })
  it('captures a bounded immutable receipt with camera, pass and counts', () => {
    const input = receiptInput()
    const captured = createViewportFrameReceipt(input)

    expect(captured).toMatchObject({
      frame: 4,
      timestamp: 1766000000000,
      revision: 7,
      generation: 2,
      viewport: {
        cssWidth: 800,
        cssHeight: 600,
        pixelRatio: 2,
        bufferWidth: 1600,
        bufferHeight: 1200,
      },
      camera: {
        identity: 'perspective',
        view: 'perspective',
        pose: {
          position: { x: 1, y: 2, z: 3 },
          target: { x: 0, y: 0, z: 0 },
          fovDegrees: 45,
          projection: 'perspective',
          orthoHeight: null,
        },
      },
      animation: { clipId: 'clip-a', frame: 12.5 },
      pass: {
        scope: 'viewport-scene',
        coverage: 'full-viewport',
        passes: 1,
        includes: expect.stringContaining('document parts'),
        excludes: expect.stringContaining('shadow maps'),
      },
      calls: 9,
      triangles: 120,
      lines: 14,
      points: 3,
    })
    expect(Object.isFrozen(captured)).toBe(true)
    expect(Object.isFrozen(captured.viewport)).toBe(true)
    expect(Object.isFrozen(captured.camera)).toBe(true)
    expect(Object.isFrozen(captured.camera.pose)).toBe(true)
    expect(Object.isFrozen(captured.camera.pose.position)).toBe(true)
    expect(Object.isFrozen(captured.animation)).toBe(true)
    expect(Object.isFrozen(captured.pass)).toBe(true)

    // Copy, not alias: later host mutation cannot rewrite a receipt.
    input.camera.pose.position.x = 99
    input.animation!.frame = 99
    input.counters.calls = 99
    expect(captured.camera.pose.position.x).toBe(1)
    expect(captured.animation?.frame).toBe(12.5)
    expect(captured.calls).toBe(9)
    expect(JSON.stringify(captured).length).toBeLessThan(2048)
  })

  it('normalizes orthographic poses, orbited identity and null animation', () => {
    const captured = receipt({
      camera: {
        view: null,
        pose: {
          position: { x: 0, y: 4, z: 0 },
          target: { x: 0, y: 0, z: 0 },
          aspect: 1,
          projection: 'orthographic',
          orthoHeight: 2,
        },
      },
      animation: null,
    })
    expect(captured.camera.identity).toBe('orbited')
    expect(captured.camera.view).toBeNull()
    expect(captured.camera.pose.fovDegrees).toBeNull()
    expect(captured.camera.pose.orthoHeight).toBe(2)
    expect(captured.animation).toBeNull()
  })

  it('rejects invalid or non-finite input instead of fabricating values', () => {
    const invalid: ViewportFrameReceiptInput[] = [
      receiptInput({ frame: 0 }),
      receiptInput({ timestamp: Number.NaN }),
      receiptInput({ revision: -1 }),
      receiptInput({ generation: 1.5 }),
      receiptInput({
        viewport: {
          cssWidth: Number.POSITIVE_INFINITY,
          cssHeight: 10,
          pixelRatio: 1,
          bufferWidth: 10,
          bufferHeight: 10,
        },
      }),
      receiptInput({
        viewport: {
          cssWidth: 10,
          cssHeight: 10,
          pixelRatio: 0,
          bufferWidth: 10,
          bufferHeight: 10,
        },
      }),
      receiptInput({
        camera: {
          view: 'front',
          pose: {
            position: { x: 0, y: 0, z: 1 },
            target: { x: 0, y: 0, z: 0 },
            aspect: 1,
            projection: 'perspective',
          },
        },
      }),
      receiptInput({ animation: { clipId: '', frame: 0 } }),
      receiptInput({ animation: { clipId: 'clip-a', frame: Number.NaN } }),
      receiptInput({ pass: { passes: 0 } }),
      receiptInput({ counters: { calls: -1, triangles: 0, lines: 0, points: 0 } }),
      receiptInput({ counters: { calls: 1, triangles: Number.NaN, lines: 0, points: 0 } }),
    ]
    for (const candidate of invalid) {
      expect(() => createViewportFrameReceipt(candidate)).toThrow(RangeError)
    }
  })
})

describe('viewport stats classification', () => {
  it('reports observed with matching revision and generation', () => {
    const current = receipt()
    const result = classifyViewportStats({
      currentRevision: 7,
      currentGeneration: 2,
      observation: observation({ receipt: current }),
    })
    expect(result).toMatchObject({
      kind: 'viewport-stats',
      revision: 7,
      generation: 2,
      status: 'observed',
      reason: null,
      stale: null,
      context: { lost: false, restoredCount: 0 },
      scope: {
        layer: 'live-viewport-webgl',
        measurement: 'renderer.info.render after completed renderer.render',
        queryReadOnly: true,
        forcedRedraw: false,
      },
    })
    expect(result.receipt).toBe(current)
    expect(result.scope.limitations.length).toBeGreaterThanOrEqual(3)
    expect(result.scope.units).toContain('never an FPS estimate')
    expect(result.scope.excludes).toContain('GLB export')
  })

  it('adds playback only when requested and suppresses stale evidence', () => {
    const frames = [0, 20, 40].map((monotonicMs) => ({
      monotonicMs, revision: 7, generation: 2, clipId: 'clip-a', frame: monotonicMs / 20,
      calls: 4, triangles: 12, viewportWidth: 800, viewportHeight: 600,
    }))
    const observationWithPlayback = observation({ playbackActive: true, playbackFrames: frames })
    const legacy = classifyViewportStats({ currentRevision: 7, currentGeneration: 2, observation: observationWithPlayback })
    expect(legacy).not.toHaveProperty('playback')
    expect(classifyViewportStats({
      currentRevision: 7, currentGeneration: 2, observation: observationWithPlayback, playbackWindowMs: 250,
    }).playback).toMatchObject({ status: 'observed', sampleCount: 3, observedDurationMs: 40 })
    expect(classifyViewportStats({
      currentRevision: 8, currentGeneration: 2, observation: observationWithPlayback, playbackWindowMs: 250,
    }).playback).toMatchObject({ status: 'unavailable', reason: 'stale', completedFrameHz: null })
    expect(classifyViewportStats({
      currentRevision: 7, currentGeneration: 2,
      observation: observation({ ...observationWithPlayback, contextLost: true }), playbackWindowMs: 250,
    }).playback).toMatchObject({ status: 'unavailable', reason: 'context-lost' })
    expect(classifyViewportStats({
      currentRevision: 7, currentGeneration: 2, observation: undefined, playbackWindowMs: 250,
    }).playback).toMatchObject({ status: 'unavailable', reason: 'host-unavailable' })
  })

  it('reports stale receipt provenance when revision or generation advanced', () => {
    const current = receipt()
    const revisionStale = classifyViewportStats({
      currentRevision: 8,
      currentGeneration: 2,
      observation: observation({ receipt: current }),
    })
    expect(revisionStale).toMatchObject({
      status: 'stale',
      reason: 'revision-changed',
      revision: 8,
      generation: 2,
      stale: {
        receiptRevision: 7,
        receiptGeneration: 2,
        currentRevision: 8,
        currentGeneration: 2,
        revisionMismatch: true,
        generationMismatch: false,
      },
    })
    expect(revisionStale.receipt).toBe(current)
    expect(revisionStale.receipt?.revision).toBe(7)

    const generationStale = classifyViewportStats({
      currentRevision: 7,
      currentGeneration: 3,
      observation: observation({ receipt: current }),
    })
    expect(generationStale).toMatchObject({
      status: 'stale',
      reason: 'generation-changed',
      stale: {
        revisionMismatch: false,
        generationMismatch: true,
        currentGeneration: 3,
      },
    })

    const bothStale = classifyViewportStats({
      currentRevision: 8,
      currentGeneration: 3,
      observation: observation({ receipt: current }),
    })
    expect(bothStale).toMatchObject({
      status: 'stale',
      reason: 'revision-and-generation-changed',
      stale: {
        revisionMismatch: true,
        generationMismatch: true,
      },
    })
  })

  it('reports transient, context-lost and unavailable states with no invented counters', () => {
    const transient = classifyViewportStats({
      currentRevision: 7,
      currentGeneration: 2,
      observation: observation({ receipt: null }),
    })
    expect(transient).toMatchObject({
      status: 'transient',
      reason: 'no-completed-render',
      receipt: null,
      stale: null,
      context: { lost: false, restoredCount: 0 },
    })

    const last = receipt()
    const lost = classifyViewportStats({
      currentRevision: 7,
      currentGeneration: 2,
      observation: observation({
        receipt: last,
        contextLost: true,
        contextRestoredCount: 1,
      }),
    })
    expect(lost).toMatchObject({
      status: 'context-lost',
      reason: 'webgl-context-lost',
      stale: null,
      context: { lost: true, restoredCount: 1 },
    })
    expect(lost.receipt).toBe(last)

    const lostBeforeFirst = classifyViewportStats({
      currentRevision: 7,
      currentGeneration: 2,
      observation: observation({ receipt: null, contextLost: true }),
    })
    expect(lostBeforeFirst).toMatchObject({
      status: 'context-lost',
      receipt: null,
      context: { lost: true, restoredCount: 0 },
    })

    expect(
      classifyViewportStats({
        currentRevision: 7,
        currentGeneration: 2,
        observation: undefined,
      }),
    ).toMatchObject({
      status: 'unavailable',
      reason: 'host-hook-omitted',
      receipt: null,
      stale: null,
    })
    expect(
      classifyViewportStats({
        currentRevision: 7,
        currentGeneration: 2,
        observation: null,
      }),
    ).toMatchObject({
      status: 'unavailable',
      reason: 'viewport-unavailable',
      receipt: null,
    })
    expect(
      classifyViewportStats({
        currentRevision: 7,
        currentGeneration: 2,
        observation: observation({ rendererAvailable: false }),
      }),
    ).toMatchObject({
      status: 'unavailable',
      reason: 'renderer-unavailable',
      receipt: null,
    })
  })

  it('is pure: repeated calls agree and inputs are untouched', () => {
    const inputObservation = observation()
    const before = JSON.stringify(inputObservation)
    const input = {
      currentRevision: 7,
      currentGeneration: 2,
      observation: inputObservation,
    }
    const first = classifyViewportStats(input)
    const second = classifyViewportStats(input)
    expect(second).toEqual(first)
    expect(JSON.stringify(inputObservation)).toBe(before)
    expect(input.observation).toBe(inputObservation)
  })
})
