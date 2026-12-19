import { describe, expect, it } from 'vitest'
import {
  editorRendererCreationOptions,
  resolveEditorAntialias,
  shouldRecreateEditorRenderer,
} from './editorRenderer'

/**
 * R13 drift repair (lowpoly-modler-xmg.3.16): the editor toggle writes the
 * presentation record, but WebGLRenderer antialias is a context-creation
 * attribute — it only takes effect when the editor surface creates a fresh
 * renderer. These tests pin the creation-attribute resolution the Viewport
 * effect is keyed on, so toggling AA (or reopening a project whose saved AA
 * differs, in the same session) recreates the renderer with the new value
 * instead of silently keeping the startup/previous project's context, while
 * legacy omitted ≡ explicit true never spuriously recreates.
 */
describe('editor renderer antialias creation attribute', () => {
  it('resolves omitted antialias to the legacy default (true)', () => {
    expect(resolveEditorAntialias(undefined)).toBe(true)
    expect(resolveEditorAntialias(true)).toBe(true)
    expect(resolveEditorAntialias(false)).toBe(false)
    expect(editorRendererCreationOptions(undefined)).toEqual({
      antialias: true,
      alpha: true,
      powerPreference: 'high-performance',
    })
  })

  it('toggling AA changes the effective creation attribute', () => {
    const before = editorRendererCreationOptions(true)
    const after = editorRendererCreationOptions(false)

    expect(before.antialias).toBe(true)
    expect(after.antialias).toBe(false)
    // Only the creation attribute flips; the rest of the legacy
    // construction is unchanged.
    expect(after.alpha).toBe(before.alpha)
    expect(after.powerPreference).toBe(before.powerPreference)
    expect(shouldRecreateEditorRenderer(true, false)).toBe(true)
    expect(shouldRecreateEditorRenderer(false, true)).toBe(true)
  })

  it('reopening a project with a different saved AA (same session) recreates', () => {
    // Previous project saved antialias:false; reopened project saves true.
    expect(shouldRecreateEditorRenderer(false, true)).toBe(true)
    expect(editorRendererCreationOptions(true).antialias).toBe(true)
    // Legacy reopen: omitted field defaults true, so a previous explicit
    // true keeps its context and a previous false gains AA on reopen.
    expect(shouldRecreateEditorRenderer(true, undefined)).toBe(false)
    expect(shouldRecreateEditorRenderer(false, undefined)).toBe(true)
    expect(editorRendererCreationOptions(undefined).antialias).toBe(true)
  })

  it('same-value renders do not recreate the renderer', () => {
    expect(shouldRecreateEditorRenderer(undefined, true)).toBe(false)
    expect(shouldRecreateEditorRenderer(true, true)).toBe(false)
    expect(shouldRecreateEditorRenderer(false, false)).toBe(false)
    expect(shouldRecreateEditorRenderer(undefined, undefined)).toBe(false)
  })
})

import { afterEach, describe as describeFl86, it as itFl86, vi } from 'vitest'
import {
  createIdentityTransform,
  createPart,
  createProject,
  type NamedCameraRecord,
  type ProjectDocument,
} from '../editor/document'
import type { AnimationClip } from '../editor/animationTypes'
import { createBoxMesh } from '../editor/primitives'
import { openGifCaptureSession } from '../export/gifRenderer'
import type { ShotCameraPose } from '../export/shotResolution'
import {
  OUTPUT_MONITOR_MAX_HZ,
  OUTPUT_MONITOR_MAX_LONG_SIDE,
  OutputMonitorController,
  buildCameraHelperFrustum,
  buildOutputMonitorCapture,
  cameraTargetEditBlock,
  outputMonitorGate,
  outputMonitorKey,
  translateCameraTargetDrag,
  type OutputMonitorRequest,
  type OutputMonitorSession,
} from './editorRenderer'

