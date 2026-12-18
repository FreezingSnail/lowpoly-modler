import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { createProject, type ProjectDocument } from '../editor/document'
import type { AnimationClip } from '../editor/animationTypes'
import { createPrimitivePart } from '../editor/primitives'
import GifExportDialog, {
  type GifExportDialogSnapshot,
} from './GifExportDialog'
import {
  LatestGifRequest,
  GIF_VIEWPORT_ASPECT_LONG_SIDE,
  describeGifCaptureError,
  gifDimensionsForAspect,
  gifDurationText,
  gifPlanSummary,
  gifPresetSelectionValue,
  gifSettingsKey,
  gifSourceOptions,
  gifSourceValue,
  hexToRgbTuple,
  initialGifSourceValue,
  parseGifPresetSelection,
  parseGifSourceValue,
  resolveGifSourceSelection,
  rgbTupleToHex,
  swapGifDimensions,
} from './gifDialogModel'
import type { ShotCameraPose } from '../export/shotResolution'
import { planGifExport } from '../export/gifPlan'

function loopingClip(): AnimationClip {
  return {
    id: 'clip-walk',
    name: 'Walk Cycle',
    endFrame: 24,
    loop: true,
    tracks: [],
  }
}

function onceClip(): AnimationClip {
  return {
    id: 'clip-wave',
    name: 'Wave',
    endFrame: 12,
    loop: false,
    tracks: [],
  }
}

function documentWith(clips: AnimationClip[]): ProjectDocument {
  return createProject({
    name: 'Gif test',
    parts: [
      createPrimitivePart({ id: 'part-box', name: 'Box', kind: 'box' }),
    ],
    clips,
  })
}

function snapshotFor(
  document: ProjectDocument,
  overrides: Partial<GifExportDialogSnapshot> = {},
): GifExportDialogSnapshot {
  return {
    document,
    generation: 3,
    openId: 1,
    revision: 7,
    activeClipId: document.clips[0]?.id ?? null,
    hiddenPartIds: new Set<string>(),
    headingDegrees: 35,
    tiltDegrees: -24.5,
    ditheredLighting: true,
    hasStagedPoses: false,
    ...overrides,
  }
}

const VIEWPORT_POSE: ShotCameraPose = {
  position: { x: 5, y: 3, z: 6 },
  target: { x: 1.25, y: 0.4, z: -0.35 },
  up: { x: 0, y: 1, z: 0 },
  quaternion: { x: 0.1, y: 0.2, z: 0.3, w: 0.9 },
  projection: 'perspective',
  fovDegrees: 45,
  near: 0.01,
  far: 1000,
  aspect: 1,
}

function renderDialog(
  snapshot: GifExportDialogSnapshot,
  overrides: { activeClipId?: string | null } = {},
): string {
  return renderToStaticMarkup(
    createElement(GifExportDialog, {
      snapshot:
        overrides.activeClipId === undefined
          ? snapshot
          : { ...snapshot, activeClipId: overrides.activeClipId },
      onClose: vi.fn(),
      onStatus: vi.fn(),
      saveGif: vi.fn(async () => 'Gif test-Walk Cycle.gif'),
    }),
  )
}

