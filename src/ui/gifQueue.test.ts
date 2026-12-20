import { describe, expect, it, vi } from 'vitest'
import type { AnimationClip } from '../editor/animationTypes'
import { createProject, type NamedCameraRecord, type ProjectDocument } from '../editor/document'
import { createPrimitivePart } from '../editor/primitives'
import { planGifExport, type GifExportPlan } from '../export/gifPlan'
import type { GifCaptureSnapshot } from '../export/gifRenderer'
import {
  buildGifQueueItems,
  cancelGifQueuePending,
  createGifQueueState,
  gifQueueItemStatusText,
  gifQueueOutcomeState,
  gifQueueRetainedByteOwners,
  gifQueueRetryCandidates,
  gifQueueStateIdentity,
  gifQueueStateMatchesIdentity,
  gifQueueSummaryText,
  gifQueueTimingIdentity,
  invalidateGifQueueState,
  markGifQueueItemCancelled,
  markGifQueueItemEncoded,
  markGifQueueItemFailed,
  markGifQueueItemRunning,
  markGifQueueItemSaved,
  orderedGifQueueCameras,
  prepareGifQueueRetry,
  releaseGifQueueBytes,
  runGifQueue,
  sanitizeGifQueueSegment,
  toggleGifQueueCameraSelection,
  type GifQueueItem,
  type GifQueueItemSpec,
  type GifQueueState,
} from './gifQueue'

function camera(
  id: string,
  name: string,
  overrides: Partial<NamedCameraRecord> = {},
): NamedCameraRecord {
  return {
    id,
    name,
    position: { x: 2, y: 1, z: 8 },
    target: { x: 0, y: 0, z: 0 },
    projection: 'perspective',
    fovDegrees: 45,
    ...overrides,
  }
}

function baseClip(overrides: Partial<AnimationClip> = {}): AnimationClip {
  return {
    id: 'clip-walk',
    name: 'Walk Cycle',
    endFrame: 12,
    loop: true,
    tracks: [],
    ...overrides,
  }
}

function projectWith(
  cameras: NamedCameraRecord[],
  clip: AnimationClip = baseClip(),
): ProjectDocument {
  return createProject({
    name: 'Storefront',
    parts: [createPrimitivePart({ id: 'part-box', name: 'Box', kind: 'box' })],
    clips: [clip],
    cameras,
  })
}

function bytesFor(id: string): Uint8Array {
  return new TextEncoder().encode(`GIF-${id}`)
}

function cameraIdOf(snapshot: GifCaptureSnapshot): string {
  return snapshot.source?.kind === 'camera'
    ? snapshot.source.cameraId
    : 'unknown'
}

function snapshotForItem(
  document: ProjectDocument,
  plan: GifExportPlan,
  item: GifQueueItem,
): GifCaptureSnapshot {
  return {
    document,
    clip: plan.clip,
    hiddenPartIds: new Set<string>(),
    headingDegrees: 0,
    tiltDegrees: 0,
    ditheredLighting: false,
    plan,
    source: item.source,
  }
}

function queueFixture(): {
  document: ProjectDocument
  plan: GifExportPlan
  cameras: NamedCameraRecord[]
  items: GifQueueItemSpec[]
  state: GifQueueState
} {
  const cameras = [
    camera('camera-wide', 'Wide'),
    camera('camera-escort', 'Escort'),
    camera('camera-dock', 'Dock Reveal'),
  ]
  const document = projectWith(cameras)
  const plan = planGifExport(document, 'clip-walk', {
    width: 96,
    height: 96,
    frameStep: 2,
    speed: 1,
    direction: 'forward',
  })
  const timingIdentity = gifQueueTimingIdentity(plan)
  const items = buildGifQueueItems({
    projectName: document.name,
    clipName: plan.clip.name,
    cameras,
    selectedCameraIds: ['camera-dock', 'camera-wide', 'camera-escort'],
    clip: plan.clip,
    timingIdentity,
  })
  const identity = gifQueueStateIdentity({
    timingIdentity,
    generation: 3,
    openId: 7,
    revision: 11,
    cameraIds: items.map((item) => item.cameraId),
  })
  return {
    document,
    plan,
    cameras,
    items,
    state: createGifQueueState(items, identity),
  }
}

