import { describe, expect, it } from 'vitest'
import { createProject, type ProjectDocument } from '../editor/document'
import type { AnimationClip } from '../editor/animationTypes'
import { createPrimitivePart } from '../editor/primitives'
import {
  DEFAULT_GIF_ALPHA_POLICY,
  DEFAULT_GIF_DIRECTION,
  DEFAULT_GIF_EXPORT_SIZE,
  DEFAULT_GIF_FRAME_STEP,
  DEFAULT_GIF_PALETTE_BUDGET,
  DEFAULT_GIF_SPEED,
  gifFpsForFrameStep,
  planGifExport,
} from '../export/gifPlan'
import {
  initialGifSourceValue,
  resolveGifSourceSelection,
} from './gifDialogModel'
import { resolveExportSummary, type ExportSummaryInput } from './exportSummary'

function clip(overrides: Partial<AnimationClip> = {}): AnimationClip {
  return {
    id: 'clip-walk',
    name: 'Walk Cycle',
    endFrame: 24,
    loop: true,
    tracks: [
      {
        nodeId: 'part-box',
        keys: [
          {
            frame: 0,
            position: { x: 0, y: 0, z: 0 },
            rotation: { x: 0, y: 0, z: 0, w: 1 },
          },
          {
            frame: 24,
            position: { x: 2, y: 0, z: 0 },
            rotation: { x: 0, y: 0, z: 0, w: 1 },
          },
        ],
      },
    ],
    ...overrides,
  }
}

const camera = {
  id: 'cam-hero',
  name: 'Hero',
  position: { x: 4, y: 2, z: 6 },
  target: { x: 0, y: 0, z: 0 },
}

function documentWith(overrides: {
  clips?: AnimationClip[]
  cameras?: ProjectDocument['cameras']
  presentation?: ProjectDocument['presentation']
} = {}): ProjectDocument {
  return createProject({
    name: 'Demo',
    parts: [createPrimitivePart({ id: 'part-box', name: 'Box', kind: 'box' })],
    clips: overrides.clips ?? [clip()],
    ...(overrides.cameras === undefined ? {} : { cameras: overrides.cameras }),
    ...(overrides.presentation === undefined
      ? {}
      : { presentation: overrides.presentation }),
  })
}

function fieldIds(input: ExportSummaryInput): string[] {
  return resolveExportSummary(input).fields.map((field) => field.id)
}

describe('1.12 GIF export summary authored fps', () => {
  it('reports cadence and duration from the active clip authored rate', () => {
    const document = documentWith({ clips: [clip({ fps: 60, endFrame: 60 })] })
    const summary = resolveExportSummary({
      document, format: 'gif', activeClipId: 'clip-walk',
      viewportAvailable: true, returnDestinationLabel: 'Animate',
    })
    expect(summary.disabledReason).toBeNull()
    expect(summary.fields.find((f) => f.id === 'cadence')?.value).toBe('60 fps · 60 frames')
    expect(summary.fields.find((f) => f.id === 'duration')?.value).toBe('1.00s')
  })
})

