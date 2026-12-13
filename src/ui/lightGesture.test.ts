import { describe, expect, it } from 'vitest'
import {
  createProject,
  patchProjectPresentation,
  type ProjectPresentation,
  type ProjectPresentationPatch,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import {
  directionalLightPatch,
  resolveLightingControlValues,
  updatePointLightPositionPatch,
} from './lightingControls'
import {
  LightGestureController,
  parseLightGestureNumber,
  type LightGestureToken,
} from './lightGesture'

const BASE_DIRECTION = { x: 0, y: 1, z: 0 }

function basePresentation(
  overrides: Partial<ProjectPresentation> = {},
): ProjectPresentation {
  return {
    directional: {
      color: [255, 255, 255],
      intensity: 1,
      direction: { ...BASE_DIRECTION },
    },
    ambient: { color: [255, 255, 255], intensity: 0.25 },
    ...overrides,
  }
}

function intensityPatch(intensity: number): ProjectPresentationPatch {
  return directionalLightPatch({
    color: [255, 255, 255],
    intensity,
    direction: { ...BASE_DIRECTION },
  })
}

/** Manual rAF queue: one `runFrame` executes everything queued so far. */
class ManualFrames {
  private readonly queue = new Map<object, () => void>()

  readonly request = (callback: () => void): unknown => {
    const handle = {}
    this.queue.set(handle, callback)
    return handle
  }

  readonly cancel = (handle: unknown): void => {
    this.queue.delete(handle as object)
  }

  get pending(): number {
    return this.queue.size
  }

  runFrame(): number {
    const callbacks = [...this.queue.values()]
    this.queue.clear()
    for (const callback of callbacks) callback()
    return callbacks.length
  }
}

function clonePresentation(
  presentation: ProjectPresentation | undefined,
): ProjectPresentation | undefined {
  return presentation === undefined
    ? undefined
    : (JSON.parse(JSON.stringify(presentation)) as ProjectPresentation)
}

function makeRig(presentation: ProjectPresentation = basePresentation()) {
  const session = new EditorSession(createProject({ presentation }))
  const frames = new ManualFrames()
  const previews: Array<ProjectPresentation | undefined> = []
  let publishes = 0
  let commitCalls = 0
  session.subscribe(() => {
    publishes += 1
  })

  const controller = new LightGestureController({
    getState: () => ({
      revision: session.revision,
      generation: session.generation,
      isEditing: session.isEditing,
    }),
    getCommittedPresentation: () => session.committedDocument.presentation,
    onPreview: (next) => previews.push(clonePresentation(next)),
    onCommit: (patch) => {
      commitCalls += 1
      try {
        return session.apply((current) =>
          patchProjectPresentation(current, patch),
        )
          ? 'applied'
          : 'no-op'
      } catch {
        return 'rejected'
      }
    },
    requestFrame: frames.request,
    cancelFrame: frames.cancel,
  })

  return {
    session,
    frames,
    controller,
    previews,
    get publishes() {
      return publishes
    },
    get commitCalls() {
      return commitCalls
    },
    previewIntensities: () =>
      previews.map((p) => p?.directional?.intensity ?? null),
  }
}

describe('LightGestureController (P03)', () => {
  it('60 samples coalesce to ≤1 preview/frame, 0 per-move commits, 1 undo', () => {
    const rig = makeRig()
    const token = rig.controller.begin('dir-intensity')
    expect(token).not.toBeNull()

    let maxPreviewsInFrame = 0
    for (let sample = 0; sample < 60; sample += 1) {
      expect(
        rig.controller.stage(token!, intensityPatch(1 + sample * 0.1)),
      ).toBe(true)
      if (sample % 6 === 5) {
        const before = rig.previews.length
        rig.frames.runFrame()
        maxPreviewsInFrame = Math.max(
          maxPreviewsInFrame,
          rig.previews.length - before,
        )
      }
      // Samples never touch the document mid-gesture.
      expect(rig.session.revision).toBe(0)
      expect(rig.commitCalls).toBe(0)
      expect(rig.publishes).toBe(0)
      expect(rig.session.document.presentation?.directional?.intensity).toBe(1)
    }
    expect(maxPreviewsInFrame).toBeLessThanOrEqual(1)
    expect(rig.frames.pending).toBeLessThanOrEqual(1)

    const result = rig.controller.commit(token!)
    expect(result).toEqual({ outcome: 'committed', applied: true })
    expect(rig.commitCalls).toBe(1)
    expect(rig.publishes).toBe(1)
    expect(rig.session.revision).toBe(1)
    expect(rig.session.document.presentation?.directional?.intensity).toBeCloseTo(6.9)
    // Latest sample was flushed on release.
    expect(rig.previewIntensities().at(-1)).toBeCloseTo(6.9)

    // Exactly one undo item for the whole drag.
    expect(rig.session.canUndo).toBe(true)
    expect(rig.session.undo()).toBe(true)
    expect(rig.session.document.presentation?.directional?.intensity).toBe(1)
    expect(rig.session.canUndo).toBe(false)
    expect(rig.session.undo()).toBe(false)
  })

  it('point position numeric commit: one point, one undo (L02)', () => {
    const rig = makeRig(
      basePresentation({
        pointLights: [
          {
            id: 'point-1', color: [255, 180, 90],
            position: { x: 1, y: 2, z: 3 }, intensity: 2, range: 6,
          },
          {
            id: 'point-2', color: [10, 20, 30],
            position: { x: 4, y: 5, z: 6 }, intensity: 3, range: 9,
          },
        ],
      }),
    )
    const lights = resolveLightingControlValues(
      rig.session.document.presentation,
    ).pointLights
    const token = rig.controller.begin('point-point-2-position-z')!
    // Two staged samples (typing "6" → "60") collapse into one commit.
    rig.controller.stage(
      token,
      updatePointLightPositionPatch(lights, 'point-2', 'z', 6),
    )
    rig.controller.stage(
      token,
      updatePointLightPositionPatch(lights, 'point-2', 'z', 60),
    )
    expect(rig.session.revision).toBe(0)
    expect(rig.controller.commit(token)).toEqual({
      outcome: 'committed',
      applied: true,
    })
    expect(rig.commitCalls).toBe(1)

    const committed = rig.session.document.presentation?.pointLights!
    expect(committed.find((l) => l.id === 'point-2')?.position).toEqual({
      x: 4, y: 5, z: 60,
    })
    expect(committed.find((l) => l.id === 'point-1')).toEqual(lights[0])

    // Exactly one undo step restores the pre-edit position.
    expect(rig.session.canUndo).toBe(true)
    expect(rig.session.undo()).toBe(true)
    expect(
      rig.session.document.presentation?.pointLights?.find(
        (l) => l.id === 'point-2',
      )?.position,
    ).toEqual({ x: 4, y: 5, z: 6 })
    expect(rig.session.canUndo).toBe(false)
  })

  it('cancel restores the committed rig and records nothing', () => {
    const rig = makeRig()
    const token = rig.controller.begin('dir-intensity')!
    rig.controller.stage(token, intensityPatch(2.5))
    rig.frames.runFrame()
    expect(rig.previewIntensities().at(-1)).toBe(2.5)

    expect(rig.controller.cancel(token)).toEqual({
      outcome: 'cancelled',
      applied: false,
    })
    expect(rig.previewIntensities().at(-1)).toBe(1)
    expect(rig.session.revision).toBe(0)
    expect(rig.publishes).toBe(0)
    expect(rig.session.canUndo).toBe(false)
    expect(rig.frames.pending).toBe(0)
    // Queued frame was dropped: running frames previews nothing more.
    rig.frames.runFrame()
    expect(rig.previewIntensities().at(-1)).toBe(1)
  })

  it('returning to the start value commits no history', () => {
    const rig = makeRig()
    const token = rig.controller.begin('dir-intensity')!
    rig.controller.stage(token, intensityPatch(3))
    rig.frames.runFrame()
    rig.controller.stage(token, intensityPatch(1))
    rig.frames.runFrame()

    expect(rig.controller.commit(token)).toEqual({
      outcome: 'no-op',
      applied: false,
    })
    expect(rig.commitCalls).toBe(0)
    expect(rig.session.revision).toBe(0)
    expect(rig.session.canUndo).toBe(false)
    expect(rig.previewIntensities().at(-1)).toBe(1)
  })

  it('release flushes the latest sample even without a frame', () => {
    const rig = makeRig()
    const token = rig.controller.begin('dir-intensity')!
    rig.controller.stage(token, intensityPatch(2))
    rig.controller.stage(token, intensityPatch(2.5))
    rig.controller.stage(token, intensityPatch(2.75))
    expect(rig.previews).toHaveLength(0)

    expect(rig.controller.commit(token).outcome).toBe('committed')
    expect(rig.previewIntensities()).toEqual([2.75])
    expect(rig.frames.pending).toBe(0)
    rig.frames.runFrame()
    expect(rig.previews).toHaveLength(1)
  })

  it('committing with no samples is a no-op', () => {
    const rig = makeRig()
    const token = rig.controller.begin('dir-intensity')!
    expect(rig.controller.commit(token)).toEqual({
      outcome: 'no-op',
      applied: false,
    })
    expect(rig.commitCalls).toBe(0)
    expect(rig.previews).toHaveLength(0)
    expect(rig.session.canUndo).toBe(false)
  })

  it('stale revision aborts and restores the now-committed settings', () => {
    const rig = makeRig()
    const token = rig.controller.begin('dir-intensity')!
    rig.controller.stage(token, intensityPatch(4))
    rig.frames.runFrame()

    // A competing committed edit moves the revision under the gesture.
    rig.session.apply((current) =>
      patchProjectPresentation(current, {
        ambient: { color: [255, 255, 255], intensity: 0.75 },
      }),
    )
    expect(rig.controller.stage(token, intensityPatch(5))).toBe(false)
    expect(rig.controller.isActive()).toBe(false)
    // Restore targets the *current* committed rig, not the stale baseline.
    expect(rig.previews.at(-1)?.ambient?.intensity).toBe(0.75)
    expect(rig.previews.at(-1)?.directional?.intensity).toBe(1)
    expect(rig.controller.commit(token).outcome).toBe('inactive')
    expect(rig.session.document.presentation?.directional?.intensity).toBe(1)
  })

  it('project replacement (generation bump) invalidates the gesture', () => {
    const rig = makeRig()
    const token = rig.controller.begin('dir-intensity')!
    rig.controller.stage(token, intensityPatch(4))
    rig.frames.runFrame()

    rig.session.replaceDocument(
      createProject({ presentation: basePresentation({ directional: {
        color: [10, 20, 30], intensity: 3, direction: { ...BASE_DIRECTION },
      } }) }),
    )
    expect(rig.controller.invalidateIfStale()).toBe(true)
    expect(rig.previewIntensities().at(-1)).toBe(3)
    expect(rig.controller.commit(token).outcome).toBe('inactive')
    expect(rig.session.document.presentation?.directional?.intensity).toBe(3)
  })

  it('rejects begin while session.isEditing and suppresses competing owners', () => {
    const rig = makeRig()
    rig.session.begin()
    expect(rig.controller.begin('dir-intensity')).toBeNull()
    rig.session.cancel()

    const token = rig.controller.begin('dir-intensity')!
    expect(rig.controller.begin('amb-intensity')).toBeNull()
    expect(rig.controller.begin('dir-intensity')).toBe(token)
    // Forged/foreign tokens never stage.
    const forged = { ...token } as LightGestureToken
    expect(rig.controller.stage(forged, intensityPatch(9))).toBe(false)
    expect(rig.frames.pending).toBe(0)
    rig.controller.cancel(token)
  })

  it('a foreign editing transaction mid-gesture aborts as conflict', () => {
    const rig = makeRig()
    const token = rig.controller.begin('dir-intensity')!
    rig.controller.stage(token, intensityPatch(4))
    rig.frames.runFrame()

    rig.session.begin()
    expect(rig.controller.stage(token, intensityPatch(5))).toBe(false)
    expect(rig.controller.isActive()).toBe(false)
    expect(rig.previewIntensities().at(-1)).toBe(1)
    rig.session.cancel()
    expect(rig.controller.commit(token).outcome).toBe('inactive')
    expect(rig.session.canUndo).toBe(false)
  })

  it('dispose (unmount) cancels and restores', () => {
    const rig = makeRig()
    const token = rig.controller.begin('dir-intensity')!
    rig.controller.stage(token, intensityPatch(4))
    rig.frames.runFrame()

    rig.controller.dispose()
    expect(rig.controller.isActive()).toBe(false)
    expect(rig.previewIntensities().at(-1)).toBe(1)
    expect(rig.session.canUndo).toBe(false)
    expect(rig.controller.commit(token).outcome).toBe('inactive')
  })

  it('an invalid commit (zero direction) is rejected and restored', () => {
    const rig = makeRig()
    const token = rig.controller.begin('dir-direction')!
    rig.controller.stage(
      token,
      directionalLightPatch({
        color: [255, 255, 255],
        intensity: 1,
        direction: { x: 0, y: 0, z: 0 },
      }),
    )
    rig.frames.runFrame()

    expect(rig.controller.commit(token)).toEqual({
      outcome: 'rejected',
      applied: false,
    })
    expect(rig.session.revision).toBe(0)
    expect(rig.session.canUndo).toBe(false)
    expect(rig.previews.at(-1)?.directional?.direction).toEqual(BASE_DIRECTION)
  })

  it('baseline snapshots are cloned: later presentation edits do not leak in', () => {
    const presentation = basePresentation()
    const rig = makeRig(presentation)
    const token = rig.controller.begin('dir-intensity')!
    // Mutating the object the session was built from must not move the
    // gesture baseline (the controller cloned at begin).
    presentation.directional!.intensity = 99
    rig.controller.stage(token, intensityPatch(1))
    expect(rig.controller.commit(token).outcome).toBe('no-op')
    expect(rig.session.canUndo).toBe(false)
  })
})

describe('parseLightGestureNumber', () => {
  it('accepts finite numeric text, rejects blank/non-finite', () => {
    expect(parseLightGestureNumber('1.5')).toBe(1.5)
    expect(parseLightGestureNumber('  -2 ')).toBe(-2)
    expect(parseLightGestureNumber('0')).toBe(0)
    expect(parseLightGestureNumber('')).toBeNull()
    expect(parseLightGestureNumber('   ')).toBeNull()
    expect(parseLightGestureNumber('abc')).toBeNull()
    expect(parseLightGestureNumber('1e999')).toBeNull()
    expect(parseLightGestureNumber('Infinity')).toBeNull()
  })
})
