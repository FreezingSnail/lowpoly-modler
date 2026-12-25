// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type ProjectDocument,
} from '../editor/document'
import { createLamp, setLightPropertyKey } from '../editor/lampAuthoring'
import { createPrimitivePart } from '../editor/primitives'
import { EditorSession } from '../editor/session'
import { createLiveEditorApi } from '../scripting/liveEditorApi'
import {
  normalizeTurntableSettings,
  shotAngleDegrees,
  spriteSheetLayout,
} from '../export/turntableLayout'
import type {
  TurntableCaptureSnapshot,
  TurntableRenderResult,
} from '../export/turntableRenderer'
import { DocumentScene } from '../viewport/sceneObjects'
import { documentTypedLights } from '../editor/typedLights'
import type { TurntableRenderOptions } from '../export/turntableRenderer'
import { createPartViewState } from '../editor/editability'
import TurntableDialog, {
  turntableLightSample,
  type TurntableDialogSnapshot,
} from './TurntableDialog'
import { AnimationWorkspaceController } from './animationWorkspace'
import {
  LatestTurntableRequest,
  TURNTABLE_SHOT_PRESETS,
  clampTurntableFrame,
  describeTurntableCaptureError,
  formatTurntableAngle,
  isTurntableShotPreset,
  nextTurntableFrame,
  planTurntableForm,
  turntableEmptyReason,
  turntableFrameLabel,
  turntableSettingsKey,
  turntableSheetSummary,
} from './turntableDialogModel'

function documentWithParts(count: number) {
  return createProject({
    name: 'Turntable test',
    parts: Array.from({ length: count }, (_, index) =>
      createPrimitivePart({ id: `part-${index}`, name: `Box ${index}`, kind: 'box' }),
    ),
  })
}

function renderDialog(overrides: { parts?: number; hidden?: string[] } = {}) {
  const document = documentWithParts(overrides.parts ?? 1)
  const markup = renderToStaticMarkup(
    createElement(TurntableDialog, {
      snapshot: {
        document,
        generation: 0,
        openId: 0,
        hiddenPartIds: new Set(overrides.hidden ?? []),
        headingDegrees: 35,
        tiltDegrees: -24.5,
        ditheredLighting: true,
      },
      projectName: document.name,
      onClose: vi.fn(),
      onStatus: vi.fn(),
      savePng: vi.fn(async () => 'turntable-sprites.png'),
    }),
  )
  return { markup, document }
}