describe('resolveExportSummary (X12)', () => {
  it('GIF shows camera, clip, range, cadence, duration and resolution — matching planGifExport', () => {
    const document = documentWith({
      cameras: [camera],
      presentation: { outputCameraId: 'cam-hero' } as ProjectDocument['presentation'],
    })
    const summary = resolveExportSummary({
      document,
      format: 'gif',
      activeClipId: 'clip-walk',
      viewportAvailable: true,
      returnDestinationLabel: 'Animate',
    })
    expect(summary.disabledReason).toBeNull()
    expect(summary.cameraLabel).toBe('Hero')
    expect(summary.fields.map((f) => f.id)).toEqual([
      'camera',
      'clip',
      'range',
      'cadence',
      'duration',
      'repeat',
      'resolution',
    ])
    // Expected plan via the EXPLICIT dialog-initial argument object
    // mirroring GifExportDialog's planGifExport call at open (no shotPlan):
    const plan = planGifExport(document, 'clip-walk', {
      width: DEFAULT_GIF_EXPORT_SIZE,
      height: DEFAULT_GIF_EXPORT_SIZE,
      background: { kind: 'transparent' },
      repeat: true, // clip.loop
      frameStep: DEFAULT_GIF_FRAME_STEP,
      fps: gifFpsForFrameStep(DEFAULT_GIF_FRAME_STEP),
      startFrame: 0,
      endFrame: 24,
      speed: DEFAULT_GIF_SPEED,
      direction: DEFAULT_GIF_DIRECTION,
      paletteBudget: DEFAULT_GIF_PALETTE_BUDGET,
      dither: false,
      alphaPolicy: DEFAULT_GIF_ALPHA_POLICY,
    })
    expect(summary.gifPlan).not.toBeNull()
    expect({
      clipId: summary.gifPlan?.clipId,
      startFrame: summary.gifPlan?.startFrame,
      endFrame: summary.gifPlan?.endFrame,
      frameStep: summary.gifPlan?.frameStep,
      fps: summary.gifPlan?.fps,
      frameCount: summary.gifPlan?.frameCount,
      durationSeconds: summary.gifPlan?.durationSeconds,
      repeat: summary.gifPlan?.repeat,
    }).toEqual({
      clipId: plan.clipId,
      startFrame: plan.startFrame,
      endFrame: plan.endFrame,
      frameStep: plan.frameStep,
      fps: plan.fps,
      frameCount: plan.frameCount,
      durationSeconds: plan.durationSeconds,
      repeat: plan.repeat,
    })
    expect(summary.text).toContain('Walk Cycle')
    expect(summary.text).toContain('0–24 (step 1)')
    expect(summary.text).toContain('Repeat: loops')
    expect(summary.returnDestinationLabel).toBe('Animate')
  })

  it('GIF fields-only: play-once clip shows Repeat: plays once, no GLB/still fields', () => {
    const document = documentWith({ clips: [clip({ loop: false })] })
    const summary = resolveExportSummary({
      document,
      format: 'gif',
      activeClipId: 'clip-walk',
      viewportAvailable: true,
    })
    expect(summary.gifPlan?.repeat).toBe(false)
    expect(summary.text).toContain('Repeat: plays once')
    expect(summary.fields.map((f) => f.id)).not.toContain('mode')
    expect(summary.glbClipIds).toBeNull()
  })

  it('named camera fallback: deleted output camera id falls back exactly like the GIF dialog', () => {
    const document = documentWith({
      cameras: [camera],
      presentation: { outputCameraId: 'cam-deleted' } as ProjectDocument['presentation'],
    })
    const summary = resolveExportSummary({
      document,
      format: 'gif',
      activeClipId: 'clip-walk',
      viewportAvailable: true,
    })
    // Expected label computed through the dialog's own composition:
    const expected = resolveGifSourceSelection(
      initialGifSourceValue(true, null),
      { cameras: document.cameras ?? [], viewport: {} as never, clip: clip() },
    ).label
    expect(expected).toBe('Current view')
    expect(summary.cameraLabel).toBe(expected)
  })

  it('deleted output camera with no viewport falls back to legacy Fit, like the dialog', () => {
    const document = documentWith({
      cameras: [camera],
      presentation: { outputCameraId: 'cam-deleted' } as ProjectDocument['presentation'],
    })
    const summary = resolveExportSummary({
      document,
      format: 'gif',
      activeClipId: 'clip-walk',
      viewportAvailable: false,
    })
    expect(summary.cameraLabel).toBe('Fit whole animation (legacy)')
  })

  it('GLB model-only shows no camera and no clips; model+animations lists nonempty clips; library needs eligibility', () => {
    const document = documentWith({
      clips: [clip(), clip({ id: 'clip-empty', name: 'Empty', tracks: [] })],
    })
    const modelOnly = resolveExportSummary({ document, format: 'glb-model-only' })
    expect(modelOnly.fields.map((f) => f.id)).toEqual(['mode', 'profile'])
    expect(modelOnly.glbProfile).toBe('rigid')
    expect(modelOnly.cameraLabel).toBeNull()
    expect(modelOnly.glbClipIds).toBeNull()
    expect(modelOnly.disabledReason).toBeNull()

    const bundled = resolveExportSummary({
      document,
      format: 'glb-model-with-animations',
    })
    expect(bundled.fields.map((f) => f.id)).toEqual(['mode', 'profile', 'clips'])
    expect(bundled.text).toContain('Walk Cycle')
    expect(bundled.text).not.toContain('Empty')
    expect(bundled.glbClipIds).toEqual(['clip-walk'])
    expect(bundled.cameraLabel).toBeNull()

    // No Shared Rig declared → library clips are ineligible → disabled reason.
    const library = resolveExportSummary({
      document,
      format: 'glb-animation-library',
    })
    expect(library.fields.map((f) => f.id)).toEqual(['mode', 'profile', 'clips'])
    expect(library.disabledReason).not.toBeNull()
    expect(library.glbClipIds).toEqual([])
  })

  it('GLB delivery threads selection and extended limits', () => {
    const document = documentWith()
    const lib = resolveExportSummary({ document, format: 'glb-animation-library', glbLibraryClipIds: ['clip-walk', 'clip-ghost'] })
    expect(lib.gameDelivery?.unknownSelectedClipIds).toEqual(['clip-ghost'])
    expect(lib.gameDelivery?.checks.find((c) => c.id === 'clip-selection')?.status).toBe('fail')
    const limited = resolveExportSummary({ document, format: 'glb-model-only', deliveryRawLimits: { maxTriangles: '1' } })
    expect(limited.gameDelivery?.limits.maxTriangles).toBe(1)
    expect(limited.gameDelivery?.checks.find((c) => c.id === 'export-limit-maxTriangles')?.status).toBe('fail')
  })

  it('range changes are reflected through planGifExport validation', () => {
    const document = documentWith()
    const trimmed = resolveExportSummary({
      document,
      format: 'gif',
      activeClipId: 'clip-walk',
      gif: { startFrame: 6, endFrame: 18, frameStep: 3 },
    })
    expect(trimmed.disabledReason).toBeNull()
    expect(trimmed.gifPlan?.startFrame).toBe(6)
    expect(trimmed.gifPlan?.endFrame).toBe(18)
    expect(trimmed.gifPlan?.frameStep).toBe(3)
    expect(trimmed.gifPlan?.fps).toBe(8)
    expect(trimmed.text).toContain('6–18 (step 3)')

    const invalid = resolveExportSummary({
      document,
      format: 'gif',
      activeClipId: 'clip-walk',
      gif: { startFrame: 20, endFrame: 10 },
    })
    expect(invalid.gifPlan).toBeNull()
    expect(invalid.disabledReason).toMatch(/frame range/i)
    // Catch branch shows the clip NAME, not the raw id:
    expect(invalid.fields.find((f) => f.id === 'clip')?.value).toBe('Walk Cycle')
    expect(invalid.text).not.toContain('clip-walk')
  })

  it('all-hidden parts take the planGifExport catch path (disabledReason, no plan)', () => {
    const document = documentWith()
    const summary = resolveExportSummary({
      document,
      format: 'gif',
      activeClipId: 'clip-walk',
      hiddenPartIds: new Set(document.parts.map((p) => p.id)),
    })
    expect(summary.gifPlan).toBeNull()
    expect(summary.disabledReason).toMatch(/All parts are hidden/)
    expect(summary.fields.find((f) => f.id === 'clip')?.value).toBe('Walk Cycle')
  })

  it('disabled reason when no clip exists for GIF; active-clip fallback picks first clip', () => {
    const noClips = documentWith({ clips: [] })
    const summary = resolveExportSummary({
      document: noClips,
      format: 'gif',
      activeClipId: null,
    })
    expect(summary.disabledReason).toContain('no animation clips')
    expect(summary.gifPlan).toBeNull()

    const document = documentWith({
      clips: [clip(), clip({ id: 'clip-b', name: 'B', tracks: [] })],
    })
    // Deleted/unknown active clip id → dialog rule falls back to first clip.
    const fallback = resolveExportSummary({
      document,
      format: 'gif',
      activeClipId: 'clip-gone',
    })
    expect(fallback.gifPlan?.clipId).toBe('clip-walk')
  })

  it('is pure: input deep-equal after calls and repeated calls identical (no frame/camera side effects)', () => {
    const document = documentWith({
      cameras: [camera],
      presentation: { outputCameraId: 'cam-hero' } as ProjectDocument['presentation'],
    })
    const input: ExportSummaryInput = {
      document,
      format: 'gif',
      activeClipId: 'clip-walk',
      viewportAvailable: true,
      returnDestinationLabel: 'Animate',
    }
    const before = JSON.stringify(input.document)
    const first = resolveExportSummary(input)
    const second = resolveExportSummary(input)
    expect(JSON.stringify(input.document)).toBe(before)
    expect(second).toEqual(first)
    // Resolver is read-only derivation: it holds no frame/camera state to
    // move, so the paused frame/target survive a (cancelled) dialog.
    expect(fieldIds(input)).toContain('camera')
  })

  it('return destination label passes through per workspace', () => {
    const document = documentWith()
    expect(
      resolveExportSummary({ document, format: 'gif', returnDestinationLabel: 'Animate' })
        .returnDestinationLabel,
    ).toBe('Animate')
    expect(
      resolveExportSummary({ document, format: 'gif', returnDestinationLabel: 'Build' })
        .returnDestinationLabel,
    ).toBe('Build')
    expect(
      resolveExportSummary({ document, format: 'gif' }).returnDestinationLabel,
    ).toBeNull()
  })
})