describe('gif queue filenames and selection ordering (FL8.20)', () => {
  it('sanitizes unsafe camera names and de-duplicates with deterministic suffixes', () => {
    const cameras = [
      camera('cam-a', 'Wide'),
      camera('cam-b', 'Wide'),
      camera('cam-unsafe', '../evil:name'),
      camera('cam-dots', '...'),
      camera('a/b', 'Same'),
      camera('a:b', 'Same'),
    ]
    const items = buildGifQueueItems({
      projectName: 'Storefront',
      clipName: 'Walk Cycle',
      cameras,
      selectedCameraIds: cameras.map((entry) => entry.id),
      clip: baseClip(),
      timingIdentity: 'timing',
    })
    expect(items.map((item) => item.cameraId)).toEqual([
      'cam-a',
      'cam-b',
      'cam-unsafe',
      'cam-dots',
      'a/b',
      'a:b',
    ])
    expect(items.map((item) => item.filename)).toEqual([
      'Storefront-Walk Cycle-Wide-cam-a.gif',
      'Storefront-Walk Cycle-Wide-cam-b.gif',
      'Storefront-Walk Cycle--evil-name.gif',
      'Storefront-Walk Cycle-cam-dots.gif',
      'Storefront-Walk Cycle-Same-a-b.gif',
      'Storefront-Walk Cycle-Same-a-b-2.gif',
    ])
    for (const item of items) {
      expect(item.filename.endsWith('.gif')).toBe(true)
      expect(item.filename).not.toMatch(/[\\/:*?"<>|\u0000-\u001f]/)
      expect(item.filename).not.toContain('..')
    }
    // Deterministic regardless of selection input order.
    const reversed = buildGifQueueItems({
      projectName: 'Storefront',
      clipName: 'Walk Cycle',
      cameras,
      selectedCameraIds: [...cameras].reverse().map((entry) => entry.id),
      clip: baseClip(),
      timingIdentity: 'timing',
    })
    expect(reversed.map((item) => item.filename)).toEqual(
      items.map((item) => item.filename),
    )
    expect(sanitizeGifQueueSegment('  ..\\bad:name?  ', 'fallback')).toBe(
      '-bad-name-',
    )
    expect(sanitizeGifQueueSegment('...', 'fallback')).toBe('fallback')
  })

  it('keeps canonical saved-camera order and toggles selections deterministically', () => {
    const cameras = [
      camera('a', 'A'),
      camera('b', 'B'),
      camera('c', 'C'),
    ]
    let selection: string[] = []
    selection = toggleGifQueueCameraSelection(selection, cameras, 'c', true)
    selection = toggleGifQueueCameraSelection(selection, cameras, 'a', true)
    selection = toggleGifQueueCameraSelection(selection, cameras, 'missing', true)
    expect(selection).toEqual(['a', 'c'])
    expect(
      orderedGifQueueCameras(cameras, ['c', 'a', 'c']).map((entry) => entry.id),
    ).toEqual(['a', 'c'])
    selection = toggleGifQueueCameraSelection(selection, cameras, 'a', false)
    expect(selection).toEqual(['c'])
  })

  it('uses explicit saved-camera sources honoring animated lanes and ignoring cuts', () => {
    const clip = baseClip({
      cameraTracks: [
        {
          cameraId: 'camera-a',
          keys: [
            {
              frame: 0,
              eye: { x: 1, y: 2, z: 8 },
              rotation: { x: 0, y: 0, z: 0, w: 1 },
              fovDegrees: 45,
              focus: 8,
            },
          ],
        },
      ],
      cameraCuts: [{ frame: 0, cameraId: 'camera-b' }],
    })
    const cameras = [
      camera('camera-a', 'Animated'),
      camera('camera-b', 'Static cut camera', {
        binding: {
          aim: { nodeId: 'part-box', offset: { x: 0, y: 0, z: 0 }, space: 'local' },
        },
      }),
    ]
    const items = buildGifQueueItems({
      projectName: 'Project',
      clipName: 'Clip',
      cameras,
      selectedCameraIds: ['camera-a', 'camera-b'],
      clip,
      timingIdentity: 'timing',
    })
    expect(items[0].source).toEqual({
      kind: 'camera',
      cameraId: 'camera-a',
      animated: true,
    })
    expect(items[0].sourceIdentity).toBe('camera:camera-a:animated')
    expect(items[1].source).toEqual({ kind: 'camera', cameraId: 'camera-b' })
    expect(items[1].sourceIdentity).toBe('camera:camera-b')
    expect(items.every((item) => item.source.kind === 'camera')).toBe(true)
  })

  it('shares timing identity across cameras and includes source identity per item', () => {
    const { plan, items } = queueFixture()
    const timing = gifQueueTimingIdentity(plan)
    expect(items).toHaveLength(3)
    for (const item of items) {
      expect(item.timingIdentity).toBe(timing)
      expect(item.requestIdentity).toBe(
        `${timing}|source:${item.sourceIdentity}`,
      )
      expect(item.requestIdentity).toContain('clip:clip-walk')
      expect(item.requestIdentity).toContain('gate:96x96')
      expect(item.requestIdentity).toContain('samples:0,2,4,6,8,10')
    }
    expect(new Set(items.map((item) => item.requestIdentity)).size).toBe(3)
    expect(new Set(items.map((item) => item.timingIdentity)).size).toBe(1)
  })

  it('invalidates queue state when project snapshot, timing or selection changes', () => {
    const { state, items } = queueFixture()
    const base = state.identity
    expect(gifQueueStateMatchesIdentity(state, base)).toBe(true)
    const variants = [
      gifQueueStateIdentity({
        timingIdentity: `${items[0].timingIdentity}|changed`,
        generation: 3,
        openId: 7,
        revision: 11,
        cameraIds: items.map((item) => item.cameraId),
      }),
      gifQueueStateIdentity({
        timingIdentity: items[0].timingIdentity,
        generation: 4,
        openId: 7,
        revision: 11,
        cameraIds: items.map((item) => item.cameraId),
      }),
      gifQueueStateIdentity({
        timingIdentity: items[0].timingIdentity,
        generation: 3,
        openId: 8,
        revision: 11,
        cameraIds: items.map((item) => item.cameraId),
      }),
      gifQueueStateIdentity({
        timingIdentity: items[0].timingIdentity,
        generation: 3,
        openId: 7,
        revision: 12,
        cameraIds: items.map((item) => item.cameraId),
      }),
      gifQueueStateIdentity({
        timingIdentity: items[0].timingIdentity,
        generation: 3,
        openId: 7,
        revision: 11,
        cameraIds: ['camera-wide', 'camera-dock', 'camera-escort'],
      }),
    ]
    for (const variant of variants) {
      expect(gifQueueStateMatchesIdentity(state, variant)).toBe(false)
    }
    let dirty = markGifQueueItemSaved(
      markGifQueueItemEncoded(state, 'camera-wide', bytesFor('camera-wide')),
      'camera-wide',
      'Wide.gif',
    )
    dirty = markGifQueueItemEncoded(dirty, 'camera-escort', bytesFor('camera-escort'))
    const invalidated = invalidateGifQueueState(dirty)
    expect(invalidated.items.find((item) => item.cameraId === 'camera-wide')?.status).toBe('saved')
    expect(invalidated.items.find((item) => item.cameraId === 'camera-wide')?.savedFilename).toBe('Wide.gif')
    expect(invalidated.items.find((item) => item.cameraId === 'camera-escort')?.status).toBe('cancelled')
    expect(gifQueueRetainedByteOwners(invalidated)).toEqual([])
  })
})

describe('gif queue state transitions and bounded memory (FL8.20)', () => {
  it('derives per-item outcomes, retry eligibility and overall state', () => {
    const { state } = queueFixture()
    expect(gifQueueOutcomeState(state, false)).toBe('pending')
    expect(gifQueueOutcomeState(state, true)).toBe('running')
    let next = markGifQueueItemRunning(state, 'camera-wide')
    next = markGifQueueItemEncoded(next, 'camera-wide', bytesFor('camera-wide'))
    expect(next.items[0].status).toBe('encoded')
    next = markGifQueueItemSaved(next, 'camera-wide', 'Wide.gif')
    next = markGifQueueItemRunning(next, 'camera-escort')
    next = markGifQueueItemFailed(next, 'camera-escort', 'disk full', {
      retainBytes: false,
    })
    expect(gifQueueRetryCandidates(next).map((item) => item.cameraId)).toEqual([
      'camera-escort',
      'camera-dock',
    ])
    expect(gifQueueItemStatusText(next.items[0])).toBe('Saved as Wide.gif')
    expect(gifQueueItemStatusText(next.items[1])).toBe('Failed: disk full')
    expect(gifQueueSummaryText(next)).toBe(
      '1 of 3 GIFs saved · 1 failed · 1 pending',
    )
    expect(gifQueueOutcomeState(next, false)).toBe('error')
    const retried = prepareGifQueueRetry(next)
    expect(retried.items[0].status).toBe('saved')
    expect(retried.items[0].savedFilename).toBe('Wide.gif')
    expect(retried.items[1].status).toBe('pending')
    expect(retried.items[1].error).toBeNull()
    const cancelled = cancelGifQueuePending(
      markGifQueueItemCancelled(next, 'camera-escort'),
    )
    expect(cancelled.items[0].status).toBe('saved')
    expect(cancelled.items[1].status).toBe('cancelled')
    expect(cancelled.items[2].status).toBe('cancelled')
  })

  it('retains at most one encoded buffer and releases bytes on save/cancel/invalidate', () => {
    const { state } = queueFixture()
    let next = markGifQueueItemEncoded(state, 'camera-wide', bytesFor('camera-wide'))
    expect(gifQueueRetainedByteOwners(next)).toEqual(['camera-wide'])
    next = markGifQueueItemEncoded(next, 'camera-escort', bytesFor('camera-escort'))
    expect(gifQueueRetainedByteOwners(next)).toEqual(['camera-escort'])
    expect(next.items[0].encodedBytes).toBeNull()
    next = markGifQueueItemSaved(next, 'camera-escort', 'Escort.gif')
    expect(gifQueueRetainedByteOwners(next)).toEqual([])
    let failed = markGifQueueItemEncoded(
      markGifQueueItemRunning(state, 'camera-wide'),
      'camera-wide',
      bytesFor('camera-wide'),
    )
    failed = markGifQueueItemFailed(failed, 'camera-wide', 'write failed', {
      retainBytes: true,
    })
    expect(gifQueueRetainedByteOwners(failed)).toEqual(['camera-wide'])
    expect(prepareGifQueueRetry(failed).items[0].encodedBytes?.byteLength).toBeGreaterThan(0)
    const released = releaseGifQueueBytes(failed)
    expect(gifQueueRetainedByteOwners(released)).toEqual([])
    const cancelled = cancelGifQueuePending(
      markGifQueueItemEncoded(state, 'camera-wide', bytesFor('camera-wide')),
    )
    expect(gifQueueRetainedByteOwners(cancelled)).toEqual([])
    expect(cancelled.items.every((item) => item.status === 'cancelled')).toBe(true)
  })
})

describe('gif queue serial runner (FL8.20)', () => {
  it('demo: queues three cameras, cancels after the first, and retries remaining without rewriting first', async () => {
    const { document, plan, state } = queueFixture()
    const renderCalls: string[] = []
    const saveCalls: string[] = []
    const snapshots: GifCaptureSnapshot[] = []
    const retainedObservations: number[] = []
    const controller = new AbortController()
    const firstRun = await runGifQueue({
      initialState: state,
      getSnapshot: (item) => {
        const snapshot = snapshotForItem(document, plan, item)
        snapshots.push(snapshot)
        return snapshot
      },
      render: async (snapshot, options) => {
        const cameraId = cameraIdOf(snapshot)
        renderCalls.push(cameraId)
        if (cameraId === 'camera-escort') {
          controller.abort()
          const error = new Error('GIF capture cancelled.')
          error.name = 'AbortError'
          throw error
        }
        expect(options?.signal).toBe(controller.signal)
        return bytesFor(cameraId)
      },
      save: async (_bytes, filename) => {
        saveCalls.push(filename)
        return filename
      },
      signal: controller.signal,
      onUpdate: (next) => {
        retainedObservations.push(gifQueueRetainedByteOwners(next).length)
      },
    })

    expect(firstRun.items.map((item) => item.status)).toEqual([
      'saved',
      'cancelled',
      'cancelled',
    ])
    expect(firstRun.items[0].savedFilename).toBe(
      'Storefront-Walk Cycle-Wide.gif',
    )
    expect(firstRun.items[0].encodedBytes).toBeNull()
    expect(gifQueueRetainedByteOwners(firstRun)).toEqual([])
    expect(renderCalls).toEqual(['camera-wide', 'camera-escort'])
    expect(saveCalls).toEqual(['Storefront-Walk Cycle-Wide.gif'])
    expect(new Set(snapshots.map((snapshot) => snapshot.plan)).size).toBe(1)
    expect(snapshots.every((snapshot) => snapshot.plan === plan)).toBe(true)
    expect(
      snapshots.every(
        (snapshot) =>
          snapshot.plan.schedule.sourceFrames === plan.schedule.sourceFrames &&
          snapshot.plan.delaysCs === plan.delaysCs,
      ),
    ).toBe(true)
    expect(retainedObservations.every((count) => count <= 1)).toBe(true)

    const retryController = new AbortController()
    const retryRenderCalls: string[] = []
    const retrySaveCalls: string[] = []
    const retried = await runGifQueue({
      initialState: prepareGifQueueRetry(firstRun),
      getSnapshot: (item) => snapshotForItem(document, plan, item),
      render: async (snapshot) => {
        const cameraId = cameraIdOf(snapshot)
        retryRenderCalls.push(cameraId)
        return bytesFor(cameraId)
      },
      save: async (_bytes, filename) => {
        retrySaveCalls.push(filename)
        return filename
      },
      signal: retryController.signal,
    })

    expect(retried.items.map((item) => item.status)).toEqual([
      'saved',
      'saved',
      'saved',
    ])
    expect(retryRenderCalls).toEqual(['camera-escort', 'camera-dock'])
    expect(retrySaveCalls).toEqual([
      'Storefront-Walk Cycle-Escort.gif',
      'Storefront-Walk Cycle-Dock Reveal.gif',
    ])
    expect(retrySaveCalls).not.toContain('Storefront-Walk Cycle-Wide.gif')
    expect(renderCalls.filter((id) => id === 'camera-wide')).toHaveLength(1)
    expect(saveCalls.filter((name) => name === firstRun.items[0].savedFilename)).toHaveLength(1)
    expect(gifQueueRetainedByteOwners(retried)).toEqual([])
  })

  it('chooser cancellation leaves the encoded item retryable without re-rendering it', async () => {
    const { document, plan, state } = queueFixture()
    const renderCalls: string[] = []
    const saveCalls: string[] = []
    const cancelled = await runGifQueue({
      initialState: state,
      getSnapshot: (item) => snapshotForItem(document, plan, item),
      render: async (snapshot) => {
        const cameraId = cameraIdOf(snapshot)
        renderCalls.push(cameraId)
        return bytesFor(cameraId)
      },
      save: async (_bytes, filename) => {
        saveCalls.push(filename)
        if (saveCalls.length === 1) {
          return null
        }
        return filename
      },
      signal: new AbortController().signal,
    })

    expect(cancelled.items.map((item) => item.status)).toEqual([
      'cancelled',
      'pending',
      'pending',
    ])
    expect(cancelled.items[0].encodedBytes).not.toBeNull()
    expect(gifQueueRetainedByteOwners(cancelled)).toEqual(['camera-wide'])
    expect(renderCalls).toEqual(['camera-wide'])
    expect(saveCalls).toEqual(['Storefront-Walk Cycle-Wide.gif'])

    const retryRenderCalls: string[] = []
    const retrySaveCalls: string[] = []
    const retried = await runGifQueue({
      initialState: prepareGifQueueRetry(cancelled),
      getSnapshot: (item) => snapshotForItem(document, plan, item),
      render: async (snapshot) => {
        const cameraId = cameraIdOf(snapshot)
        retryRenderCalls.push(cameraId)
        return bytesFor(cameraId)
      },
      save: async (_bytes, filename) => {
        retrySaveCalls.push(filename)
        return filename
      },
      signal: new AbortController().signal,
    })

    expect(retried.items.every((item) => item.status === 'saved')).toBe(true)
    // First item reused its retained bytes: no second render for camera-wide.
    expect(retryRenderCalls).toEqual(['camera-escort', 'camera-dock'])
    expect(retrySaveCalls).toEqual([
      'Storefront-Walk Cycle-Wide.gif',
      'Storefront-Walk Cycle-Escort.gif',
      'Storefront-Walk Cycle-Dock Reveal.gif',
    ])
    expect(gifQueueRetainedByteOwners(retried)).toEqual([])
  })

  it('reports save errors per item and retries retained bytes without re-rendering', async () => {
    const { document, plan, state } = queueFixture()
    const renderCalls: string[] = []
    const saveAttempts: string[] = []
    const failed = await runGifQueue({
      initialState: state,
      getSnapshot: (item) => snapshotForItem(document, plan, item),
      render: async (snapshot) => {
        const cameraId = cameraIdOf(snapshot)
        renderCalls.push(cameraId)
        return bytesFor(cameraId)
      },
      save: async (_bytes, filename) => {
        saveAttempts.push(filename)
        if (filename.includes('Escort')) {
          throw new Error('disk full')
        }
        return filename
      },
      signal: new AbortController().signal,
    })

    expect(failed.items.map((item) => item.status)).toEqual([
      'saved',
      'failed',
      'pending',
    ])
    expect(failed.items[1].error).toBe('disk full')
    expect(failed.items[1].encodedBytes).not.toBeNull()
    expect(gifQueueRetainedByteOwners(failed)).toEqual(['camera-escort'])
    expect(renderCalls).toEqual(['camera-wide', 'camera-escort'])
    expect(saveAttempts).toEqual([
      'Storefront-Walk Cycle-Wide.gif',
      'Storefront-Walk Cycle-Escort.gif',
    ])

    const retryRenderCalls: string[] = []
    const retrySaveAttempts: string[] = []
    const retried = await runGifQueue({
      initialState: prepareGifQueueRetry(failed),
      getSnapshot: (item) => snapshotForItem(document, plan, item),
      render: async (snapshot) => {
        const cameraId = cameraIdOf(snapshot)
        retryRenderCalls.push(cameraId)
        return bytesFor(cameraId)
      },
      save: async (_bytes, filename) => {
        retrySaveAttempts.push(filename)
        return filename
      },
      signal: new AbortController().signal,
    })
    expect(retried.items.every((item) => item.status === 'saved')).toBe(true)
    expect(retryRenderCalls).toEqual(['camera-dock'])
    expect(retrySaveAttempts).toEqual([
      'Storefront-Walk Cycle-Escort.gif',
      'Storefront-Walk Cycle-Dock Reveal.gif',
    ])
    expect(gifQueueRetainedByteOwners(retried)).toEqual([])
  })

  it('treats a render error as an item failure without retaining bytes', async () => {
    const { document, plan, state } = queueFixture()
    const failed = await runGifQueue({
      initialState: state,
      getSnapshot: (item) => snapshotForItem(document, plan, item),
      render: async () => {
        throw new Error('capture failed')
      },
      save: async () => 'should-not-save.gif',
      signal: new AbortController().signal,
    })
    expect(failed.items[0].status).toBe('failed')
    expect(failed.items[0].error).toBe('capture failed')
    expect(failed.items[0].encodedBytes).toBeNull()
    expect(failed.items[1].status).toBe('pending')
  })

  it('invalidates stale snapshots during render, releases buffers and never saves', async () => {
    const { document, plan, state } = queueFixture()
    let current = true
    let renderStarted!: () => void
    const started = new Promise<void>((resolve) => {
      renderStarted = resolve
    })
    let resolveRender!: (bytes: Uint8Array) => void
    const save = vi.fn(async () => 'unexpected.gif')
    const runPromise = runGifQueue({
      initialState: state,
      getSnapshot: (item) => snapshotForItem(document, plan, item),
      render: async () => {
        renderStarted()
        return await new Promise<Uint8Array>((resolve) => {
          resolveRender = resolve
        })
      },
      save,
      signal: new AbortController().signal,
      isCurrent: () => current,
    })
    await started
    current = false
    resolveRender(bytesFor('camera-wide'))
    const result = await runPromise
    expect(save).not.toHaveBeenCalled()
    expect(result.items.every((item) => item.status === 'cancelled')).toBe(true)
    expect(gifQueueRetainedByteOwners(result)).toEqual([])
  })

  it('does not leak object URLs across repeated runs', async () => {
    const { document, plan, state } = queueFixture()
    const createObjectURL = vi.fn(() => 'blob:unexpected')
    const revokeObjectURL = vi.fn()
    vi.stubGlobal('URL', { createObjectURL, revokeObjectURL })
    try {
      for (let run = 0; run < 2; run += 1) {
        const result = await runGifQueue({
          initialState: createGifQueueState(state.items, state.identity),
          getSnapshot: (item) => snapshotForItem(document, plan, item),
          render: async (snapshot) => bytesFor(cameraIdOf(snapshot)),
          save: async (_bytes, filename) => filename,
          signal: new AbortController().signal,
        })
        expect(result.items.every((item) => item.status === 'saved')).toBe(true)
        expect(gifQueueRetainedByteOwners(result)).toEqual([])
      }
      expect(createObjectURL).not.toHaveBeenCalled()
      expect(revokeObjectURL).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