describe('turntable dialog helpers', () => {
  it('explains empty and all-hidden models separately', () => {
    const document = documentWithParts(2)
    expect(turntableEmptyReason(document, new Set())).toBeNull()
    expect(
      turntableEmptyReason(document, new Set(['part-0', 'part-1'])),
    ).toContain('All parts are hidden')
    expect(turntableEmptyReason(documentWithParts(0), new Set())).toContain(
      'no parts',
    )
  })

  it('plans valid sheets and surfaces planner validation messages', () => {
    const valid = planTurntableForm({ shotCount: 8 })
    expect('layout' in valid).toBe(true)
    if ('layout' in valid) {
      expect(turntableSheetSummary(valid.layout)).toBe(
        '256 × 128 px · 8 frames · 4 columns · 2 rows',
      )
    }

    const invalid = planTurntableForm({ shotCount: 1 })
    expect('error' in invalid).toBe(true)
    if ('error' in invalid) {
      expect(invalid.error).toContain('shotCount')
    }
  })

  it('keys settings and labels frame angles from the relative start', () => {
    const key = turntableSettingsKey({
      shotCount: 8,
      cellWidth: 64,
      cellHeight: 64,
      columns: 4,
      gap: 0,
      startAngleDegrees: 45,
    })
    expect(key).toBe('8|64|64|4|0|45')
    expect(turntableFrameLabel(8, 45, 2)).toBe(
      'Frame 3 of 8 · 135° from view',
    )
    expect(formatTurntableAngle(22.25)).toBe('22.3°')
    expect(formatTurntableAngle(90)).toBe('90°')
    expect(clampTurntableFrame(20, 8)).toBe(7)
    expect(clampTurntableFrame(-2, 8)).toBe(0)
    expect(clampTurntableFrame(3, 0)).toBe(0)
    expect(nextTurntableFrame(2, 3)).toBe(0)
    expect(nextTurntableFrame(0, 3)).toBe(1)
    expect(nextTurntableFrame(4, 0)).toBe(0)
    expect(isTurntableShotPreset(8)).toBe(true)
    expect(isTurntableShotPreset(12)).toBe(false)
    expect(TURNTABLE_SHOT_PRESETS).toEqual([4, 8, 16])
  })

  it('ignores obsolete capture tokens and aborted failures', () => {
    const requests = new LatestTurntableRequest()
    const first = requests.begin()
    const second = requests.begin()
    expect(requests.isCurrent(first)).toBe(false)
    expect(requests.isCurrent(second)).toBe(true)
    requests.invalidate()
    expect(requests.isCurrent(second)).toBe(false)

    const abort = new Error('cancelled')
    abort.name = 'AbortError'
    expect(describeTurntableCaptureError(abort)).toBeNull()
    expect(
      describeTurntableCaptureError(
        new Error('Cannot render a turntable without visible parts.'),
      ),
    ).toContain('no visible parts')
    expect(describeTurntableCaptureError(new Error('GPU lost'))).toBe('GPU lost')
  })
})

describe('turntable dialog markup', () => {
  it('offers every settings control with planner dimensions', () => {
    const { markup } = renderDialog()

    expect(markup).toContain('data-turntable-dialog')
    expect(markup).toContain('Export Sprite Sheet')
    expect(markup).toContain('data-turntable-start-angle')
    expect(markup).toContain('data-turntable-tilt')
    expect(markup).toContain('data-turntable-cell-width')
    expect(markup).toContain('data-turntable-cell-height')
    expect(markup).toContain('data-turntable-columns')
    expect(markup).toContain('data-turntable-gap')
    expect(markup).toContain('data-turntable-shot-count')
    expect(markup).toContain('data-turntable-scrubber')
    expect(markup).toContain('data-turntable-play')
    expect(markup).toContain('data-turntable-preview-frame')
    expect(markup).toContain('256 × 128 px · 8 frames · 4 columns · 2 rows')
    expect(markup).toContain('Relative to the current view')
    for (const preset of TURNTABLE_SHOT_PRESETS) {
      expect(markup).toContain(`data-turntable-preset="${preset}"`)
    }
    expect(markup).toContain('data-turntable-export')
    expect(markup).toContain('disabled')
  })

  it('shows a usable all-hidden reason and keeps export disabled', () => {
    const { markup } = renderDialog({ parts: 2, hidden: ['part-0', 'part-1'] })
    expect(markup).toContain('All parts are hidden')
    expect(markup).toContain('data-turntable-empty')
    expect(markup).toContain('data-turntable-state="empty"')
    const exportTag =
      markup.match(/<button[^>]*data-turntable-export[^>]*>/)?.[0] ?? ''
    expect(exportTag).toContain('disabled')
  })
})

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true

// jsdom does not implement HTMLDialogElement.close; the dialog calls it on unmount.
if (typeof HTMLDialogElement !== 'undefined') {
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
    this.removeAttribute('open')
  }
}

const IDENTITY = { x: 0, y: 0, z: 0, w: 1 }