function monitorFixture(): {
  document: ProjectDocument
  clip: AnimationClip
  cameras: NamedCameraRecord[]
} {
  const part = createPart({
    id: 'part-box',
    name: 'Box',
    transform: {
      ...createIdentityTransform(),
      position: { x: 0, y: 0.5, z: 0 },
    },
    mesh: createBoxMesh({ idPrefix: 'part-box' }),
  })
  const clip: AnimationClip = {
    id: 'clip-idle',
    name: 'Idle',
    endFrame: 24,
    loop: true,
    tracks: [],
  }
  const cameras: NamedCameraRecord[] = [
    {
      id: 'camera-out',
      name: 'Dock',
      position: { x: 6, y: 4, z: 8 },
      target: { x: 0, y: 0.5, z: 0 },
      projection: 'perspective',
      fovDegrees: 45,
    },
    {
      id: 'camera-locked',
      name: 'Locked',
      position: { x: -5, y: 3, z: 6 },
      target: { x: 0, y: 0.5, z: 0 },
      projection: 'perspective',
      fovDegrees: 50,
      locked: true,
    },
  ]
  return {
    document: createProject({
      name: 'Monitor fixture',
      parts: [part],
      clips: [clip],
      cameras,
    }),
    clip,
    cameras,
  }
}

const frozenViewport: ShotCameraPose = {
  position: { x: 10, y: 6, z: -4 },
  target: { x: 1, y: 0.5, z: 0 },
  up: { x: 0, y: 1, z: 0 },
  projection: 'perspective',
  fovDegrees: 55,
}

function captureFor(
  fixture: ReturnType<typeof monitorFixture>,
  overrides: Partial<Parameters<typeof buildOutputMonitorCapture>[0]> = {},
) {
  return buildOutputMonitorCapture({
    document: fixture.document,
    activeClip: fixture.clip,
    hiddenPartIds: new Set(),
    outputCameraId: 'camera-out',
    viewportPose: frozenViewport,
    gate: { width: 960, height: 540 },
    revision: 3,
    generation: 1,
    playhead: { clipId: fixture.clip.id, frame: 5 },
    ditheredLighting: true,
    ...overrides,
  })
}