describe('gif dialog model', () => {
  it('formats durations and summaries from the plan', () => {
    const document = documentWith([loopingClip(), onceClip()])
    const loopPlan = planGifExport(document, 'clip-walk')
    expect(gifDurationText(loopPlan)).toBe('1.00 s (24 frames at 24 fps)')
    expect(gifPlanSummary(loopPlan)).toBe(
      '512 × 512 px · 24 frames · 1.00 s (24 frames at 24 fps) · loops',
    )
    const oncePlan = planGifExport(document, 'clip-wave')
    expect(gifPlanSummary(oncePlan)).toContain('plays once')
    expect(gifPlanSummary(oncePlan)).toContain('13 frames')
  })

  it('keys settings by clip, size, background, repeat and frame step', () => {
    expect(
      gifSettingsKey({
        clipId: 'clip-walk',
        size: 512,
        background: { kind: 'transparent' },
        repeat: true,
        frameStep: 1,
      }),
    ).toBe('clip-walk|512|transparent|repeat|1')
    expect(
      gifSettingsKey({
        clipId: 'clip-walk',
        size: 256,
        background: { kind: 'solid', color: [1, 2, 3] },
        repeat: false,
        frameStep: 8,
      }),
    ).toBe('clip-walk|256|solid:1,2,3|once|8')
  })

  it('includes landscape and portrait dimensions in settings keys and summaries', () => {
    const base = {
      clipId: 'clip-walk',
      background: { kind: 'transparent' as const },
      repeat: true,
      frameStep: 1,
    }
    const landscape = gifSettingsKey({ ...base, width: 960, height: 540 })
    const portrait = gifSettingsKey({ ...base, width: 540, height: 960 })
    expect(landscape).toBe('clip-walk|960x540|transparent|repeat|1')
    expect(portrait).toBe('clip-walk|540x960|transparent|repeat|1')
    expect(landscape).not.toBe(portrait)
    // Square compatibility: explicit 512×512 keeps the legacy key.
    expect(gifSettingsKey({ ...base, width: 512, height: 512 })).toBe(
      'clip-walk|512|transparent|repeat|1',
    )

    const document = documentWith([loopingClip()])
    const landscapePlan = planGifExport(document, 'clip-walk', {
      width: 960,
      height: 540,
    })
    const portraitPlan = planGifExport(document, 'clip-walk', {
      width: 540,
      height: 960,
    })
    expect(gifPlanSummary(landscapePlan)).toContain('960 × 540 px')
    expect(gifPlanSummary(portraitPlan)).toContain('540 × 960 px')
  })

  it('derives rounded viewport-aspect dimensions, swaps orientation and matches presets', () => {
    expect(GIF_VIEWPORT_ASPECT_LONG_SIDE).toBe(960)
    expect(gifDimensionsForAspect(16 / 9)).toEqual({ width: 960, height: 540 })
    expect(gifDimensionsForAspect(9 / 16)).toEqual({ width: 540, height: 960 })
    expect(gifDimensionsForAspect(1)).toEqual({ width: 960, height: 960 })
    // Irregular aspect rounds to integer pixel dimensions inside the limits.
    expect(gifDimensionsForAspect(1000 / 700)).toEqual({
      width: 960,
      height: 672,
    })
    expect(gifDimensionsForAspect(1000)).toEqual({ width: 960, height: 1 })
    expect(gifDimensionsForAspect(1 / 1000)).toEqual({ width: 1, height: 960 })
    expect(() => gifDimensionsForAspect(0)).toThrow(/finite and positive/)
    expect(() => gifDimensionsForAspect(Number.NaN)).toThrow(/finite and positive/)

    expect(swapGifDimensions({ width: 960, height: 540 })).toEqual({
      width: 540,
      height: 960,
    })
    expect(gifPresetSelectionValue({ width: 960, height: 540 })).toBe(
      '960x540',
    )
    expect(gifPresetSelectionValue({ width: 540, height: 960 })).toBe(
      '540x960',
    )
    expect(gifPresetSelectionValue({ width: 512, height: 512 })).toBe('512')
    expect(gifPresetSelectionValue({ width: 320, height: 180 })).toBe('custom')
    expect(parseGifPresetSelection('960x540')).toEqual({
      width: 960,
      height: 540,
    })
    expect(parseGifPresetSelection('512')).toEqual({ width: 512, height: 512 })
    expect(parseGifPresetSelection('custom')).toBeNull()
  })

  it('notes frame stepping in the plan summary only when sampled', () => {
    const document = documentWith([loopingClip()])
    expect(gifPlanSummary(planGifExport(document, 'clip-walk'))).not.toContain(
      'every',
    )
    const stepped = planGifExport(document, 'clip-walk', { frameStep: 4 })
    expect(stepped.frameStep).toBe(4)
    expect(gifPlanSummary(stepped)).toBe(
      '512 × 512 px · 6 frames · 1.00 s (6 frames at 24 fps) · loops · every 4th frame',
    )
  })

  it('converts color input values both ways', () => {
    expect(hexToRgbTuple('#ff0080')).toEqual([255, 0, 128])
    expect(hexToRgbTuple('red')).toBeNull()
    expect(rgbTupleToHex([255, 0, 128])).toBe('#ff0080')
  })

  it('ignores obsolete run tokens and aborted failures', () => {
    const requests = new LatestGifRequest()
    const first = requests.begin()
    const second = requests.begin()
    expect(requests.isCurrent(first)).toBe(false)
    expect(requests.isCurrent(second)).toBe(true)
    requests.invalidate()
    expect(requests.isCurrent(second)).toBe(false)

    const abort = new Error('cancelled')
    abort.name = 'AbortError'
    expect(describeGifCaptureError(abort)).toBeNull()
    expect(describeGifCaptureError(new Error('boom'))).toBe('boom')
  })
})