function keyedLampBaseDocument(): ProjectDocument {
  const pod = createGroup({
    id: 'grp-pod',
    name: 'Pod',
    parentGroupId: null,
    transform: {
      ...createIdentityTransform(),
      position: { x: 1, y: 2, z: 3 },
    },
  })
  const hull = createPart({
    id: 'part-hull',
    name: 'Hull',
    parentGroupId: 'grp-pod',
    transform: { ...createIdentityTransform() },
  })
  return createProject({
    groups: [pod],
    parts: [hull],
    clips: [
      {
        id: 'clip-chase',
        name: 'Chase',
        endFrame: 24,
        loop: false,
        tracks: [
          {
            nodeId: 'grp-pod',
            keys: [
              { frame: 0, position: { x: 1, y: 2, z: 3 }, rotation: IDENTITY },
              { frame: 24, position: { x: 11, y: 2, z: 3 }, rotation: IDENTITY },
            ],
          },
        ],
      },
    ],
  })
}

function keyedLampDocument(): ProjectDocument {
  const created = createLamp(keyedLampBaseDocument(), {
    lampId: 'lamp-search',
    kind: 'point',
    intensity: 2,
  })
  return setLightPropertyKey(created, 'clip-chase', 'lamp-search', 'intensity', 12, 9)
}

function fakeRenderFrames() {
  return vi.fn(
    async (capture: TurntableCaptureSnapshot): Promise<TurntableRenderResult> => {
      const settings = normalizeTurntableSettings(capture.settings)
      const layout = spriteSheetLayout(settings)
      const anglesDegrees = Array.from({ length: layout.shotCount }, (_, index) =>
        shotAngleDegrees(settings, index),
      )
      return {
        frames: anglesDegrees.map((angleDegrees, frameIndex) => ({
          frameIndex,
          angleDegrees,
          relativeAngleDegrees: frameIndex * (360 / layout.shotCount),
          width: layout.cellWidth,
          height: layout.cellHeight,
          rgba: new Uint8Array(layout.cellWidth * layout.cellHeight * 4),
        })),
        rasterProjection: 'orthographic',
        viewMatrix: [],
        projectionMatrix: [],
        antialias: true,
        outline: false,
        glow: { requested: false, applied: false },
        framing: {} as TurntableRenderResult['framing'],
        settings,
        anglesDegrees,
      }
    },
  )
}

function mountDialog(
  snapshot: TurntableDialogSnapshot,
  renderFrames: (
    capture: TurntableCaptureSnapshot,
    options?: TurntableRenderOptions,
  ) => Promise<TurntableRenderResult>,
): () => void {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  act(() => {
    root.render(
      createElement(TurntableDialog, {
        snapshot,
        projectName: snapshot.document.name,
        onClose: vi.fn(),
        onStatus: vi.fn(),
        savePng: vi.fn(async () => 'turntable-sprites.png'),
        renderFrames,
      }),
    )
  })
  return () => {
    act(() => root.unmount())
    container.remove()
  }
}

function dialogSnapshot(
  document: ProjectDocument,
  overrides: Partial<TurntableDialogSnapshot> = {},
): TurntableDialogSnapshot {
  return {
    document,
    generation: 0,
    openId: 1,
    hiddenPartIds: new Set(),
    headingDegrees: 35,
    tiltDegrees: -20,
    ditheredLighting: true,
    ...overrides,
  }
}

