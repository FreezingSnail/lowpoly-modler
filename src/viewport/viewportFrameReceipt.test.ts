import { describe, expect, it } from 'vitest'
import {
  PlaybackFrameRecorder,
  classifyViewportStats,
  createViewportFrameReceipt,
  isPlaybackDiagnosticsEnabled,
  playbackContinuityKey,
  summarizePlaybackDiagnostics,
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

  it('F1: keeps diagnostics out of the public classified payload', () => {
    const recorder = new PlaybackFrameRecorder({ enabled: true, now: () => 0 })
    const result = classifyViewportStats({
      currentRevision: 7, currentGeneration: 2,
      observation: observation({ playbackDiagnostics: recorder.snapshot() }),
    })
    expect(result).not.toHaveProperty('playbackDiagnostics')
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

describe('F1 playback diagnostic recorder', () => {
  function fakeClock(start = 0) {
    let t = start
    return { now: () => t, set: (v: number) => { t = v } }
  }
  function drive(rec: PlaybackFrameRecorder, clock: ReturnType<typeof fakeClock>, seq: number, frame: number, base: number) {
    clock.set(base); rec.markAdvance()
    clock.set(base + 1); rec.publish(seq, { clipId: 'loop', frame }, base + 1, 'advance')
    clock.set(base + 3); rec.mark('commit', seq)
    clock.set(base + 4); rec.mark('request', seq)
    clock.set(base + 5); rec.mark('drawStart', seq)
    clock.set(base + 9); rec.mark('drawReturn', seq)
    clock.set(base + 10); return rec.completeRender(seq, { clipId: 'loop', frame })
  }

  it('first failing case: two publishes before one render, render without advance, loop wrap, mode change', () => {
    const clock = fakeClock()
    const rec = new PlaybackFrameRecorder({ enabled: true, capacity: 8, now: clock.now })
    // Two advances/publishes before one render: first is coalesced.
    clock.set(0); rec.markAdvance()
    clock.set(1); rec.publish(1, { clipId: 'loop', frame: 22 }, 1, 'advance')
    clock.set(2); rec.markAdvance()
    clock.set(3); rec.publish(2, { clipId: 'loop', frame: 23 }, 3, 'advance')
    clock.set(5); rec.mark('commit', 2)
    clock.set(6); rec.mark('drawStart', 2)
    clock.set(10); rec.mark('drawReturn', 2)
    const done = rec.completeRender(2, { clipId: 'loop', frame: 23 })
    expect(done).toMatchObject({ sequence: 2, frame: 23, completed: true, unrelated: false })
    expect(done!.spans).toMatchObject({ advance: 2, publish: 3, commit: 5, drawStart: 6, drawReturn: 10 })
    expect(rec.snapshot().counters.coalescedCount).toBe(1)
    // One render without an advance: unrelated redraw, explicit.
    clock.set(20)
    const stray = rec.completeRender(null, { clipId: 'loop', frame: 23 })
    expect(stray).toMatchObject({ sequence: null, unrelated: true, completed: true })
    expect(rec.snapshot().counters.unrelatedRedrawCount).toBe(1)
    // Loop wrap: clip frame decreases but sequence keeps increasing and pairs.
    const wrapped = drive(rec, clock, 3, 0, 30)
    expect(wrapped).toMatchObject({ sequence: 3, frame: 0, completed: true })
    // Mode change via continuity key resets the ring.
    rec.prepareSegment({ continuityKey: 'solid', active: true, sequence: null })
    expect(rec.snapshot().entries).toHaveLength(3)
    rec.prepareSegment({ continuityKey: 'wireframe', active: true, sequence: null })
    expect(rec.snapshot().entries).toHaveLength(0)
    expect(rec.snapshot().counters.resetCount).toBeGreaterThanOrEqual(1)
    expect(rec.snapshot().counters.coalescedCount).toBe(1)
    expect(rec.snapshot().reactSelfAvailability).toBe('absent-in-production')
    const summary = summarizePlaybackDiagnostics(rec.snapshot())
    expect(summary.durations.publishToCommit.medianMs).toBeNull()
    expect(summary.durations.publishToCommit.missingCount).toBe(0)
  })

  it('aggregates median/p95 and keeps missing spans missing (no fabricated zeros)', () => {
    const clock = fakeClock()
    const rec = new PlaybackFrameRecorder({ enabled: true, capacity: 16, now: clock.now })
    drive(rec, clock, 1, 0, 0)
    // Second entry without commit/draw marks.
    clock.set(100); rec.publish(2, { clipId: 'loop', frame: 1 })
    clock.set(110); rec.completeRender(2, { clipId: 'loop', frame: 1 })
    const summary = summarizePlaybackDiagnostics(rec.snapshot())
    expect(summary.durations.publishToCommit).toMatchObject({ count: 1, medianMs: 2, missingCount: 1 })
    expect(summary.durations.drawSubmit).toMatchObject({ count: 1, medianMs: 4, missingCount: 1 })
    expect(summary.durations.advanceToPublish.missingCount).toBe(1)
    for (const entry of rec.snapshot().entries) expect(entry.spans).not.toHaveProperty('reactSelf')
  })

  it('bounds ring storage and pending publishes', () => {
    const clock = fakeClock()
    const rec = new PlaybackFrameRecorder({ enabled: true, capacity: 3, now: clock.now })
    for (let i = 1; i <= 10; i++) drive(rec, clock, i, i, i * 100)
    const snap = rec.snapshot()
    expect(snap.entries).toHaveLength(3)
    expect(snap.entries.map(e => e.sequence)).toEqual([8, 9, 10])
    expect(snap.counters.droppedCount).toBe(7)
  })

  it('disabled path records nothing and counts measurable overhead marks', () => {
    const rec = new PlaybackFrameRecorder({ now: () => 0 })
    expect(rec.isEnabled).toBe(false)
    rec.markAdvance(); rec.publish(1, { clipId: 'x', frame: 0 }); rec.mark('commit', 1)
    rec.completeRender(1, { clipId: 'x', frame: 0 }); rec.reset('pause'); rec.prepareSegment({ continuityKey: 'k', active: true, sequence: null })
    const snap = rec.snapshot()
    expect(snap.entries).toHaveLength(0)
    expect(snap.counters.disabledMarkCount).toBe(6)
    expect(snap.counters.completedCount).toBe(0)
    expect(isPlaybackDiagnosticsEnabled('?runwayDiagnostics=1')).toBe(true)
    expect(isPlaybackDiagnosticsEnabled('')).toBe(false)
    expect(isPlaybackDiagnosticsEnabled('?runwayDiagnostics=0')).toBe(false)
  })

  it('rejects invalid windows and non-monotonic marks without fabricating spans', () => {
    const clock = fakeClock()
    const rec = new PlaybackFrameRecorder({ enabled: true, now: clock.now })
    clock.set(10); rec.publish(1, { clipId: 'loop', frame: 0 })
    clock.set(5); rec.mark('commit', 1)
    clock.set(Number.NaN); rec.mark('drawStart', 1)
    const snap = rec.snapshot()
    expect(snap.counters.invalidMarkCount).toBe(2)
    clock.set(20)
    const done = rec.completeRender(1, { clipId: 'loop', frame: 0 })
    expect(done!.spans).toMatchObject({ publish: 10, drawReturn: 20 })
    expect(done!.spans).not.toHaveProperty('commit')
    expect(() => new PlaybackFrameRecorder({ capacity: 0 })).toThrow(RangeError)
  })

  it('reset on pause clears pending pairing but keeps monotonic counters', () => {
    const clock = fakeClock()
    const rec = new PlaybackFrameRecorder({ enabled: true, now: clock.now })
    clock.set(0); rec.publish(1, { clipId: 'loop', frame: 0 })
    rec.reset('pause')
    clock.set(5); rec.publish(2, { clipId: 'loop', frame: 1 })
    clock.set(9); rec.completeRender(2, { clipId: 'loop', frame: 1 })
    const snap = rec.snapshot()
    expect(snap.entries.map(e => e.sequence)).toEqual([2])
    expect(snap.counters.resetCount).toBe(1)
    expect(snap.counters.publishCount).toBe(2)
  })
})

describe('F1 review fixes (B2-B5, moderates)', () => {
  function fakeClock(start = 0) { let t = start; return { now: () => t, set: (v: number) => { t = v } } }

  it('B2: prepareSegment retains boundary frame, pause resets once per transition', () => {
    const clock = fakeClock()
    const rec = new PlaybackFrameRecorder({ enabled: true, capacity: 16, now: clock.now })
    clock.set(0); rec.markAdvance()
    clock.set(1); rec.publish(1, { clipId: 'loop', frame: 0 }, 1, 'advance')
    clock.set(2); rec.mark('commit', 1)
    expect(rec.prepareSegment({ continuityKey: 'k1', active: true, sequence: 1 })).toBe(false)
    clock.set(5); rec.mark('drawReturn', 1)
    rec.completeRender(1, { clipId: 'loop', frame: 0 })
    // Mode change: boundary frame of new segment is first entry, not discarded.
    clock.set(10); rec.publish(2, { clipId: 'loop', frame: 1 }, 10, 'advance')
    clock.set(12); rec.mark('commit', 2)
    clock.set(14); rec.mark('drawReturn', 2)
    expect(rec.prepareSegment({ continuityKey: 'k2', active: true, sequence: 2 })).toBe(true)
    const boundary = rec.completeRender(2, { clipId: 'loop', frame: 1 })
    expect(boundary).toMatchObject({ sequence: 2, completed: true })
    expect(rec.snapshot().entries.map(e => e.sequence)).toEqual([2])
    expect(rec.snapshot().counters.resetsByReason).toMatchObject({ continuity: 1 })
    // Pause transition once; steady paused frames do not reset again.
    clock.set(20); rec.publish(3, { clipId: 'loop', frame: 2 }, 20, 'change')
    clock.set(22); rec.mark('drawReturn', 3)
    expect(rec.prepareSegment({ continuityKey: 'k2', active: false, sequence: 3 })).toBe(true)
    rec.completeRender(3, { clipId: 'loop', frame: 2 })
    expect(rec.snapshot().entries.map(e => e.sequence)).toEqual([3])
    expect(rec.prepareSegment({ continuityKey: 'k2', active: false, sequence: 3 })).toBe(false)
    expect(rec.prepareSegment({ continuityKey: 'k2', active: false, sequence: 3 })).toBe(false)
    expect(rec.snapshot().counters.resetsByReason).toMatchObject({ continuity: 1, pause: 1 })
    expect(rec.snapshot().counters.resetCount).toBe(2)
  })

  it('B3: mark() never mutates completed entries; null-sequence marks dropped absent', () => {
    const clock = fakeClock()
    const rec = new PlaybackFrameRecorder({ enabled: true, now: clock.now })
    clock.set(0); rec.publish(1, { clipId: 'loop', frame: 0 }, 0, 'advance')
    clock.set(5); rec.completeRender(1, { clipId: 'loop', frame: 0 })
    const before = JSON.stringify(rec.snapshot().entries[0])
    clock.set(9); rec.mark('commit', 1)
    clock.set(10); rec.mark('drawStart', null)
    clock.set(11); rec.mark('drawStart', 999)
    expect(JSON.stringify(rec.snapshot().entries[0])).toBe(before)
    expect(rec.snapshot().entries[0].spans).not.toHaveProperty('commit')
    expect(rec.snapshot().counters.invalidMarkCount).toBe(3)
    expect(Object.isFrozen(rec.snapshot().entries[0])).toBe(true)
  })

  it('moderates: unknown-sequence render retained with its sequence; only advance-kind coalesces', () => {
    const clock = fakeClock()
    const rec = new PlaybackFrameRecorder({ enabled: true, now: clock.now })
    clock.set(0); rec.publish(1, { clipId: 'loop', frame: 0 }, 0, 'change')
    clock.set(1); rec.publish(2, { clipId: 'loop', frame: 1 }, 1, 'advance')
    clock.set(2); rec.publish(3, { clipId: 'loop', frame: 2 }, 2, 'advance')
    clock.set(5); rec.completeRender(3, { clipId: 'loop', frame: 2 })
    const snap = rec.snapshot()
    expect(snap.counters.coalescedCount).toBe(1) // seq2 advance superseded
    expect(snap.counters.droppedPendingCount).toBe(1) // seq1 change dropped, not coalesced
    expect(snap.entries[0]).toMatchObject({ sequence: 3, publishKind: 'advance' })
    clock.set(9)
    const stray = rec.completeRender(42, { clipId: 'loop', frame: 2 })
    expect(stray).toMatchObject({ sequence: 42, unrelated: true, completed: true })
    // Reset-dropped pending counted separately, per-reason.
    clock.set(20); rec.publish(4, { clipId: 'loop', frame: 3 }, 20, 'advance')
    rec.reset('renderer')
    const after = rec.snapshot()
    expect(after.counters.droppedPendingCount).toBe(2)
    expect(after.counters.resetsByReason).toMatchObject({ renderer: 1 })
    expect(after.entries).toHaveLength(0)
  })

  it('B5: dominantSpan is over disjoint stages, not composites', () => {
    const clock = fakeClock()
    const rec = new PlaybackFrameRecorder({ enabled: true, now: clock.now })
    clock.set(0); rec.markAdvance()
    clock.set(1); rec.publish(1, { clipId: 'loop', frame: 0 }, 1, 'advance')
    clock.set(3); rec.mark('commit', 1)
    clock.set(4); rec.mark('drawStart', 1)
    clock.set(20); rec.mark('drawReturn', 1)
    rec.completeRender(1, { clipId: 'loop', frame: 0 })
    const summary = summarizePlaybackDiagnostics(rec.snapshot())
    expect(summary.durations.drawSubmit.medianMs).toBe(16)
    expect(summary.durations.advanceToDrawReturn.medianMs).toBe(20)
    expect(summary.dominantSpan).toBe('drawSubmit')
  })
})

describe('F1 round-2 ordering (actual Viewport mark order)', () => {
  function fakeClock(start = 0) { let t = start; return { now: () => t, set: (v: number) => { t = v } } }

  it('real-order marks incl. edges between drawStart and drawReturn summarize without invalid pairs', () => {
    const clock = fakeClock()
    const rec = new PlaybackFrameRecorder({ enabled: true, now: clock.now })
    // Actual order: advance, publish, commit, structuralSync, poseSync,
    // bounds, edges, helpers, rig, request, drawStart, [edges overwrite], drawReturn
    const marks: Array<[number, () => void]> = [
      [0, () => rec.markAdvance()],
      [1, () => rec.publish(1, { clipId: 'loop', frame: 5 }, 1, 'advance')],
      [2, () => rec.mark('commit', 1)],
      [3, () => rec.mark('structuralSync', 1)],
      [4, () => rec.mark('poseSync', 1)],
      [5, () => rec.mark('bounds', 1)],
      [6, () => rec.mark('edges', 1)],
      [7, () => rec.mark('helpers', 1)],
      [8, () => rec.mark('rig', 1)],
      [9, () => rec.mark('request', 1)],
      [10, () => rec.mark('drawStart', 1)],
      [12, () => rec.mark('edges', 1)], // late-ish overwrite before drawReturn
      [15, () => rec.mark('drawReturn', 1)],
    ]
    for (const [t, fn] of marks) { clock.set(t); fn() }
    clock.set(16); rec.completeRender(1, { clipId: 'loop', frame: 5 })
    // Late effect after completion: dropped + counted, entry uncorrupted.
    clock.set(20); rec.mark('edges', 1)
    const snap = rec.snapshot()
    expect(snap.counters.invalidMarkCount).toBe(1)
    expect(snap.entries[0].spans.edges).toBe(12)
    const summary = summarizePlaybackDiagnostics(snap)
    expect(summary.durations.publishToCommit).toMatchObject({ count: 1, medianMs: 1, invalidCount: 0, missingCount: 0 })
    expect(summary.durations.drawSubmit).toMatchObject({ count: 1, medianMs: 5, invalidCount: 0 })
    // commit(2)->drawStart(10)=8ms disjoint stage beats drawSubmit(5ms).
    expect(summary.dominantSpan).toBe('commitToDrawStart')
  })

  it('pause attribution wins over continuity when both change together', () => {
    const clock = fakeClock()
    const rec = new PlaybackFrameRecorder({ enabled: true, now: clock.now })
    rec.prepareSegment({ continuityKey: 'a', active: true, sequence: null })
    rec.prepareSegment({ continuityKey: 'b', active: false, sequence: null })
    expect(rec.snapshot().counters.resetsByReason).toMatchObject({ pause: 1 })
    expect(rec.snapshot().counters.resetsByReason).not.toHaveProperty('continuity')
  })

  it('backwards pair counts invalid, not missing, and does not throw', () => {
    const clock = fakeClock()
    const rec = new PlaybackFrameRecorder({ enabled: true, now: clock.now })
    clock.set(10); rec.publish(1, { clipId: 'loop', frame: 0 }, 10, 'advance')
    clock.set(20); rec.completeRender(1, { clipId: 'loop', frame: 0 })
    // Manually corrupted snapshot: publish after drawReturn.
    const corrupted = {
      ...rec.snapshot(),
      entries: [{ ...rec.snapshot().entries[0], spans: { publish: 30, drawReturn: 20 } }],
    }
    const summary = summarizePlaybackDiagnostics(corrupted as never)
    expect(summary.durations.publishToDrawReturn).toMatchObject({ count: 0, invalidCount: 1, missingCount: 0, medianMs: null })
  })
})