describe('gif dialog source model', () => {
  const baseKey = {
    clipId: 'clip-walk',
    size: 512,
    background: { kind: 'transparent' as const },
    repeat: true,
    frameStep: 1,
  }

  it('includes the selected shot source in the request identity', () => {
    expect(gifSettingsKey(baseKey)).toBe('clip-walk|512|transparent|repeat|1')
    expect(gifSettingsKey({ ...baseKey, source: 'fit' })).toBe(
      'clip-walk|512|transparent|repeat|1|source:fit',
    )
    expect(
      gifSettingsKey({
        ...baseKey,
        source: { kind: 'viewport', pose: VIEWPORT_POSE },
      }),
    ).toBe('clip-walk|512|transparent|repeat|1|source:viewport')
    expect(
      gifSettingsKey({
        ...baseKey,
        source: { kind: 'camera', cameraId: 'garden-view' },
      }),
    ).toBe('clip-walk|512|transparent|repeat|1|source:camera:garden-view')
    expect(
      gifSettingsKey({ ...baseKey, source: 'camera:garden-view' }),
    ).toBe('clip-walk|512|transparent|repeat|1|source:camera:garden-view')
  })

  it('defaults to the frozen current view when available, otherwise legacy Fit', () => {
    expect(initialGifSourceValue(true)).toBe('viewport')
    expect(initialGifSourceValue(false)).toBe('fit')
    expect(parseGifSourceValue('viewport')).toEqual({ kind: 'viewport' })
    expect(parseGifSourceValue('fit')).toEqual({ kind: 'fit' })
    expect(parseGifSourceValue('camera:garden-view')).toEqual({
      kind: 'camera',
      cameraId: 'garden-view',
    })
    expect(parseGifSourceValue('bogus')).toBeNull()
    expect(gifSourceValue({ kind: 'fit' })).toBe('fit')
    expect(gifSourceValue({ kind: 'camera', cameraId: 'a' })).toBe('camera:a')
  })

  it('lists current view, saved cameras and Fit with unavailable reasons', () => {
    const document = documentWith([loopingClip()])
    const cameras = [
      {
        id: 'garden-view',
        name: 'Garden View',
        position: { x: 0, y: 2, z: 8 },
        target: { x: 0, y: 0, z: 0 },
      },
    ]
    const available = gifSourceOptions({ cameras, viewportAvailable: true })
    expect(available.map((option) => option.value)).toEqual([
      'viewport',
      'camera:garden-view',
      'fit',
    ])
    expect(available[0].available).toBe(true)
    expect(available[1].label).toBe('Garden View')
    expect(available[2].label).toContain('Fit whole animation')

    const unavailable = gifSourceOptions({
      cameras: [],
      viewportAvailable: false,
    })
    expect(unavailable[0].available).toBe(false)
    expect(unavailable[0].reason).toContain('viewport')
    expect(unavailable[0].label).toBe('Current view')

    expect(cameras.map((camera) => camera.id)).toEqual(['garden-view'])
    expect(document.clips[0].id).toBe('clip-walk')
  })

  it('explains missing viewport and missing saved camera ids', () => {
    const missingViewport = resolveGifSourceSelection('viewport', {
      cameras: [],
      viewport: null,
    })
    expect(missingViewport.source).toBeNull()
    expect(missingViewport.error).toContain('Current view is unavailable')
    expect(missingViewport.error).toContain('Fit whole animation')

    const missingCamera = resolveGifSourceSelection('camera:garden-view', {
      cameras: [
        {
          id: 'other-view',
          name: 'Other',
          position: { x: 0, y: 0, z: 5 },
          target: { x: 0, y: 0, z: 0 },
        },
      ],
      viewport: VIEWPORT_POSE,
    })
    expect(missingCamera.source).toBeNull()
    expect(missingCamera.identity).toBe('camera:garden-view')
    expect(missingCamera.error).toContain('garden-view')
    expect(missingCamera.error).toContain('no longer exists')

    const validCamera = resolveGifSourceSelection('camera:garden-view', {
      cameras: [
        {
          id: 'garden-view',
          name: 'Garden View',
          position: { x: 0, y: 2, z: 8 },
          target: { x: 0, y: 0, z: 0 },
        },
      ],
      viewport: null,
    })
    expect(validCamera.source).toEqual({ kind: 'camera', cameraId: 'garden-view' })
    expect(validCamera.error).toBeNull()
    expect(validCamera.label).toBe('Garden View')

    const validViewport = resolveGifSourceSelection('viewport', {
      cameras: [],
      viewport: VIEWPORT_POSE,
    })
    expect(validViewport.source).toEqual({
      kind: 'viewport',
      pose: VIEWPORT_POSE,
    })
    expect(validViewport.identity).toBe('viewport')
    expect(validViewport.error).toBeNull()

    const fit = resolveGifSourceSelection('fit', { cameras: [], viewport: null })
    expect(fit.source).toEqual({ kind: 'fit' })
    expect(fit.identity).toBe('fit')
    expect(fit.error).toBeNull()
  })
})