describe('turntable lightSample snapshot seam (R04)', () => {
  it('freezes active clip+frame from the workspace and hands it to the renderer', async () => {
    const document = keyedLampDocument()
    const workspace = new AnimationWorkspaceController()
    workspace.syncDocument(document, 0)
    workspace.setActive(true)
    workspace.setFrame(12)
    const live = workspace.getSnapshot()
    const lightSample = turntableLightSample(document, live)
    expect(lightSample).toEqual({ clip: document.clips[0], frame: 12 })
    expect(lightSample?.clip?.id).toBe(live.activeClipId)
    expect(lightSample?.frame).toBe(live.frame)

    const renderFrames = fakeRenderFrames()
    const unmount = mountDialog(
      dialogSnapshot(document, {
        poseOverrides: new Map(live.poseOverrides),
        lightSample,
      }),
      renderFrames,
    )
    try {
      expect(renderFrames).toHaveBeenCalledTimes(1)
      const capture = renderFrames.mock.calls[0]![0]
      expect(capture.lightSample).toEqual(lightSample)
      expect(capture.lightSample).toEqual({
        clip: document.clips.find((candidate) => candidate.id === live.activeClipId),
        frame: live.frame,
      })
      // The captured sample drives typed-lamp lane evaluation at frame 12,
      // while pose-only (legacy) capture keeps the authored intensity.
      const scene = new DocumentScene()
      scene.sync(capture.document, capture.poseOverrides, capture.lightSample)
      expect(scene.evaluatedLightRig()!.lights[0]!.effectiveIntensity).toBe(9)
      scene.applyPose(capture.document, capture.poseOverrides)
      expect(scene.evaluatedLightRig()!.lights[0]!.effectiveIntensity).toBe(2)
      scene.dispose()
    } finally {
      unmount()
    }
  })

  it('omits lightSample outside an active clip, keeping legacy evaluation', () => {
    const document = keyedLampDocument()
    const workspace = new AnimationWorkspaceController()
    workspace.syncDocument(document, 0)
    expect(turntableLightSample(document, workspace.getSnapshot())).toBeUndefined()
    workspace.setActive(true)
    workspace.setActiveClip(null)
    expect(turntableLightSample(document, workspace.getSnapshot())).toBeUndefined()

    const renderFrames = fakeRenderFrames()
    const unmount = mountDialog(
      dialogSnapshot(document, {
        lightSample: turntableLightSample(document, workspace.getSnapshot()),
      }),
      renderFrames,
    )
    try {
      expect(renderFrames).toHaveBeenCalledTimes(1)
      expect(renderFrames.mock.calls[0]![0].lightSample).toBeUndefined()
      const legacy = new DocumentScene()
      legacy.sync(documentWithParts(1))
      expect(legacy.evaluatedLightRig()).toBeNull()
      legacy.dispose()
    } finally {
      unmount()
    }
  })

  it('captures without touching editor history or committed revision (one undo)', () => {
    const base = keyedLampBaseDocument()
    const session = new EditorSession(base)
    const api = createLiveEditorApi({
      session,
      getPartViewState: () => createPartViewState({}),
    })
    const applied = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'create-lamp',
          lampId: 'lamp-search',
          kind: 'point',
          intensity: 2,
        },
        {
          type: 'set-property-key',
          clipId: 'clip-chase',
          targetKind: 'light',
          targetId: 'lamp-search',
          property: 'intensity',
          frame: 12,
          value: 9,
        },
      ],
    })
    expect(applied.ok).toBe(true)
    const committed = session.document
    const revision = session.revision
    const workspace = new AnimationWorkspaceController()
    workspace.syncDocument(committed, revision)
    workspace.setActive(true)
    workspace.setFrame(12)
    const lightSample = turntableLightSample(committed, workspace.getSnapshot())
    expect(lightSample).toEqual({ clip: committed.clips[0], frame: 12 })

    const renderFrames = fakeRenderFrames()
    const unmount = mountDialog(
      dialogSnapshot(committed, {
        poseOverrides: new Map(workspace.getSnapshot().poseOverrides),
        lightSample,
      }),
      renderFrames,
    )
    try {
      expect(renderFrames.mock.calls[0]![0].lightSample).toEqual(lightSample)
      expect(session.document).toBe(committed)
      expect(session.revision).toBe(revision)
    } finally {
      unmount()
    }
    expect(session.undo()).toBe(true)
    expect(documentTypedLights(session.document)).toHaveLength(0)
    expect(session.document.clips[0]?.propertyTracks ?? []).toHaveLength(0)
    expect(session.redo()).toBe(true)
    expect(documentTypedLights(session.document)).toHaveLength(1)
  })
})