class CleanMonitorRenderer {
  readonly sizes: Array<[number, number, boolean | undefined]> = []
  readonly names = new Set<string>()
  disposed = 0
  setPixelRatio(): void {}
  setSize(width: number, height: number, updateStyle?: boolean): void {
    this.sizes.push([width, height, updateStyle])
  }
  setClearColor(): void {}
  setRenderTarget(): void {}
  clear(): void {}
  render(scene: import('three').Scene, _camera: import('three').Camera): void {
    scene.traverse((object) => {
      this.names.add(object.name)
      const partId = (object as { userData?: { partId?: unknown } }).userData
        ?.partId
      if (typeof partId === 'string') this.names.add(partId)
    })
  }
  readRenderTargetPixels(
    _target: unknown,
    _x: number,
    _y: number,
    width: number,
    height: number,
    buffer: Uint8Array,
  ): void {
    for (let offset = 0; offset < width * height * 4; offset += 4) {
      buffer[offset] = 90
      buffer[offset + 1] = 140
      buffer[offset + 2] = 190
      buffer[offset + 3] = 255
    }
  }
  dispose(): void {
    this.disposed += 1
  }
  forceContextLoss(): void {}
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describeFl86('FL8.6 camera helpers and output monitor', () => {
  itFl86('builds independent frusta, aim lines and target geometry per saved camera', () => {
    const fixture = monitorFixture()
    const dock = buildCameraHelperFrustum(fixture.cameras[0]!, 16 / 9)
    const locked = buildCameraHelperFrustum(fixture.cameras[1]!, 16 / 9)
    expect(dock).not.toBeNull()
    expect(locked).not.toBeNull()
    expect(dock!.cameraId).toBe('camera-out')
    expect(locked!.cameraId).toBe('camera-locked')
    expect(dock!.target).toEqual({ x: 0, y: 0.5, z: 0 })
    // 4 near + 4 far + 4 sides = 12 segments = 72 coordinates.
    expect(dock!.segments).toHaveLength(72)
    expect(dock!.aimLine).toHaveLength(6)
    expect(dock!.segments).not.toEqual(locked!.segments)
    // Degenerate saved poses never emit NaN helper geometry.
    expect(
      buildCameraHelperFrustum({
        id: 'bad',
        name: 'Bad',
        position: { x: 0, y: 0, z: 0 },
        target: { x: 0, y: 0, z: 0 },
      }),
    ).toBeNull()
  })

  itFl86('gates target handle edits on camera mode, locks and stale revisions', () => {
    const fixture = monitorFixture()
    const record = fixture.cameras[0]!
    expect(
      cameraTargetEditBlock({
        cameraMode: false,
        helpersVisible: true,
        record,
        sessionIsEditing: false,
        baselineRevision: 4,
        currentRevision: 4,
        baselineGeneration: 1,
        currentGeneration: 1,
      }),
    ).toBe('camera-mode-off')
    expect(
      cameraTargetEditBlock({
        cameraMode: true,
        helpersVisible: false,
        record,
        sessionIsEditing: false,
        baselineRevision: 4,
        currentRevision: 4,
        baselineGeneration: 1,
        currentGeneration: 1,
      }),
    ).toBe('helpers-hidden')
    expect(
      cameraTargetEditBlock({
        cameraMode: true,
        helpersVisible: true,
        record: fixture.cameras[1],
        sessionIsEditing: false,
        baselineRevision: 4,
        currentRevision: 4,
        baselineGeneration: 1,
        currentGeneration: 1,
      }),
    ).toBe('camera-locked')
    expect(
      cameraTargetEditBlock({
        cameraMode: true,
        helpersVisible: true,
        record,
        sessionIsEditing: false,
        baselineRevision: 4,
        currentRevision: 5,
        baselineGeneration: 1,
        currentGeneration: 1,
      }),
    ).toBe('stale-revision')
    expect(
      cameraTargetEditBlock({
        cameraMode: true,
        helpersVisible: true,
        record,
        sessionIsEditing: false,
        baselineRevision: 4,
        currentRevision: 4,
        baselineGeneration: 1,
        currentGeneration: 2,
      }),
    ).toBe('stale-revision')
    expect(
      cameraTargetEditBlock({
        cameraMode: true,
        helpersVisible: true,
        record,
        sessionIsEditing: false,
        baselineRevision: 4,
        currentRevision: 4,
        baselineGeneration: 1,
        currentGeneration: 1,
      }),
    ).toBeNull()
  })

  itFl86('translates target drags in screen space for perspective and ortho', () => {
    const original = { x: 0, y: 1, z: 0 }
    const view = {
      cameraPosition: { x: 0, y: 1, z: 10 },
      target: original,
      right: { x: 1, y: 0, z: 0 },
      up: { x: 0, y: 1, z: 0 },
      viewportHeight: 500,
      projection: 'perspective' as const,
      fovDegrees: 45,
    }
    const moved = translateCameraTargetDrag(original, 50, -25, view)
    expect(moved).not.toBeNull()
    expect(moved!.x).toBeGreaterThan(0)
    expect(moved!.y).toBeGreaterThan(1)
    expect(moved!.z).toBeCloseTo(0)
    const ortho = translateCameraTargetDrag(original, 50, 0, {
      ...view,
      projection: 'orthographic',
      orthoHeight: 10,
    })
    expect(ortho!.x).toBeCloseTo(1)
    // Invalid camera/view inputs reject without moving the target.
    expect(
      translateCameraTargetDrag(original, 10, 10, {
        ...view,
        viewportHeight: 0,
      }),
    ).toBeNull()
  })

  itFl86('caps monitor resolution proportionally to a 384px long side', () => {
    expect(outputMonitorGate({ width: 960, height: 540 })).toEqual({
      width: 384,
      height: 216,
    })
    expect(outputMonitorGate({ width: 540, height: 960 })).toEqual({
      width: 216,
      height: 384,
    })
    expect(outputMonitorGate({ width: 256, height: 256 })).toEqual({
      width: 256,
      height: 256,
    })
    expect(
      Math.max(...Object.values(outputMonitorGate({ width: 1024, height: 768 }))),
    ).toBeLessThanOrEqual(OUTPUT_MONITOR_MAX_LONG_SIDE)
  })

  itFl86('keys the monitor by output camera, gate, revision and playhead only', () => {
    const fixture = monitorFixture()
    const base = captureFor(fixture)
    expect(base.ok).toBe(true)
    if (!base.ok) return
    const capture = base.capture
    expect(capture.source).toEqual({ kind: 'camera', cameraId: 'camera-out' })
    expect(capture.outputGate).toEqual({ width: 960, height: 540 })
    expect(capture.renderGate).toEqual({ width: 384, height: 216 })
    expect(capture.snapshot.plan.width).toBe(384)
    expect(capture.snapshot.plan.height).toBe(216)
    expect(capture.frame).toBe(5)

    // Independent editor viewport orbit never changes a saved output shot.
    const movedViewport = captureFor(fixture, {
      viewportPose: {
        ...frozenViewport,
        position: { x: -12, y: 9, z: 14 },
      },
    })
    expect(movedViewport.ok).toBe(true)
    if (!movedViewport.ok) return
    expect(movedViewport.capture.key).toBe(capture.key)
    expect(movedViewport.capture.contextKey).toBe(capture.contextKey)

    const otherCamera = captureFor(fixture, { outputCameraId: 'camera-locked' })
    expect(otherCamera.ok).toBe(true)
    if (otherCamera.ok) {
      expect(otherCamera.capture.key).not.toBe(capture.key)
      expect(otherCamera.capture.source).toEqual({
        kind: 'camera',
        cameraId: 'camera-locked',
      })
    }
    const otherGate = captureFor(fixture, { gate: { width: 512, height: 512 } })
    expect(otherGate.ok).toBe(true)
    if (otherGate.ok) expect(otherGate.capture.key).not.toBe(capture.key)
    const otherRevision = captureFor(fixture, { revision: 4 })
    expect(otherRevision.ok).toBe(true)
    if (otherRevision.ok) {
      expect(otherRevision.capture.key).not.toBe(capture.key)
      expect(otherRevision.capture.contextKey).not.toBe(capture.contextKey)
    }
    const otherPlayhead = captureFor(fixture, {
      playhead: { clipId: fixture.clip.id, frame: 6 },
    })
    expect(otherPlayhead.ok).toBe(true)
    if (otherPlayhead.ok) {
      expect(otherPlayhead.capture.key).not.toBe(capture.key)
      // Same frozen context reuses the private capture session across scrubs.
      expect(otherPlayhead.capture.contextKey).toBe(capture.contextKey)
      expect(otherPlayhead.capture.frame).toBe(6)
    }
    const currentView = captureFor(fixture, { outputCameraId: null })
    expect(currentView.ok).toBe(true)
    if (currentView.ok) {
      expect(currentView.capture.source.kind).toBe('viewport')
      expect(
        outputMonitorKey({
          source: currentView.capture.source,
          viewportPose: frozenViewport,
          gate: { width: 960, height: 540 },
          revision: 3,
          generation: 1,
          playhead: { clipId: fixture.clip.id, frame: 5 },
        }),
      ).toBe(currentView.capture.key)
    }
    const missingCamera = captureFor(fixture, {
      outputCameraId: 'camera-gone',
    })
    expect(missingCamera.ok).toBe(false)
    const noView = captureFor(fixture, {
      outputCameraId: null,
      viewportPose: null,
    })
    expect(noView.ok).toBe(false)
  })

  itFl86('renders monitor frames clean through the private capture session', async () => {
    vi.stubGlobal('document', {
      createElement: (tag: string) => {
        if (tag !== 'canvas') throw new Error(`unexpected element "${tag}"`)
        return {}
      },
    })
    const fixture = monitorFixture()
    const built = captureFor(fixture)
    expect(built.ok).toBe(true)
    if (!built.ok) return
    // Hidden parts and clean isolated scene only: no helper/overlay names.
    expect(built.capture.snapshot.hiddenPartIds.size).toBe(0)
    const renderer = new CleanMonitorRenderer()
    const session = await openGifCaptureSession(built.capture.snapshot, {
      rendererFactory: () =>
        renderer as unknown as import('three').WebGLRenderer,
    })
    try {
      const rgba = await session.captureFrame(built.capture.frame)
      expect(rgba.length).toBe(384 * 216 * 4)
      expect(renderer.sizes).toEqual([[384, 216, false]])
      expect(renderer.names.has('part-box')).toBe(true)
      for (const forbidden of [
        'CameraHelperLayer',
        'SelectionOutline',
        'GridHelper',
        'ShapeOverlay',
        'TransformProxy',
      ]) {
        expect(renderer.names.has(forbidden)).toBe(false)
      }
    } finally {
      session.dispose()
    }
    expect(renderer.disposed).toBe(1)
  })

  itFl86('coalesces pending requests, caps 12Hz and keeps one active render', async () => {
    let nowMs = 0
    let nextTimer = 1
    const timers = new Map<number, { at: number; callback: () => void }>()
    const advance = async (ms: number): Promise<void> => {
      nowMs += ms
      for (const [id, timer] of [...timers.entries()].sort(
        (a, b) => a[1].at - b[1].at,
      )) {
        if (timer.at <= nowMs) {
          timers.delete(id)
          timer.callback()
        }
      }
      for (let index = 0; index < 80; index += 1) {
        await Promise.resolve()
      }
    }
    const published: number[] = []
    const frames: number[] = []
    let activeCaptures = 0
    let peakActive = 0
    let sessionOpens = 0
    let sessionDisposals = 0
    const releaseRef: { current: (() => void) | null } = { current: null }
    const openSession = async (
      request: OutputMonitorRequest<{ label: string }>,
    ): Promise<OutputMonitorSession> => {
      sessionOpens += 1
      return {
        captureFrame: async (frame: number) => {
          activeCaptures += 1
          peakActive = Math.max(peakActive, activeCaptures)
          frames.push(frame)
          if (request.context.label === 'blocking' && frame === 4) {
            await new Promise<void>((resolve) => {
              releaseRef.current = resolve
            })
          }
          activeCaptures -= 1
          return new Uint8Array(4)
        },
        dispose: () => {
          sessionDisposals += 1
        },
      }
    }
    const controller = new OutputMonitorController<{ label: string }>({
      openSession,
      onPreview: (preview) => published.push(preview.request.frame),
      now: () => nowMs,
      setTimer: (callback, delay) => {
        const id = nextTimer++
        timers.set(id, { at: nowMs + delay, callback })
        return id
      },
      clearTimer: (handle) => {
        timers.delete(handle as number)
      },
    })
    const request = (
      key: string,
      frame: number,
      contextKey = 'ctx-a',
      label = 'normal',
    ): OutputMonitorRequest<{ label: string }> => ({
      key,
      contextKey,
      context: { label },
      frame,
      width: 48,
      height: 32,
      revision: 1,
      generation: 1,
    })
    controller.request(request('f0', 0))
    await advance(0)
    expect(published).toEqual([0])
    expect(controller.stats.starts).toBe(1)
    // Rapid scrub while idle coalesces to the latest pending frame.
    controller.request(request('f1', 1))
    controller.request(request('f2', 2))
    controller.request(request('f3', 3))
    await advance(0)
    expect(controller.stats.starts).toBe(1)
    expect(controller.stats.pending).toBe(true)
    expect(controller.stats.coalesced).toBeGreaterThanOrEqual(2)
    // 12Hz minimum interval: not started until ~83.4ms later.
    expect(1000 / OUTPUT_MONITOR_MAX_HZ).toBeGreaterThan(80)
    await advance(84)
    expect(controller.stats.starts).toBe(2)
    expect(frames).toEqual([0, 3])
    expect(published).toEqual([0, 3])
    expect(controller.stats.sessionsOpened).toBe(1)
    // One active capture max while a second request is queued.
    controller.request(request('slow', 4, 'ctx-b', 'blocking'))
    await advance(84)
    expect(controller.stats.active).toBe(true)
    controller.request(request('latest-a', 5, 'ctx-b', 'normal'))
    controller.request(request('latest-b', 6, 'ctx-b', 'normal'))
    expect(peakActive).toBe(1)
    expect(controller.stats.pending).toBe(true)
    releaseRef.current?.()
    await advance(84)
    expect(peakActive).toBe(1)
    expect(frames).toContain(6)
    expect(frames).not.toContain(5)
    expect(controller.stats.active).toBe(false)
    controller.dispose()
    expect(sessionDisposals).toBe(sessionOpens)
    expect(controller.stats.visible).toBe(true)
  })

  itFl86('suspends hidden work, skips stale revisions and releases sessions', async () => {
    let nowMs = 0
    const timers = new Map<number, () => void>()
    const advance = async (ms: number): Promise<void> => {
      nowMs += ms
      for (const [id, callback] of [...timers.entries()]) {
        timers.delete(id)
        callback()
      }
      for (let index = 0; index < 80; index += 1) {
        await Promise.resolve()
      }
    }
    let sessionOpens = 0
    let sessionDisposals = 0
    const resolveOldRef: { current: ((pixels: Uint8Array) => void) | null } = {
      current: null,
    }
    const published: Array<{ key: string; revision: number }> = []
    const errors: string[] = []
    const controller = new OutputMonitorController<{ rev: number }>({
      openSession: async (request) => {
        sessionOpens += 1
        return {
          captureFrame: async () => {
            if (request.context.rev === 1) {
              return await new Promise<Uint8Array>((resolve) => {
                resolveOldRef.current = resolve
              })
            }
            return new Uint8Array(4)
          },
          dispose: () => {
            sessionDisposals += 1
          },
        }
      },
      onPreview: (preview) =>
        published.push({
          key: preview.request.key,
          revision: preview.request.revision,
        }),
      onError: (error) => errors.push(String(error)),
      now: () => nowMs,
      setTimer: (callback) => {
        const id = timers.size + 1
        timers.set(id, callback)
        return id
      },
      clearTimer: (handle) => {
        timers.delete(handle as number)
      },
      maxHz: 12,
    })
    const makeRequest = (
      key: string,
      revision: number,
      contextKey = `rev-${revision}`,
    ): OutputMonitorRequest<{ rev: number }> => ({
      key,
      contextKey,
      context: { rev: revision },
      frame: 0,
      width: 32,
      height: 32,
      revision,
      generation: 1,
    })
    // Hidden request does no work.
    controller.setVisible(false)
    controller.request(makeRequest('hidden', 1))
    await advance(100)
    expect(sessionOpens).toBe(0)
    expect(controller.stats.skippedHidden).toBeGreaterThanOrEqual(1)
    expect(controller.stats.active).toBe(false)
    // Visible resumes with the latest desired request, then stale rev 1 is
    // discarded when rev 2 arrives while its capture is pending.
    controller.setVisible(true)
    await advance(100)
    expect(sessionOpens).toBe(1)
    controller.request(makeRequest('rev2', 2, 'rev-2'))
    resolveOldRef.current?.(new Uint8Array(4))
    await advance(100)
    expect(published.map((entry) => entry.key)).toEqual(['rev2'])
    expect(controller.stats.staleDiscarded).toBeGreaterThanOrEqual(1)
    expect(sessionDisposals).toBe(1)
    // Reset releases the current session and ignores late pixels.
    controller.request(makeRequest('rev3', 3, 'rev-3'))
    await advance(100)
    expect(published.map((entry) => entry.key)).toEqual(['rev2', 'rev3'])
    controller.reset()
    expect(controller.stats.active).toBe(false)
    expect(sessionDisposals).toBe(sessionOpens)
    controller.dispose()
    expect(controller.stats.sessionsDisposed).toBe(sessionOpens)
    expect(errors).toEqual([])
  })
})