describe('GifExportDialog markup', () => {
  it('defaults to the active clip, 512px and repeat from clip.loop', () => {
    const document = documentWith([onceClip(), loopingClip()])
    const markup = renderDialog(snapshotFor(document), {
      activeClipId: 'clip-walk',
    })
    expect(markup).toContain('data-gif-dialog=""')
    expect(markup).toContain('512 × 512 px · 24 frames · 1.00 s')
    expect(markup).toContain('loops')
    // Repeat checkbox starts checked because the active clip loops.
    expect(markup).toMatch(/data-gif-repeat[^>]*checked/)
    expect(markup).toContain('value="clip-walk" selected')
    expect(markup).toContain('value="512" selected')
    expect(markup).toContain('data-gif-frame-step=""')
    expect(markup).toContain('value="1" selected')
    expect(markup).toContain('Every frame')
    expect(markup).toContain('data-gif-background-transparent=""')
    expect(markup).toContain('data-gif-export=""')
    expect(markup).toContain('data-gif-save=""')
    expect(markup).not.toContain('data-gif-staged-warning')
  })

  it('starts play-once when the active clip does not loop', () => {
    const document = documentWith([onceClip()])
    const markup = renderDialog(snapshotFor(document))
    expect(markup).toContain('plays once')
    expect(markup).not.toMatch(/data-gif-repeat[^>]*checked/)
  })

  it('explains that unkeyed staged poses are excluded', () => {
    const document = documentWith([loopingClip()])
    const markup = renderDialog(
      snapshotFor(document, { hasStagedPoses: true }),
    )
    expect(markup).toContain('data-gif-staged-warning=""')
    expect(markup).toContain('committed clip keys only')
    expect(markup).toContain('staged poses are not')
  })

  it('shows inline errors for missing clips and all-hidden scenes', () => {
    const noClips = documentWith([])
    const emptyMarkup = renderDialog(snapshotFor(noClips))
    expect(emptyMarkup).toContain('data-gif-state="invalid"')
    expect(emptyMarkup).toContain('no animation clips')

    const document = documentWith([loopingClip()])
    const hiddenMarkup = renderDialog(
      snapshotFor(document, { hiddenPartIds: new Set(['part-box']) }),
    )
    expect(hiddenMarkup).toContain('data-gif-state="invalid"')
    expect(hiddenMarkup).toContain('All parts are hidden')
  })

  it('offers landscape/portrait presets, custom sides, swap and viewport aspect controls', () => {
    const document = documentWith([loopingClip()])
    const markup = renderDialog(snapshotFor(document))
    expect(markup).toContain('data-gif-size=""')
    expect(markup).toContain('value="960x540"')
    expect(markup).toContain('Landscape · 960 × 540')
    expect(markup).toContain('value="540x960"')
    expect(markup).toContain('Portrait · 540 × 960')
    expect(markup).toContain('value="1024"')
    expect(markup).toContain('data-gif-width=""')
    expect(markup).toContain('data-gif-height=""')
    expect(markup).toContain('data-gif-swap-orientation=""')
    expect(markup).toContain('data-gif-viewport-aspect=""')
    expect(markup).toContain('data-gif-displayed-size=""')
    expect(markup).toContain('512 × 512 px')
    // No frozen viewport aspect: the shortcut is unavailable.
    expect(markup).toMatch(/data-gif-viewport-aspect=""[^>]*disabled/)
  })

  it('shows the viewport aspect shortcut result when a frozen viewport exists', () => {
    const document = documentWith([loopingClip()])
    const markup = renderDialog(
      snapshotFor(document, {
        viewport: { ...VIEWPORT_POSE, aspect: 16 / 9 },
      }),
    )
    expect(markup).toContain('data-gif-viewport-aspect-hint=""')
    expect(markup).toContain('Viewport aspect 1.78')
    expect(markup).toContain('960 × 540 px')
  })

  it('preserves legacy Fit when no frozen viewport was captured', () => {
    const document = documentWith([loopingClip()])
    const markup = renderDialog(snapshotFor(document))
    expect(markup).toContain('data-gif-source=""')
    expect(markup).toContain('value="fit" selected')
    expect(markup).toContain('Current view (unavailable)')
    expect(markup).toContain('disabled=""')
  })

  it('offers the frozen current view and saved cameras as explicit choices', () => {
    const document = createProject({
      name: 'Gif camera test',
      parts: [
        createPrimitivePart({ id: 'part-box', name: 'Box', kind: 'box' }),
      ],
      clips: [loopingClip()],
      cameras: [
        {
          id: 'garden-view',
          name: 'Garden View',
          position: { x: 2, y: 1, z: 8 },
          target: { x: 0, y: 0.5, z: 0 },
          projection: 'perspective',
          fovDegrees: 50,
        },
      ],
    })
    const markup = renderDialog(
      snapshotFor(document, { viewport: VIEWPORT_POSE }),
    )
    expect(markup).toContain('data-gif-source=""')
    expect(markup).toContain('value="viewport" selected')
    expect(markup).toContain('Current view')
    expect(markup).toContain('value="camera:garden-view"')
    expect(markup).toContain('Garden View')
    expect(markup).toContain('Fit whole animation (legacy)')
    expect(markup).not.toContain('Current view (unavailable)')
  })
})
